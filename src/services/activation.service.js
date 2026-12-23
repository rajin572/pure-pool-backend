import mongoose from 'mongoose';
import { Contract, Pool, Plan, Schedule, Visit, Quote } from '../models/index.js';
import { generateVisits } from './scheduling.service.js';
import { notify, notifyOffice, audit } from './shared/activity.js';
import { AppError } from '../errors/app-error.js';
import { env } from '../config/env.js';
import { localDateISO, localToUtc, addCalendarDays } from '../utils/time.js';
import { scheduleRepairJob } from './sales.service.js';
import { deductPlanEquipment } from './inventory.service.js';

const yearLater = (date) => {
  const d = new Date(date);
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d;
};
const officeAlert = (pool, title, body) =>
  notifyOffice('OFFICE_ACTION', title, body, 'Pool', pool._id || pool.id);

// Installation job from the accepted quote's "Can start on" date and preferred time.
async function createInstallationJob(contract, pool) {
  if (
    await Visit.exists({
      contractId: contract._id,
      type: 'INSTALLATION',
      status: { $ne: 'CANCELLED' },
    })
  )
    return null;
  const q = contract.quoteId ? await Quote.findById(contract.quoteId) : null;
  if (!q?.proposedStartAt) return null;
  let when = new Date(q.proposedStartAt);
  if (q.preferredStartTime) {
    try {
      when = localToUtc(localDateISO(when, env.timezone), q.preferredStartTime, env.timezone);
    } catch {
      // keep the stored instant
    }
  }
  if (when < new Date()) return null;
  return Visit.create({
    poolId: pool._id,
    customerId: pool.customerId,
    contractId: contract._id,
    quoteId: q._id,
    type: 'INSTALLATION',
    category: 'INSTALLATION',
    title: `Installation — ${pool.name}`,
    scheduledAt: when,
    plannedDurationMinutes: 240,
    status: 'SCHEDULED',
    lastStatusAt: new Date(),
  });
}

/*
 * Client decision #1 (19 Nov 2026): the 12-month maintenance period runs from the CONTRACT
 * START DATE. Payment activates the contract and fixes the term (startsAt = the start date the
 * office set on the contract, otherwise the payment date; endsAt = +12 months). Installation
 * is still mandatory (decision #6): maintenance visits are generated only once the technician
 * completes the installation, inside that same term (the term is not moved by installation).
 */
export async function activatePaidService(invoice) {
  if (invoice.status !== 'PAID') throw new AppError(409, 'Confirmed payment required');
  if (invoice.kind === 'REPAIR_DEPOSIT' && invoice.quoteId) {
    const q = await Quote.findById(invoice.quoteId);
    if (q) await scheduleRepairJob(q);
    return { activated: false, phase: 'REPAIR_SCHEDULING' };
  }
  if (!['INSTALLATION', 'RENEWAL'].includes(invoice.kind)) return { activated: false };
  const c = await Contract.findOne({
    _id: invoice.contractId,
    status: { $in: ['SIGNED', 'ACTIVE'] },
  });
  if (!c) return { activated: false, reason: 'Signed contract required' };
  const paymentAt = invoice.paidAt || new Date();
  if (invoice.kind === 'INSTALLATION') {
    const termStart = c.startsAt || paymentAt;
    const termEnd = c.endsAt || yearLater(termStart);
    if (c.status === 'SIGNED') {
      await Contract.updateOne(
        { _id: c.id, status: 'SIGNED' },
        {
          $set: {
            status: 'ACTIVE',
            paymentConfirmedAt: paymentAt,
            startsAt: termStart,
            endsAt: termEnd,
          },
        },
      );
    } else if (!c.paymentConfirmedAt) {
      await Contract.updateOne(
        { _id: c.id },
        { $set: { paymentConfirmedAt: paymentAt, startsAt: termStart, endsAt: termEnd } },
      );
    }
    const pool = await Pool.findByIdAndUpdate(
      c.poolId,
      {
        $set: {
          paymentConfirmedAt: paymentAt,
          maintenanceStartAt: termStart,
          maintenanceEndAt: termEnd,
          ...(!c.installationCompletedAt ? { onboardingStatus: 'CONTRACTED' } : {}),
        },
      },
      { new: true },
    );
    if (pool && !c.paymentConfirmedAt) {
      const job = await createInstallationJob(c, pool);
      await officeAlert(
        pool,
        job ? 'Installation paid — job created' : 'Installation paid — scheduling required',
        job
          ? `Installation for ${pool.name} is booked on ${job.scheduledAt.toISOString()}; a technician is assigned automatically. The maintenance term runs from ${termStart.toISOString().slice(0, 10)}; visits start after installation.`
          : `Schedule the installation job for ${pool.name}. The maintenance term runs from ${termStart.toISOString().slice(0, 10)}; visits start after installation.`,
      );
      await notify(
        c.customerId,
        'INSTALLATION_PAYMENT',
        'Installation payment confirmed',
        job ? 'Your installation has been booked' : 'Your installation can now be scheduled',
        'Contract',
        c.id,
      );
      // The sale is complete: its equipment (ozone generator, pH pump) leaves the stock. Last, so a
      // stock problem can never stop the installation job or the notices; the office is told instead.
      try {
        await deductPlanEquipment(c);
      } catch (error) {
        await officeAlert(
          pool,
          'Stock not updated',
          `The equipment for ${pool.name}'s plan could not be taken out of stock (${error.message}). Correct it in Prices and services > Inventory.`,
        );
      }
    }
    return {
      activated: true,
      phase: 'INSTALLATION_SCHEDULING',
      maintenanceActive: false,
      termStartsAt: termStart,
      termEndsAt: termEnd,
    };
  }
  // Renewal is manually initiated; its paid term starts no earlier than the previous maintenance end.
  const p = await Pool.findById(c.poolId);
  if (!p) return { activated: false, reason: 'Pool unavailable' };
  const start =
    c.startsAt ||
    new Date(Math.max(paymentAt.getTime(), p.maintenanceEndAt?.getTime() || paymentAt.getTime()));
  const claimed = await Contract.findOneAndUpdate(
    { _id: c.id, status: 'SIGNED' },
    {
      $set: {
        status: 'ACTIVE',
        paymentConfirmedAt: paymentAt,
        startsAt: start,
        endsAt: c.endsAt || yearLater(start),
      },
    },
    { new: true },
  );
  const term = claimed || (await Contract.findById(c.id));
  if (!term?.startsAt || !term?.endsAt) throw new AppError(409, 'Renewal term missing');
  await Pool.updateOne(
    { _id: p.id },
    {
      $set: { maintenanceActive: true, status: 'ACTIVE', onboardingStatus: 'ACTIVE' },
      $max: { maintenanceEndAt: term.endsAt },
      ...(p.maintenanceStartAt ? {} : { $min: { maintenanceStartAt: term.startsAt } }),
    },
  );
  if (claimed) {
    // A renewal replaces the previous term's schedule (designer #7: allowances reset per contract).
    await Schedule.updateMany(
      { poolId: p.id, active: true, contractId: { $ne: c._id } },
      { $set: { active: false, endDate: term.startsAt } },
    );
    await notify(
      c.customerId,
      'RENEWAL_ACTIVE',
      'Maintenance renewed',
      'Your new maintenance year is active',
      'Contract',
      c.id,
    );
  }
  await scheduleMaintenance(c.id, term.startsAt, term.endsAt);
  return { activated: true, phase: 'RENEWAL_ACTIVE' };
}

// Weekday used when the customer never chose one: the installation weekday (Mon-Fri).
function fallbackWeekday(date) {
  const iso = localDateISO(date, env.timezone);
  const wd = new Date(iso + 'T12:00:00Z').getUTCDay();
  return wd === 0 || wd === 6 ? 1 : wd;
}

// `start` is the moment from which visits may be generated; the first visit is on a later day.
export async function scheduleMaintenance(contractId, start, end) {
  const c = await Contract.findById(contractId);
  const pool = await Pool.findById(c?.poolId);
  if (!c || !pool) throw new AppError(404, 'Contract/pool unavailable');
  let schedule = await Schedule.findOne({ poolId: pool.id, contractId: c.id });
  if (!schedule) {
    const plan = c.planId ? await Plan.findById(c.planId) : null;
    // Same technician who installed the pool keeps it ("same technician, same day each week").
    const installer = c.installationVisitId
      ? (await Visit.findById(c.installationVisitId).select('technicianId'))?.technicianId
      : null;
    if (plan && plan.visitFrequency !== 'CUSTOM') {
      const weekDay =
        pool.preferredVisitWeekDay !== undefined && pool.preferredVisitWeekDay !== null
          ? pool.preferredVisitWeekDay
          : fallbackWeekday(start);
      const technicianId = pool.primaryTechnicianId || installer || undefined;
      // First maintenance visit is never on the installation day itself.
      const firstDay = localToUtc(
        addCalendarDays(localDateISO(start, env.timezone), 1),
        '00:00',
        env.timezone,
      );
      try {
        schedule = await Schedule.create({
          poolId: pool.id,
          contractId: c.id,
          planId: plan.id,
          technicianId,
          frequency: plan.visitFrequency,
          startTime: pool.preferredVisitTime || '09:00',
          weekDay,
          startDate: firstDay,
          endDate: end,
          serviceMinutes: 60,
        });
      } catch (error) {
        if (error.code !== 11000) throw error;
        schedule = await Schedule.findOne({ poolId: pool.id, contractId: c.id, active: true });
        if (!schedule) throw error;
      }
      await Pool.updateOne(
        { _id: pool.id },
        {
          $set: {
            scheduleId: schedule.id,
            preferredVisitWeekDay: weekDay,
            ...(technicianId && !pool.primaryTechnicianId
              ? { primaryTechnicianId: technicianId }
              : {}),
          },
        },
      );
    }
  }
  if (schedule) {
    try {
      return { schedule: 'GENERATED', ...(await generateVisits(schedule, 366)) };
    } catch (err) {
      await officeAlert(pool, 'Maintenance schedule generation failed', err.message);
      return { schedule: 'MANUAL_RETRY_REQUIRED' };
    }
  }
  await officeAlert(
    pool,
    'Maintenance schedule setup required',
    `Pool ${pool.name} needs a maintenance plan on its contract before visits can be generated.`,
  );
  return { schedule: 'MANUAL_SETUP_REQUIRED' };
}
/** Physical installation completion is a technician action after evidence/report submission. Idempotent. */
export async function completeInstallation(visit, actor) {
  if (visit.type !== 'INSTALLATION') throw new AppError(409, 'Not an installation visit');
  if (!['SUBMITTED', 'COMPLETED'].includes(visit.status))
    throw new AppError(409, 'Submit installation report before marking physical completion');
  const c = await Contract.findOne({
    _id: visit.contractId,
    poolId: visit.poolId,
    kind: 'INSTALLATION',
    status: 'ACTIVE',
    paymentConfirmedAt: { $exists: true, $ne: null },
  }).sort('-createdAt');
  if (!c || String(visit.contractId) !== String(c.id))
    throw new AppError(409, 'Paid installation contract linked to this visit required');
  let completed;
  await mongoose.connection.transaction(async (session) => {
    const term = await Contract.findById(c.id).session(session);
    const now = term.installationCompletedAt || new Date();
    // Term comes from the contract start date (decision #1), never from installation.
    const termStart = term.startsAt || term.paymentConfirmedAt || now;
    const end = term.endsAt || yearLater(termStart);
    completed = { alreadyCompleted: !!term.installationCompletedAt, now, termStart, end };
    if (!term.installationCompletedAt) {
      await Contract.updateOne(
        { _id: c.id },
        {
          $set: {
            installationCompletedAt: now,
            installationVisitId: visit.id,
            startsAt: termStart,
            endsAt: end,
          },
        },
        { session },
      );
      await Pool.updateOne(
        { _id: visit.poolId },
        {
          $set: {
            installationCompletedAt: now,
            installationVisitId: visit.id,
            maintenanceActive: true,
            maintenanceStartAt: termStart,
            maintenanceEndAt: end,
            onboardingStatus: 'ACTIVE',
            status: 'ACTIVE',
          },
        },
        { session },
      );
      await Visit.updateOne(
        { _id: visit.id },
        { $set: { installationCompletedAt: now, fieldCompletedAt: now } },
        { session },
      );
    }
  });
  const { now, termStart, end, alreadyCompleted } = completed;
  // Visits run from installation (or a later contract start) until the contract end.
  const visitsFrom = new Date(Math.max(now.getTime(), termStart.getTime()));
  const scheduling =
    visitsFrom < end
      ? await scheduleMaintenance(c.id, visitsFrom, end)
      : { schedule: 'TERM_ENDED' };
  if (alreadyCompleted) return { alreadyCompleted: true, installationCompletedAt: now, scheduling };
  await audit(
    actor,
    'INSTALLATION_FIELD_COMPLETE',
    'Visit',
    visit.id,
    {},
    { contractId: c.id, installationCompletedAt: now },
  );
  await notify(
    c.customerId,
    'MAINTENANCE_ACTIVE',
    'Installation completed — maintenance visits scheduled',
    `Your maintenance period runs until ${end.toISOString().slice(0, 10)}`,
    'Contract',
    c.id,
  );
  return {
    installationCompletedAt: now,
    maintenanceStartsAt: termStart,
    maintenanceEndsAt: end,
    scheduling,
  };
}
