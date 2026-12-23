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
    for (const profile of profiles) {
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
// Idempotent generation from active schedules; future horizon bounded to prevent runaway bulk creation.
export async function generateVisits(schedule, horizonDays = 30) {
  if (!schedule.active) return { created: 0 };
  if (!Number.isInteger(horizonDays) || horizonDays > 366 || horizonDays < 1)
    throw new AppError(400, 'horizonDays must be 1..366');
  const pool = await Pool.findById(schedule.poolId);
  if (!pool?.maintenanceActive) return { created: 0, reason: 'Maintenance inactive' };
  const contract = await Contract.findById(schedule.contractId);
  if (!contract || contract.status !== 'ACTIVE') return { created: 0, reason: 'Contract inactive' };
  if (String(contract.poolId) !== String(pool.id))
    throw new AppError(409, 'Schedule contract does not cover pool');
  if (schedule.frequency === 'CUSTOM')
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
  let created = 0;
  for (let n = 0; n <= horizonDays + 1; n++) {
    const day = addCalendarDays(startISO, n);
    const date = new Date(`${day}T12:00:00Z`);
    if (date.getUTCDay() !== schedule.weekDay) continue;
    const dayDiff = Math.round((new Date(`${day}T00:00:00Z`).getTime() - anchor) / 86400000);
    if (schedule.frequency === 'FORTNIGHTLY' && Math.floor(dayDiff / 7) % 2 !== 0) continue;
    let visitAt;
    try {
      visitAt = localToUtc(day, schedule.startTime || '09:00', env.timezone);
    } catch {
      continue;
    }
    if (visitAt < startAt || visitAt > endAt) continue;
    const result = await Visit.updateOne(
      { scheduleId: schedule.id, scheduledAt: visitAt },
      {
        $setOnInsert: {
          poolId: pool.id,
          customerId: pool.customerId,
          contractId: contract.id,
          type: 'MAINTENANCE',
          scheduledAt: visitAt,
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
