import { Lead } from '../models/index.js';
import { AppError } from '../errors/app-error.js';
import { audit } from './shared/activity.js';
import { readTable, writeXlsx } from '../utils/xlsx.js';
import { localTime } from './shared/documents.js';

/*
 * Leads entered by the office (client document, 22 December 2026): one by hand, many from an
 * existing database (Excel or CSV), and the whole list exported to Excel.
 */

const STATUS_LABEL = {
  NEW: 'New',
  CONTACTED: 'Contacted',
  CONVERTED: 'Converted',
  CLOSED: 'Rejected',
};
const SOURCE_LABEL = { WEBSITE: 'Website', MANUAL: 'Added by the office', IMPORT: 'Imported' };
const KIND_LABEL = { QUOTE: 'Quote request', CONTACT: 'Contact message' };
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const LEAD_FIELDS = [
  'name',
  'email',
  'phone',
  'kind',
  'selectedPlanCode',
  'poolLocation',
  'poolSize',
  'message',
  'notes',
  'status',
];

async function duplicateOf({ email, phone }) {
  const or = [];
  if (email) or.push({ email: new RegExp(`^${escapeRegex(email)}$`, 'i') });
  if (phone) or.push({ phone });
  return or.length ? Lead.findOne({ $or: or }).select('name') : null;
}

export const createLead = async (context) => {
  const b = context.body;
  if (!b.email && !b.phone) throw new AppError(422, 'Add an email or a phone number');
  const existing = await duplicateOf(b);
  if (existing) throw new AppError(409, `This lead already exists: ${existing.name}`);
  const d = await Lead.create({
    ...Object.fromEntries(LEAD_FIELDS.filter((k) => b[k] !== undefined).map((k) => [k, b[k]])),
    kind: b.kind || 'QUOTE',
    source: 'MANUAL',
    assignedTo: context.user._id,
  });
  await audit(context.user, 'LEAD_CREATE', 'Lead', d.id);
  return { data: d, created: true };
};

export const exportLeads = async (context) => {
  const filter = context.query.status ? { status: context.query.status } : {};
  const leads = await Lead.find(filter).sort('-createdAt').limit(20000).lean();
  const rows = [
    [
      'Name',
      'Email',
      'Phone',
      'Status',
      'Source',
      'Type',
      'Plan',
      'Pool location',
      'Pool size',
      'Message',
      'Notes',
      'Received',
    ],
    ...leads.map((l) => [
      l.name,
      l.email,
      l.phone,
      STATUS_LABEL[l.status] || l.status,
      SOURCE_LABEL[l.source || 'WEBSITE'],
      KIND_LABEL[l.kind] || l.kind,
      l.selectedPlanCode,
      l.poolLocation,
      l.poolSize,
      l.message,
      l.notes,
      localTime(l.createdAt),
    ]),
  ];
  await audit(context.user, 'LEAD_EXPORT', 'Lead', undefined, {}, { count: leads.length });
  return {
    file: writeXlsx(rows, 'Leads'),
    filename: `leads-${new Date().toISOString().slice(0, 10)}.xlsx`,
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  };
};

// Column headings understood on import, in English or Spanish, any case or accents.
const HEADINGS = {
  name: [
    'name',
    'full name',
    'nombre',
    'nombre completo',
    'cliente',
    'customer',
    'contact',
    'contacto',
  ],
  email: ['email', 'e-mail', 'mail', 'correo', 'correo electronico', 'email address'],
  phone: ['phone', 'telephone', 'mobile', 'telefono', 'tel', 'movil', 'celular', 'phone number'],
  poolLocation: [
    'pool location',
    'location',
    'address',
    'city',
    'ubicacion',
    'direccion',
    'poblacion',
    'localidad',
    'ciudad',
  ],
  poolSize: ['pool size', 'size', 'tamano', 'tamano piscina', 'medidas'],
  selectedPlanCode: ['plan'],
  message: ['message', 'mensaje', 'comment', 'comments', 'comentario', 'comentarios'],
  notes: ['notes', 'note', 'notas', 'nota', 'observaciones'],
  status: ['status', 'estado'],
};
const STATUS_WORDS = {
  NEW: ['new', 'nuevo', 'nueva'],
  CONTACTED: ['contacted', 'contactado', 'contactada'],
  CONVERTED: ['converted', 'convertido', 'convertida', 'customer', 'cliente'],
  CLOSED: ['rejected', 'rechazado', 'rechazada', 'closed', 'cerrado', 'cerrada', 'lost', 'perdido'],
};
const plain = (s) =>
  String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ñ/g, 'n')
    .toLowerCase()
    .trim();
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** POST /leads/import (multipart field `file`): first sheet of .xlsx, or .csv. */
export const importLeads = async (context) => {
  const file = context.files?.[0];
  if (!file) throw new AppError(422, 'Choose an Excel (.xlsx) or CSV file');
  const rows = readTable(file.buffer, file.originalname);
  if (rows.length < 2) throw new AppError(422, 'The file has no rows under the heading row');
  if (rows.length > 2001) throw new AppError(422, 'Import at most 2000 leads at a time');
  const headings = rows[0].map(plain);
  const columnOf = Object.fromEntries(
    Object.entries(HEADINGS).map(([field, names]) => [
      field,
      headings.findIndex((h) => names.includes(h)),
    ]),
  );
  if (columnOf.name < 0 || (columnOf.email < 0 && columnOf.phone < 0))
    throw new AppError(
      422,
      'The first row must have the column headings: Name, and Email or Phone (Nombre, Correo, Teléfono)',
    );
  const result = { created: 0, skipped: 0, errors: [] };
  const seen = new Set();
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const cell = (field) => (columnOf[field] >= 0 ? String(row[columnOf[field]] || '').trim() : '');
    if (!row.some((x) => String(x || '').trim())) continue;
    const name = cell('name').slice(0, 160);
    const email = cell('email').toLowerCase().slice(0, 160);
    const phone = cell('phone').slice(0, 40);
    const line = r + 1;
    if (!name) {
      result.errors.push({ row: line, message: 'Name is empty' });
      continue;
    }
    if (!email && !phone) {
      result.errors.push({ row: line, message: 'Email and phone are both empty' });
      continue;
    }
    if (email && !EMAIL.test(email)) {
      result.errors.push({ row: line, message: `Email is not valid: ${email}` });
      continue;
    }
    const key = email || phone;
    if (seen.has(key) || (await duplicateOf({ email, phone }))) {
      result.skipped += 1;
      continue;
    }
    seen.add(key);
    const statusWord = plain(cell('status'));
    const status =
      Object.entries(STATUS_WORDS).find(([, words]) => words.includes(statusWord))?.[0] || 'NEW';
    await Lead.create({
      name,
      email: email || undefined,
      phone: phone || undefined,
      kind: 'QUOTE',
      source: 'IMPORT',
      status,
      poolLocation: cell('poolLocation').slice(0, 250) || undefined,
      poolSize: cell('poolSize').slice(0, 80) || undefined,
      selectedPlanCode: cell('selectedPlanCode').slice(0, 80) || undefined,
      message: cell('message').slice(0, 3000) || undefined,
      notes: cell('notes').slice(0, 8000) || undefined,
      assignedTo: context.user._id,
    });
    result.created += 1;
  }
  result.errors = result.errors.slice(0, 50);
  await audit(
    context.user,
    'LEAD_IMPORT',
    'Lead',
    undefined,
    {},
    {
      file: file.originalname,
      created: result.created,
      skipped: result.skipped,
    },
  );
  return { data: result, created: result.created > 0 };
};
