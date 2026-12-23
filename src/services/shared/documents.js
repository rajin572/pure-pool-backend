import { Pool, User } from '../../models/index.js';
import { env } from '../../config/env.js';
import { buildPdf, printAmount } from '../../utils/pdf.js';
import { getPolicy } from './policy.js';

/** Internal text on quotes created by a sign-up approval; never printed for the customer. */
export const AUTO_QUOTE_MESSAGE = 'Created automatically when the sign-up was approved.';

const id = (ref) => ref?._id ?? ref;

/** Issuer and customer block. `fallbackName` covers a customer whose account was deleted. */
export const parties = async (company, { customerId, poolId, fallbackName }) => {
  const [customer, pool] = await Promise.all([
    User.findById(id(customerId)).select('name email phone'),
    Pool.findById(id(poolId)).select('name propertyId').populate('propertyId'),
  ]);
  const property = pool?.propertyId;
  const address = [property?.address];
  for (const part of [property?.postalCode, property?.city])
    if (part && !address.join(' ').toLowerCase().includes(part.toLowerCase())) address.push(part);
  return {
    type: 'parties',
    left: {
      title: 'Emisor',
      lines: [company.name, company.taxId, company.address, company.email, company.phone],
    },
    right: {
      title: 'Cliente',
      lines: [
        customer?.name || fallbackName || '—',
        address.filter(Boolean).join(', '),
        pool && `Piscina: ${pool.name}`,
        customer?.email,
        customer?.phone,
      ],
    },
  };
};

/** Quote and invoice lines. Prices are stored net of VAT; `discount` is the line discount amount. */
export const itemsTable = (items, { currency, taxRate }) => ({
  type: 'table',
  columns: [
    { label: 'Concepto', width: 200 },
    { label: 'Cant.', width: 45, align: 'right' },
    { label: 'Precio sin IVA', width: 85, align: 'right' },
    { label: 'Descuento', width: 65, align: 'right' },
    { label: 'IVA', width: 45, align: 'right' },
    { label: 'Base', width: 75, align: 'right' },
  ],
  rows: items.map((i) => [
    [i.description, i.details].filter(Boolean).join('\n'),
    String(i.quantity ?? 1).replace('.', ','),
    printAmount(i.unitPrice, currency),
    i.discount ? printAmount(i.discount, currency) : '—',
    `${String(taxRate).replace('.', ',')} %`,
    printAmount(i.total, currency),
  ]),
});

export const totals = (doc, extra = []) => ({
  type: 'totals',
  rows: [
    { label: 'Base imponible', value: printAmount(doc.subtotal, doc.currency) },
    { label: 'IVA', value: printAmount(doc.taxAmount, doc.currency) },
    { label: 'Total', value: printAmount(doc.total, doc.currency), bold: true },
    ...extra,
  ],
});

/** Company-local date and time: 28/11/26, 10:50 */
export const localTime = (value, options = { dateStyle: 'short', timeStyle: 'short' }) =>
  value
    ? new Intl.DateTimeFormat('es-ES', { ...options, timeZone: env.timezone }).format(
        new Date(value),
      )
    : '—';

/** Renders on the company letterhead. `compose(company)` returns the blocks. */
export const letterheadPdf = async ({ title, reference }, compose) => {
  const company = await getPolicy('companyProfile');
  return buildPdf(await compose(company), { title, reference, website: company.website });
};
