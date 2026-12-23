import { isOffice } from '../config/roles.js';
import {
  Invoice,
  Pool,
  User,
  Payment,
  PendingCharge,
  ExtraVisitEntitlement,
  Visit,
  Contract,
  Counter,
  ServiceRequest,
  CatalogItem,
} from '../models/index.js';
import { getInvoice, office, poolAllowed } from './shared/access.js';
import { sumLines } from '../utils/money.js';
import { audit, notify, notifyOffice } from './shared/activity.js';
import { AppError } from '../errors/app-error.js';
import { settleInvoice } from './settlement.service.js';
import { stripe } from './providers/stripe.js';
import { env } from '../config/env.js';
import { getPolicy } from './shared/policy.js';
import { nextNumber } from './shared/sequence.js';
import { deliverMail } from './providers/mail.js';
import { queryPage } from '../utils/pagination.js';
import { printAmount, eur, day } from '../utils/pdf.js';
import { itemsTable, letterheadPdf, localTime, parties, totals } from './shared/documents.js';

const DAY = 86400000;
const WHAT_FOR = {
  INSTALLATION: 'YEARLY_PLAN',
  RENEWAL: 'YEARLY_PLAN',
  INSTALMENT: 'YEARLY_PLAN',
  REPAIR: 'REPAIR',
  REPAIR_DEPOSIT: 'REPAIR',
  REPAIR_BALANCE: 'REPAIR',
  EXTRA: 'EXTRA_WORK',
  MANUAL: 'EXTRA_WORK',
};

const invoiceView = (x) => {
  const o = x.toObject ? x.toObject() : x;
  const overdue = o.status === 'ISSUED' && o.dueAt && new Date(o.dueAt) < new Date();
  return {
    ...o,
    whatFor: WHAT_FOR[o.kind] || 'EXTRA_WORK',
    displayStatus: overdue ? 'OVERDUE' : o.status === 'ISSUED' ? 'WAITING' : o.status,
    daysLate: overdue ? Math.floor((Date.now() - new Date(o.dueAt)) / DAY) : 0,
    balanceDue: o.status === 'ISSUED' ? Math.round((o.total - (o.paidAmount || 0)) * 100) / 100 : 0,
  };
};

export const invoices = async (context) => {
  const f = isOffice(context.user)
    ? {}
    : { customerId: context.user._id, status: { $ne: 'DRAFT' } };
  const q = context.query;
  if (q.customerId && isOffice(context.user)) f.customerId = q.customerId;
  if (q.status) f.status = q.status;
  if (q.tab === 'paid') f.status = 'PAID';
  if (q.tab === 'waiting' || q.tab === 'outstanding') {
    f.status = 'ISSUED';
    if (q.tab === 'waiting') f.dueAt = { $gte: new Date() };
  }
  if (q.tab === 'overdue') Object.assign(f, { status: 'ISSUED', dueAt: { $lt: new Date() } });
  if (q.kind) f.kind = { $in: q.kind.split(',') };
  const sort =
    q.sort === 'oldest'
      ? { issuedAt: 1 }
      : q.sort === 'amount-desc'
        ? { total: -1 }
        : q.sort === 'amount-asc'
          ? { total: 1 }
          : { issuedAt: -1, createdAt: -1 };
  const { page, limit } = queryPage(context);
  const scope = isOffice(context.user)
    ? q.customerId
      ? { customerId: q.customerId }
      : {}
    : { customerId: context.user._id, status: { $ne: 'DRAFT' } };
  const [docs, total, paid, open, overdue] = await Promise.all([
    Invoice.find(f)
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('customerId', 'name')
      .populate('poolId', 'name'),
    Invoice.countDocuments(f),
    Invoice.countDocuments({ ...scope, status: 'PAID' }),
    Invoice.countDocuments({ ...scope, status: 'ISSUED', dueAt: { $gte: new Date() } }),
    Invoice.countDocuments({ ...scope, status: 'ISSUED', dueAt: { $lt: new Date() } }),
  ]);
  return {
    data: docs.map(invoiceView),
    meta: {
      page,
      limit,
      total,
      counts: {
        all: paid + open + overdue,
        paid,
        waiting: open,
        overdue,
        outstanding: open + overdue,
      },
    },
  };
};

// Invoices page KPI cards.
export const invoiceSummary = async (context) => {
  office(context.user);
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const [owed, owed30, collected, rate] = await Promise.all([
    Invoice.aggregate([
      { $match: { status: 'ISSUED' } },
      { $group: { _id: null, t: { $sum: '$total' } } },
    ]),
    Invoice.aggregate([
      { $match: { status: 'ISSUED', dueAt: { $lt: new Date(now - 30 * DAY) } } },
      { $group: { _id: null, t: { $sum: '$total' } } },
    ]),
    Invoice.aggregate([
      { $match: { status: 'PAID', paidAt: { $gte: monthStart } } },
      { $group: { _id: null, t: { $sum: '$total' } } },
    ]),
    Invoice.aggregate([
      { $match: { status: { $in: ['PAID', 'ISSUED'] }, dueAt: { $lt: now } } },
      {
        $group: {
          _id: null,
          due: { $sum: 1 },
          onTime: {
            $sum: {
              $cond: [
                { $and: [{ $eq: ['$status', 'PAID'] }, { $lte: ['$paidAt', '$dueAt'] }] },
                1,
                0,
              ],
            },
          },
        },
      },
    ]),
  ]);
  return {
    data: {
      totalOwed: owed[0]?.t || 0,
      owedOver30Days: owed30[0]?.t || 0,
      collectedThisMonth: collected[0]?.t || 0,
      paymentRatePercent: rate[0]?.due ? Math.round((rate[0].onTime / rate[0].due) * 100) : null,
      currency: 'EUR',
    },
  };
};

export const invoiceDetails = async (context) => {
  const inv = await getInvoice(context);
  if (context.user.role === 'CUSTOMER') {
    if (inv.status === 'DRAFT') throw new AppError(404, 'Invoice not found');
    if (!inv.viewedAt) {
      inv.viewedAt = new Date();
      inv.events.push({ type: 'VIEWED', at: inv.viewedAt, by: context.user._id });
      await inv.save();
    }
  }
  await inv.populate([
    { path: 'customerId', select: 'name email phone' },
    { path: 'poolId', select: 'name' },
    { path: 'events.by', select: 'name role' },
  ]);
  const payments = await Payment.find({ invoiceId: inv._id, status: 'SUCCEEDED' }).select(
    'provider amount currency receivedAt',
  );
  return { data: { ...invoiceView(inv), payments } };
};

export const createInvoice = async (context) => {
  office(context.user);
  const b = context.body;
  const { dueDays, taxRate } = await getPolicy('invoiceDefaults');
  const t = sumLines(b.items, Number(b.taxRate ?? taxRate));
  if (b.poolId && !(await Pool.exists({ _id: b.poolId, customerId: b.customerId })))
    throw new AppError(422, 'Pool must belong to invoice customer');
  const customer = await User.findById(b.customerId);
  if (!customer || customer.role !== 'CUSTOMER') throw new AppError(422, 'Invalid customer');
  const sentAt = b.issuedAt ? new Date(b.issuedAt) : new Date();
  const status = b.status || 'ISSUED';
  const inv = await Invoice.create({
    number: b.number || (await nextNumber('INV')),
    customerId: customer.id,
    poolId: b.poolId,
    kind: b.kind || 'MANUAL',
    status,
    lineItems: t.lineItems.map((line, i) => ({ ...line, details: b.items[i].details })),
    subtotal: t.subtotal,
    taxAmount: t.taxAmount,
    total: t.total,
    dueAt: b.dueAt || new Date(sentAt.getTime() + dueDays * DAY),
    issuedAt: status === 'DRAFT' ? undefined : sentAt,
    billingCycle: b.billingCycle || 'ONE_TIME',
    notes: b.notes,
    events: status === 'DRAFT' ? [] : [{ type: 'ISSUED', at: sentAt, by: context.user._id }],
  });
  await audit(context.user, 'INVOICE_CREATE', 'Invoice', inv.id);
  if (status === 'ISSUED') await announceInvoice(inv, customer);
  return { data: invoiceView(inv), created: true };
};

// Preview of the next number for the "New invoice" form (the real one is reserved on save).
export const nextInvoiceNumber = async () => {
  const year = new Date().getUTCFullYear();
  const counter = await Counter.findById(`INV-${year}`);
  return { data: { number: `INV-${year}-${String((counter?.seq || 0) + 1).padStart(4, '0')}` } };
};

async function announceInvoice(inv, customer) {
  await notify(
    inv.customerId,
    'INVOICE',
    'New invoice',
    `${inv.number}: ${eur(inv.total, inv.currency)}`,
    'Invoice',
    inv.id,
  );
  const c = customer || (await User.findById(inv.customerId).select('email name'));
  if (c)
    await deliverMail(
      c.email,
      `Pure Pool invoice ${inv.number}`,
      `Hello ${c.name}, invoice ${inv.number} for ${eur(inv.total, inv.currency)} is available in your account. Due ${day(inv.dueAt)}.`,
    );
}

export const issueInvoice = async (context) => {
  office(context.user);
  const inv = await getInvoice(context);
  if (inv.status !== 'DRAFT') throw new AppError(409, 'Only draft invoices can be sent');
  inv.status = 'ISSUED';
  inv.issuedAt = new Date();
  const { dueDays } = await getPolicy('invoiceDefaults');
  if (!inv.dueAt || inv.dueAt < inv.issuedAt) inv.dueAt = new Date(Date.now() + dueDays * DAY);
  inv.events.push({ type: 'ISSUED', at: inv.issuedAt, by: context.user._id });
  await inv.save();
  await announceInvoice(inv);
  return { data: invoiceView(inv) };
};

export const voidInvoice = async (context) => {
  office(context.user);
  const inv = await getInvoice(context);
  if (!['DRAFT', 'ISSUED'].includes(inv.status))
    throw new AppError(409, 'Only unpaid invoices can be voided');
  if (await Payment.exists({ invoiceId: inv._id, status: 'SUCCEEDED' }))
    throw new AppError(409, 'Invoice has a recorded payment');
  inv.status = 'VOID';
  inv.events.push({
    type: 'VOIDED',
    at: new Date(),
    by: context.user._id,
    note: context.body.reason,
  });
  await inv.save();
  await audit(context.user, 'INVOICE_VOID', 'Invoice', inv.id, {}, { reason: context.body.reason });
  return { data: invoiceView(inv) };
};

export const sendReminder = async (context) => {
  office(context.user);
  const inv = await getInvoice(context);
  if (inv.status !== 'ISSUED') throw new AppError(409, 'Only unpaid invoices need reminders');
  inv.lastReminderAt = new Date();
  inv.reminderCount += 1;
  inv.events.push({ type: 'REMINDER_SENT', at: inv.lastReminderAt, by: context.user._id });
  await inv.save();
  await notify(
    inv.customerId,
    'INVOICE_REMINDER',
    'Payment reminder',
    `${inv.number} is due`,
    'Invoice',
    inv.id,
  );
  const c = await User.findById(inv.customerId).select('email name');
  const emailed = c
    ? await deliverMail(
        c.email,
        `Reminder: Pure Pool invoice ${inv.number}`,
        `Hello ${c.name}, invoice ${inv.number} (${eur(inv.total, inv.currency)}) was due on ${day(inv.dueAt)}. You can pay it online in your account.`,
      )
    : false;
  return { data: { invoice: invoiceView(inv), emailed } };
};

export const recordManualPayment = async (context) => {
  office(context.user);
  const inv = await getInvoice(context);
  const paid = await settleInvoice(inv.id, { actorId: context.user.id });
  await Invoice.updateOne(
    { _id: inv._id, 'events.type': { $ne: 'PAID' } },
    {
      $push: {
        events: { type: 'PAID', at: new Date(), by: context.user._id, note: 'Manual payment' },
      },
    },
  );
  await audit(context.user, 'MANUAL_PAYMENT', 'Invoice', inv.id);
  return { data: paid };
};

export const checkout = async (context) => {
  const inv = await Invoice.findById(context.params.id);
  if (!inv) throw new AppError(404, 'Invoice not found');
  if (!isOffice(context.user) && String(inv.customerId) !== String(context.user.id))
    throw new AppError(403, 'Forbidden');
  if (inv.status !== 'ISSUED') throw new AppError(409, 'Invoice not payable');
  const amount = Math.round(inv.total * 100);
  if (amount < 50) throw new AppError(422, 'Invoice amount too small');
  const p = await stripe().paymentIntents.create(
    {
      amount,
      currency: inv.currency.toLowerCase(),
      metadata: { invoiceId: inv.id, customerId: String(inv.customerId) },
      automatic_payment_methods: { enabled: true },
    },
    { idempotencyKey: `invoice-${inv.id}-amount-${amount}` },
  );
  const existing = await Payment.findOne({ providerIntentId: p.id });
  if (!existing)
    await Payment.create({
      invoiceId: inv.id,
      customerId: inv.customerId,
      provider: 'STRIPE',
      providerIntentId: p.id,
      amount: inv.total,
      currency: inv.currency,
      status: 'PENDING',
    });
  return { data: { clientSecret: p.client_secret, paymentIntentId: p.id } };
};

export const stripeWebhook = async (context) => {
  if (!env.webhookSecret) throw new AppError(503, 'Stripe webhook secret missing');
  const sig = context.headers['stripe-signature'];
  if (!sig) throw new AppError(400, 'Stripe signature missing');
  let event;
  try {
    event = stripe().webhooks.constructEvent(context.body, sig, env.webhookSecret);
  } catch {
    throw new AppError(400, 'Invalid webhook signature');
  }
  if (event.type === 'payment_intent.succeeded') await confirmStripe(event.data.object);
  if (event.type === 'payment_intent.payment_failed') await failStripe(event.data.object);
  return { data: { received: true } };
};

async function confirmStripe(intent) {
  const invoiceId = intent.metadata?.invoiceId;
  if (!invoiceId) return;
  const inv = await settleInvoice(invoiceId, { intent });
  await Invoice.updateOne(
    { _id: inv._id, 'events.type': { $ne: 'PAID' } },
    { $push: { events: { type: 'PAID', at: new Date(), note: 'Card payment' } } },
  );
  await notify(
    inv.customerId,
    'PAYMENT',
    'Payment confirmed',
    'Your invoice is paid',
    'Invoice',
    inv.id,
  );
}

async function failStripe(intent) {
  if (!intent?.id) return;
  await Payment.updateOne(
    { providerIntentId: intent.id, status: 'PENDING' },
    { $set: { status: 'FAILED' } },
  );
  const invoiceId = intent.metadata?.invoiceId;
  if (invoiceId) {
    const inv = await Invoice.findById(invoiceId);
    if (inv)
      await notify(
        inv.customerId,
        'PAYMENT_FAILED',
        'Payment failed',
        `Payment for ${inv.number} did not go through`,
        'Invoice',
        inv.id,
      );
  }
}

const PAYMENT_METHOD = { STRIPE: 'Tarjeta', MANUAL: 'Registrado por la oficina' };

export const invoicePdf = async (context) => {
  const inv = await getInvoice(context);
  if (context.user.role === 'CUSTOMER' && inv.status === 'DRAFT')
    throw new AppError(404, 'Invoice not found');
  const payments = await Payment.find({ invoiceId: inv._id, status: 'SUCCEEDED' }).sort(
    'receivedAt',
  );
  // Invoices store the VAT amount, not the rate.
  const taxRate = inv.subtotal ? Math.round((inv.taxAmount / inv.subtotal) * 1000) / 10 : 0;
  const due = inv.status === 'PAID' ? 0 : inv.total - (inv.paidAmount || 0);
  return {
    file: await letterheadPdf(
      { title: `Factura ${inv.number}`, reference: inv.number },
      async (company) => [
        { type: 'title', text: `Factura ${inv.number}` },
        {
          type: 'subtitle',
          text: `Fecha: ${day(inv.issuedAt)} | Vencimiento: ${day(inv.dueAt)}${{ DRAFT: ' | Borrador', VOID: ' | ANULADA' }[inv.status] || ''}`,
        },
        await parties(company, inv),
        itemsTable(inv.lineItems, { currency: inv.currency, taxRate }),
        totals(
          inv,
          inv.status === 'VOID'
            ? []
            : [{ label: 'Pendiente', value: printAmount(due, inv.currency) }],
        ),
        ...(payments.length
          ? [
              { type: 'heading', text: 'Cobros registrados' },
              {
                type: 'table',
                columns: [
                  { label: 'Fecha', width: 225 },
                  { label: 'Método', width: 190 },
                  { label: 'Importe', width: 100, align: 'right' },
                ],
                rows: payments.map((p) => [
                  localTime(p.receivedAt),
                  PAYMENT_METHOD[p.provider],
                  printAmount(p.amount, inv.currency),
                ]),
              },
            ]
          : []),
        ...(inv.notes && isOffice(context.user)
          ? [{ type: 'heading', text: 'Notas' }, { text: inv.notes }]
          : []),
      ],
    ),
    filename: `${inv.number}.pdf`,
  };
};

/* --------------------------- Pending charges --------------------------- */

export const pendingCharges = async (context) => {
  office(context.user);
  const filter = {};
  if (context.query.status) filter.status = context.query.status;
  if (context.query.kind) filter.kind = context.query.kind;
  if (context.query.requestId) filter.requestId = String(context.query.requestId);
  if (context.query.visitId) filter.visitId = String(context.query.visitId);
  return {
    data: await PendingCharge.find(filter)
      .sort('-createdAt')
      .limit(100)
      .populate({
        path: 'poolId',
        select: 'name customerId',
        populate: { path: 'customerId', select: 'name' },
      })
      .populate('visitId', 'scheduledAt type technicianId')
      .populate('requestId', 'number kind description status'),
  };
};

/*
 * Client 23 Dec 2026: "when the customer asks for an extra service it never shows up to bill".
 * The office adds a charge by hand, linked to the customer's service request and/or the visit
 * that did the work (pool and contract follow from them). It waits in "Needs review" like the
 * automatic ones, or is invoiced at once with `invoiceNow`.
 */
export const createPendingCharge = async (context) => {
  office(context.user);
  const b = context.body;
  const request = b.requestId ? await ServiceRequest.findById(b.requestId) : null;
  if (b.requestId && !request) throw new AppError(404, 'Service request not found');
  if (request?.status === 'CANCELLED')
    throw new AppError(409, 'This request was cancelled: there is nothing to charge');
  const visitId = b.visitId || request?.visitId;
  const visit = visitId ? await Visit.findById(visitId) : null;
  if (b.visitId && !visit) throw new AppError(404, 'Visit not found');
  const poolIds = [b.poolId, request?.poolId, visit?.poolId].filter(Boolean).map(String);
  if (!poolIds.length) throw new AppError(422, 'Choose the customer pool, request or visit');
  if (new Set(poolIds).size > 1)
    throw new AppError(422, 'The request, visit and pool belong to different pools');
  const pool = await Pool.findById(poolIds[0]);
  if (!pool) throw new AppError(404, 'Pool not found');
  if (b.catalogItemId && !(await CatalogItem.exists({ _id: b.catalogItemId })))
    throw new AppError(422, 'Price list item not found');
  const contract = await Contract.findOne({ poolId: pool._id, status: 'ACTIVE' })
    .sort('-startsAt')
    .select('_id');
  const quantity = b.quantity ?? 1;
  const amount = Math.round(quantity * b.unitPrice * 100) / 100;
  const charge = await PendingCharge.create({
    poolId: pool._id,
    requestId: request?._id,
    visitId: visit?._id,
    contractId: visit?.contractId || contract?._id,
    kind: 'SERVICE',
    status: 'PENDING_REVIEW',
    description: b.description.trim(),
    reason: b.description.trim(),
    quantity,
    unitPrice: b.unitPrice,
    amount,
    catalogItemId: b.catalogItemId,
    notes: b.notes?.trim() || undefined,
    createdBy: context.user._id,
  });
  await audit(context.user, 'PENDING_CHARGE_CREATE', 'PendingCharge', charge.id, {}, { amount });
  if (!b.invoiceNow) return { data: charge, created: true };
  charge.status = 'APPROVED_FOR_QUOTE';
  charge.reviewedBy = context.user._id;
  charge.reviewedAt = new Date();
  await charge.save();
  let invoice;
  try {
    invoice = await chargeInvoice(charge, context.user, {
      ...(b.taxRate !== undefined ? { taxRate: b.taxRate } : {}),
    });
  } catch (error) {
    // No invoice: the charge goes back to "Needs review" (never left half-approved, so a retry
    // cannot bill the customer twice) and the office is told why.
    await PendingCharge.updateOne(
      { _id: charge._id, invoiceId: { $exists: false } },
      { $set: { status: 'PENDING_REVIEW' }, $unset: { reviewedBy: 1, reviewedAt: 1 } },
    );
    throw error;
  }
  return {
    data: { ...charge.toObject(), status: 'INVOICED', invoice: invoiceView(invoice) },
    created: true,
  };
};

/*
 * Client #3: the customer pays for chemicals above the allowance (and, per #2, for extra
 * visits after the free one). Back Office verifies each charge: approving it issues the
 * invoice in the same step; waiving it cancels the charge. A charge is never invoiced
 * without this office verification.
 */
export const reviewPendingCharge = async (context) => {
  office(context.user);
  const charge = await PendingCharge.findById(context.params.id);
  if (!charge || charge.status !== 'PENDING_REVIEW') throw new AppError(409, 'Charge not pending');
  const chemical = await getPolicy('chemicalAllowancePolicy');
  const chargeNow =
    context.body.approve &&
    (charge.kind !== 'CHEMICAL_EXCESS' || chemical.chargeExcessToCustomer !== false);
  if (chargeNow) {
    const amount = Number(context.body.amount ?? charge.amount);
    if (!Number.isFinite(amount) || amount <= 0)
      throw new AppError(422, 'Amount required to charge the customer');
  }
  charge.status = context.body.approve ? 'APPROVED_FOR_QUOTE' : 'WAIVED';
  charge.notes = context.body.notes || '';
  if (context.body.amount !== undefined) charge.amount = context.body.amount;
  charge.reviewedBy = context.user.id;
  charge.reviewedAt = new Date();
  await charge.save();
  await audit(context.user, 'PENDING_CHARGE_REVIEW', 'PendingCharge', charge.id);
  if (!chargeNow) return { data: charge };
  const invoice = await chargeInvoice(charge, context.user, context.body);
  return { data: { ...charge.toObject(), status: 'INVOICED', invoice: invoiceView(invoice) } };
};

// Kept for charges approved without invoicing (e.g. when chargeExcessToCustomer is off).
export const invoicePendingCharge = async (context) => {
  office(context.user);
  const charge = await PendingCharge.findById(context.params.id);
  if (charge?.status === 'INVOICED' && charge.invoiceId)
    return { data: invoiceView(await Invoice.findById(charge.invoiceId)) };
  if (!charge || charge.status !== 'APPROVED_FOR_QUOTE')
    throw new AppError(409, 'Approve the charge before invoicing it');
  const inv = await chargeInvoice(charge, context.user, context.body);
  return { data: invoiceView(inv), created: true };
};

async function chargeInvoice(charge, actor, body = {}) {
  if (charge.invoiceId) return Invoice.findById(charge.invoiceId);
  const amount = Number(body.amount ?? charge.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new AppError(422, 'Charge amount required');
  const pool = await Pool.findById(charge.poolId);
  const { dueDays, taxRate } = await getPolicy('invoiceDefaults');
  const rate = Number(body.taxRate ?? taxRate);
  const context = { body, user: actor };
  const description =
    context.body.description ||
    charge.description ||
    (charge.kind === 'EXTRA_VISIT'
      ? 'Extra visit (complimentary allowance used)'
      : `Additional chemicals — ${charge.reason || ''}`.trim());
  // A charge added by hand keeps its quantity × unit price, unless the review changed the amount.
  const asEntered =
    charge.unitPrice > 0 &&
    Math.abs(Math.round((charge.quantity || 1) * charge.unitPrice * 100) / 100 - amount) < 0.005;
  const t = sumLines(
    [
      {
        description,
        quantity: asEntered ? charge.quantity || 1 : 1,
        unitPrice: asEntered ? charge.unitPrice : amount,
        ...(charge.catalogItemId ? { catalogItemId: charge.catalogItemId } : {}),
      },
    ],
    rate,
  );
  const inv = await Invoice.create({
    number: await nextNumber('INV'),
    customerId: pool.customerId,
    poolId: pool._id,
    contractId: charge.contractId,
    kind: 'EXTRA',
    status: 'ISSUED',
    lineItems: t.lineItems,
    subtotal: t.subtotal,
    taxAmount: t.taxAmount,
    total: t.total,
    issuedAt: new Date(),
    dueAt: new Date(Date.now() + dueDays * DAY),
    pendingChargeId: charge._id,
    events: [{ type: 'ISSUED', at: new Date(), by: context.user._id }],
  });
  charge.status = 'INVOICED';
  charge.invoiceId = inv._id;
  charge.amount = amount;
  await charge.save();
  await announceInvoice(inv);
  await audit(
    context.user,
    'PENDING_CHARGE_INVOICE',
    'Invoice',
    inv.id,
    {},
    { chargeId: charge.id },
  );
  return inv;
}

/* ------------------------- Extra visit allowance ------------------------- */

export const complimentaryVisitStatus = async (context) => {
  await poolAllowed(context.user, context.params.poolId);
  const policy = await getPolicy('complimentaryExtraVisitPolicy');
  const rows = await ExtraVisitEntitlement.find({ poolId: context.params.poolId }).sort(
    '-createdAt',
  );
  return {
    data: rows,
    meta: {
      policy: {
        enabled: policy.enabled,
        freeVisitsPerYear: policy.freeVisitsPerYear,
        clientApproved: policy.clientApproved,
      },
    },
  };
};

/*
 * Designer #7: one free extra visit per pool per contract year; the allowance resets with a
 * renewal (new contract). Later extra visits create a pending charge for Back Office review.
 * Runs automatically when an extra/emergency visit report is approved, or as an office action.
 */
export async function applyExtraVisitAllowance(v, actor, { automatic = false } = {}) {
  const policy = await getPolicy('complimentaryExtraVisitPolicy');
  if (automatic && (!policy.enabled || !policy.autoApplyOnCompletion)) return null;
  if (automatic && !policy.visitTypes.includes(v.type)) return null;
  if (!v || !policy.visitTypes.includes(v.type) || v.status !== 'COMPLETED')
    throw new AppError(409, 'Completed extra visit required');
  const c = await Contract.findOne({
    ...(v.contractId ? { _id: v.contractId } : {}),
    poolId: v.poolId,
    status: 'ACTIVE',
    startsAt: { $lte: v.scheduledAt },
    endsAt: { $gte: v.scheduledAt },
  }).sort('-startsAt');
  if (!c) {
    if (automatic) {
      await notifyOffice(
        'EXTRA_VISIT_UNCOVERED',
        'Extra visit outside a maintenance contract',
        'Decide whether to invoice this visit',
        'Visit',
        v._id,
      );
      return { free: false, reason: 'NO_ACTIVE_CONTRACT' };
    }
    throw new AppError(409, 'Active contract covering this visit required');
  }
  if (!policy.enabled || policy.scope !== 'PER_POOL_PER_CONTRACT_YEAR')
    throw new AppError(409, 'Complimentary visit policy is disabled');
  const year = Math.max(
    1,
    Math.floor((new Date(v.scheduledAt) - new Date(c.startsAt)) / (365.25 * DAY)) + 1,
  );
  const allowance = Number(policy.freeVisitsPerYear);
  if (!Number.isInteger(year) || year < 1 || !Number.isInteger(allowance) || allowance < 0)
    throw new AppError(422, 'Invalid entitlement policy');
  const record = await ExtraVisitEntitlement.findOneAndUpdate(
    { poolId: v.poolId, contractId: c.id, contractYear: year },
    { $setOnInsert: { freeVisitsAllowed: allowance } },
    { upsert: true, new: true },
  );
  if (record.consumedVisitIds.some((id) => String(id) === String(v.id)))
    return { free: true, alreadyRecorded: true, record };
  const claimed = await ExtraVisitEntitlement.findOneAndUpdate(
    {
      _id: record.id,
      freeVisitsUsed: { $lt: record.freeVisitsAllowed },
      consumedVisitIds: { $ne: v.id },
    },
    { $inc: { freeVisitsUsed: 1 }, $addToSet: { consumedVisitIds: v.id } },
    { new: true },
  );
  if (!claimed && (await ExtraVisitEntitlement.exists({ _id: record.id, consumedVisitIds: v.id })))
    return {
      free: true,
      alreadyRecorded: true,
      record: await ExtraVisitEntitlement.findById(record.id),
    };
  if (claimed) {
    await Visit.updateOne({ _id: v._id }, { $set: { extraVisitEntitlementId: claimed.id } });
    await audit(actor, 'EXTRA_VISIT_FREE', 'Visit', v.id, {}, { contractYear: year, automatic });
    return { free: true, record: claimed };
  }
  const charge = await PendingCharge.findOneAndUpdate(
    { visitId: v.id, kind: 'EXTRA_VISIT' },
    {
      $setOnInsert: {
        poolId: v.poolId,
        contractId: c.id,
        status: 'PENDING_REVIEW',
        reason: 'Complimentary visit allowance exhausted',
      },
    },
    { upsert: true, new: true },
  );
  await notifyOffice(
    'PENDING_CHARGE',
    'Extra visit to review',
    'The free extra visit for this contract year is used',
    'PendingCharge',
    charge._id,
  );
  return { free: false, pendingCharge: charge };
}

export const recordExtraVisitEntitlement = async (context) => {
  office(context.user);
  const v = await Visit.findById(context.params.id);
  if (!v) throw new AppError(409, 'Completed extra visit required');
  return { data: await applyExtraVisitAllowance(v, context.user) };
};
