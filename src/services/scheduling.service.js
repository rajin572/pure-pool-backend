import mongoose from 'mongoose';
import { Visit, TechnicianProfile, Pool, Schedule, Contract, User } from '../models/index.js';
import { AppError } from '../errors/app-error.js';
import { env } from '../config/env.js';
import {
  formatLocal,
  localToUtc,
  localDateISO,
  localDayBounds,
  addCalendarDays,
} from '../utils/time.js';
import { calendarDays } from '../utils/visit-calendar.js';
const madridDay = (date) =>
  new Intl.DateTimeFormat('en-US', { timeZone: env.timezone, weekday: 'short' }).format(date);
const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// Not employed, marked unavailable by the office, or on leave: never bookable, not even for an emergency.
const isAway = (profile, when, until) =>
  !profile.active ||
  profile.unavailable ||
  profile.leaves.some((l) => new Date(l.from) < until && new Date(l.to) >= when);
export function hasShift(profile, when, durationMinutes = 60) {
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) return false;
  const until = new Date(when.getTime() + durationMinutes * 60000);
  if (localDateISO(when, env.timezone) !== localDateISO(until, env.timezone)) return false;
  const wd = days.indexOf(madridDay(when));
  if (!profile.workingDays.includes(wd) || isAway(profile, when, until)) return false;
  const local = new Intl.DateTimeFormat('en-GB', {
    timeZone: env.timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(when);
  const finish = new Intl.DateTimeFormat('en-GB', {
    timeZone: env.timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(until);
  return local >= profile.shiftStart && finish <= profile.shiftEnd;
}
// `ignoreShift` is for emergencies: the office may send someone at night, on a day off or on a
// holiday. Leave, overlapping visits and the daily capacity still count.
export async function checkCapacity(
  technicianId,
  when,
  excludeId,
  durationMinutes = 60,
  session = null,
  { ignoreShift = false } = {},
) {
  if (
    !(await User.exists({
      _id: technicianId,
      role: 'TECHNICIAN',
      accountStatus: 'APPROVED',
    }).session(session))
  )
    throw new AppError(409, 'Approved technician required');
  const p = await TechnicianProfile.findOne({ userId: technicianId }).session(session);
  const free =
    p &&
    (ignoreShift
      ? !isAway(p, when, new Date(when.getTime() + durationMinutes * 60000))
      : hasShift(p, when, durationMinutes));
  if (!free)
    throw new AppError(
      409,
      ignoreShift
        ? 'Technician is on leave or unavailable'
        : 'Technician unavailable or outside shift',
    );
  const { start, end } = localDayBounds(when, env.timezone);
  const q = {
    technicianId,
    scheduledAt: { $gte: start, $lt: end },
    status: { $nin: ['CANCELLED', 'MISSED'] },
  };
  if (excludeId) q._id = { $ne: excludeId };
  const existing = await Visit.find(q)
    .select('scheduledAt plannedDurationMinutes')
    .session(session);
  const n = existing.length;
  if (
    existing.some(
      (v) =>
        v.scheduledAt < new Date(when.getTime() + durationMinutes * 60000) &&
        new Date(v.scheduledAt.getTime() + v.plannedDurationMinutes * 60000) > when,
    )
  )
    throw new AppError(409, 'Technician has an overlapping visit');
  if (n >= p.dailyCapacity) throw new AppError(409, 'Technician daily capacity reached');
  return { profile: p, count: n };
}
export async function assignVisit(visit, techId, source = 'MANUAL', { ignoreShift = false } = {}) {
  let assigned;
  await mongoose.connection.transaction(async (session) => {
    // Serialize assignment decisions per technician so concurrent jobs cannot exceed capacity.
    await TechnicianProfile.updateOne(
      { userId: techId },
      { $inc: { assignmentRevision: 1 } },
      { session },
    );
    assigned = await Visit.findById(visit.id).session(session);
    if (!assigned || !['SCHEDULED', 'ASSIGNED'].includes(assigned.status))
      throw new AppError(409, 'Only scheduled or assigned visits may be assigned');
    if (source === 'AUTO' && assigned.technicianId)
      throw new AppError(409, 'Visit already assigned');
    await checkCapacity(
      techId,
      assigned.scheduledAt,
      assigned.id,
      assigned.plannedDurationMinutes,
      session,
      { ignoreShift },
    );
    assigned.technicianId = techId;
    assigned.assignmentSource = source;
    assigned.status = 'ASSIGNED';
    assigned.lastStatusAt = new Date();
    await assigned.save({ session });
    if (assigned.serviceRequestId)
      await mongoose
        .model('ServiceRequest')
        .updateOne(
          { _id: assigned.serviceRequestId },
          { $set: { technicianId: techId } },
          { session },
        );
  });
  visit.set(assigned.toObject());
  return visit;
}
const radians = (d) => (d * Math.PI) / 180;
export function distanceKm(a, b) {
  if (
    !a ||
    !b ||
    !Number.isFinite(a.lat) ||
    !Number.isFinite(a.lng) ||
    !Number.isFinite(b.lat) ||
    !Number.isFinite(b.lng)
  )
    return Infinity;
  const dLat = radians(b.lat - a.lat),
    dLon = radians(b.lng - a.lng);
  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}
export function nearestSequence(stops) {
  if (!stops.length) return [];
  const remaining = [...stops].sort((a, b) => new Date(a.scheduledAt) - new Date(b.scheduledAt));
  const ordered = [remaining.shift()];
  while (remaining.length) {
    const curr = ordered.at(-1);
    let best = 0,
      bestD = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const d = distanceKm(curr.location, remaining[i].location);
      if (d < bestD) {
        best = i;
        bestD = d;
      }
    }
    ordered.push(remaining.splice(best, 1)[0]);
  }
  return ordered;
}
export async function autoAssign(visits) {
  const profiles = await TechnicianProfile.find({ active: true, unavailable: false });
  // Installers (client 23 Dec 2026) take the installation jobs; technicians the regular visits.
  // A company with no installer yet keeps sending installations to its technicians.
  const installers = profiles.filter((p) => p.kind === 'INSTALLER');
  const technicians = profiles.filter((p) => p.kind !== 'INSTALLER');
  const results = [];
  for (const visit of visits) {
    if (visit.technicianId) {
      results.push({ id: visit.id, status: 'already_assigned' });
      continue;
    }
    const target = await Pool.findById(visit.poolId).populate('propertyId');
    // A technician the office took off this visit (ill, on holiday, unavailable) is not chosen again.
    const excluded = new Set(
      (visit.replans || [])
        .filter((r) => r.fromTechnicianId && /^TECHNICIAN_/.test(r.reasonCode || ''))
        .map((r) => String(r.fromTechnicianId)),
    );
    const all = [];
    const team = visit.type === 'INSTALLATION' && installers.length ? installers : technicians;
    for (const profile of team) {
      if (excluded.has(String(profile.userId))) continue;
      if (!hasShift(profile, visit.scheduledAt, visit.plannedDurationMinutes)) continue;
      let current;
      try {
        current = await checkCapacity(
          profile.userId,
          visit.scheduledAt,
          visit.id,
          visit.plannedDurationMinutes,
        );
      } catch (error) {
        if (error.status !== 409) throw error;
        continue;
      }
      const bounds = localDayBounds(visit.scheduledAt, env.timezone);
      const prev = await Visit.find({
        technicianId: profile.userId,
        scheduledAt: { $gte: bounds.start, $lt: bounds.end },
        status: { $nin: ['CANCELLED', 'MISSED'] },
      })
        .limit(20)
        .populate({ path: 'poolId', populate: 'propertyId' });
      const dist = Math.min(
        ...[...prev.map((v) => v.poolId?.propertyId?.location), profile.baseLocation]
          .map((loc) => distanceKm(target?.propertyId?.location, loc))
          .filter(Number.isFinite),
      );
      all.push({ profile, load: current.count, distance: Number.isFinite(dist) ? dist : 99999 });
    }
    all.sort((a, b) => a.load - b.load || a.distance - b.distance);
    const queue = async (reason) => {
      await Visit.updateOne(
        { _id: visit.id, technicianId: null },
        { $set: { autoAssignAttemptedAt: new Date(), autoAssignReason: reason } },
      );
      results.push({ id: visit.id, status: 'manual_queue', reason });
    };
    if (!all.length) {
      await queue('No available technician with capacity');
      continue;
    }
    let assigned = false;
    // Try the best candidate first, then the next ones if a concurrent booking took the slot.
    for (const candidate of all.slice(0, 3)) {
      try {
        await assignVisit(visit, candidate.profile.userId, 'AUTO');
        await Visit.updateOne(
          { _id: visit.id },
          { $set: { autoAssignAttemptedAt: new Date() }, $unset: { autoAssignReason: 1 } },
        );
        results.push({ id: visit.id, status: 'assigned', technicianId: candidate.profile.userId });
        assigned = true;
        break;
      } catch (e) {
        if (e.status !== 409) throw e;
        if (e.message === 'Visit already assigned' || /Only scheduled/.test(e.message)) {
          results.push({ id: visit.id, status: 'already_assigned' });
          assigned = true;
          break;
        }
      }
    }
    if (!assigned) await queue('Technicians became unavailable during assignment');
  }
  return results;
}
/**
 * The technician who will look after a pool on its weekday and time ("same technician, same day
 * each week"): a technician (not an installer) who works that day and hour, with the fewest pools,
 * then the nearest. Null when nobody fits; the visits are then assigned one by one.
 */
export async function pickPrimaryTechnician(pool, weekDay, startTime, serviceMinutes = 60) {
  const profiles = await TechnicianProfile.find({
    active: true,
    unavailable: false,
    kind: { $ne: 'INSTALLER' },
    workingDays: weekDay,
  });
  const [h, m] = String(startTime || '09:00')
    .split(':')
    .map(Number);
  const endMinutes = h * 60 + m + serviceMinutes;
  const finish = `${String(Math.floor(endMinutes / 60)).padStart(2, '0')}:${String(endMinutes % 60).padStart(2, '0')}`;
  const fitting = profiles.filter((p) => p.shiftStart <= startTime && finish <= p.shiftEnd);
  if (!fitting.length) return null;
  const approved = new Set(
    (
      await User.find({
        _id: { $in: fitting.map((p) => p.userId) },
        role: 'TECHNICIAN',
        accountStatus: 'APPROVED',
      }).select('_id')
    ).map((u) => String(u._id)),
  );
  const property = await mongoose.model('Property').findById(pool.propertyId).select('location');
  const ranked = [];
  for (const p of fitting) {
    if (!approved.has(String(p.userId))) continue;
    const load = await Pool.countDocuments({ primaryTechnicianId: p.userId });
    const distance = distanceKm(property?.location, p.baseLocation);
    ranked.push({ id: p.userId, load, distance: Number.isFinite(distance) ? distance : 99999 });
  }
  ranked.sort((a, b) => a.load - b.load || a.distance - b.distance);
  return ranked[0]?.id || null;
}

// Idempotent generation from active schedules; future horizon bounded to prevent runaway bulk creation.
export async function generateVisits(schedule, horizonDays = 30) {
  if (!schedule.active) return { created: 0 };
  if (!Number.isInteger(horizonDays) || horizonDays > 366 || horizonDays < 1)
    throw new AppError(400, 'horizonDays must be 1..366');
  const pool = await Pool.findById(schedule.poolId);
  const contract = await Contract.findById(schedule.contractId);
  if (!contract || contract.status !== 'ACTIVE') return { created: 0, reason: 'Contract inactive' };
  // Visits are booked as soon as the plan is paid (client 23 Dec 2026); after the installation, the
  // pool's maintenance switch decides.
  const bookedAtPayment =
    contract.kind === 'INSTALLATION' &&
    !!contract.paymentConfirmedAt &&
    !contract.installationCompletedAt;
  if (!pool || (!pool.maintenanceActive && !bookedAtPayment))
    return { created: 0, reason: 'Maintenance inactive' };
  if (String(contract.poolId) !== String(pool.id))
    throw new AppError(409, 'Schedule contract does not cover pool');
  const calendar = schedule.calendar?.length ? schedule.calendar : null;
  if (schedule.frequency === 'CUSTOM' && !calendar)
    throw new AppError(422, 'Custom recurrence requires an explicit supported frequency');
  if (!Number.isInteger(schedule.weekDay) || schedule.weekDay < 0 || schedule.weekDay > 6)
    throw new AppError(422, 'Valid schedule weekday required');
  const startAt = new Date(
    Math.max(
      Date.now(),
      new Date(schedule.startDate || Date.now()).getTime(),
      new Date(contract.startsAt).getTime(),
    ),
  );
  const endAt = new Date(
    Math.min(
      Date.now() + horizonDays * 86400000,
      new Date(schedule.endDate || contract.endsAt).getTime(),
      new Date(contract.endsAt).getTime(),
    ),
  );
  if (!Number.isFinite(startAt.getTime()) || !Number.isFinite(endAt.getTime()))
    throw new AppError(422, 'Contract and schedule dates required');
  const startISO = localDateISO(startAt, env.timezone),
    anchorISO = localDateISO(schedule.startDate || startAt, env.timezone);
  const anchor = new Date(`${anchorISO}T00:00:00Z`).getTime();
  let days;
  if (calendar) {
    // The whole term's days, from the same inputs every time; only those in the window are made.
    // The schedule's own end, so a later change of the contract never reshuffles the days
    // (a term change rebuilds the schedule instead).
    const termEnd = new Date(schedule.endDate || contract.endsAt);
    days = calendarDays({
      calendar,
      fromISO: localDateISO(schedule.calendarFrom || schedule.startDate || startAt, env.timezone),
      toISO: localDateISO(termEnd, env.timezone),
      weekDay: schedule.weekDay,
    });
  } else {
    days = [];
    for (let n = 0; n <= horizonDays + 1; n++) {
      const day = addCalendarDays(startISO, n);
      const date = new Date(`${day}T12:00:00Z`);
      if (date.getUTCDay() !== schedule.weekDay) continue;
      const dayDiff = Math.round((new Date(`${day}T00:00:00Z`).getTime() - anchor) / 86400000);
      if (schedule.frequency === 'FORTNIGHTLY' && Math.floor(dayDiff / 7) % 2 !== 0) continue;
      days.push(day);
    }
  }
  // Slots already used: a visit moved to another day or time keeps its old slot taken.
  const taken = new Set();
  for (const v of await Visit.find({ scheduleId: schedule.id })
    .select('scheduledAt slotAt rescheduledFrom replans.fromScheduledAt')
    .lean()) {
    for (const t of [
      v.scheduledAt,
      v.slotAt,
      v.rescheduledFrom,
      ...(v.replans || []).map((r) => r.fromScheduledAt),
    ])
      if (t) taken.add(new Date(t).getTime());
  }
  let created = 0;
  for (const day of days) {
    let visitAt;
    try {
      visitAt = localToUtc(day, schedule.startTime || '09:00', env.timezone);
    } catch {
      continue;
    }
    if (visitAt < startAt || visitAt > endAt) continue;
    if (taken.has(visitAt.getTime())) continue;
    const result = await Visit.updateOne(
      { scheduleId: schedule.id, scheduledAt: visitAt },
      {
        $setOnInsert: {
          poolId: pool.id,
          customerId: pool.customerId,
          contractId: contract.id,
          type: 'MAINTENANCE',
          scheduledAt: visitAt,
          slotAt: visitAt,
          plannedDurationMinutes: schedule.serviceMinutes,
          status: 'SCHEDULED',
          assignmentSource: 'MANUAL',
        },
      },
      { upsert: true },
    ).catch((error) => {
      if (error.code === 11000) return { upsertedCount: 0 };
      throw error;
    });
    if (result.upsertedCount) {
      created++;
      if (schedule.technicianId) {
        const visit = await Visit.findById(result.upsertedId);
        try {
          await assignVisit(visit, schedule.technicianId, 'PRIMARY');
        } catch (err) {
          if (err.status !== 409) throw err;
        }
      }
    }
  }
  return { created };
}

/**
 * Moves the rest of a term to new settings (another weekday or time, or a new first day after the
 * installation moved). From tomorrow on, visits that have not started are cancelled and the rest of
 * the term is booked again on a new schedule; the technician stays. Everything is put back if it fails.
 */
export async function replaceSchedule(current, changes, cancelReason, { cancelAll = false } = {}) {
  const contract = await Contract.findById(current.contractId);
  if (!contract?.endsAt) throw new AppError(409, 'Contract term missing');
  const from = localToUtc(
    addCalendarDays(localDateISO(new Date(), env.timezone), 1),
    '00:00',
    env.timezone,
  );
  const pool = await Pool.findById(current.poolId).select('maintenanceEndAt primaryTechnicianId');
  const termEnd = changes.endDate || current.endDate || pool?.maintenanceEndAt || contract.endsAt;
  // Claim the schedule: of two changes at the same moment, only one moves the visits.
  const claimed = await Schedule.findOneAndUpdate(
    { _id: current._id, active: true },
    { $set: { active: false, endDate: from } },
    { new: true },
  );
  if (!claimed) throw new AppError(409, 'The visits are being changed; try again');
  // `cancelAll`: also the not-started visits before tomorrow (e.g. before an installation that
  // has not happened yet).
  const toCancel = await Visit.find({
    scheduleId: current._id,
    ...(cancelAll ? {} : { scheduledAt: { $gte: from } }),
    status: { $in: ['SCHEDULED', 'ASSIGNED'] },
  })
    .select('_id status')
    .lean();
  const now = new Date();
  await Visit.updateMany(
    { _id: { $in: toCancel.map((v) => v._id) } },
    {
      $set: {
        status: 'CANCELLED',
        cancelReason,
        cancelReasonCode: 'RESCHEDULING',
        cancelledAt: now,
        lastStatusAt: now,
      },
    },
  );
  let next = null;
  try {
    const firstDay =
      changes.calendarFrom ||
      changes.startDate ||
      current.calendarFrom ||
      current.startDate ||
      from;
    next = await Schedule.create({
      poolId: current.poolId,
      contractId: current.contractId,
      planId: current.planId,
      technicianId: current.technicianId || pool?.primaryTechnicianId,
      frequency: current.frequency,
      weekDay: current.weekDay,
      startTime: current.startTime,
      serviceMinutes: current.serviceMinutes,
      ...(current.calendar?.length ? { calendar: current.calendar, calendarFrom: firstDay } : {}),
      ...changes,
      startDate: new Date(Math.max(from.getTime(), new Date(firstDay).getTime())),
      endDate: termEnd,
    });
    // The whole rest of the term, as activation does (the worker may be switched off).
    const generated = await generateVisits(next, 366);
    await Pool.updateOne({ _id: current.poolId }, { $set: { scheduleId: next._id } });
    return { schedule: next, cancelled: toCancel.length, created: generated.created ?? 0 };
  } catch (error) {
    if (next) {
      await Visit.deleteMany({ scheduleId: next._id, status: { $in: ['SCHEDULED', 'ASSIGNED'] } });
      await Schedule.deleteOne({ _id: next._id });
    }
    for (const status of ['SCHEDULED', 'ASSIGNED']) {
      const ids = toCancel.filter((v) => v.status === status).map((v) => v._id);
      if (ids.length)
        await Visit.updateMany(
          { _id: { $in: ids } },
          {
            $set: { status, lastStatusAt: now },
            $unset: { cancelReason: 1, cancelReasonCode: 1, cancelledAt: 1 },
          },
        );
    }
    await Schedule.updateOne(
      { _id: current._id },
      { $set: { active: true, endDate: current.endDate ?? null } },
    );
    throw error;
  }
}

/**
 * The office changed the contract's dates before the installation: the visits booked at payment
 * follow the new term (none before its start, none after its end).
 */
export async function realignScheduleToTerm(contract) {
  const current = await Schedule.findOne({ contractId: contract._id, active: true });
  if (!current || !contract.startsAt || !contract.endsAt) return null;
  const startDay = localToUtc(localDateISO(contract.startsAt, env.timezone), '00:00', env.timezone);
  const calendar = current.calendar?.length;
  const base = calendar ? current.calendarFrom : current.startDate;
  const firstDay = new Date(Math.max(base ? new Date(base).getTime() : 0, startDay.getTime()));
  return replaceSchedule(
    current,
    {
      endDate: contract.endsAt,
      ...(calendar ? { calendarFrom: firstDay } : { startDate: firstDay }),
    },
    'Contract dates changed',
    { cancelAll: true },
  );
}
