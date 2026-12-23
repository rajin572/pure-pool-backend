import crypto from 'node:crypto';
import { isOffice } from '../config/roles.js';
import { env } from '../config/env.js';
import { poolAllowed, getQuote, office, getContract } from './shared/access.js';
import { queryPage } from '../utils/pagination.js';
import {
  Quote,
  Visit,
  ServiceRequest,
  Plan,
  Invoice,
  Contract,
  Pool,
  User,
  CatalogItem,
  Equipment,
  TechnicianProfile,
} from '../models/index.js';
import { AppError } from '../errors/app-error.js';
import { sumLines } from '../utils/money.js';
import { audit, notify, notifyOffice } from './shared/activity.js';
import { getPolicy } from './shared/policy.js';
import { nextNumber } from './shared/sequence.js';
import { deliverMail } from './providers/mail.js';
import { printAmount, eur, day } from '../utils/pdf.js';
import {
  AUTO_QUOTE_MESSAGE,
  itemsTable,
  letterheadPdf,
  parties,
  totals,
} from './shared/documents.js';
import { SERVICE_TERMS_VERSION, serviceTermsPage, termsFor } from './shared/service-terms.js';
import { assignVisit, realignScheduleToTerm } from './scheduling.service.js';
import { instalmentSplit } from './shared/instalments.js';

const DAY = 86400000;
const OPEN_QUOTE = ['TO_PRICE', 'DRAFT', 'SENT'];

// Customer-facing projection: never exposes the technician's note to the office.
const customerQuote = (q) => {
  const o = q.toObject ? q.toObject() : { ...q };
  delete o.officeNote;
  delete o.acceptanceIp;
  delete o.acceptanceUserAgent;
  if (o.message === AUTO_QUOTE_MESSAGE) delete o.message;
  return o;
};

const quoteView = (q, user) => {
  const o =
    isOffice(user) || user.role === 'TECHNICIAN'
      ? q.toObject
        ? q.toObject()
        : q
      : customerQuote(q);
  const daysLeft = q.validUntil ? Math.ceil((new Date(q.validUntil) - Date.now()) / DAY) : null;
  return {
    ...o,
    daysLeft,
    waitingDays: Math.floor((Date.now() - new Date(q.createdAt)) / DAY),
    customerStatus:
      q.status === 'SENT'
        ? 'PENDING'
        : q.status === 'ACCEPTED'
          ? 'ACCEPTED'
          : ['DECLINED', 'EXPIRED', 'CANCELLED'].includes(q.status)
            ? 'PAST'
            : 'PREPARING',
  };
};

export const quotes = async (context) => {
  const f = isOffice(context.user)
    ? {}
    : context.user.role === 'TECHNICIAN'
      ? { createdBy: context.user._id }
      : { customerId: context.user._id, status: { $nin: ['TO_PRICE', 'DRAFT'] } };
  if (context.query.status) f.status = context.query.status;
  if (context.query.kind) f.kind = context.query.kind;
  if (context.query.customerId && isOffice(context.user)) f.customerId = context.query.customerId;
  if (context.query.tab === 'pending') f.status = 'SENT';
  if (context.query.tab === 'accepted') f.status = 'ACCEPTED';
  if (context.query.tab === 'past') f.status = { $in: ['DECLINED', 'EXPIRED', 'CANCELLED'] };
  if (context.query.poolId) {
    await poolAllowed(context.user, context.query.poolId);
    f.poolId = context.query.poolId;
  }
  const { page, limit } = queryPage(context);
  const scope = { ...f };
  delete scope.status;
  const [rows, total, counts] = await Promise.all([
    Quote.find(f)
      .sort('-createdAt')
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('customerId', 'name')
      .populate('poolId', 'name')
      .populate('createdBy', 'name role'),
    Quote.countDocuments(f),
    Quote.aggregate([{ $match: scope }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  return {
    data: rows.map((q) => quoteView(q, context.user)),
    meta: { page, limit, total, counts: Object.fromEntries(counts.map((c) => [c._id, c.n])) },
  };
};

export const quoteDetails = async (context) => {
  const q = await getQuote(context);
  await q.populate([
    { path: 'customerId', select: 'name email phone' },
    { path: 'poolId', select: 'name propertyId' },
    { path: 'createdBy', select: 'name role avatarUrl' },
    { path: 'planId' }, // cost fields stay out: they are not selected by default
    { path: 'affectedEquipmentId' },
  ]);
  if (context.user.role === 'CUSTOMER') {
    if (['TO_PRICE', 'DRAFT'].includes(q.status)) throw new AppError(404, 'Quote not found');
    if (!q.viewedAt) await Quote.updateOne({ _id: q._id }, { $set: { viewedAt: new Date() } });
  }
  let technician = null;
  if (q.createdBy?.role === 'TECHNICIAN') {
    const profile = await TechnicianProfile.findOne({ userId: q.createdBy._id }).select(
      'jobTitle area',
    );
    technician = {
      id: q.createdBy._id,
      name: q.createdBy.name,
      avatarUrl: q.createdBy.avatarUrl,
      jobTitle: profile?.jobTitle,
      area: profile?.area,
    };
  }
  // Only quotes sent with the terms ask the customer to accept them.
  const terms = q.termsVersion
    ? { version: q.termsVersion, clauses: termsFor(q.termsVersion, quoteTerms(q, q.planId).plan) }
    : null;
  // Whether the quote's invoice is paid, so the customer page stops asking to pay it.
  const invoice = q.invoiceId
    ? await Invoice.findById(q.invoiceId).select('number status total dueAt paidAt').lean()
    : null;
  return { data: { ...quoteView(q, context.user), technician, terms, invoice } };
};

// Technician "Request a quote" (or office creating any quote). Prices are set by the office.
export const quoteRequest = async (context) => {
  const b = context.body;
  const p = await poolAllowed(context.user, b.poolId);
  if (b.kind === 'INSTALLATION' && !isOffice(context.user))
    throw new AppError(403, 'Only office can create installation quotes');
  if (b.requestId && !(await ServiceRequest.exists({ _id: b.requestId, poolId: p.id })))
    throw new AppError(422, 'Request must belong to quote pool');
  if (
    b.visitId &&
    !(await Visit.exists({
      _id: b.visitId,
      poolId: p.id,
      ...(context.user.role === 'TECHNICIAN' ? { technicianId: context.user.id } : {}),
    }))
  )
    throw new AppError(422, 'Visit must belong to quote pool and assigned technician');
  if (b.planId && !(await Plan.exists({ _id: b.planId, active: true })))
    throw new AppError(422, 'Active plan required');
  const defaults = await getPolicy('quoteDefaults');
  if (context.user.role === 'TECHNICIAN' && (b.photos?.length || 0) < defaults.minTechnicianPhotos)
    throw new AppError(
      422,
      `At least ${defaults.minTechnicianPhotos} clear photos are required; the customer sees them on the quote`,
    );
  let equipment = null;
  if (b.affectedEquipmentId) {
    equipment = await Equipment.findOne({ _id: b.affectedEquipmentId, poolId: p.id });
    if (!equipment) throw new AppError(422, 'Equipment must belong to the pool');
  }
  let part = null;
  if (b.replacementPartId) {
    part = await CatalogItem.findOne({ _id: b.replacementPartId, kind: 'PART' });
    if (!part) throw new AppError(422, 'Replacement part not found in the parts list');
  }
  // Pre-filled lines from the parts list and the labour rate ("Labour and parts" settings).
  const items = [];
  if (part)
    items.push({
      description: part.name,
      details: [part.category, part.sku].filter(Boolean).join(' · ') || undefined,
      quantity: b.partQuantity || 1,
      unitPrice: part.unitPrice || 0,
      total: Math.round((b.partQuantity || 1) * (part.unitPrice || 0) * 100) / 100,
    });
  if (b.labourHours) {
    const { hourlyRateEUR } = await getPolicy('labourRate');
    items.push({
      description: `Labour (${b.labourHours} hours)`,
      quantity: b.labourHours,
      unitPrice: hourlyRateEUR,
      total: Math.round(b.labourHours * hourlyRateEUR * 100) / 100,
    });
  }
  const kind = b.kind || 'REPAIR';
  const q = await Quote.create({
    number: await nextNumber('QT'),
    customerId: p.customerId,
    poolId: p.id,
    createdBy: context.user.id,
    kind,
    category: b.category || (kind === 'INSTALLATION' ? 'INSTALLATION' : 'OTHER'),
    title:
      b.title ||
      [
        b.replacementPart || part?.name,
        equipment
          ? `${equipment.brand || ''} ${equipment.model || equipment.type}`.trim()
          : b.affectedEquipment,
      ]
        .filter(Boolean)
        .join(' — ') ||
      undefined,
    affectedEquipment:
      b.affectedEquipment ||
      (equipment ? `${equipment.brand || ''} ${equipment.model || ''}`.trim() : undefined),
    affectedEquipmentId: equipment?.id,
    replacementPart: b.replacementPart || part?.name,
    replacementPartId: part?.id,
    partQuantity: b.partQuantity,
    labourHours: b.labourHours,
    urgency: b.urgency,
    photos: b.photos || [],
    customerNote: b.customerNote,
    officeNote: b.officeNote,
    requestId: b.requestId,
    visitId: b.visitId,
    message: b.message,
    planId: b.planId,
    items,
    status: 'TO_PRICE',
  });
  await audit(context.user, 'QUOTE_REQUEST', 'Quote', q.id);
  if (context.user.role === 'TECHNICIAN')
    await notifyOffice(
      'QUOTE_TO_PRICE',
      'Quote needs pricing',
      `${q.title || 'Repair'} — reported by ${context.user.name}`,
      'Quote',
      q._id,
    );
  return { data: q, created: true };
};

export const priceQuote = async (context) => {
  office(context.user);
  const q = await getQuote(context);
  if (!['TO_PRICE', 'DRAFT'].includes(q.status))
    throw new AppError(409, 'Quote already sent or finalized');
  const defaults = await getPolicy('quoteDefaults');
  const rate = Number(context.body.taxRate ?? defaults.taxRate);
  if (rate < 0 || rate > 100) throw new AppError(422, 'Invalid taxRate');
  if (context.body.planId && !(await Plan.exists({ _id: context.body.planId, active: true })))
    throw new AppError(422, 'Active plan required');
  const totals = sumLines(context.body.items, rate);
  q.items = totals.lineItems.map((line, i) => ({
    ...line,
    details: context.body.items[i].details,
  }));
  q.subtotal = totals.subtotal;
  q.taxRate = rate;
  q.taxAmount = totals.taxAmount;
  q.total = totals.total;
  q.validUntil =
    context.body.validUntil ||
    new Date(Date.now() + (context.body.validForDays || defaults.validDays) * DAY);
  if (context.body.proposedStartAt !== undefined) q.proposedStartAt = context.body.proposedStartAt;
  if (context.body.preferredStartTime !== undefined)
    q.preferredStartTime = context.body.preferredStartTime;
  if (context.body.planId) q.planId = context.body.planId;
  // Paid at once or in instalments (client 23 Dec 2026); only a plan (installation) quote may be split.
  const paymentPlan = context.body.paymentPlan ?? q.paymentPlan ?? 'SINGLE';
  if (paymentPlan === 'INSTALMENTS' && q.kind !== 'INSTALLATION')
    throw new AppError(422, 'Only a plan quote can be paid in instalments');
  q.paymentPlan = paymentPlan;
  q.instalments =
    paymentPlan === 'INSTALMENTS' && q.total > 0 ? await instalmentSplit(q.total, q.subtotal) : [];
  if (context.body.title) q.title = context.body.title;
  q.message = context.body.message ?? q.message;
  q.status = 'DRAFT';
  q.revision += 1;
  await q.save();
  await audit(context.user, 'QUOTE_PRICE', 'Quote', q.id, {}, totals);
  if (context.body.send) return sendQuote(context);
  return { data: q };
};

export const sendQuote = async (context) => {
  office(context.user);
  const q = await getQuote(context);
  if (q.status !== 'DRAFT' || !q.items.length || !q.validUntil)
    throw new AppError(409, 'Quote must be priced and have expiry');
  if (new Date(q.validUntil) <= new Date()) throw new AppError(409, 'Quote expired');
  q.status = 'SENT';
  q.sentAt = new Date();
  q.termsVersion = SERVICE_TERMS_VERSION;
  q.termsSnapshot = await planTermsSnapshot(q.planId);
  q.markModified('termsSnapshot');
  q.viewedAt = undefined; // a resent version has not been seen yet
  await q.save();
  if (q.kind === 'INSTALLATION')
    await Pool.updateOne(
      { _id: q.poolId, onboardingStatus: 'APPROVED' },
      { $set: { onboardingStatus: 'QUOTED' } },
    );
  await notify(q.customerId, 'QUOTE', 'New quote available', 'Review your quote', 'Quote', q.id);
  const customer = await User.findById(q.customerId).select('email name');
  if (customer)
    await deliverMail(
      customer.email,
      `Your Pure Pool quote ${q.number || ''}`.trim(),
      `Hello ${customer.name}, a new quote (${eur(q.total, q.currency)}) is waiting in your Pure Pool account. ` +
        `It is valid until ${day(q.validUntil)}.`,
    );
  return { data: q };
};

export const confirmRepairSignature = async (context) => {
  const q = await getQuote(context);
  if (context.user.role !== 'CUSTOMER' || String(q.customerId) !== String(context.user.id))
    throw new AppError(403, 'Customer required');
  if (q.kind !== 'REPAIR' || q.status !== 'ACCEPTED' || !q.signatureRequired)
    throw new AppError(409, 'Repair signature not required');
  if (!context.body.agree || !context.body.signerName?.trim())
    throw new AppError(422, 'Signature consent and name required');
  if (q.repairBillingStatus === 'AWAITING_SIGNATURE') {
    q.acceptedSnapshot = {
      ...q.acceptedSnapshot,
      signature: {
        by: context.user.id,
        name: context.body.signerName,
        at: new Date(),
        ip: context.ip,
        device: String(context.headers['user-agent'] || '').slice(0, 500),
      },
    };
    q.repairBillingStatus = 'PENDING_CLIENT_POLICY';
    await q.save();
  }
  const invoice = await issueRepairInvoice(q, context.user);
  return { data: { quote: q, invoice } };
};

// Accepted repair quotes become a REPAIR job; the background worker assigns a technician.
export async function scheduleRepairJob(q) {
  if (await Visit.exists({ quoteId: q._id, type: 'REPAIR', status: { $ne: 'CANCELLED' } }))
    return null;
  if (!q.proposedStartAt || new Date(q.proposedStartAt) < new Date()) {
    await notifyOffice(
      'REPAIR_TO_SCHEDULE',
      'Accepted repair needs a date',
      `${q.number || 'Repair quote'} was accepted; schedule the repair job`,
      'Quote',
      q._id,
    );
    return null;
  }
  const visit = await Visit.create({
    poolId: q.poolId,
    customerId: q.customerId,
    quoteId: q._id,
    serviceRequestId: q.requestId,
    type: 'REPAIR',
    category: 'EQUIPMENT_REPAIR',
    urgency: q.urgency === 'DOING_NOW' ? 'URGENT' : 'NORMAL',
    title: q.title || 'Repair',
    scheduledAt: q.proposedStartAt,
    plannedDurationMinutes: Math.max(60, Math.round((q.labourHours || 1) * 60)),
    status: 'SCHEDULED',
    lastStatusAt: new Date(),
  });
  const creator = await User.findById(q.createdBy).select('role');
  if (creator?.role === 'TECHNICIAN')
    try {
      await assignVisit(visit, creator._id, 'AUTO');
    } catch (error) {
      if (error.status !== 409) throw error;
    }
  return visit;
}

async function issueRepairInvoice(q, actor) {
  if (q.kind !== 'REPAIR' || q.status !== 'ACCEPTED')
    throw new AppError(409, 'Accepted repair quote required');
  const policy = await getPolicy('repairBillingPolicy');
  const existing = await Invoice.find({
    quoteId: q.id,
    kind: { $in: ['REPAIR', 'REPAIR_DEPOSIT'] },
  });
  if (existing.length) {
    q.invoiceId = existing[0].id;
    q.repairBillingStatus = existing[0].kind === 'REPAIR_DEPOSIT' ? 'DEPOSIT_INVOICED' : 'INVOICED';
    await q.save();
    return existing[0];
  }
  const threshold = Number(policy.depositThresholdEUR),
    pct = Number(policy.depositPercentage);
  if (
    !Number.isFinite(threshold) ||
    threshold < 0 ||
    !Number.isFinite(pct) ||
    pct <= 0 ||
    pct >= 100
  )
    throw new AppError(422, 'Invalid repair billing policy');
  const deposit = q.total >= threshold;
  const total = deposit ? Math.round(q.total * pct) / 100 : q.total;
  const taxAmount =
    Math.round(Number(q.taxAmount || 0) * (total / Number(q.total || 1)) * 100) / 100;
  const subtotal = Math.round((total - taxAmount) * 100) / 100;
  const { dueDays } = await getPolicy('invoiceDefaults');
  const invoice = await Invoice.create({
    number: await nextNumber('INV'),
    customerId: q.customerId,
    poolId: q.poolId,
    quoteId: q.id,
    kind: deposit ? 'REPAIR_DEPOSIT' : 'REPAIR',
    installment: deposit ? 'DEPOSIT' : 'FULL',
    status: 'ISSUED',
    lineItems: deposit
      ? [
          {
            description: `Repair deposit (${pct}%) — ${q.title || q.number || 'accepted quote'}`,
            quantity: 1,
            unitPrice: subtotal,
            total: subtotal,
          },
        ]
      : q.items.map((i) => ({
          description: i.description,
          details: i.details,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
          discountPercent: i.discountPercent,
          discount: i.discount,
          catalogItemId: i.catalogItemId,
          total: i.total,
        })),
    subtotal,
    taxAmount,
    total,
    currency: q.currency,
    issuedAt: new Date(),
    dueAt: new Date(Date.now() + dueDays * DAY),
    events: [{ type: 'ISSUED', at: new Date(), by: actor?._id }],
  });
  q.invoiceId = invoice.id;
  q.repairBillingStatus = deposit ? 'DEPOSIT_INVOICED' : 'INVOICED';
  await q.save();
  await audit(
    actor,
    'REPAIR_INVOICE_ISSUE',
    'Invoice',
    invoice.id,
    {},
    { quoteId: q.id, deposit, policyClientApproved: policy.clientApproved === true },
  );
  await notify(
    q.customerId,
    'REPAIR_INVOICE',
    'Repair invoice issued',
    deposit
      ? 'A deposit is due for your accepted repair; the balance is invoiced after the work'
      : 'Your accepted repair quote has a payment invoice',
    'Invoice',
    invoice.id,
  );
  // Full-payment repairs are scheduled right away; deposit repairs once the deposit is paid.
  if (!deposit) await scheduleRepairJob(q);
  return invoice;
}

async function createRepairBalance(q) {
  const dep = await Invoice.findOne({ quoteId: q.id, kind: 'REPAIR_DEPOSIT', status: 'PAID' });
  if (!dep) throw new AppError(409, 'Paid deposit required');
  let invoice = await Invoice.findOne({ quoteId: q.id, kind: 'REPAIR_BALANCE' });
  let created = false;
  if (!invoice) {
    const amount = Math.round((q.total - dep.total) * 100) / 100;
    const balanceTax =
      Math.round((Number(q.taxAmount || 0) - Number(dep.taxAmount || 0)) * 100) / 100;
    const balanceSubtotal = Math.round((amount - balanceTax) * 100) / 100;
    const { dueDays } = await getPolicy('invoiceDefaults');
    invoice = await Invoice.create({
      number: await nextNumber('INV'),
      customerId: q.customerId,
      poolId: q.poolId,
      quoteId: q.id,
      kind: 'REPAIR_BALANCE',
      installment: 'BALANCE',
      status: 'ISSUED',
      lineItems: [
        {
          description: `Repair balance — ${q.title || q.number || 'accepted quote'}`,
          quantity: 1,
          unitPrice: balanceSubtotal,
          total: balanceSubtotal,
        },
      ],
      subtotal: balanceSubtotal,
      taxAmount: balanceTax,
      total: amount,
      currency: q.currency,
      issuedAt: new Date(),
      dueAt: new Date(Date.now() + dueDays * DAY),
      events: [{ type: 'ISSUED', at: new Date() }],
    });
    created = true;
    await notify(
      q.customerId,
      'REPAIR_INVOICE',
      'Repair balance invoice',
      'Your repair is complete; the balance is due',
      'Invoice',
      invoice.id,
    );
  }
  q.repairBillingStatus = 'COMPLETE';
  await q.save();
  return { invoice, created };
}

export const issueRepairBalance = async (context) => {
  office(context.user);
  const q = await getQuote(context);
  if (q.kind === 'REPAIR' && q.status === 'ACCEPTED' && q.repairBillingStatus === 'COMPLETE') {
    const existing = await Invoice.findOne({ quoteId: q.id, kind: 'REPAIR_BALANCE' });
    if (existing) return { data: existing };
  }
  if (
    q.kind !== 'REPAIR' ||
    q.status !== 'ACCEPTED' ||
    q.repairBillingStatus !== 'DEPOSIT_INVOICED'
  )
    throw new AppError(409, 'Repair deposit invoice required');
  if (
    !context.body.repairVisitId ||
    !(await Visit.exists({
      _id: context.body.repairVisitId,
      poolId: q.poolId,
      quoteId: q.id,
      type: 'REPAIR',
      status: 'COMPLETED',
    }))
  )
    throw new AppError(409, 'Completed linked repair visit ID required before balance invoice');
  const { invoice } = await createRepairBalance(q);
  return { data: invoice, created: true };
};

// Called after a REPAIR report is approved: issues the balance automatically when a paid
// deposit exists (designer #10: deposit first, balance after completion).
export async function autoIssueRepairBalance(visit) {
  if (visit.type !== 'REPAIR' || !visit.quoteId) return null;
  const q = await Quote.findById(visit.quoteId);
  if (
    !q ||
    q.kind !== 'REPAIR' ||
    q.status !== 'ACCEPTED' ||
    q.repairBillingStatus !== 'DEPOSIT_INVOICED'
  )
    return null;
  if (!(await Invoice.exists({ quoteId: q.id, kind: 'REPAIR_DEPOSIT', status: 'PAID' }))) {
    await notifyOffice(
      'REPAIR_BALANCE_BLOCKED',
      'Repair finished, deposit unpaid',
      `${q.number || q.id}: collect the deposit before the balance invoice`,
      'Quote',
      q._id,
    );
    return null;
  }
  return (await createRepairBalance(q)).invoice;
}

export const respondQuote = async (context) => {
  const q = await getQuote(context);
  if (context.user.role !== 'CUSTOMER' || String(q.customerId) !== String(context.user.id))
    throw new AppError(403, 'Only the customer may respond');
  if (q.status !== 'SENT' && !(q.status === 'ACCEPTED' && context.body.accept === true))
    throw new AppError(409, 'Quote not open for response');
  if (q.status === 'SENT' && q.validUntil && new Date(q.validUntil) < new Date()) {
    q.status = 'EXPIRED';
    await q.save();
    throw new AppError(409, 'Quote expired');
  }
  const accept = context.body.accept === true;
  // `termsAccepted` is optional: customer app builds from before 21 December 2026 do not send it.
  if (accept && q.status === 'SENT' && q.termsVersion && context.body.termsAccepted === false)
    throw new AppError(422, 'Accept the terms and conditions first');
  if (q.status === 'SENT') {
    q.status = accept ? 'ACCEPTED' : 'DECLINED';
    q.acceptedBy = accept ? context.user.id : undefined;
    q.acceptedAt = accept ? new Date() : undefined;
    q.declinedAt = accept ? undefined : new Date();
    q.declineReason = accept ? undefined : context.body.reason;
    q.declineNote = accept ? undefined : context.body.note;
    if (accept) {
      q.acceptanceIp = context.ip;
      q.acceptanceUserAgent = String(context.headers['user-agent'] || '').slice(0, 500);
      q.acceptedSnapshot = {
        revision: q.revision,
        kind: q.kind,
        items: q.items.map((i) => i.toObject?.() || i),
        subtotal: q.subtotal,
        taxAmount: q.taxAmount,
        total: q.total,
        currency: q.currency,
        paymentPlan: q.paymentPlan,
        instalments: (q.instalments || []).map((i) => i.toObject?.() || i),
        validUntil: q.validUntil,
        acceptedAt: q.acceptedAt,
        ...(q.termsVersion && context.body.termsAccepted
          ? { terms: { version: q.termsVersion, acceptedAt: q.acceptedAt } }
          : {}),
      };
    }
    const changed = await Quote.updateOne(
      { _id: q.id, status: 'SENT' },
      {
        $set: {
          status: q.status,
          acceptedBy: q.acceptedBy,
          acceptedAt: q.acceptedAt,
          declinedAt: q.declinedAt,
          declineReason: q.declineReason,
          declineNote: q.declineNote,
          acceptanceIp: q.acceptanceIp,
          acceptanceUserAgent: q.acceptanceUserAgent,
          acceptedSnapshot: q.acceptedSnapshot,
        },
      },
    );
    if (!changed.modifiedCount) throw new AppError(409, 'Quote response already recorded');
    await notifyOffice(
      accept ? 'QUOTE_ACCEPTED' : 'QUOTE_DECLINED',
      accept ? 'Quote accepted' : 'Quote turned down',
      `${q.number || 'Quote'}${accept ? '' : ` — ${q.declineReason || 'no reason'}`}`,
      'Quote',
      q._id,
    );
  }
  if (accept && q.kind === 'INSTALLATION') {
    const plan = q.planId ? await Plan.findById(q.planId) : null;
    const existing = await Contract.findOne({ quoteId: q.id });
    const c =
      existing ||
      (await Contract.findOneAndUpdate(
        { quoteId: q.id },
        {
          $setOnInsert: {
            number: await nextNumber('CT'),
            quoteId: q.id,
            customerId: q.customerId,
            poolId: q.poolId,
            planId: q.planId,
            kind: 'INSTALLATION',
            status: 'AWAITING_SIGNATURE',
            lockedPrice: q.total,
            currency: q.currency,
            visitsIncluded: plan?.visitsPerYear,
            termsSnapshot: {
              quoteRevision: q.revision,
              lineItems: q.items,
              taxRate: q.taxRate,
              subtotal: q.subtotal,
              taxAmount: q.taxAmount,
              year1MaintenanceIncluded: true,
              plan: plan
                ? {
                    name: plan.name,
                    inclusions: plan.inclusions,
                    visitsPerYear: plan.visitsPerYear,
                  }
                : null,
            },
            billingCycle: 'ONE_TIME',
            paymentPlan: q.paymentPlan || 'SINGLE',
            instalments:
              q.paymentPlan === 'INSTALMENTS'
                ? (q.instalments || []).map((i) => {
                    const o = i.toObject?.() || i;
                    return { number: o.number, percent: o.percent, amount: o.amount, net: o.net };
                  })
                : [],
          },
        },
        { upsert: true, new: true },
      ));
    q.contractId = c.id;
    await q.save();
  }
  if (
    accept &&
    q.kind === 'REPAIR' &&
    !['AWAITING_SIGNATURE', 'INVOICED', 'DEPOSIT_INVOICED', 'COMPLETE'].includes(
      q.repairBillingStatus,
    )
  ) {
    const policy = await getPolicy('repairBillingPolicy');
    // Client #5: signature is mandatory for every repair (threshold 0).
    const sigLimit = Number(policy.signatureThresholdEUR);
    q.signatureRequired = Number.isFinite(sigLimit) && sigLimit >= 0 && q.total >= sigLimit;
    q.repairBillingStatus = q.signatureRequired ? 'AWAITING_SIGNATURE' : 'PENDING_CLIENT_POLICY';
    await q.save();
    if (!q.signatureRequired) await issueRepairInvoice(q, context.user);
  }
  // Extra work and price adjustments (e.g. after a verified pool correction) are billed in
  // full when the customer accepts.
  if (accept && ['EXTRA', 'OTHER'].includes(q.kind)) await issueQuoteInvoice(q, context.user);
  await audit(context.user, accept ? 'QUOTE_ACCEPT' : 'QUOTE_DECLINE', 'Quote', q.id);
  return {
    data: {
      quote: customerQuote(q),
      contractId: q.contractId,
      nextStep:
        q.kind === 'INSTALLATION' && accept
          ? 'SIGN_CONTRACT'
          : q.signatureRequired && q.repairBillingStatus === 'AWAITING_SIGNATURE'
            ? 'SIGN_REPAIR'
            : accept
              ? 'PAY_INVOICE'
              : null,
    },
  };
};

async function issueQuoteInvoice(q, actor) {
  const existing = await Invoice.findOne({ quoteId: q._id });
  if (existing) return existing;
  if (!q.items?.length || !q.total) return null;
  const { dueDays } = await getPolicy('invoiceDefaults');
  const contract = await Contract.findOne({ poolId: q.poolId, status: 'ACTIVE' }).sort('-startsAt');
  const invoice = await Invoice.create({
    number: await nextNumber('INV'),
    customerId: q.customerId,
    poolId: q.poolId,
    quoteId: q._id,
    contractId: contract?._id,
    kind: 'EXTRA',
    status: 'ISSUED',
    lineItems: q.items.map((i) => ({
      description: i.description,
      details: i.details,
      quantity: i.quantity,
      unitPrice: i.unitPrice,
      discountPercent: i.discountPercent,
      discount: i.discount,
      catalogItemId: i.catalogItemId,
      total: i.total,
    })),
    subtotal: q.subtotal,
    taxAmount: q.taxAmount,
    total: q.total,
    currency: q.currency,
    issuedAt: new Date(),
    dueAt: new Date(Date.now() + dueDays * DAY),
    events: [{ type: 'ISSUED', at: new Date(), by: actor?._id }],
  });
  q.invoiceId = invoice._id;
  await q.save();
  await notify(
    q.customerId,
    'INVOICE',
    'New invoice',
    `${invoice.number}: ${eur(invoice.total, invoice.currency)}`,
    'Invoice',
    invoice._id,
  );
  return invoice;
}

// Client #1: the maintenance term runs from the contract start date. Back Office can set or
// move the start/end before the installation is completed.
export const updateContract = async (context) => {
  office(context.user);
  const c = await getContract(context);
  if (['EXPIRED', 'CANCELLED'].includes(c.status)) throw new AppError(409, 'Contract is closed');
  const b = context.body;
  if ((b.startsAt || b.endsAt) && c.installationCompletedAt)
    throw new AppError(409, 'The term cannot change after installation; create a renewal instead');
  const before = c.toObject();
  if (b.startsAt) c.startsAt = new Date(b.startsAt);
  if (b.endsAt) c.endsAt = new Date(b.endsAt);
  else if (b.startsAt) {
    const end = new Date(c.startsAt);
    end.setUTCFullYear(end.getUTCFullYear() + 1);
    c.endsAt = end;
  }
  if (c.startsAt && c.endsAt && c.endsAt <= c.startsAt)
    throw new AppError(422, 'Contract end must follow start');
  for (const k of ['notes', 'signerTitle', 'expectedSignerName', 'visitsIncluded'])
    if (b[k] !== undefined) c[k] = b[k];
  await c.save();
  let visits = null;
  if (c.status === 'ACTIVE' && (b.startsAt || b.endsAt)) {
    await Pool.updateOne(
      { _id: c.poolId },
      { $set: { maintenanceStartAt: c.startsAt, maintenanceEndAt: c.endsAt } },
    );
    // The visits booked at payment follow the new term.
    const moved = await realignScheduleToTerm(c);
    if (moved) visits = { cancelled: moved.cancelled, created: moved.created };
  }
  await audit(context.user, 'CONTRACT_UPDATE', 'Contract', c.id, before, c.toObject());
  return { data: c, meta: visits ? { visits } : undefined };
};

// Sent quote page "Send a reminder".
export const remindQuote = async (context) => {
  office(context.user);
  const q = await getQuote(context);
  if (q.status !== 'SENT') throw new AppError(409, 'Only sent quotes can be reminded');
  q.lastReminderAt = new Date();
  q.reminderCount += 1;
  await q.save();
  await notify(
    q.customerId,
    'QUOTE_REMINDER',
    'Your quote is waiting',
    `${q.number || ''} valid until ${day(q.validUntil)}`,
    'Quote',
    q._id,
  );
  const customer = await User.findById(q.customerId).select('email name');
  const emailed = customer
    ? await deliverMail(
        customer.email,
        `Reminder: Pure Pool quote ${q.number || ''}`.trim(),
        `Hello ${customer.name}, your quote (${eur(q.total, q.currency)}) is still waiting for your answer. It is valid until ${day(q.validUntil)}.`,
      )
    : false;
  await audit(context.user, 'QUOTE_REMIND', 'Quote', q.id);
  return { data: { quote: q, emailed } };
};

// Sent quote page "Change and resend": takes the quote back to DRAFT for new prices.
// A cancelled quote can be reopened the same way (the office cancelled it by mistake).
export const reviseQuote = async (context) => {
  office(context.user);
  const q = await getQuote(context);
  if (!['SENT', 'DECLINED', 'EXPIRED', 'CANCELLED'].includes(q.status))
    throw new AppError(409, 'Only sent, declined, expired or cancelled quotes can be changed');
  q.status = 'DRAFT';
  q.cancelledAt = undefined;
  q.cancelReason = undefined;
  q.declinedAt = undefined;
  q.declineReason = undefined;
  q.declineNote = undefined;
  await q.save();
  await notify(
    q.customerId,
    'QUOTE_UPDATING',
    'Your quote is being updated',
    'We will send the new version shortly',
    'Quote',
    q._id,
  );
  await audit(context.user, 'QUOTE_REVISE', 'Quote', q.id);
  return { data: q };
};

// Sent quote page "Cancel": withdraws the quote.
export const cancelQuote = async (context) => {
  office(context.user);
  const q = await getQuote(context);
  if (!['TO_PRICE', 'DRAFT', 'SENT'].includes(q.status))
    throw new AppError(409, 'Only open quotes can be cancelled');
  const wasSent = q.status === 'SENT';
  q.status = 'CANCELLED';
  q.cancelledAt = new Date();
  q.cancelReason = context.body.reason;
  await q.save();
  if (wasSent)
    await notify(
      q.customerId,
      'QUOTE_CANCELLED',
      'Quote withdrawn',
      context.body.reason || '',
      'Quote',
      q._id,
    );
  await audit(context.user, 'QUOTE_CANCEL', 'Quote', q.id, {}, { reason: context.body.reason });
  return { data: q };
};

// "You can reopen this quote until <valid until>".
export const reopenQuote = async (context) => {
  const q = await getQuote(context);
  if (context.user.role !== 'CUSTOMER' && !isOffice(context.user))
    throw new AppError(403, 'Forbidden');
  if (q.status !== 'DECLINED') throw new AppError(409, 'Only declined quotes can be reopened');
  if (!q.validUntil || new Date(q.validUntil) < new Date())
    throw new AppError(409, 'Quote expired');
  q.status = 'SENT';
  q.declinedAt = undefined;
  q.declineReason = undefined;
  q.declineNote = undefined;
  await q.save();
  await audit(context.user, 'QUOTE_REOPEN', 'Quote', q.id);
  return { data: quoteView(q, context.user) };
};

const contractView = (c, endingSoonDays) => {
  const o = c.toObject ? c.toObject() : c;
  const daysLeft = c.endsAt ? Math.ceil((new Date(c.endsAt) - Date.now()) / DAY) : null;
  return {
    ...o,
    daysLeft,
    displayStatus:
      c.status === 'ACTIVE' && daysLeft !== null && daysLeft <= endingSoonDays
        ? 'ENDING_SOON'
        : c.status,
  };
};

export const contracts = async (context) => {
  const f = isOffice(context.user) ? {} : { customerId: context.user._id };
  if (context.query.status) f.status = context.query.status;
  if (context.query.customerId && isOffice(context.user)) f.customerId = context.query.customerId;
  const { endingSoonDays } = await getPolicy('contractDefaults');
  const soon = new Date(Date.now() + endingSoonDays * DAY);
  if (context.query.tab === 'active') {
    f.status = 'ACTIVE';
    f.$or = [{ endsAt: null }, { endsAt: { $gt: soon } }];
  }
  if (context.query.tab === 'ending-soon')
    Object.assign(f, { status: 'ACTIVE', endsAt: { $lte: soon } });
  if (context.query.tab === 'expired') f.status = 'EXPIRED';
  const rows = await Contract.find(f)
    .sort('-createdAt')
    .limit(200)
    .populate('customerId', 'name')
    .populate('poolId', 'name')
    .populate('planId', 'name annualPrice visitsPerYear')
    .populate('instalments.invoiceId', 'number status total dueAt paidAt');
  const scope = isOffice(context.user) ? {} : { customerId: context.user._id };
  const [active, endingSoon, expired] = await Promise.all([
    Contract.countDocuments({
      ...scope,
      status: 'ACTIVE',
      $or: [{ endsAt: null }, { endsAt: { $gt: soon } }],
    }),
    Contract.countDocuments({ ...scope, status: 'ACTIVE', endsAt: { $lte: soon } }),
    Contract.countDocuments({ ...scope, status: 'EXPIRED' }),
  ]);
  return {
    data: rows.map((c) => contractView(c, endingSoonDays)),
    meta: { counts: { active, endingSoon, expired } },
  };
};

export const contractDetails = async (context) => {
  const c = await getContract(context);
  await c.populate([
    { path: 'customerId', select: 'name email phone' },
    { path: 'poolId', select: 'name' },
    { path: 'planId' },
    { path: 'invoiceId', select: 'number status total dueAt' },
    { path: 'instalments.invoiceId', select: 'number status total dueAt paidAt' },
  ]);
  const { endingSoonDays } = await getPolicy('contractDefaults');
  return { data: contractView(c, endingSoonDays) };
};

async function issueContractInvoice(c, actor) {
  let invoice = c.invoiceId
    ? await Invoice.findById(c.invoiceId)
    : await Invoice.findOne({ contractId: c.id, kind: { $in: ['INSTALLATION', 'RENEWAL'] } });
  if (invoice) return invoice;
  const q = c.quoteId ? await Quote.findById(c.quoteId) : null;
  if (!q && c.kind === 'INSTALLATION' && !c.lockedPrice)
    throw new AppError(409, 'Original quote unavailable');
  const { dueDays, taxRate } = await getPolicy('invoiceDefaults');
  const plan = c.planId ? await Plan.findById(c.planId) : null;
  // Office-created contracts store the gross yearly value; VAT is derived from the plan rate.
  const rate = plan?.taxRate ?? taxRate;
  const gross = c.lockedPrice;
  const net = q ? q.subtotal : Math.round((gross / (1 + rate / 100)) * 100) / 100;
  const tax = q ? q.taxAmount : Math.round((gross - net) * 100) / 100;
  const what =
    c.kind === 'RENEWAL'
      ? `Annual maintenance renewal${plan ? ` — ${plan.name} plan` : ''}`
      : `Installation and first-year maintenance${plan ? ` — ${plan.name} plan` : ''}`;
  // In instalments: the first payment now; the others are invoiced month by month.
  const first = c.paymentPlan === 'INSTALMENTS' ? c.instalments?.[0] : null;
  if (first) {
    const count = c.instalments.length;
    invoice = await Invoice.create({
      number: await nextNumber('INV'),
      customerId: c.customerId,
      poolId: c.poolId,
      contractId: c.id,
      quoteId: q?.id,
      kind: c.kind === 'RENEWAL' ? 'RENEWAL' : 'INSTALLATION',
      status: 'ISSUED',
      lineItems: [
        {
          description: `${what} — payment 1 of ${count} (${first.percent} %)`,
          details: `Total ${eur(gross, c.currency)} in ${count} payments`,
          quantity: 1,
          unitPrice: first.net,
          total: first.net,
        },
      ],
      subtotal: first.net,
      taxAmount: Math.round((first.amount - first.net) * 100) / 100,
      total: first.amount,
      currency: c.currency,
      issuedAt: new Date(),
      dueAt: new Date(Date.now() + dueDays * DAY),
      billingCycle: 'MONTHLY',
      installment: 'DEPOSIT',
      instalmentNumber: 1,
      instalmentCount: count,
      events: [{ type: 'ISSUED', at: new Date(), by: actor?._id }],
    });
    c.instalments[0].invoiceId = invoice.id;
    c.instalments[0].issuedAt = invoice.issuedAt;
    c.invoiceId = invoice.id;
    await c.save();
    if (q) {
      q.invoiceId = invoice.id;
      await q.save();
    }
    return invoice;
  }
  invoice = await Invoice.create({
    number: await nextNumber('INV'),
    customerId: c.customerId,
    poolId: c.poolId,
    contractId: c.id,
    quoteId: q?.id,
    kind: c.kind === 'RENEWAL' ? 'RENEWAL' : 'INSTALLATION',
    status: 'ISSUED',
    lineItems: q?.items?.length
      ? q.items.map((i) => ({
          description: i.description,
          details: i.details,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
          discountPercent: i.discountPercent,
          discount: i.discount,
          catalogItemId: i.catalogItemId,
          total: i.total,
        }))
      : [
          {
            description: what,
            quantity: 1,
            unitPrice: net,
            total: net,
          },
        ],
    subtotal: q?.subtotal ?? net,
    taxAmount: q?.taxAmount ?? tax,
    total: q?.total ?? gross,
    currency: c.currency,
    issuedAt: new Date(),
    dueAt: new Date(Date.now() + dueDays * DAY),
    billingCycle: c.kind === 'RENEWAL' ? 'ANNUAL' : 'ONE_TIME',
    events: [{ type: 'ISSUED', at: new Date(), by: actor?._id }],
  });
  c.invoiceId = invoice.id;
  await c.save();
  if (q) {
    q.invoiceId = invoice.id;
    await q.save();
  }
  return invoice;
}

export const signContract = async (context) => {
  const c = await getContract(context);
  if (!['AWAITING_SIGNATURE', 'SIGNED'].includes(c.status))
    throw new AppError(409, 'Contract not awaiting signature');
  if (context.user.role !== 'CUSTOMER' || String(c.customerId) !== String(context.user.id))
    throw new AppError(403, 'Customer signer required');
  if (!context.body.agree || !context.body.signerName?.trim())
    throw new AppError(422, 'Consent and signer name required');
  // Signature is stored as acceptance metadata; external legally compliant e-sign provider integration is client-dependent.
  if (c.status === 'AWAITING_SIGNATURE') {
    c.signerName = context.body.signerName;
    c.signerTitle = context.body.signerTitle || c.signerTitle;
    c.signedBy = context.user.id;
    c.signedAt = new Date();
    c.signatureIp = context.ip;
    c.status = 'SIGNED';
    c.signatureUrl = context.body.signatureUrl || undefined;
    await c.save();
    await audit(
      context.user,
      'CONTRACT_SIGN',
      'Contract',
      c.id,
      {},
      { signerName: c.signerName, at: c.signedAt },
    );
  }
  const invoice = await issueContractInvoice(c, context.user);
  await notify(
    c.customerId,
    'INVOICE',
    'Contract invoice available',
    'Payment is required to proceed with your service',
    'Invoice',
    invoice.id,
  );
  await notifyOffice(
    'CONTRACT_SIGNED',
    'Contract signed',
    `${c.number || 'Contract'} signed by ${c.signerName}`,
    'Contract',
    c._id,
  );
  return { data: { contract: c, invoice } };
};

// Back Office "Create New Contract" (e.g. customers moving from a paper contract).
export const createContract = async (context) => {
  office(context.user);
  const b = context.body;
  const pool = await Pool.findOne({ _id: b.poolId, customerId: b.customerId });
  if (!pool) throw new AppError(422, 'Pool must belong to the customer');
  const plan = await Plan.findById(b.planId);
  if (!plan) throw new AppError(422, 'Plan not found');
  const startsAt = b.startsAt ? new Date(b.startsAt) : new Date();
  const endsAt = b.endsAt
    ? new Date(b.endsAt)
    : new Date(new Date(startsAt).setUTCFullYear(startsAt.getUTCFullYear() + 1));
  if (endsAt <= startsAt) throw new AppError(422, 'Contract end must follow start');
  if (
    await Contract.exists({ poolId: pool._id, status: { $in: ['AWAITING_SIGNATURE', 'SIGNED'] } })
  )
    throw new AppError(409, 'This pool already has a contract waiting for signature or payment');
  const paymentPlan = b.paymentPlan || 'SINGLE';
  // The plan prices are net of VAT; the contract keeps the yearly value with VAT.
  const listPrice =
    paymentPlan === 'INSTALMENTS' && plan.instalmentPrice > 0
      ? plan.instalmentPrice
      : plan.annualPrice;
  const gross =
    b.annualValue ?? Math.round(listPrice * (1 + (plan.taxRate ?? 21) / 100) * 100) / 100;
  const c = await Contract.create({
    number: await nextNumber('CT'),
    customerId: b.customerId,
    poolId: pool._id,
    planId: plan._id,
    paymentPlan,
    instalments:
      paymentPlan === 'INSTALMENTS'
        ? await instalmentSplit(
            gross,
            Math.round((gross / (1 + (plan.taxRate ?? 21) / 100)) * 100) / 100,
          )
        : [],
    kind:
      b.kind ||
      (pool.maintenanceActive || pool.installationCompletedAt ? 'RENEWAL' : 'INSTALLATION'),
    status: 'AWAITING_SIGNATURE',
    lockedPrice: gross,
    currency: plan.currency,
    visitsIncluded: b.visitsIncluded ?? plan.visitsPerYear,
    startsAt,
    endsAt,
    expectedSignerName: b.signerName,
    signerTitle: b.signerTitle,
    notes: b.notes,
    createdBy: context.user._id,
    billingCycle: 'ANNUAL',
    termsSnapshot: {
      plan: { name: plan.name, inclusions: plan.inclusions, visitsPerYear: plan.visitsPerYear },
      manualContract: true,
    },
  });
  await notify(
    c.customerId,
    'CONTRACT',
    'Contract ready to sign',
    `${plan.name} plan contract`,
    'Contract',
    c.id,
  );
  await audit(context.user, 'CONTRACT_CREATE', 'Contract', c.id);
  return { data: c, created: true };
};

export const createRenewal = async (context) => {
  office(context.user);
  const old = await Contract.findById(context.body.previousContractId);
  if (!old || !['ACTIVE', 'EXPIRED'].includes(old.status))
    throw new AppError(409, 'Existing active/expired contract required');
  if (
    await Contract.exists({
      'termsSnapshot.previousContractId': old.id,
      status: { $nin: ['CANCELLED'] },
    })
  )
    throw new AppError(409, 'A renewal already exists for this contract');
  // Second year: the customer may pick any plan (client 23 Dec 2026), paid at once or in instalments.
  const planId = context.body.planId || old.planId;
  const plan = planId ? await Plan.findById(planId) : null;
  if (context.body.planId && !plan) throw new AppError(422, 'Plan not found');
  const paymentPlan = context.body.paymentPlan || 'SINGLE';
  const rate = plan?.taxRate ?? 21;
  const total = context.body.total;
  const c = await Contract.create({
    number: await nextNumber('CT'),
    customerId: old.customerId,
    poolId: old.poolId,
    planId,
    paymentPlan,
    instalments:
      paymentPlan === 'INSTALMENTS'
        ? await instalmentSplit(total, Math.round((total / (1 + rate / 100)) * 100) / 100)
        : [],
    kind: 'RENEWAL',
    status: 'AWAITING_SIGNATURE',
    lockedPrice: total,
    currency: old.currency,
    termsSnapshot: {
      previousContractId: old.id,
      manualRenewal: true,
      terms: context.body.terms,
    },
    visitsIncluded: context.body.visitsIncluded ?? plan?.visitsPerYear,
    billingCycle: 'ANNUAL',
    createdBy: context.user._id,
  });
  await notify(
    c.customerId,
    'CONTRACT',
    'Renewal ready to sign',
    'Your maintenance renewal is ready',
    'Contract',
    c.id,
  );
  return { data: c, created: true };
};

/** "Pago fraccionado": the payments the customer accepts with a quote in instalments. */
function instalmentRows(q) {
  if (q.paymentPlan !== 'INSTALMENTS' || !q.instalments?.length) return [];
  const [first, ...rest] = q.instalments;
  const monthly = rest.length && rest.every((i) => i.amount === rest[0].amount);
  return [
    { label: 'Pago fraccionado', value: `${q.instalments.length} pagos` },
    { label: `1.er pago (${first.percent} %)`, value: printAmount(first.amount, q.currency) },
    monthly
      ? {
          label: `${rest.length} pagos mensuales`,
          value: `${printAmount(rest[0].amount, q.currency)} c/u`,
        }
      : {
          label: `${rest.length} pagos mensuales`,
          value: rest.map((i) => printAmount(i.amount, q.currency)).join(' + '),
        },
  ];
}

/* ---------------------------- plan terms ---------------------------- */

const PLAN_TERMS_FIELDS = 'name tagline visitsPerYear visitCalendar extraClauses';

/** What a quote freezes when it is sent: its plan's terms and the visit tariffs of that day. */
async function planTermsSnapshot(planId) {
  if (!planId) return {};
  const p = await Plan.findById(planId._id || planId)
    .select(PLAN_TERMS_FIELDS)
    .lean();
  if (!p) return {};
  const visitTariffs = await getPolicy('visitTariffs');
  return {
    plan: {
      name: p.name,
      tagline: p.tagline,
      visitsPerYear: p.visitsPerYear,
      visitCalendar: (p.visitCalendar || []).map(({ period, visits }) => ({ period, visits })),
      extraClauses: (p.extraClauses || []).map(({ title, text }) => ({ title, text })),
    },
    tariffs: {
      ordinaryVisitEUR: visitTariffs.ordinaryVisitEUR,
      emergencyInHoursEUR: visitTariffs.emergencyInHoursEUR,
    },
  };
}

/**
 * The plan terms a quote shows. A draft shows the plan as it is now; a sent quote shows what was
 * frozen when it was sent. One sent before terms were frozen shows only the plan's name (no
 * calendar, plan clauses or tariffs it never carried).
 */
function quoteTerms(q, livePlan, liveTariffs = null) {
  const frozen = q.sentAt && !['TO_PRICE', 'DRAFT'].includes(q.status);
  if (!frozen) return { plan: livePlan || null, tariffs: livePlan ? liveTariffs : null };
  const s = q.termsSnapshot || {};
  if (s.plan) return { plan: s.plan, tariffs: s.tariffs || null };
  return { plan: livePlan?.name ? { name: livePlan.name } : null, tariffs: null };
}

/* ------------------------------- PDFs ------------------------------- */

export const quotePdf = async (context) => {
  const q = await getQuote(context);
  if (context.user.role === 'CUSTOMER' && ['TO_PRICE', 'DRAFT'].includes(q.status))
    throw new AppError(404, 'Quote not found');
  return buildQuotePdf(q);
};

async function buildQuotePdf(q) {
  const live = q.planId ? await Plan.findById(q.planId).select(PLAN_TERMS_FIELDS).lean() : null;
  const { plan, tariffs } = quoteTerms(q, live, live ? await getPolicy('visitTariffs') : null);
  const reference = q.number || q.id;
  const notes = [q.message, q.customerNote].filter((x) => x && x !== AUTO_QUOTE_MESSAGE);
  return {
    file: await letterheadPdf({ title: `Presupuesto ${reference}`, reference }, async (company) => [
      { type: 'title', text: `Presupuesto ${reference}` },
      {
        type: 'subtitle',
        text: `Fecha: ${day(q.sentAt || q.createdAt)} | Válido hasta: ${day(q.validUntil)}`,
      },
      await parties(company, q),
      itemsTable(q.items, q),
      totals(q, instalmentRows(q)),
      ...(notes.length
        ? [
            { type: 'heading', text: 'Condiciones / observaciones' },
            ...notes.map((text) => ({ text })),
          ]
        : []),
      // A quote sent before the terms existed must not show conditions its customer never received.
      ...(q.termsVersion || !q.sentAt
        ? serviceTermsPage(plan, { version: q.termsVersion, tariffs })
        : []),
    ]),
    filename: `${reference}.pdf`,
  };
}

/*
 * Quote links (client document, 22 December 2026): the office sends a sent quote by WhatsApp; the
 * link shows it, with its PDF, before the customer signs in. Accepting still needs the account.
 */
const SHARED_STATUSES = ['SENT', 'ACCEPTED', 'DECLINED', 'EXPIRED'];

const websiteOrigin = () =>
  env.websiteUrl ||
  env.origins.find((o) => o !== env.adminUrl && !/localhost|127\.0\.0\.1/.test(o)) ||
  env.origins[0];

export const shareQuote = async (context) => {
  office(context.user);
  const q = await Quote.findById(context.params.id).select('+shareToken');
  if (!q) throw new AppError(404, 'Quote not found');
  if (!['SENT', 'ACCEPTED'].includes(q.status))
    throw new AppError(409, 'Send the quote to the customer first');
  if (!q.shareToken) {
    q.shareToken = crypto.randomBytes(24).toString('base64url');
    await q.save();
  }
  const customer = await User.findById(q.customerId).select('name phone');
  await audit(context.user, 'QUOTE_SHARE', 'Quote', q.id);
  return {
    data: {
      url: `${websiteOrigin()}/quote/${q.shareToken}`,
      customerName: customer?.name,
      customerPhone: customer?.phone,
    },
  };
};

async function sharedQuote(token) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(String(token || ''))) throw new AppError(404, 'Quote not found');
  const q = await Quote.findOne({ shareToken: token, status: { $in: SHARED_STATUSES } });
  if (!q) throw new AppError(404, 'Quote not found');
  return q;
}

export const sharedQuoteDetails = async (context) => {
  const q = await sharedQuote(context.params.token);
  await q.populate([
    { path: 'customerId', select: 'name' },
    { path: 'poolId', select: 'name' },
    { path: 'planId', select: 'name tagline inclusions visitsPerYear extraClauses' },
  ]);
  if (q.status === 'SENT' && !q.viewedAt)
    await Quote.updateOne({ _id: q._id }, { $set: { viewedAt: new Date() } });
  const expired = q.status === 'EXPIRED' || (q.validUntil && new Date(q.validUntil) < new Date());
  return {
    data: {
      id: q.id,
      number: q.number,
      title: q.title,
      kind: q.kind,
      status: expired && q.status === 'SENT' ? 'EXPIRED' : q.status,
      customerName: q.customerId?.name,
      poolName: q.poolId?.name,
      plan: q.planId
        ? {
            name: q.planId.name,
            tagline: q.planId.tagline,
            inclusions: q.planId.inclusions,
            visitsPerYear: q.planId.visitsPerYear,
          }
        : null,
      items: q.items.map((i) => ({
        description: i.description,
        details: i.details,
        quantity: i.quantity,
        unitPrice: i.unitPrice,
        discountPercent: i.discountPercent,
        discount: i.discount,
        total: i.total,
      })),
      subtotal: q.subtotal,
      taxRate: q.taxRate,
      taxAmount: q.taxAmount,
      total: q.total,
      currency: q.currency,
      paymentPlan: q.paymentPlan || 'SINGLE',
      instalments: (q.instalments || []).map((i) => ({
        number: i.number,
        percent: i.percent,
        amount: i.amount,
        net: i.net,
      })),
      message: q.message === AUTO_QUOTE_MESSAGE ? undefined : q.message,
      sentAt: q.sentAt,
      validUntil: q.validUntil,
      terms: q.termsVersion
        ? {
            version: q.termsVersion,
            clauses: termsFor(q.termsVersion, quoteTerms(q, q.planId).plan),
          }
        : null,
    },
  };
};

export const sharedQuotePdf = async (context) =>
  buildQuotePdf(await sharedQuote(context.params.token));

const CONTRACT_STATUS = {
  DRAFT: 'Borrador',
  AWAITING_SIGNATURE: 'Pendiente de firma',
  SIGNED: 'Firmado, pendiente de pago',
  ACTIVE: 'Activo',
  EXPIRED: 'Vencido',
  CANCELLED: 'Cancelado',
};

export const contractPdf = async (context) => {
  const c = await getContract(context);
  await c.populate('planId');
  const plan = c.planId;
  const reference = c.number || c.id;
  return {
    file: await letterheadPdf({ title: `Contrato ${reference}`, reference }, async (company) => [
      { type: 'title', text: `Contrato ${reference}` },
      {
        type: 'subtitle',
        text: `Inicio: ${day(c.startsAt)} | Fin: ${day(c.endsAt)} | Estado: ${CONTRACT_STATUS[c.status]}`,
      },
      await parties(company, { ...c.toObject(), fallbackName: c.signerName }),
      {
        type: 'table',
        columns: [
          { label: 'Plan', width: 255 },
          { label: 'Visitas al año', width: 110, align: 'right' },
          { label: 'Importe (IVA incluido)', width: 150, align: 'right' },
        ],
        rows: [
          [
            plan?.name || '—',
            String(c.visitsIncluded ?? plan?.visitsPerYear ?? '—'),
            printAmount(c.lockedPrice, c.currency),
          ],
        ],
      },
      ...(plan?.inclusions?.length
        ? [
            { type: 'heading', text: 'Servicios incluidos' },
            ...plan.inclusions.map((x) => ({ text: `• ${x}` })),
          ]
        : []),
      ...(c.kind === 'INSTALLATION'
        ? [
            { type: 'spacer', height: 6 },
            {
              // Client, 21 Dec 2026: the 12 months run from the contract date (activation.service.js).
              text: 'La instalación está incluida. El periodo de mantenimiento de 12 meses comienza en la fecha de inicio del contrato.',
            },
          ]
        : []),
      { type: 'heading', text: 'Firma' },
      {
        text: c.signedAt
          ? `Firmado por ${c.signerName}${c.signerTitle ? ` (${c.signerTitle})` : ''} el ${day(c.signedAt)}`
          : 'Pendiente de firma',
      },
    ]),
    filename: `${reference}.pdf`,
  };
};
