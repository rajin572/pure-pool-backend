import mongoose from 'mongoose';
import { isOffice } from '../config/roles.js';
import { queryPage } from '../utils/pagination.js';
import {
  Visit,
  User,
  Pool,
  Contract,
  Quote,
  VisitReport,
  ServiceRequest,
  Schedule,
  PendingCharge,
  Equipment,
  CatalogItem,
  TechnicianProfile,
} from '../models/index.js';
import { office } from './shared/access.js';
import { AppError } from '../errors/app-error.js';
import {
  assignVisit,
  autoAssign,
  nearestSequence,
  generateVisits,
  hasShift,
  checkCapacity,
  distanceKm,
} from './scheduling.service.js';
import { audit, notify, notifyOffice } from './shared/activity.js';
import { localDayBounds, localToUtc, localDateISO, addCalendarDays } from '../utils/time.js';
import { env } from '../config/env.js';
import { completeInstallation, alignMaintenanceToInstallation } from './activation.service.js';
import { getPolicy } from './shared/policy.js';
import { waterRanges, evaluateReadings, readingKey } from './shared/water.js';
import { applyExtraVisitAllowance } from './billing.service.js';
import { autoIssueRepairBalance } from './sales.service.js';
import { day } from '../utils/pdf.js';
import { letterheadPdf, localTime, parties } from './shared/documents.js';

const DONE = ['SUBMITTED', 'COMPLETED'];
const poolPopulate = {
  path: 'poolId',
  select:
    'name photos propertyId poolType volumeM3 length width depth waterType surfaceType shape accessInstructions',
  populate: { path: 'propertyId', select: 'name address city postalCode location' },
};

const dayRange = (query) => {
  const filter = {};
  try {
    if (query.date) {
      const { start, end } = localDayBounds(query.date, env.timezone);
      filter.$gte = start;
      filter.$lt = end;
    }
    if (query.from) filter.$gte = localToUtc(query.from.slice(0, 10), '00:00', env.timezone);
    if (query.to)
      filter.$lt = localToUtc(addCalendarDays(query.to.slice(0, 10), 1), '00:00', env.timezone);
  } catch {
    throw new AppError(422, 'Invalid date filter');
  }
  return Object.keys(filter).length ? filter : null;
};

export const customerVisits = async (context) => {
  const filter = isOffice(context.user)
    ? {}
    : context.user.role === 'TECHNICIAN'
      ? { technicianId: context.user._id }
      : { customerId: context.user._id };
  const q = context.query;
  if (q.poolId) filter.poolId = q.poolId;
  if (q.status) filter.status = { $in: q.status.split(',') };
  if (q.type) filter.type = { $in: q.type.split(',') };
  if (isOffice(context.user)) {
    if (q.customerId) filter.customerId = q.customerId;
    if (q.technicianId) filter.technicianId = q.technicianId;
    if (q.unassigned === 'true') filter.technicianId = null;
  }
  const range = dayRange(q);
  if (range) filter.scheduledAt = range;
  const { page, limit } = queryPage(context);
  const sort = q.sort === 'asc' ? { scheduledAt: 1 } : { scheduledAt: -1 };
  const [data, total] = await Promise.all([
    Visit.find(filter)
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .populate(poolPopulate)
      .populate('customerId', 'name phone')
      .populate('technicianId', 'name avatarUrl')
      .lean(),
    Visit.countDocuments(filter),
  ]);
  return { data, meta: { page, limit, total } };
};

// Technician "Service details" / Back Office visit drawer.
export const visitDetails = async (context) => {
  const v = await Visit.findById(context.params.id)
    .populate(poolPopulate)
    .populate('customerId', 'name phone email avatarUrl')
    .populate('technicianId', 'name phone avatarUrl');
  if (!v) throw new AppError(404, 'Visit not found');
  const role = context.user.role;
  if (
    !isOffice(context.user) &&
    !(role === 'TECHNICIAN' && String(v.technicianId?._id) === String(context.user.id)) &&
    !(role === 'CUSTOMER' && String(v.customerId?._id) === String(context.user.id))
  )
    throw new AppError(403, 'Forbidden');
  const poolId = v.poolId?._id;
  const [report, previous, equipment, pool, ranges] = await Promise.all([
    VisitReport.findOne({ visitId: v._id }),
    VisitReport.find({ poolId, visitId: { $ne: v._id }, status: { $in: ['APPROVED', 'TO_CHECK'] } })
      .sort('-createdAt')
      .limit(3)
      .populate('technicianId', 'name'),
    Equipment.find({ poolId, status: { $in: ['ACTIVE', 'REPAIR_NEEDED'] } }),
    Pool.findById(poolId).select('notes equipmentNotes'),
    waterRanges(),
  ]);
  const customer = role === 'CUSTOMER';
  if (customer && report && report.status !== 'APPROVED')
    return { data: { visit: v, report: null } };
  const last = previous[0];
  const lastValues = {};
  for (const r of [...previous].reverse())
    for (const w of r.waterReadings || []) (lastValues[readingKey(w.name)] ||= []).push(w.value);
  const now = new Date();
  return {
    data: {
      visit: v,
      timeOnSiteMinutes: v.startedAt
        ? Math.round(((v.fieldCompletedAt || now) - v.startedAt) / 60000)
        : null,
      lastVisit: last
        ? {
            date: last.createdAt,
            technician: last.technicianId?.name,
            readings: evaluateReadings(last.waterReadings, ranges),
          }
        : null,
      lastValues,
      waterRanges: ranges,
      equipment: equipment.map((e) => ({
        ...e.toObject(),
        warrantyStatus: !e.warrantyEndsAt
          ? 'UNKNOWN'
          : e.warrantyEndsAt >= now
            ? 'VALID'
            : 'EXPIRED',
      })),
      officeNote: customer ? undefined : [v.notes, pool?.notes].filter(Boolean).join('\n') || null,
      equipmentNotes: pool?.equipmentNotes,
      report: report ? (customer ? await customerReportDetail(report) : report) : null,
      firstVisit: !(await Visit.exists({ poolId, _id: { $ne: v._id }, status: 'COMPLETED' })),
    },
  };
};

// New job category -> business visit type (type drives payment/maintenance rules).
const categoryType = (category, quoteId) =>
  ({
    MAINTENANCE: 'MAINTENANCE',
    CHEMICAL_TREATMENT: 'EXTRA',
    ALGAE_TREATMENT: 'EXTRA',
    CLEANING: 'EXTRA',
    EQUIPMENT_REPAIR: quoteId ? 'REPAIR' : 'EXTRA',
    INSPECTION: 'INSPECTION',
    INSTALLATION: 'INSTALLATION',
    EMERGENCY: 'EMERGENCY',
    OTHER: 'EXTRA',
  })[category];

export const createVisit = async (context) => {
  office(context.user);
  const b = context.body;
  const p = await Pool.findById(b.poolId);
  if (!p) throw new AppError(404, 'Pool not found');
  const type = b.type || (b.category ? categoryType(b.category, b.quoteId) : 'INSPECTION');
  if (
    type === 'MAINTENANCE' &&
    (!p.maintenanceActive ||
      !p.maintenanceStartAt ||
      new Date(b.scheduledAt) < p.maintenanceStartAt ||
      new Date(b.scheduledAt) > p.maintenanceEndAt)
  )
    throw new AppError(409, 'Maintenance inactive');
  let installationContract = null;
  if (type === 'INSTALLATION') {
    installationContract = await Contract.findOne({
      poolId: p.id,
      kind: 'INSTALLATION',
      status: 'ACTIVE',
      paymentConfirmedAt: { $exists: true, $ne: null },
    }).sort('-createdAt');
    if (!installationContract)
      throw new AppError(409, 'Paid installation contract required before scheduling installation');
  }
  let repairQuote;
  if (b.quoteId) {
    repairQuote = await Quote.findOne({
      _id: b.quoteId,
      poolId: p.id,
      kind: 'REPAIR',
      status: 'ACCEPTED',
    });
    if (!repairQuote || type !== 'REPAIR')
      throw new AppError(409, 'Accepted repair quote for this pool required');
  }
  const activeContract =
    installationContract ||
    (await Contract.findOne({ poolId: p.id, status: 'ACTIVE' }).sort('-startsAt'));
  const v = await Visit.create({
    poolId: p.id,
    customerId: p.customerId,
    quoteId: repairQuote?.id,
    contractId: activeContract?.id,
    scheduledAt: b.scheduledAt,
    type,
    category: b.category || (type === 'INSTALLATION' ? 'INSTALLATION' : undefined),
    urgency: b.urgency || 'NORMAL',
    title: b.title,
    plannedDurationMinutes: b.plannedDurationMinutes || 60,
    notes: b.notes,
    lastStatusAt: new Date(),
  });
  let assignment = null;
  if (b.technicianId) {
    try {
      await assignVisit(v, b.technicianId, 'MANUAL');
      assignment = { status: 'assigned', technicianId: b.technicianId };
    } catch (error) {
      await Visit.deleteOne({ _id: v._id });
      throw error;
    }
  } else if (b.autoAssign) {
    [assignment] = await autoAssign([v]);
  }
  // "Job created — assigned to …": the technician is told about the new job.
  if (assignment?.status === 'assigned')
    await notify(
      assignment.technicianId,
      'JOB_ASSIGNED',
      'New job assigned',
      v.title || v.category || v.type,
      'Visit',
      v._id,
    );
  await audit(context.user, 'VISIT_CREATE', 'Visit', v.id);
  // The maintenance visits booked at payment start the day after the installation.
  if (type === 'INSTALLATION') await alignMaintenanceToInstallation(v);
  return { data: { ...(await Visit.findById(v.id)).toObject(), assignment }, created: true };
};

export const assign = async (context) => {
  office(context.user);
  const v = await Visit.findById(context.params.id);
  if (!v) throw new AppError(404, 'Visit not found');
  if (['COMPLETED', 'CANCELLED'].includes(v.status))
    throw new AppError(409, 'Cannot reassign completed/cancelled visit');
  const previous = v.technicianId;
  await assignVisit(v, context.body.technicianId);
  await audit(context.user, 'VISIT_ASSIGN', 'Visit', v.id);
  if (v.serviceRequestId)
    await ServiceRequest.updateOne(
      { _id: v.serviceRequestId, status: { $in: ['NEW', 'ASSIGNED'] } },
      {
        $set: {
          status: 'ASSIGNED',
          technicianId: context.body.technicianId,
          visitId: v._id,
          assignedBy: context.user._id,
          assignedAt: new Date(),
        },
      },
    );
  // "Job assigned — they've been notified".
  await notify(
    context.body.technicianId,
    'JOB_ASSIGNED',
    'New job assigned',
    v.title || v.type,
    'Visit',
    v._id,
  );
  if (previous && String(previous) !== String(context.body.technicianId))
    await notify(
      previous,
      'JOB_UNASSIGNED',
      'Job moved to another technician',
      v.title || v.type,
      'Visit',
      v._id,
    );
  return { data: v };
};

/*
 * "Could not go ahead" (client document, 22 December 2026): the office records why a visit cannot
 * happen as planned (technician ill or on holiday, weather, no access...) and gives it to another
 * technician and/or another time. Without a new technician, a technician-related reason releases
 * the visit to automatic assignment; other reasons keep the technician.
 */
const TECHNICIAN_REASONS = ['TECHNICIAN_SICK', 'TECHNICIAN_HOLIDAY', 'TECHNICIAN_UNAVAILABLE'];
export const replanVisit = async (context) => {
  office(context.user);
  const b = context.body;
  const v = await Visit.findById(context.params.id);
  if (!v) throw new AppError(404, 'Visit not found');
  if (!['SCHEDULED', 'ASSIGNED'].includes(v.status))
    throw new AppError(409, 'Only visits that have not started can be moved');
  if (b.reasonCode === 'OTHER' && !b.reason?.trim()) throw new AppError(422, 'Write the reason');
  const before = {
    technicianId: v.technicianId,
    scheduledAt: v.scheduledAt,
    rescheduledFrom: v.rescheduledFrom,
    status: v.status,
  };
  const when = b.scheduledAt ? new Date(b.scheduledAt) : v.scheduledAt;
  const newTech =
    b.technicianId && String(b.technicianId) !== String(v.technicianId || '')
      ? b.technicianId
      : null;
  if (newTech && !(await TechnicianProfile.exists({ userId: newTech, active: true })))
    throw new AppError(422, 'Technician not found');
  // Keeping the same technician at a new time must still fit their day.
  if (!newTech && v.technicianId && !TECHNICIAN_REASONS.includes(b.reasonCode) && b.scheduledAt) {
    try {
      await checkCapacity(v.technicianId, when, v.id, v.plannedDurationMinutes);
    } catch (error) {
      if (error.status !== 409) throw error;
      if (!b.force)
        throw new AppError(
          409,
          `${error.message}. Send force=true to save anyway.`,
          'VISIT_CONFLICT',
        );
    }
  }
  v.replans.push({
    at: new Date(),
    by: context.user._id,
    reasonCode: b.reasonCode,
    reason: b.reason?.trim() || undefined,
    fromTechnicianId: v.technicianId,
    fromScheduledAt: v.scheduledAt,
  });
  if (b.scheduledAt && when.getTime() !== new Date(v.scheduledAt).getTime()) {
    v.rescheduledFrom = v.scheduledAt;
    v.scheduledAt = when;
  }
  const releases = !newTech && TECHNICIAN_REASONS.includes(b.reasonCode) && v.technicianId;
  if (releases) {
    v.technicianId = undefined;
    v.status = 'SCHEDULED';
    v.assignmentSource = 'MANUAL';
    v.autoAssignAttemptedAt = undefined;
    v.autoAssignReason = undefined;
  }
  v.lastStatusAt = new Date();
  await v.save();
  if (newTech) {
    try {
      await assignVisit(v, newTech);
    } catch (error) {
      // Put the visit back as it was: nothing half-done.
      v.replans.pop();
      v.technicianId = before.technicianId;
      v.scheduledAt = before.scheduledAt;
      v.rescheduledFrom = before.rescheduledFrom;
      v.status = before.status;
      await v.save();
      throw error;
    }
  }
  const fresh = await Visit.findById(v.id);
  const timeText = localTime(fresh.scheduledAt);
  if (String(before.scheduledAt) !== String(fresh.scheduledAt))
    await alignMaintenanceToInstallation(fresh);
  if (String(before.scheduledAt) !== String(fresh.scheduledAt))
    await notify(
      v.customerId,
      'VISIT_RESCHEDULED',
      'Visit time changed',
      `New time: ${timeText}`,
      'Visit',
      v._id,
    );
  if (before.technicianId && String(before.technicianId) !== String(fresh.technicianId || ''))
    await notify(
      before.technicianId,
      'JOB_UNASSIGNED',
      'Job moved to another technician',
      v.title || v.type,
      'Visit',
      v._id,
    );
  if (newTech)
    await notify(
      newTech,
      'JOB_ASSIGNED',
      'New job assigned',
      `${v.title || v.type} · ${timeText}`,
      'Visit',
      v._id,
    );
  await audit(context.user, 'VISIT_REPLAN', 'Visit', v.id, before, {
    technicianId: fresh.technicianId,
    scheduledAt: fresh.scheduledAt,
    reasonCode: b.reasonCode,
    reason: b.reason,
  });
  return {
    data: fresh,
    meta: releases ? { released: true, message: 'Released to automatic assignment' } : undefined,
  };
};

/*
 * Schedule drawer "Change time". Keeps the technician; if the new slot clashes with the
 * technician's shift, capacity or another visit the call returns 409 VISIT_CONFLICT with the
 * reason, and `force: true` saves anyway ("you can still save").
 */
export const rescheduleVisit = async (context) => {
  office(context.user);
  const v = await Visit.findById(context.params.id);
  if (!v) throw new AppError(404, 'Visit not found');
  if (!['SCHEDULED', 'ASSIGNED'].includes(v.status))
    throw new AppError(409, 'Only visits that have not started can be moved');
  const when = new Date(context.body.scheduledAt);
  const duration = context.body.plannedDurationMinutes || v.plannedDurationMinutes;
  let warning = null;
  if (v.technicianId) {
    try {
      await checkCapacity(v.technicianId, when, v.id, duration);
    } catch (error) {
      if (error.status !== 409) throw error;
      if (!context.body.force)
        throw new AppError(
          409,
          `${error.message}. Send force=true to save anyway.`,
          'VISIT_CONFLICT',
        );
      warning = error.message;
    }
  }
  const before = v.scheduledAt;
  v.rescheduledFrom = before;
  v.scheduledAt = when;
  v.plannedDurationMinutes = duration;
  v.lastStatusAt = new Date();
  await v.save();
  const day = when.toISOString().slice(0, 16).replace('T', ' ');
  await notify(
    v.customerId,
    'VISIT_RESCHEDULED',
    'Visit time changed',
    `New time: ${day} UTC`,
    'Visit',
    v._id,
  );
  if (v.technicianId)
    await notify(
      v.technicianId,
      'VISIT_RESCHEDULED',
      'Visit time changed',
      `New time: ${day} UTC`,
      'Visit',
      v._id,
    );
  await audit(
    context.user,
    'VISIT_RESCHEDULE',
    'Visit',
    v.id,
    { scheduledAt: before },
    { scheduledAt: when, warning },
  );
  await alignMaintenanceToInstallation(v);
  return { data: v, meta: { warning } };
};

// "Visit cancelled — Undo". Restores a cancelled visit that has not happened yet.
export const restoreVisit = async (context) => {
  office(context.user);
  const v = await Visit.findById(context.params.id);
  if (!v) throw new AppError(404, 'Visit not found');
  if (v.status !== 'CANCELLED') throw new AppError(409, 'Visit is not cancelled');
  if (v.scheduledAt < new Date())
    throw new AppError(409, 'The visit time has passed; create a new job');
  v.status = v.technicianId ? 'ASSIGNED' : 'SCHEDULED';
  v.cancelReason = undefined;
  v.cancelReasonCode = undefined;
  v.cancelledAt = undefined;
  v.lastStatusAt = new Date();
  await v.save();
  if (v.serviceRequestId)
    await ServiceRequest.updateOne(
      { _id: v.serviceRequestId, status: 'NEW' },
      {
        $set: {
          status: v.technicianId ? 'ASSIGNED' : 'NEW',
          visitId: v._id,
          technicianId: v.technicianId,
        },
      },
    );
  await notify(v.customerId, 'VISIT_RESTORED', 'Visit back on the schedule', '', 'Visit', v._id);
  if (v.technicianId)
    await notify(
      v.technicianId,
      'VISIT_RESTORED',
      'Visit back on your schedule',
      '',
      'Visit',
      v._id,
    );
  await audit(context.user, 'VISIT_RESTORE', 'Visit', v.id);
  return { data: v };
};

// "Auto-assign all": explicit IDs, a whole local day, or every unassigned job in the horizon.
export const bulkAssign = async (context) => {
  office(context.user);
  const ids = context.body.visitIds;
  let visits;
  if (ids?.length) {
    visits = await Visit.find({
      _id: { $in: ids },
      status: { $in: ['SCHEDULED', 'ASSIGNED'] },
    }).sort('scheduledAt');
  } else {
    const filter = { status: 'SCHEDULED', technicianId: null, scheduledAt: { $gte: new Date() } };
    if (context.body.date) {
      const range = dayRange({ date: context.body.date });
      filter.scheduledAt = { $gte: new Date(Math.max(Date.now(), range.$gte)), $lt: range.$lt };
    } else filter.scheduledAt.$lte = new Date(Date.now() + env.autoAssignHorizonDays * 86400000);
    visits = await Visit.find(filter).sort('scheduledAt').limit(100);
  }
  const results = await autoAssign(visits);
  return {
    data: {
      results,
      assigned: results.filter((r) => r.status === 'assigned').length,
      manualQueue: results.filter((r) => r.status === 'manual_queue').length,
    },
  };
};

/*
 * Assignment suggestions for the "Assign technician & time" step: availability (shift, leave,
 * working day), daily capacity, current workload and distance to that day's other stops or
 * the technician's base. No zone restriction (designer #2).
 * `emergency=true` also offers technicians who are off shift, flagged with `outsideShift`.
 */
export const technicianSuggestions = async (context) => {
  office(context.user);
  const q = context.query;
  let pool, when, duration, excludeId;
  if (q.visitId) {
    const v = await Visit.findById(q.visitId);
    if (!v) throw new AppError(404, 'Visit not found');
    pool = await Pool.findById(v.poolId).populate('propertyId');
    when = v.scheduledAt;
    duration = v.plannedDurationMinutes;
    excludeId = v.id;
  } else {
    if (!q.poolId || !q.scheduledAt)
      throw new AppError(422, 'poolId and scheduledAt (or visitId) required');
    pool = await Pool.findById(q.poolId).populate('propertyId');
    when = new Date(q.scheduledAt);
    duration = Number(q.durationMinutes) || 60;
  }
  if (!pool) throw new AppError(404, 'Pool not found');
  if (Number.isNaN(when.getTime())) throw new AppError(422, 'Invalid scheduledAt');
  const target = pool.propertyId?.location;
  const emergency = q.emergency === 'true';
  const profiles = await TechnicianProfile.find({ active: true }).populate(
    'userId',
    'name avatarUrl accountStatus',
  );
  const { start, end } = localDayBounds(when, env.timezone);
  const rows = [];
  for (const profile of profiles) {
    if (!profile.userId) continue;
    const outsideShift = !hasShift(profile, when, duration);
    let available = true,
      reason = null,
      count = await Visit.countDocuments({
        technicianId: profile.userId._id,
        scheduledAt: { $gte: start, $lt: end },
        status: { $nin: ['CANCELLED', 'MISSED'] },
        ...(excludeId ? { _id: { $ne: excludeId } } : {}),
      });
    try {
      if (outsideShift && !emergency) throw new AppError(409, 'Off or outside shift');
      count = (
        await checkCapacity(profile.userId._id, when, excludeId, duration, null, {
          ignoreShift: emergency,
        })
      ).count;
    } catch (error) {
      if (error.status !== 409) throw error;
      available = false;
      reason = error.message;
    }
    const stops = await Visit.find({
      technicianId: profile.userId._id,
      scheduledAt: { $gte: start, $lt: end },
      status: { $nin: ['CANCELLED', 'MISSED'] },
    })
      .select('poolId')
      .populate({
        path: 'poolId',
        select: 'propertyId',
        populate: { path: 'propertyId', select: 'location' },
      })
      .limit(30);
    const candidates = [
      ...stops.map((s) => s.poolId?.propertyId?.location),
      profile.baseLocation,
      profile.lastLocation,
    ].filter(Boolean);
    const distance = Math.min(...candidates.map((loc) => distanceKm(target, loc)));
    rows.push({
      technicianId: profile.userId._id,
      profileId: profile._id,
      kind: profile.kind || 'TECHNICIAN',
      name: profile.userId.name,
      avatarUrl: profile.userId.avatarUrl,
      area: profile.area,
      specialties: profile.specialties,
      available,
      reason,
      outsideShift,
      load: {
        assigned: count,
        capacity: profile.dailyCapacity,
        hasRoom: count < profile.dailyCapacity,
      },
      distanceKm: Number.isFinite(distance) ? Math.round(distance * 10) / 10 : null,
    });
  }
  rows.sort(
    (a, b) =>
      Number(b.available) - Number(a.available) ||
      Number(a.outsideShift) - Number(b.outsideShift) ||
      (a.distanceKm ?? 1e6) - (b.distanceKm ?? 1e6) ||
      a.load.assigned - b.load.assigned,
  );
  if (rows[0]?.available) rows[0].suggested = true;
  return { data: rows };
};

// Back Office "Schedule" day board: unassigned jobs + each technician's ordered day.
export const scheduleBoard = async (context) => {
  office(context.user);
  const date = context.query.date || localDateISO(new Date(), env.timezone);
  const range = dayRange({ date });
  const start = range.$gte,
    end = range.$lt;
  const visitFilter = { scheduledAt: { $gte: start, $lt: end }, status: { $nin: ['CANCELLED'] } };
  if (context.query.search) {
    const rx = new RegExp(context.query.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const [customers, pools, techs] = await Promise.all([
      User.find({ role: 'CUSTOMER', name: rx }).distinct('_id'),
      Pool.find({ name: rx }).distinct('_id'),
      User.find({ role: 'TECHNICIAN', name: rx }).distinct('_id'),
    ]);
    visitFilter.$or = [
      { customerId: { $in: customers } },
      { poolId: { $in: pools } },
      { technicianId: { $in: techs } },
    ];
  }
  const [visits, newRequests, profiles] = await Promise.all([
    Visit.find(visitFilter)
      .sort('scheduledAt')
      .populate(poolPopulate)
      .populate('customerId', 'name')
      .populate('technicianId', 'name avatarUrl'),
    ServiceRequest.find({ status: 'NEW' })
      .sort('-createdAt')
      .limit(50)
      .populate('customerId', 'name')
      .populate({
        path: 'poolId',
        select: 'name propertyId',
        populate: { path: 'propertyId', select: 'address city' },
      }),
    TechnicianProfile.find({ active: true }).populate('userId', 'name avatarUrl'),
  ]);
  const unassigned = visits.filter((v) => !v.technicianId && v.status === 'SCHEDULED');
  const byTech = new Map();
  for (const v of visits.filter((x) => x.technicianId)) {
    const k = String(v.technicianId._id);
    if (!byTech.has(k)) byTech.set(k, []);
    byTech.get(k).push(v);
  }
  const technicians = profiles
    .filter((p) => p.userId)
    .map((p) => {
      const own = byTech.get(String(p.userId._id)) || [];
      const ordered = nearestSequence(
        own.map((visit) => ({
          visit,
          location: visit.poolId?.propertyId?.location,
          scheduledAt: visit.scheduledAt,
        })),
      ).map((x, i) => ({ sequence: i + 1, visit: x.visit }));
      return {
        technicianId: p.userId._id,
        name: p.userId.name,
        avatarUrl: p.userId.avatarUrl,
        area: p.area,
        workingToday: hasShift(p, new Date(start.getTime() + 12 * 3600000), 1),
        done: own.filter((v) => DONE.includes(v.status)).length,
        total: own.filter((v) => v.status !== 'MISSED').length,
        capacity: p.dailyCapacity,
        visits: ordered,
      };
    })
    .filter((t) => t.visits.length || t.workingToday);
  return {
    data: {
      date,
      unassigned,
      requestsToSchedule: newRequests,
      technicians,
      counts: {
        total: visits.length,
        done: visits.filter((v) => DONE.includes(v.status)).length,
        unassigned: unassigned.length + newRequests.length,
      },
    },
  };
};

// Full calendar: visit counts per local day for a month or range.
export const scheduleCalendar = async (context) => {
  const from = context.query.from || localDateISO(new Date(), env.timezone).slice(0, 8) + '01';
  const to = context.query.to || addCalendarDays(from, 41);
  const range = dayRange({ from, to });
  const filter = { scheduledAt: range, status: { $nin: ['CANCELLED'] } };
  if (context.user.role === 'TECHNICIAN') filter.technicianId = context.user._id;
  else if (!isOffice(context.user)) filter.customerId = context.user._id;
  else if (context.query.technicianId) filter.technicianId = context.query.technicianId;
  const visits = await Visit.find(filter).select('scheduledAt status technicianId').lean();
  const days = {};
  for (const v of visits) {
    const d = localDateISO(v.scheduledAt, env.timezone);
    days[d] ||= { date: d, total: 0, done: 0, unassigned: 0 };
    days[d].total++;
    if (DONE.includes(v.status)) days[d].done++;
    if (!v.technicianId) days[d].unassigned++;
  }
  return {
    data: { from, to, days: Object.values(days).sort((a, b) => a.date.localeCompare(b.date)) },
  };
};

export const route = async (context) => {
  const techId = isOffice(context.user) ? context.params.technicianId : context.user.id;
  if (!isOffice(context.user) && context.user.role !== 'TECHNICIAN')
    throw new AppError(403, 'Forbidden');
  if (context.query.weekStart && context.query.date)
    throw new AppError(422, 'Choose date or weekStart, not both');
  const weekly = context.query.weekStart !== undefined;
  let start, end, startDate;
  try {
    if (weekly) {
      startDate = context.query.weekStart;
      start = localToUtc(startDate, '00:00', env.timezone);
      end = localToUtc(addCalendarDays(startDate, 7), '00:00', env.timezone);
    } else ({ start, end } = localDayBounds(context.query.date || Date.now(), env.timezone));
  } catch {
    throw new AppError(422, 'Invalid route date');
  }
  const visits = await Visit.find({
    technicianId: techId,
    scheduledAt: { $gte: start, $lt: end },
    status: { $nin: ['CANCELLED', 'MISSED'] },
  })
    .sort({ scheduledAt: 1, _id: 1 })
    .populate({ path: 'poolId', populate: 'propertyId' })
    .populate('customerId', 'name phone');
  const order = (items) =>
    nearestSequence(
      items.map((visit) => ({
        visit,
        location: visit.poolId?.propertyId?.location,
        scheduledAt: visit.scheduledAt,
      })),
    ).map((item, index) => ({ sequence: index + 1, visit: item.visit }));
  if (!weekly) return { data: order(visits) };
  return {
    data: {
      weekStart: startDate,
      weekEndExclusive: addCalendarDays(startDate, 7),
      timezone: env.timezone,
      days: Array.from({ length: 7 }, (_, index) => {
        const date = addCalendarDays(startDate, index);
        return {
          date,
          visits: order(
            visits.filter((visit) => localDateISO(visit.scheduledAt, env.timezone) === date),
          ),
        };
      }),
    },
  };
};

export const visitStatus = async (context) => {
  const v = await Visit.findById(context.params.id);
  if (!v) throw new AppError(404, 'Not found');
  if (!isOffice(context.user) && String(v.technicianId) !== String(context.user.id))
    throw new AppError(403, 'Not your visit');
  const transitions = {
    SCHEDULED: ['ASSIGNED', 'CANCELLED'],
    ASSIGNED: ['EN_ROUTE', 'IN_PROGRESS', 'CANCELLED', 'MISSED'],
    EN_ROUTE: ['IN_PROGRESS', 'CANCELLED', 'MISSED'],
    IN_PROGRESS: ['SUBMITTED', 'CANCELLED'],
    SUBMITTED: ['COMPLETED'],
    COMPLETED: [],
    CANCELLED: [],
    MISSED: [],
  };
  if (!transitions[v.status].includes(context.body.status))
    throw new AppError(409, 'Invalid visit transition');
  if (context.body.status === 'ASSIGNED')
    throw new AppError(409, 'Use the technician assignment action');
  if (context.body.status === 'SUBMITTED')
    throw new AppError(409, 'Use the report submission action');
  if (!isOffice(context.user) && context.body.status === 'CANCELLED')
    throw new AppError(403, 'Office cancellation required');
  if (context.body.status === 'COMPLETED') {
    if (!isOffice(context.user)) throw new AppError(403, 'Office approval required');
    if (!(await VisitReport.exists({ visitId: v.id, status: 'APPROVED' })))
      throw new AppError(409, 'Report approval required before visit completion');
  }
  const fromStatus = v.status;
  v.status = context.body.status;
  v.lastStatusAt = new Date();
  if (context.body.reason) v.cancelReason = context.body.reason;
  if (v.status === 'CANCELLED') {
    v.cancelReasonCode = context.body.reasonCode || 'OTHER';
    v.cancelledAt = new Date();
    v.cancelledFromStatus = fromStatus;
    // "The customer will be notified."
    await notify(
      v.customerId,
      'VISIT_CANCELLED',
      'Visit cancelled',
      v.cancelReason || '',
      'Visit',
      v._id,
    );
    if (v.technicianId)
      await notify(
        v.technicianId,
        'VISIT_CANCELLED',
        'Visit removed from your schedule',
        v.title || '',
        'Visit',
        v._id,
      );
  }
  if (v.status === 'EN_ROUTE') {
    v.enRouteAt = new Date();
    await notify(
      v.customerId,
      'TECHNICIAN_EN_ROUTE',
      'Your technician is on the way',
      '',
      'Visit',
      v.id,
    );
  }
  if (v.status === 'IN_PROGRESS') {
    v.startedAt = new Date();
    if (v.serviceRequestId)
      await ServiceRequest.updateOne(
        { _id: v.serviceRequestId, status: 'ASSIGNED' },
        { $set: { status: 'IN_PROGRESS' } },
      );
  }
  if (v.status === 'COMPLETED') v.completedAt = new Date();
  if (v.status === 'MISSED')
    await notifyOffice(
      'VISIT_MISSED',
      'Visit missed',
      v.title || 'A visit was marked as missed',
      'Visit',
      v._id,
    );
  if (v.status === 'CANCELLED' && v.serviceRequestId)
    await ServiceRequest.updateOne(
      { _id: v.serviceRequestId, status: { $in: ['ASSIGNED', 'IN_PROGRESS'] } },
      { $set: { status: 'NEW', visitId: null, technicianId: null } },
    );
  await v.save();
  return { data: v };
};

export const completeInstallationVisit = async (context) => {
  const visit = await Visit.findById(context.params.id);
  if (!visit) throw new AppError(404, 'Visit not found');
  if (
    !isOffice(context.user) &&
    !(context.user.role === 'TECHNICIAN' && String(visit.technicianId) === String(context.user.id))
  )
    throw new AppError(403, 'Assigned technician required');
  if (
    !(await VisitReport.exists({
      visitId: visit.id,
      status: { $in: ['TO_CHECK', 'APPROVED'] },
    }))
  )
    throw new AppError(409, 'Submitted report required');
  return { data: await completeInstallation(visit, context.user) };
};

export const createSchedule = async (context) => {
  office(context.user);
  const p = await Pool.findById(context.body.poolId);
  if (!p) throw new AppError(404, 'Pool not found');
  if (!p.maintenanceActive) throw new AppError(409, 'Maintenance not active');
  const c = await Contract.findOne({
    ...(context.body.contractId ? { _id: context.body.contractId } : {}),
    poolId: p.id,
    status: 'ACTIVE',
  }).sort('-startsAt');
  if (!c) throw new AppError(409, 'Active contract required');
  const existing = await Schedule.findOne({ poolId: p.id, contractId: c.id, active: true });
  const start = new Date(context.body.startDate || new Date(Math.max(Date.now(), c.startsAt))),
    end = new Date(context.body.endDate || c.endsAt);
  if (start < c.startsAt || end > c.endsAt || end <= start)
    throw new AppError(422, 'Schedule must fit within contract term');
  if (
    context.body.technicianId &&
    !(await User.exists({ _id: context.body.technicianId, role: 'TECHNICIAN' }))
  )
    throw new AppError(422, 'Technician not found');
  let s;
  if (existing) {
    if (!context.body.replace)
      throw new AppError(409, 'Active schedule already exists for contract');
    // Customer page "Set up schedule" when one exists: future unassigned/assigned visits of
    // the old pattern are cancelled and regenerated from the new pattern.
    await Visit.updateMany(
      {
        scheduleId: existing._id,
        scheduledAt: { $gte: new Date() },
        status: { $in: ['SCHEDULED', 'ASSIGNED'] },
      },
      { $set: { status: 'CANCELLED', cancelReason: 'Schedule changed', lastStatusAt: new Date() } },
    );
    existing.active = false;
    existing.endDate = new Date();
    await existing.save();
  }
  s = await Schedule.create({
    poolId: p.id,
    contractId: c.id,
    planId: c.planId,
    technicianId: context.body.technicianId || p.primaryTechnicianId,
    frequency: context.body.frequency,
    weekDay: context.body.weekDay,
    startTime: context.body.startTime,
    startDate: start,
    endDate: end,
    serviceMinutes: context.body.serviceMinutes || 60,
  });
  p.scheduleId = s.id;
  p.preferredVisitWeekDay = s.weekDay;
  p.preferredVisitTime = s.startTime;
  if (context.body.technicianId) p.primaryTechnicianId = context.body.technicianId;
  await p.save();
  const generated = context.body.generate === false ? null : await generateVisits(s, 35);
  await audit(context.user, 'SCHEDULE_CREATE', 'Schedule', s.id);
  return { data: { ...s.toObject(), generated }, created: true };
};

export const schedules = async (context) => {
  const f = isOffice(context.user)
    ? context.query.poolId
      ? { poolId: context.query.poolId }
      : {}
    : context.user.role === 'TECHNICIAN'
      ? { technicianId: context.user.id }
      : {
          poolId: {
            $in: await Pool.distinct('_id', { customerId: context.user.id }),
          },
        };
  if (context.query.active === 'true') f.active = true;
  return {
    data: await Schedule.find(f)
      .sort('-createdAt')
      .limit(100)
      .populate('technicianId', 'name')
      .populate('poolId', 'name'),
  };
};

export const generate = async (context) => {
  office(context.user);
  const s = await Schedule.findById(context.params.id);
  if (!s) throw new AppError(404, 'Not found');
  return { data: await generateVisits(s, Number(context.body.horizonDays || 30)) };
};

/* ------------------------------ Reports ------------------------------ */

async function chemicalAllowances(chemicals, poolId, session) {
  const policy = await getPolicy('chemicalAllowancePolicy', session);
  const pool = await Pool.findById(poolId).select('volumeM3').session(session);
  const catalog = await CatalogItem.find({ kind: 'CHEMICAL' }).session(session);
  const byName = new Map(catalog.map((c) => [c.name.toLowerCase(), c]));
  const scale = Math.max(1, Number(pool?.volumeM3 || 0) / Number(policy.referenceVolumeM3 || 50));
  for (const chemical of chemicals) {
    const rule = policy.allowances?.[chemical.name];
    let allowance;
    if (rule) {
      if (rule.unit === chemical.unit && Number.isFinite(rule.quantity) && rule.quantity >= 0)
        allowance = rule.quantity;
    } else {
      const item = byName.get(String(chemical.name).toLowerCase());
      if (item && item.unit === chemical.unit && Number.isFinite(item.defaultQuantity))
        allowance =
          Math.round(item.defaultQuantity * scale * Number(policy.toleranceMultiplier || 1) * 100) /
          100;
      if (item && !chemical.catalogItemId) chemical.catalogItemId = item._id;
    }
    chemical.allowanceQuantity = allowance;
    chemical.excessReviewStatus = 'INCLUDED';
  }
  return policy;
}

// Automatic review flags for the Back Office "Visit reports" list.
async function reportFlags(report, visit, session) {
  const policy = await getPolicy('reportFlagPolicy', session);
  const ranges = await waterRanges(session);
  const flags = [];
  for (const r of evaluateReadings(report.waterReadings, ranges)) {
    if (r.status === 'WARNING' || r.status === 'BAD')
      flags.push({
        code: `${r.key.toUpperCase()}_${r.direction}`,
        severity: r.status === 'BAD' ? 'HIGH' : 'MEDIUM',
        message: `${r.name} is ${r.direction === 'LOW' ? 'low' : 'high'} — ${r.value}${r.unit ? ' ' + r.unit : ''}, should be ${r.range.goodFrom} to ${r.range.goodTo}`,
      });
  }
  if (
    report.beforePhotos.length < policy.minPhotosEach ||
    report.afterPhotos.length < policy.minPhotosEach
  )
    flags.push({ code: 'FEW_PHOTOS', severity: 'MEDIUM', message: 'Not enough photos' });
  if (
    Number.isFinite(report.durationMinutes) &&
    visit.type !== 'INSTALLATION' &&
    report.durationMinutes < policy.shortVisitMinutes
  )
    flags.push({
      code: 'SHORT_VISIT',
      severity: 'MEDIUM',
      message: `Very short visit (${report.durationMinutes} min)`,
    });
  if (policy.flagIdenticalReadings && report.waterReadings?.length >= 2) {
    const previous = await VisitReport.findOne({
      poolId: report.poolId,
      _id: { $ne: report._id },
      status: { $in: ['APPROVED', 'TO_CHECK'] },
    })
      .sort('-createdAt')
      .session(session);
    const key = (rs) =>
      JSON.stringify(
        [...(rs || [])]
          .map((w) => [readingKey(w.name), Number(w.value)])
          .sort((a, b) => a[0].localeCompare(b[0])),
      );
    if (
      previous?.waterReadings?.length &&
      key(previous.waterReadings) === key(report.waterReadings)
    )
      flags.push({
        code: 'IDENTICAL_READINGS',
        severity: 'MEDIUM',
        message: 'Readings identical to last visit',
      });
  }
  if (report.chemicals.some((c) => c.excessReviewStatus === 'PENDING_REVIEW'))
    flags.push({
      code: 'CHEMICAL_EXCESS',
      severity: 'MEDIUM',
      message: 'Chemical use above allowance',
    });
  return flags;
}

const REPORT_FIELDS = [
  'waterReadings',
  'beforePhotos',
  'afterPhotos',
  'checklist',
  'chemicals',
  'parts',
  'equipmentChanges',
  'customerNotes',
  'recommendation',
  'internalNotes',
];

// Technician app saves each step (photos, readings, work done ...) before final submission.
export const saveReportDraft = async (context) => {
  const v = await Visit.findById(context.params.id);
  if (!v) throw new AppError(404, 'Visit not found');
  if (!isOffice(context.user) && String(v.technicianId) !== String(context.user.id))
    throw new AppError(403, 'Forbidden');
  if (v.status !== 'IN_PROGRESS') throw new AppError(409, 'Visit must be in progress');
  let r = await VisitReport.findOne({ visitId: v.id });
  if (r && !['DRAFT', 'SENT_BACK'].includes(r.status))
    throw new AppError(409, 'Report already submitted');
  if (!r) r = new VisitReport({ visitId: v.id, poolId: v.poolId, technicianId: v.technicianId });
  for (const k of REPORT_FIELDS) if (context.body[k] !== undefined) r[k] = context.body[k];
  // Show the technician each chemical's allowance before the final submit.
  if (r.chemicals.length) await chemicalAllowances(r.chemicals, v.poolId);
  if (r.status !== 'SENT_BACK') r.status = 'DRAFT';
  await r.save();
  return { data: r };
};

export const submitReport = async (context) => saveVisitReport(context);

const saveVisitReport = async (context, officeCreated = false) =>
  mongoose.connection.transaction(async (session) => {
    const v = await Visit.findById(context.params.id).session(session);
    if (!v) throw new AppError(404, 'Visit not found');
    if (officeCreated && !v.technicianId)
      throw new AppError(409, 'Assigned visit must be in progress');
    if (!isOffice(context.user) && String(v.technicianId) !== String(context.user.id))
      throw new AppError(403, 'Forbidden');
    if (!['IN_PROGRESS', 'SUBMITTED'].includes(v.status))
      throw new AppError(409, 'Visit must be in progress');
    let r = await VisitReport.findOne({ visitId: v.id }).session(session);
    if (officeCreated && r && r.status !== 'DRAFT')
      throw new AppError(409, 'Visit already has a report');
    if (r && r.status !== 'SENT_BACK' && r.status !== 'DRAFT')
      throw new AppError(409, 'Report already submitted');
    if (!r)
      r = new VisitReport({
        visitId: v.id,
        poolId: v.poolId,
        technicianId: v.technicianId,
      });
    for (const k of REPORT_FIELDS) if (context.body[k] !== undefined) r[k] = context.body[k];
    if (!r.beforePhotos.length || !r.afterPhotos.length)
      throw new AppError(422, 'Before and after photos required');
    const chemicalPolicy = await chemicalAllowances(r.chemicals, v.poolId, session);
    if (chemicalPolicy.enabled === true) {
      for (const chemical of r.chemicals) {
        const allowed = Number(chemical.allowanceQuantity);
        if (!Number.isFinite(allowed) || allowed < 0) continue;
        if (chemical.quantity > allowed) {
          if (!chemical.reason) throw new AppError(422, 'Reason required for excess chemicals');
          chemical.excessReviewStatus = 'PENDING_REVIEW';
          const catalogItem = chemical.catalogItemId
            ? await CatalogItem.findById(chemical.catalogItemId).session(session)
            : null;
          await PendingCharge.findOneAndUpdate(
            {
              reportId: r.id,
              kind: 'CHEMICAL_EXCESS',
              reason: `${chemical.name}: ${chemical.reason}`,
            },
            {
              $setOnInsert: {
                poolId: r.poolId,
                visitId: v.id,
                contractId: v.contractId,
                quantity: chemical.quantity,
                allowance: allowed,
                unit: chemical.unit,
                amount: catalogItem?.unitPrice
                  ? Math.round((chemical.quantity - allowed) * catalogItem.unitPrice * 100) / 100
                  : undefined,
                evidence: [...r.beforePhotos, ...r.afterPhotos].map((x) => x.url),
                status: 'PENDING_REVIEW',
              },
            },
            { upsert: true, session },
          );
        }
      }
    }
    const now = new Date();
    r.durationMinutes = v.startedAt
      ? Math.max(0, Math.round((now - v.startedAt) / 60000))
      : undefined;
    r.flags = await reportFlags(r, v, session);
    if (!officeCreated) r.version++;
    r.status = 'TO_CHECK';
    r.submittedAt = now;
    r.history.push({
      at: now,
      by: context.user.id,
      action: officeCreated ? 'OFFICE_CREATED' : 'SUBMITTED',
      snapshot: { version: r.version },
    });
    await r.save({ session });
    v.status = 'SUBMITTED';
    v.lastStatusAt = now;
    v.fieldCompletedAt ??= now;
    await v.save({ session });
    const reviewers = await User.find({
      role: { $in: ['ADMIN', 'MANAGER', 'BACK_OFFICE'] },
      accountStatus: 'APPROVED',
    })
      .select('_id')
      .limit(30)
      .session(session);
    for (const reviewer of reviewers)
      await notify(
        reviewer.id,
        'REPORT_SUBMITTED',
        'Visit report awaiting review',
        r.flags.length
          ? r.flags.map((f) => f.message).join('; ')
          : 'A technician submitted service evidence.',
        'VisitReport',
        r.id,
        session,
      );
    if (officeCreated)
      await audit(context.user, 'OFFICE_REPORT_CREATE', 'VisitReport', r.id, {}, {}, {}, session);
    return { data: r };
  });

const reading = (r, key) => r?.waterReadings?.find((w) => readingKey(w.name) === key)?.value;

export const reports = async (context) => {
  const filter = isOffice(context.user)
    ? {}
    : context.user.role === 'TECHNICIAN'
      ? { technicianId: context.user.id }
      : {
          poolId: {
            $in: await Pool.distinct('_id', { customerId: context.user.id }),
          },
          status: 'APPROVED',
        };
  if (context.query.status && (isOffice(context.user) || context.user.role === 'TECHNICIAN'))
    filter.status = context.query.status;
  if (context.query.poolId) filter.poolId = context.query.poolId;
  if (context.query.flagged === 'true') filter['flags.0'] = { $exists: true };
  const { page, limit } = queryPage({ query: { limit: 100, ...context.query } });
  const rows = await VisitReport.find(filter)
    .sort('-updatedAt')
    .skip((page - 1) * limit)
    .limit(limit)
    .populate('technicianId', 'name')
    .populate({
      path: 'poolId',
      select: 'name customerId',
      populate: { path: 'customerId', select: 'name' },
    })
    .populate('visitId', 'scheduledAt type category title startedAt fieldCompletedAt');
  const profiles = await TechnicianProfile.find({
    userId: { $in: rows.map((r) => r.technicianId?._id).filter(Boolean) },
  }).select('userId jobTitle');
  const titles = new Map(profiles.map((p) => [String(p.userId), p.jobTitle]));
  const counts = isOffice(context.user)
    ? Object.fromEntries(
        (await VisitReport.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }])).map((c) => [
          c._id,
          c.n,
        ]),
      )
    : undefined;
  const summary = (x) => ({
    date: x.visitId?.scheduledAt,
    visitType: x.visitId?.type,
    visitCategory: x.visitId?.category,
    technicianName: x.technicianId?.name,
    technicianTitle: titles.get(String(x.technicianId?._id)),
    poolName: x.poolId?.name,
    customerName: x.poolId?.customerId?.name,
    ph: reading(x, 'ph'),
    chlorine: reading(x, 'chlorine'),
    alkalinity: reading(x, 'alkalinity'),
    temperature: reading(x, 'temperature'),
    photoCount: (x.beforePhotos?.length || 0) + (x.afterPhotos?.length || 0),
  });
  return {
    data: rows.map((x) =>
      context.user.role === 'CUSTOMER'
        ? { ...customerReport(x), ...summary(x) }
        : { ...x.toObject(), ...summary(x) },
    ),
    meta: { page, limit, counts },
  };
};

const customerReport = (x) => ({
  id: x.id,
  visitId: x.visitId?._id || x.visitId,
  poolId: x.poolId?._id || x.poolId,
  status: x.status,
  waterReadings: x.waterReadings,
  beforePhotos: x.beforePhotos,
  afterPhotos: x.afterPhotos,
  checklist: x.checklist,
  chemicals: x.chemicals?.map((c) => ({ name: c.name, quantity: c.quantity, unit: c.unit })),
  parts: x.parts?.map((p) => ({ name: p.name, quantity: p.quantity, unit: p.unit })),
  customerNotes: x.customerNotes,
  recommendation: x.status === 'APPROVED' ? x.recommendation || '' : undefined,
  durationMinutes: x.durationMinutes,
  approvedAt: x.approvedAt,
  updatedAt: x.updatedAt,
});

// Customer History details: adds technician, arrival/departure and a short line per chemical.
const customerReportDetail = async (x) => {
  const visit = await Visit.findById(x.visitId)
    .select('technicianId startedAt fieldCompletedAt completedAt')
    .populate('technicianId', 'name avatarUrl');
  const ids = (x.chemicals || []).map((c) => c.catalogItemId).filter(Boolean);
  const items = ids.length ? await CatalogItem.find({ _id: { $in: ids } }).select('metadata') : [];
  const described = new Map(items.map((i) => [String(i.id), i.metadata?.description]));
  const base = customerReport(x);
  return {
    ...base,
    technician: visit?.technicianId
      ? { name: visit.technicianId.name, avatarUrl: visit.technicianId.avatarUrl }
      : null,
    arrivedAt: visit?.startedAt || null,
    departedAt: visit?.fieldCompletedAt || visit?.completedAt || null,
    chemicals: base.chemicals?.map((c, i) => {
      const own = described.get(String(x.chemicals[i].catalogItemId));
      return {
        ...c,
        description:
          typeof own === 'string' && own.trim() ? own : `${c.name} added to balance the water`,
      };
    }),
  };
};

// Branded A4 report for the owning customer (approved only) and the office.
export const reportPdf = async (context) => {
  const r = await VisitReport.findById(context.params.id);
  if (!r) throw new AppError(404, 'Not found');
  if (context.user.role === 'CUSTOMER') {
    if (
      r.status !== 'APPROVED' ||
      !(await Pool.exists({ _id: r.poolId, customerId: context.user.id }))
    )
      throw new AppError(403, 'Forbidden');
  } else if (!isOffice(context.user)) throw new AppError(403, 'Forbidden');
  const [view, pool] = await Promise.all([
    customerReportDetail(r),
    Pool.findById(r.poolId).select('customerId'),
  ]);
  const clock = (value) => localTime(value, { timeStyle: 'short' });
  const list = (heading, rows, empty) => [
    { type: 'heading', text: heading },
    ...(rows?.length ? rows : [{ text: empty }]),
  ];
  const line = (x, value) => ({
    type: 'row',
    left: x.name,
    right: `${value} ${x.unit || ''}`.trim(),
  });
  return {
    file: await letterheadPdf({ title: 'Informe de servicio' }, async (company) => [
      { type: 'title', text: 'Informe de servicio' },
      {
        type: 'subtitle',
        text: `Fecha: ${day(view.arrivedAt || r.createdAt)} | Técnico: ${view.technician?.name || '—'} | Llegada: ${clock(view.arrivedAt)} | Salida: ${clock(view.departedAt)} | Duración: ${view.durationMinutes ?? '—'} min`,
      },
      await parties(company, { customerId: pool?.customerId, poolId: r.poolId }),
      ...list(
        'Lecturas del agua',
        view.waterReadings?.map((w) => line(w, w.value)),
        'Sin lecturas registradas.',
      ),
      ...list(
        'Tareas',
        view.checklist?.map((t) => ({ text: `${t.done ? '[x]' : '[  ]'} ${t.task}` })),
        'Sin tareas registradas.',
      ),
      ...list(
        'Productos químicos',
        view.chemicals?.flatMap((c) => [line(c, c.quantity), { text: `   ${c.description}` }]),
        'No se añadieron productos.',
      ),
      ...(view.parts?.length
        ? list(
            'Piezas',
            view.parts.map((p) => line(p, p.quantity)),
          )
        : []),
      ...(view.customerNotes
        ? [{ type: 'heading', text: 'Notas' }, { text: view.customerNotes }]
        : []),
      ...(r.recommendation
        ? [{ type: 'heading', text: 'Recomendación' }, { text: r.recommendation }]
        : []),
    ]),
    filename: `service-report-${r.id}.pdf`,
  };
};

export const reportDetails = async (context) => {
  const r = await VisitReport.findById(context.params.id);
  if (!r) throw new AppError(404, 'Not found');
  if (
    !isOffice(context.user) &&
    !(context.user.role === 'TECHNICIAN' && String(r.technicianId) === String(context.user.id)) &&
    !(
      context.user.role === 'CUSTOMER' &&
      r.status === 'APPROVED' &&
      (await Pool.exists({ _id: r.poolId, customerId: context.user.id }))
    )
  )
    throw new AppError(403, 'Forbidden');
  if (context.user.role === 'CUSTOMER') return { data: await customerReportDetail(r) };
  const [visit, history, ranges] = await Promise.all([
    Visit.findById(r.visitId)
      .populate('technicianId', 'name')
      .populate({
        path: 'poolId',
        select: 'name customerId',
        populate: { path: 'customerId', select: 'name' },
      }),
    VisitReport.find({
      poolId: r.poolId,
      createdAt: { $lte: r.createdAt },
      status: { $in: ['APPROVED', 'TO_CHECK'] },
    })
      .sort('-createdAt')
      .limit(7)
      .select('waterReadings createdAt'),
    waterRanges(),
  ]);
  const previous = history.find((h) => String(h._id) !== String(r._id));
  const readings = evaluateReadings(r.waterReadings, ranges).map((row) => {
    const last = previous?.waterReadings?.find((w) => readingKey(w.name) === row.key)?.value;
    return {
      ...row,
      lastVisit: last ?? null,
      change: Number.isFinite(last) ? Math.round((row.value - last) * 100) / 100 : null,
      lastSix: history
        .filter((h) => String(h._id) !== String(r._id))
        .slice(0, 6)
        .map((h) => h.waterReadings.find((w) => readingKey(w.name) === row.key)?.value ?? null)
        .reverse(),
    };
  });
  const position = await VisitReport.countDocuments({
    status: r.status,
    updatedAt: { $gt: r.updatedAt },
  });
  return {
    data: {
      ...r.toObject(),
      visit,
      arrivedAt: visit?.startedAt,
      leftAt: visit?.fieldCompletedAt,
      readingsTable: readings,
      queue: {
        position: position + 1,
        total: await VisitReport.countDocuments({ status: r.status }),
      },
    },
  };
};

export const reviewReport = async (context) => {
  const result = await mongoose.connection.transaction(async (session) => {
    office(context.user);
    const r = await VisitReport.findById(context.params.id).session(session);
    if (!r || r.status !== 'TO_CHECK') throw new AppError(409, 'Report not awaiting approval');
    if (!(await Visit.exists({ _id: r.visitId, status: 'SUBMITTED' }).session(session)))
      throw new AppError(409, 'Visit not awaiting report review');
    r.status = context.body.approve ? 'APPROVED' : 'SENT_BACK';
    r.returnReason = context.body.approve ? '' : context.body.reason || '';
    r.returnIssues = context.body.approve ? [] : context.body.issues || [];
    r.approvedBy = context.body.approve ? context.user.id : undefined;
    r.approvedAt = context.body.approve ? new Date() : undefined;
    r.history.push({
      at: new Date(),
      by: context.user.id,
      action: context.body.approve ? 'APPROVED' : 'SENT_BACK',
      note: r.returnReason,
    });
    await r.save({ session });
    if (context.body.approve) {
      await Visit.updateOne(
        { _id: r.visitId },
        { $set: { status: 'COMPLETED', completedAt: new Date(), lastStatusAt: new Date() } },
        { session },
      );
      await ServiceRequest.updateOne(
        { visitId: r.visitId, status: { $in: ['ASSIGNED', 'IN_PROGRESS'] } },
        { $set: { status: 'DONE', resolvedAt: new Date() } },
        { session },
      );
      const pool = await Pool.findById(r.poolId).session(session);
      await notify(
        pool?.customerId,
        'REPORT_APPROVED',
        'Service report is ready',
        'Your maintenance report is now available',
        'VisitReport',
        r.id,
        session,
      );
    } else {
      // Sent back: the visit returns to the technician for a corrected submission.
      await Visit.updateOne(
        { _id: r.visitId },
        { $set: { status: 'IN_PROGRESS', lastStatusAt: new Date() } },
        { session },
      );
      await notify(
        r.technicianId,
        'REPORT_RETURNED',
        'Report needs correction',
        r.returnReason,
        'VisitReport',
        r.id,
        session,
      );
    }
    return { data: r };
  });
  // Post-approval automation runs after commit; failures are reported to the office, never lost.
  if (context.body.approve) {
    const visit = await Visit.findById(result.data.visitId);
    const followUps = {};
    try {
      followUps.extraVisit = await applyExtraVisitAllowance(visit, context.user, {
        automatic: true,
      });
      followUps.repairBalance = await autoIssueRepairBalance(visit);
    } catch (error) {
      if (!error.status || error.status >= 500) console.error(error);
      await notifyOffice(
        'AUTOMATION_FAILED',
        'Follow-up after report approval failed',
        error.message,
        'Visit',
        visit._id,
      );
    }
    result.meta = { followUps };
  }
  return result;
};

export const officeCreateReport = async (context) => {
  office(context.user);
  const result = await saveVisitReport({ ...context, params: { id: context.body.visitId } }, true);
  return { ...result, created: true };
};
