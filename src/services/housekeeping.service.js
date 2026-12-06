import { Quote, Contract, Pool, Schedule, Invoice, User } from '../models/index.js';
import { notify, notifyOffice } from './shared/activity.js';
import { getPolicy } from './shared/policy.js';
import { deliverMail } from './providers/mail.js';

const DAY = 86400000;

/*
 * Hourly business housekeeping (runs inside the background worker):
 *  - SENT quotes past "valid until" become EXPIRED.
 *  - ACTIVE contracts past their end date become EXPIRED; maintenance and schedules stop
 *    unless another active contract covers the pool.
 *  - Renewal reminders before the end date (renewal itself stays a manual office action, V1).
 *  - Overdue invoices notify the customer and the office once.
 * Every step is idempotent, so a retry or a second API instance cannot duplicate effects.
 */
export async function runHousekeeping(now = new Date()) {
  const result = { quotesExpired: 0, contractsExpired: 0, renewalReminders: 0, overdueInvoices: 0 };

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
  return result;
}
