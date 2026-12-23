import mongoose from 'mongoose';
import {
  Contract,
  Pool,
  Plan,
  Schedule,
  Visit,
  Quote,
  Equipment,
  StockItem,
  TechnicianProfile,
} from '../models/index.js';
import { generateVisits, pickPrimaryTechnician, replaceSchedule } from './scheduling.service.js';
import { scheduleCalendar } from '../utils/visit-calendar.js';
import { getPolicy } from './shared/policy.js';
import { instalmentDueDates } from './shared/instalments.js';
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
  // First payment of a plan in instalments: the others fall due month by month from today.
  if (
    c.paymentPlan === 'INSTALMENTS' &&
    c.instalments?.some((i) => i.number > 1 && !i.dueAt) &&
    String(c.instalments[0]?.invoiceId) === String(invoice._id)
  ) {
    const dated = await instalmentDueDates(
      c.instalments.map((i) => i.toObject?.() || i),
      paymentAt,
    );
    await Contract.updateOne(
      { _id: c._id, 'instalments.1.dueAt': null },
      { $set: { instalments: dated } },
    );
  }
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
      // Client 23 Dec 2026: as soon as the plan is paid, every maintenance visit of the term is
      // booked too (from the day after the installation), so the customer sees all the dates.
      // Without an installation date nothing is booked yet: the visits are booked when the office
      // sets the installation (never visits to a pool that is not installed).
      const from = job?.scheduledAt;
      let booked = { schedule: 'WAITING_FOR_INSTALLATION_DATE' };
      if (from && from < termEnd) {
        try {
          booked = await scheduleMaintenance(c.id, from, termEnd);
        } catch (error) {
          booked = { schedule: 'MANUAL_RETRY_REQUIRED' };
          await officeAlert(pool, 'Maintenance visits not booked', error.message);
        }
      }
      await officeAlert(
        pool,
        job ? 'Installation paid — job created' : 'Installation paid — scheduling required',
        job
          ? `Installation for ${pool.name} is booked on ${job.scheduledAt.toISOString()}; an installer is assigned automatically. The maintenance term runs from ${termStart.toISOString().slice(0, 10)}; ${booked.created ?? 0} maintenance visits are booked from the day after the installation.`
          : `Schedule the installation job for ${pool.name}. The maintenance term runs from ${termStart.toISOString().slice(0, 10)}; the maintenance visits are booked from the day after the installation as soon as it is scheduled.`,
      );
      await notify(
        c.customerId,
        'INSTALLATION_PAYMENT',
        'Installation payment confirmed',
        job
          ? 'Your installation and your maintenance visits have been booked'
          : 'We will book your installation and your maintenance visits shortly',
        'Contract',
        c.id,
      );
      try {
        await listPlanMachines(c, pool);
      } catch (error) {
        await officeAlert(pool, 'Machines not listed', error.message);
      }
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

// The machines sold with the plan (ozone generator, pH pump) are listed on the pool when it is paid;
// the installer completes the model and serial number, and the warranty starts at installation.
async function listPlanMachines(contract, pool) {
  if (!contract.planId || (await Equipment.exists({ contractId: contract._id }))) return 0;
  const plan = await Plan.findById(contract.planId).select('+equipment');
  const lines = (plan?.equipment || []).filter((e) => e.stockItemId && e.quantity > 0);
  if (!lines.length) return 0;
  const items = await StockItem.find({ _id: { $in: lines.map((e) => e.stockItemId) } }).select(
    'name',
  );
  const docs = [];
  for (const line of lines) {
    const item = items.find((i) => String(i._id) === String(line.stockItemId));
    if (!item) continue;
    for (let n = 0; n < Math.min(20, Math.floor(line.quantity)); n++)
      docs.push({
        poolId: pool._id,
        contractId: contract._id,
        stockItemId: item._id,
        type: item.name,
        status: 'ACTIVE',
      });
  }
  if (docs.length) await Equipment.insertMany(docs);
  return docs.length;
}

export async function warrantyEndFrom(installedAt) {
  const { years } = await getPolicy('warrantyPolicy');
  if (!(years > 0)) return undefined;
  const end = new Date(installedAt);
  end.setUTCFullYear(end.getUTCFullYear() + Number(years));
  return end;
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
  let schedule = await Schedule.findOne({ poolId: pool.id, contractId: c.id, active: true });
  if (!schedule) {
    const plan = c.planId ? await Plan.findById(c.planId) : null;
    const calendar = plan ? scheduleCalendar(plan.visitCalendar) : null;
    if (plan && !calendar && (plan.visitCalendar || []).some((r) => r?.visits > 0))
      await officeAlert(
        pool,
        'Visit calendar not used',
        `The visit calendar of plan ${plan.name} has a period without its months; visits for ${pool.name} follow the plan's ${plan.visitFrequency.toLowerCase()} frequency instead. Set the months in Prices and services > Plans > Terms and costs.`,
      );
    if (plan && (calendar || plan.visitFrequency !== 'CUSTOM')) {
      const weekDay =
        pool.preferredVisitWeekDay !== undefined && pool.preferredVisitWeekDay !== null
          ? pool.preferredVisitWeekDay
          : fallbackWeekday(start);
      const startTime = pool.preferredVisitTime || '09:00';
      // "Same technician, same day each week": the pool's technician, else the one who installed
      // it when that was a technician (not an installer), else the best fit for that day and hour.
      let technicianId = pool.primaryTechnicianId;
      if (!technicianId && c.installationVisitId) {
        const done = await Visit.findById(c.installationVisitId).select('technicianId');
        const profile = done?.technicianId
          ? await TechnicianProfile.findOne({ userId: done.technicianId }).select('kind')
          : null;
        if (profile && profile.kind !== 'INSTALLER') technicianId = done.technicianId;
      }
      if (!technicianId) technicianId = await pickPrimaryTechnician(pool, weekDay, startTime);
      technicianId = technicianId || undefined;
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
          frequency: plan.visitFrequency === 'CUSTOM' ? 'WEEKLY' : plan.visitFrequency,
          startTime,
          weekDay,
          startDate: firstDay,
          endDate: end,
          serviceMinutes: 60,
          ...(calendar ? { calendar, calendarFrom: firstDay } : {}),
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
/**
 * The installation job was booked, moved or replanned before it was done: the maintenance visits
 * booked at payment start again the day after it. Never fails the change of the job itself.
 */
export async function alignMaintenanceToInstallation(visit) {
  if (visit?.type !== 'INSTALLATION' || !visit.contractId || !visit.scheduledAt) return null;
  if (['CANCELLED', 'MISSED'].includes(visit.status)) return null;
  const c = await Contract.findById(visit.contractId);
  if (!c || c.status !== 'ACTIVE' || !c.paymentConfirmedAt || c.installationCompletedAt)
    return null;
  const current = await Schedule.findOne({ contractId: c._id, active: true });
  if (!current) {
    // Paid without an installation date: the visits are booked now, from the day after it.
    if (!c.endsAt || new Date(visit.scheduledAt) >= c.endsAt) return null;
    try {
      return await scheduleMaintenance(c.id, new Date(visit.scheduledAt), c.endsAt);
    } catch (error) {
      await officeAlert({ _id: visit.poolId }, 'Maintenance visits not booked', error.message);
      return null;
    }
  }
  const firstDay = localToUtc(
    addCalendarDays(localDateISO(new Date(visit.scheduledAt), env.timezone), 1),
    '00:00',
    env.timezone,
  );
  const base = current.calendar?.length ? current.calendarFrom : current.startDate;
  if (base && new Date(base).getTime() === firstDay.getTime()) return null;
  try {
    const moved = await replaceSchedule(
      current,
      current.calendar?.length ? { calendarFrom: firstDay } : { startDate: firstDay },
      'Installation date changed',
      { cancelAll: true },
    );
    await notify(
      c.customerId,
      'VISIT_RESCHEDULED',
      'Maintenance visits updated',
      `Your maintenance visits now start on ${localDateISO(firstDay, env.timezone)}, the day after the installation`,
      'Contract',
      c.id,
    );
    return moved;
  } catch (error) {
    await officeAlert(
      { _id: visit.poolId },
      'Maintenance visits not moved',
      `The installation date changed but the maintenance visits could not follow (${error.message}). Move them by hand.`,
    );
    return null;
  }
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
  // Installed later than booked: the maintenance visits start the day after the real installation.
  if (
    !c.installationCompletedAt &&
    localDateISO(new Date(), env.timezone) > localDateISO(visit.scheduledAt, env.timezone)
  )
    await alignMaintenanceToInstallation({
      type: 'INSTALLATION',
      contractId: visit.contractId,
      poolId: visit.poolId,
      status: visit.status,
      scheduledAt: new Date(),
    });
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
  // The machines sold with the plan are installed now: their warranty starts today.
  if (!completed.alreadyCompleted) {
    const warrantyEndsAt = await warrantyEndFrom(completed.now);
    await Equipment.updateMany(
      { contractId: c._id, installedAt: null },
      {
        $set: {
          installedAt: completed.now,
          addedByVisitId: visit._id,
          ...(warrantyEndsAt ? { warrantyEndsAt } : {}),
        },
      },
    );
    const missing = await Equipment.countDocuments({
      contractId: c._id,
      status: 'ACTIVE',
      $or: [{ model: { $in: [null, ''] } }, { serialNumber: { $in: [null, ''] } }],
    });
    if (missing)
      await officeAlert(
        { _id: visit.poolId },
        'Machine details missing',
        `${missing} machine(s) installed without model or serial number. Add them on the pool's equipment so warranty claims can be checked.`,
      );
  }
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
