import mongoose from 'mongoose';
import { Quote, Contract, Pool, Schedule, Invoice, User, Plan } from '../models/index.js';
import { notify, notifyOffice } from './shared/activity.js';
import { getPolicy } from './shared/policy.js';
import { deliverMail } from './providers/mail.js';
import { nextNumber } from './shared/sequence.js';
import { eur } from '../utils/pdf.js';

const DAY = 86400000;

/*
 * Hourly business housekeeping (runs inside the background worker):
 *  - SENT quotes past "valid until" become EXPIRED.
 *  - ACTIVE contracts past their end date become EXPIRED; maintenance and schedules stop
 *    unless another active contract covers the pool.
 *  - Renewal reminders before the end date (renewal itself stays a manual office action, V1).
 *  - Overdue invoices notify the customer and the office once.
 *  - The next payment of a plan paid in instalments is invoiced a few days before it is due.
 * Every step is idempotent, so a retry or a second API instance cannot duplicate effects.
 */
export async function runHousekeeping(now = new Date()) {
  const result = {
    quotesExpired: 0,
    contractsExpired: 0,
    renewalReminders: 0,
    overdueInvoices: 0,
    instalmentsInvoiced: 0,
  };

  const expiring = await Quote.find({ status: 'SENT', validUntil: { $lt: now } }).limit(200);
  for (const q of expiring) {
    const changed = await Quote.updateOne(
      { _id: q._id, status: 'SENT' },
      { $set: { status: 'EXPIRED' } },
    );
    if (changed.modifiedCount) {
      result.quotesExpired++;
      await notify(q.customerId, 'QUOTE_EXPIRED', 'Quote expired', q.number || '', 'Quote', q._id);
    }
  }

  const ended = await Contract.find({ status: 'ACTIVE', endsAt: { $lt: now } }).limit(200);
  for (const c of ended) {
    const changed = await Contract.updateOne(
      { _id: c._id, status: 'ACTIVE' },
      { $set: { status: 'EXPIRED', expiredAt: now } },
    );
    if (!changed.modifiedCount) continue;
    result.contractsExpired++;
    const covered = await Contract.exists({
      poolId: c.poolId,
      status: 'ACTIVE',
      _id: { $ne: c._id },
      startsAt: { $lte: now },
      endsAt: { $gt: now },
    });
    if (!covered) {
      await Pool.updateOne({ _id: c.poolId }, { $set: { maintenanceActive: false } });
      await Schedule.updateMany({ contractId: c._id, active: true }, { $set: { active: false } });
    }
    await notify(
      c.customerId,
      'CONTRACT_EXPIRED',
      'Maintenance contract ended',
      'Contact us to renew your plan',
      'Contract',
      c._id,
    );
    await notifyOffice(
      'CONTRACT_EXPIRED',
      'Contract expired',
      c.number || String(c._id),
      'Contract',
      c._id,
    );
  }

  const { renewalReminderDays } = await getPolicy('contractDefaults');
  const soon = await Contract.find({
    status: 'ACTIVE',
    endsAt: { $gte: now, $lte: new Date(now.getTime() + renewalReminderDays * DAY) },
    renewalReminderSentAt: null,
  }).limit(200);
  for (const c of soon) {
    const renewalExists = await Contract.exists({
      'termsSnapshot.previousContractId': String(c._id),
      status: { $ne: 'CANCELLED' },
    });
    const changed = await Contract.updateOne(
      { _id: c._id, renewalReminderSentAt: null },
      { $set: { renewalReminderSentAt: now } },
    );
    if (!changed.modifiedCount) continue;
    result.renewalReminders++;
    if (!renewalExists)
      await notifyOffice(
        'RENEWAL_DUE',
        'Contract ending soon — prepare the renewal',
        `${c.number || 'Contract'} ends on ${c.endsAt.toISOString().slice(0, 10)}`,
        'Contract',
        c._id,
      );
    await notify(
      c.customerId,
      'RENEWAL_DUE',
      'Your maintenance plan ends soon',
      'We will send your renewal shortly',
      'Contract',
      c._id,
    );
  }

  const overdue = await Invoice.find({
    status: 'ISSUED',
    dueAt: { $lt: now },
    overdueNotifiedAt: null,
  }).limit(200);
  for (const inv of overdue) {
    const changed = await Invoice.updateOne(
      { _id: inv._id, overdueNotifiedAt: null },
      { $set: { overdueNotifiedAt: now }, $push: { events: { type: 'OVERDUE', at: now } } },
    );
    if (!changed.modifiedCount) continue;
    result.overdueInvoices++;
    await notify(
      inv.customerId,
      'INVOICE_OVERDUE',
      'Invoice overdue',
      `${inv.number} is past its due date`,
      'Invoice',
      inv._id,
    );
    const customer = await User.findById(inv.customerId).select('email name');
    if (customer)
      await deliverMail(
        customer.email,
        `Invoice ${inv.number} is overdue`,
        `Hello ${customer.name}, invoice ${inv.number} was due on ${inv.dueAt.toISOString().slice(0, 10)}. You can pay it online in your Pure Pool account.`,
      );
  }
  if (result.overdueInvoices)
    await notifyOffice(
      'INVOICES_OVERDUE',
      'Invoices became overdue',
      `${result.overdueInvoices} invoice(s)`,
      'Invoice',
    );
  // Last, so a problem here never stops the steps above.
  result.instalmentsInvoiced = await issueDueInstalments(now);
  return result;
}

/**
 * Plans paid in instalments (client 23 Dec 2026): each later payment is invoiced `issueDaysBefore`
 * days before its due date. The contract line is claimed first, so a retry or a second worker can
 * never invoice the same payment twice; if the invoice cannot be made the claim is released.
 */
export async function issueDueInstalments(now = new Date()) {
  const { issueDaysBefore } = await getPolicy('instalmentPolicy');
  const horizon = new Date(now.getTime() + issueDaysBefore * DAY);
  // A claim whose invoice was never made (the process stopped in between) is released after
  // ten minutes, so that payment is invoiced on a later run.
  const stale = await Contract.find({
    paymentPlan: 'INSTALMENTS',
    instalments: {
      $elemMatch: { invoiceId: { $ne: null }, issuedAt: { $lt: new Date(now.getTime() - 600000) } },
    },
  })
    .select('instalments')
    .limit(500);
  const claimedIds = stale.flatMap((c) => c.instalments.map((i) => i.invoiceId).filter(Boolean));
  const made = new Set(
    (await Invoice.find({ _id: { $in: claimedIds } }).select('_id')).map((i) => String(i._id)),
  );
  for (const c of stale)
    for (const i of c.instalments)
      if (i.invoiceId && !made.has(String(i.invoiceId)))
        await Contract.updateOne(
          { _id: c._id, instalments: { $elemMatch: { number: i.number, invoiceId: i.invoiceId } } },
          { $set: { 'instalments.$.invoiceId': null, 'instalments.$.issuedAt': null } },
        );
  const contracts = await Contract.find({
    status: 'ACTIVE',
    paymentPlan: 'INSTALMENTS',
    instalments: { $elemMatch: { number: { $gt: 1 }, invoiceId: null, dueAt: { $lte: horizon } } },
  }).limit(200);
  let issued = 0;
  for (const c of contracts) {
    const plan = c.planId ? await Plan.findById(c.planId).select('name') : null;
    const what =
      c.kind === 'RENEWAL'
        ? `Annual maintenance renewal${plan ? ` — ${plan.name} plan` : ''}`
        : `Installation and first-year maintenance${plan ? ` — ${plan.name} plan` : ''}`;
    const count = c.instalments.length;
    const due = c.instalments
      .filter((i) => i.number > 1 && !i.invoiceId && i.dueAt && i.dueAt <= horizon)
      .sort((a, b) => a.number - b.number);
    for (const part of due) {
      const invoiceId = new mongoose.Types.ObjectId();
      const claimed = await Contract.updateOne(
        { _id: c._id, instalments: { $elemMatch: { number: part.number, invoiceId: null } } },
        { $set: { 'instalments.$.invoiceId': invoiceId, 'instalments.$.issuedAt': now } },
      );
      if (!claimed.modifiedCount) continue;
      let invoice;
      try {
        invoice = await Invoice.create({
          _id: invoiceId,
          number: await nextNumber('INV'),
          customerId: c.customerId,
          poolId: c.poolId,
          contractId: c._id,
          quoteId: c.quoteId,
          kind: 'INSTALMENT',
          status: 'ISSUED',
          lineItems: [
            {
              description: `${what} — payment ${part.number} of ${count} (${part.percent} %)`,
              details: `Total ${eur(c.lockedPrice, c.currency)} in ${count} payments`,
              quantity: 1,
              unitPrice: part.net,
              total: part.net,
            },
          ],
          subtotal: part.net,
          taxAmount: Math.round((part.amount - part.net) * 100) / 100,
          total: part.amount,
          currency: c.currency,
          issuedAt: now,
          dueAt: new Date(Math.max(new Date(part.dueAt).getTime(), now.getTime())),
          billingCycle: 'MONTHLY',
          installment: 'BALANCE',
          instalmentNumber: part.number,
          instalmentCount: count,
          events: [{ type: 'ISSUED', at: now, note: `Payment ${part.number} of ${count}` }],
        });
      } catch (error) {
        // Release it for the next run and tell the office; the other contracts still go ahead.
        await Contract.updateOne(
          { _id: c._id, instalments: { $elemMatch: { number: part.number, invoiceId } } },
          { $set: { 'instalments.$.invoiceId': null, 'instalments.$.issuedAt': null } },
        );
        await notifyOffice(
          'OFFICE_ACTION',
          'Instalment not invoiced',
          `Payment ${part.number} of ${count} of contract ${c.number || c._id} could not be invoiced (${error.message}). It is tried again on the next run.`,
          'Contract',
          c._id,
        );
        continue;
      }
      issued++;
      await notify(
        c.customerId,
        'INVOICE',
        `Payment ${part.number} of ${count} of your plan`,
        `${invoice.number}: ${eur(invoice.total, invoice.currency)}, due on ${invoice.dueAt.toISOString().slice(0, 10)}`,
        'Invoice',
        invoice._id,
      );
    }
  }
  return issued;
}
