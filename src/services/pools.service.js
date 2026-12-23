import {
  Property,
  Pool,
  Signup,
  Visit,
  Document,
  Equipment,
  VisitReport,
  PoolCorrection,
  Contract,
  Schedule,
  User,
  Quote,
} from '../models/index.js';
import { AppError } from '../errors/app-error.js';
import { isOffice } from '../config/roles.js';
import { poolAccess, office } from './shared/access.js';
import { pick } from '../utils/object.js';
import { list } from './shared/list.js';
import { audit, notify, notifyOffice } from './shared/activity.js';
import { getPolicy } from './shared/policy.js';
import { SERVICE_TERMS_VERSION } from './shared/service-terms.js';
import { waterRanges, evaluateReadings, readingKey } from './shared/water.js';
import { queryPage } from '../utils/pagination.js';
import { sumLines } from '../utils/money.js';
import { nextNumber } from './shared/sequence.js';
import { generateVisits } from './scheduling.service.js';
import { localDateISO, localToUtc, addCalendarDays } from '../utils/time.js';
import { env } from '../config/env.js';

const POOL_FIELDS = [
  'name',
  'poolType',
  'shape',
  'length',
  'width',
  'depth',
  'maxDepth',
  'volumeM3',
  'waterType',
  'surfaceType',
  'photos',
  'notes',
  'equipmentNotes',
  'accessInstructions',
  'locationNotes',
  'preferredVisitWeekDay',
  'preferredVisitTime',
];
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const createPool = async (context) => {
  const property = await Property.findById(context.body.propertyId);
  if (!property) throw new AppError(404, 'Property not found');
  if (!isOffice(context.user) && String(property.customerId) !== String(context.user._id))
    throw new AppError(403, 'Forbidden');
  const d = await Pool.create({
    ...pick(context.body, POOL_FIELDS),
    customerId: property.customerId,
    propertyId: property._id,
    status: 'PENDING_VERIFICATION',
    onboardingStatus: 'PENDING_REVIEW',
  });
  await Signup.updateOne(
    { customerId: d.customerId, status: 'WAITING' },
    { $addToSet: { poolIds: d._id } },
  );
  return { data: d, created: true };
};

export const pools = async (context) => {
  const filter = isOffice(context.user)
    ? context.query.customerId
      ? { customerId: context.query.customerId }
      : {}
    : context.user.role === 'TECHNICIAN'
      ? { _id: { $in: await Visit.distinct('poolId', { technicianId: context.user._id }) } }
      : { customerId: context.user._id };
  if (context.query.status) filter.status = context.query.status;
  if (context.query.search) {
    const rx = new RegExp(escapeRegex(context.query.search), 'i');
    const customers = await User.find({ role: 'CUSTOMER', name: rx }).distinct('_id');
    filter.$or = [{ name: rx }, { customerId: { $in: customers } }];
  }
  const { page, limit } = queryPage(context);
  const [data, total] = await Promise.all([
    Pool.find(filter)
      .sort('-createdAt')
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('propertyId', 'name address city postalCode location')
      .populate('customerId', 'name phone email')
      .lean(),
    Pool.countDocuments(filter),
  ]);
  return { data, meta: { page, limit, total } };
};

const customerSafeReport = (x) => ({
  id: x.id,
  visitId: x.visitId,
  poolId: x.poolId,
  status: x.status,
  waterReadings: x.waterReadings,
  beforePhotos: x.beforePhotos,
  afterPhotos: x.afterPhotos,
  checklist: x.checklist,
  chemicals: x.chemicals,
  customerNotes: x.customerNotes,
  approvedAt: x.approvedAt,
  updatedAt: x.updatedAt,
});

export const poolDetails = async (context) => {
  const p = await poolAccess(context.user, context.params.id);
  const tech = context.user.role === 'TECHNICIAN';
  const customer = !isOffice(context.user) && !tech;
  const [
    property,
    owner,
    equipment,
    visits,
    readings,
    documents,
    nextVisit,
    schedule,
    corrections,
  ] = await Promise.all([
    Property.findById(p.propertyId),
    User.findById(p.customerId).select('name phone email avatarUrl preferredLocale'),
    Equipment.find({ poolId: p.id, status: { $ne: 'REMOVED' } }).sort('-installedAt'),
    Visit.find({ poolId: p.id, ...(tech ? { technicianId: context.user.id } : {}) })
      .sort('-scheduledAt')
      .limit(50)
      .populate('technicianId', 'name avatarUrl'),
    VisitReport.find({
      poolId: p.id,
      ...(tech ? { technicianId: context.user.id } : {}),
      ...(customer ? { status: 'APPROVED' } : {}),
    })
      .sort('-createdAt')
      .limit(30),
    Document.find({ poolId: p.id, ...(!isOffice(context.user) ? { visibility: 'CUSTOMER' } : {}) }),
    Visit.findOne({
      poolId: p.id,
      scheduledAt: { $gte: new Date() },
      status: { $in: ['SCHEDULED', 'ASSIGNED', 'EN_ROUTE'] },
    })
      .sort('scheduledAt')
      .populate('technicianId', 'name avatarUrl'),
    Schedule.findOne({ poolId: p.id, active: true }).populate('technicianId', 'name'),
    isOffice(context.user)
      ? PoolCorrection.find({ poolId: p.id }).sort('-createdAt').limit(20)
      : PoolCorrection.find({ poolId: p.id, status: 'REVIEW_REQUIRED' }).select(
          'changes status createdAt',
        ),
  ]);
  const ranges = await waterRanges();
  const latest = readings.find((r) => r.status === 'APPROVED' || !customer) || null;
  return {
    data: {
      pool: p,
      property,
      customer: tech || isOffice(context.user) ? owner : undefined,
      equipment,
      visits,
      nextVisit,
      schedule,
      readings: customer ? readings.map(customerSafeReport) : readings,
      latestWater: latest
        ? {
            recordedAt: latest.approvedAt || latest.updatedAt,
            readings: evaluateReadings(latest.waterReadings, ranges),
          }
        : null,
      documents,
      pendingCorrections: corrections,
    },
  };
};

// Customer "Water condition" tab: latest analysis with ideal ranges + chemistry history.
export const poolWater = async (context) => {
  const p = await poolAccess(context.user, context.params.id);
  const customer = !isOffice(context.user) && context.user.role !== 'TECHNICIAN';
  const limit = Math.min(52, Math.max(1, Number(context.query.limit) || 12));
  const reports = await VisitReport.find({
    poolId: p.id,
    ...(customer ? { status: 'APPROVED' } : { status: { $in: ['TO_CHECK', 'APPROVED'] } }),
  })
    .sort('-createdAt')
    .limit(limit)
    .populate('technicianId', 'name');
  const visits = await Visit.find({ _id: { $in: reports.map((r) => r.visitId) } }).select(
    'scheduledAt',
  );
  const when = new Map(visits.map((v) => [String(v._id), v.scheduledAt]));
  const ranges = await waterRanges();
  const latest = reports[0];
  const history = {};
  for (const r of [...reports].reverse())
    for (const reading of r.waterReadings || []) {
      const key = readingKey(reading.name);
      (history[key] ||= []).push({
        date: when.get(String(r.visitId)) || r.createdAt,
        value: reading.value,
      });
    }
  const evaluated = latest ? evaluateReadings(latest.waterReadings, ranges) : [];
  return {
    data: {
      poolId: p.id,
      recordedAt: latest ? when.get(String(latest.visitId)) || latest.createdAt : null,
      recordedBy: latest?.technicianId?.name || null,
      overall: !evaluated.length
        ? 'NO_DATA'
        : evaluated.every((r) => r.status === 'GOOD')
          ? 'BALANCED'
          : evaluated.some((r) => r.status === 'BAD')
            ? 'ATTENTION'
            : 'WATCH',
      readings: evaluated,
      ranges,
      history,
    },
  };
};

async function correctionFieldsFor(changes) {
  const { reviewFields } = await getPolicy('commercialPoolCorrectionPolicy');
  return {
    review: changes.filter((c) => reviewable(reviewFields, c.field)),
    direct: changes.filter((c) => !reviewable(reviewFields, c.field)),
  };
}

// Address fields live on the property; they follow the 'address' review rule.
const PROPERTY_FIELDS = ['address', 'city', 'postalCode'];
const reviewable = (fields, field) =>
  fields.includes(field) || (PROPERTY_FIELDS.includes(field) && fields.includes('address'));

async function setFields(pool, changes) {
  const propertyChanges = changes.filter((c) => PROPERTY_FIELDS.includes(c.field));
  for (const c of changes) if (!PROPERTY_FIELDS.includes(c.field)) pool[c.field] = c.newValue;
  await pool.save();
  if (propertyChanges.length) {
    const property = await Property.findById(pool.propertyId);
    if (property) {
      for (const c of propertyChanges) property[c.field] = c.newValue;
      await property.save();
    }
  }
}

const propertyDiff = (property, body) =>
  PROPERTY_FIELDS.filter((k) => body[k] !== undefined && property?.[k] !== body[k]).map((k) => ({
    field: k,
    oldValue: property?.[k],
    newValue: body[k],
  }));

const diff = (pool, body, fields) => {
  const changes = [];
  for (const k of fields)
    if (body[k] !== undefined && JSON.stringify(pool[k]) !== JSON.stringify(body[k]))
      changes.push({ field: k, oldValue: pool[k], newValue: body[k] });
  return changes;
};

/*
 * Client #4: Back Office must verify every correction of pool information (type, shape,
 * size, volume, water, surface, address) before it is saved. Operational notes (access,
 * location and equipment notes, photos, preferred visit day) still apply directly. Changes
 * made by the office itself are already verified. Every change is audited.
 */
async function applyCorrection(pool, changes, actor, source, visitId) {
  const split = await correctionFieldsFor(changes);
  const review = source === 'OFFICE' ? [] : split.review;
  const direct = source === 'OFFICE' ? changes : split.direct;
  const records = [];
  if (direct.length) {
    if (source === 'TECHNICIAN') pool.correctedByTechnician = true;
    await setFields(pool, direct);
    records.push(
      await PoolCorrection.create({
        poolId: pool.id,
        visitId,
        technicianId: source === 'TECHNICIAN' ? actor._id : undefined,
        requestedBy: actor._id,
        source,
        changes: direct,
        commercialReviewRequired: false,
        status: 'APPLIED',
      }),
    );
  }
  if (review.length) {
    const record = await PoolCorrection.create({
      poolId: pool.id,
      visitId,
      technicianId: source === 'TECHNICIAN' ? actor._id : undefined,
      requestedBy: actor._id,
      source,
      changes: review,
      commercialReviewRequired: true,
      status: 'REVIEW_REQUIRED',
    });
    records.push(record);
    await notifyOffice(
      'POOL_CORRECTION',
      'Pool details to check',
      `${pool.name}: ${review.map((c) => c.field).join(', ')} changed by ${source.toLowerCase()}`,
      'PoolCorrection',
      record._id,
    );
  }
  await audit(
    actor,
    'POOL_CORRECTION',
    'Pool',
    pool.id,
    {},
    {
      source,
      applied: direct.map((c) => c.field),
      reviewRequired: review.map((c) => c.field),
    },
  );
  return {
    records,
    applied: direct.map((c) => c.field),
    reviewRequired: review.map((c) => c.field),
  };
}

// Customer address change on an approved pool goes to Back Office verification (client #4).
export async function customerAddressCorrection(property, body, actor) {
  const pool = await Pool.findOne({
    propertyId: property._id,
    status: { $nin: ['DRAFT', 'PENDING_VERIFICATION'] },
  });
  if (!pool) return null;
  const changes = propertyDiff(property, body);
  if (!changes.length) return { records: [], applied: [], reviewRequired: [] };
  return applyCorrection(pool, changes, actor, 'CUSTOMER');
}

export const updatePool = async (context) => {
  const p = await poolAccess(context.user, context.params.id);
  if (!isOffice(context.user) && context.user.role !== 'CUSTOMER')
    throw new AppError(403, 'Pool changes require correction workflow');
  const fields = POOL_FIELDS;
  if (context.user.role === 'CUSTOMER' && !['DRAFT', 'PENDING_VERIFICATION'].includes(p.status)) {
    // Customer "Pool settings" on an approved pool.
    const changes = diff(p, context.body, fields);
    if (!changes.length) return { data: { pool: p, applied: [], reviewRequired: [] } };
    const result = await applyCorrection(p, changes, context.user, 'CUSTOMER');
    return { data: { pool: p, ...result } };
  }
  const before = p.toObject();
  Object.assign(p, pick(context.body, fields));
  await p.save();
  await audit(context.user, 'POOL_UPDATE', 'Pool', p.id, before, p.toObject());
  return { data: p };
};

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/*
 * The customer's weekly visit day and time (client document, 22 December 2026): saved on the pool
 * and, once maintenance runs, applied to the weekly schedule. Visits that have not started from
 * tomorrow on move to the new day and time; the technician stays the same.
 */
export const setVisitSlot = async (context) => {
  const p = await poolAccess(context.user, context.params.id);
  if (!isOffice(context.user) && context.user.role !== 'CUSTOMER')
    throw new AppError(403, 'Forbidden');
  const { weekDay, startTime } = context.body;
  const before = { weekDay: p.preferredVisitWeekDay, startTime: p.preferredVisitTime };
  let moved = null;
  const current = await Schedule.findOne({ poolId: p.id, active: true });
  const contract = current?.contractId ? await Contract.findById(current.contractId) : null;
  // Only a regular weekly or fortnightly schedule of an active contract can move by itself; any
  // other case keeps the preference for the next schedule and the office arranges the rest.
  const movable =
    current &&
    ['WEEKLY', 'FORTNIGHTLY'].includes(current.frequency) &&
    contract?.status === 'ACTIVE' &&
    contract.startsAt &&
    contract.endsAt &&
    (current.weekDay !== weekDay || current.startTime !== startTime);
  if (movable) {
    const from = localToUtc(
      addCalendarDays(localDateISO(new Date(), env.timezone), 1),
      '00:00',
      env.timezone,
    );
    const termEnd = current.endDate || p.maintenanceEndAt || contract.endsAt;
    // Claim the schedule: of two changes at the same moment, only one moves the visits.
    const claimed = await Schedule.findOneAndUpdate(
      { _id: current._id, active: true },
      { $set: { active: false, endDate: from } },
      { new: true },
    );
    if (!claimed) throw new AppError(409, 'The visit day is being changed; try again');
    const toCancel = await Visit.find({
      scheduleId: current._id,
      scheduledAt: { $gte: from },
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
          cancelReason: 'Weekly visit day changed',
          cancelReasonCode: 'RESCHEDULING',
          cancelledAt: now,
          lastStatusAt: now,
        },
      },
    );
    let next = null;
    try {
      next = await Schedule.create({
        poolId: p.id,
        contractId: current.contractId,
        planId: current.planId,
        technicianId: current.technicianId || p.primaryTechnicianId,
        frequency: current.frequency,
        weekDay,
        startTime,
        startDate: from,
        endDate: termEnd,
        serviceMinutes: current.serviceMinutes,
      });
      // The whole rest of the term, as activation does (the worker may be switched off).
      const generated = await generateVisits(next, 366);
      moved = { cancelled: toCancel.length, created: generated.created ?? 0 };
    } catch (error) {
      // Put everything back as it was: the old schedule and its visits.
      if (next) {
        await Visit.deleteMany({
          scheduleId: next._id,
          status: { $in: ['SCHEDULED', 'ASSIGNED'] },
        });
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
    p.scheduleId = next.id;
    if (current.technicianId)
      await notify(
        current.technicianId,
        'VISIT_RESCHEDULED',
        'Weekly visit day changed',
        `${p.name}: now ${WEEKDAYS[weekDay]} at ${startTime}`,
        'Pool',
        p._id,
      );
  }
  p.preferredVisitWeekDay = weekDay;
  p.preferredVisitTime = startTime;
  await p.save();
  if (
    context.user.role === 'CUSTOMER' &&
    (before.weekDay !== weekDay || before.startTime !== startTime)
  )
    await notifyOffice(
      'OFFICE_ACTION',
      'Customer changed the weekly visit day',
      `${p.name}: now ${WEEKDAYS[weekDay]} at ${startTime}${current && !moved && (current.weekDay !== weekDay || current.startTime !== startTime) ? ' (visits not moved: arrange them by hand)' : ''}`,
      'Pool',
      p._id,
    );
  await audit(context.user, 'POOL_VISIT_SLOT', 'Pool', p.id, before, { weekDay, startTime, moved });
  return { data: { weekDay, startTime, moved } };
};

export const correctPool = async (context) => {
  if (context.user.role !== 'TECHNICIAN' && !isOffice(context.user))
    throw new AppError(403, 'Field role required');
  const v = await Visit.findById(context.body.visitId);
  if (
    !v ||
    String(v.poolId) !== String(context.params.poolId) ||
    (!isOffice(context.user) && String(v.technicianId) !== String(context.user.id))
  )
    throw new AppError(403, 'Visit not authorized');
  const pool = await Pool.findById(context.params.poolId);
  if (!pool) throw new AppError(404, 'Pool not found');
  const property = await Property.findById(pool.propertyId);
  const changes = diff(pool, context.body.changes || {}, [
    'poolType',
    'shape',
    'length',
    'width',
    'depth',
    'maxDepth',
    'volumeM3',
    'waterType',
    'surfaceType',
    'accessInstructions',
    'locationNotes',
    'equipmentNotes',
  ]);
  changes.push(...propertyDiff(property, context.body.changes || {}));
  if (!changes.length) throw new AppError(422, 'No changes');
  const source = isOffice(context.user) ? 'OFFICE' : 'TECHNICIAN';
  const result = await applyCorrection(pool, changes, context.user, source, v.id);
  const record = result.records.find((r) => r.status === 'REVIEW_REQUIRED') || result.records[0];
  return {
    data: { record, ...result, applied: !result.reviewRequired.length },
    created: true,
  };
};

export const listCorrections = async (context) => {
  const filter = {};
  if (context.query.status) filter.status = context.query.status;
  if (context.query.poolId) filter.poolId = context.query.poolId;
  const { page, limit } = queryPage(context);
  const [data, total] = await Promise.all([
    PoolCorrection.find(filter)
      .sort('-createdAt')
      .skip((page - 1) * limit)
      .limit(limit)
      .populate({
        path: 'poolId',
        select: 'name customerId',
        populate: { path: 'customerId', select: 'name' },
      })
      .populate('requestedBy', 'name role')
      .populate('technicianId', 'name')
      .lean(),
    PoolCorrection.countDocuments(filter),
  ]);
  return { data, meta: { page, limit, total } };
};

export const reviewCorrection = async (context) => {
  office(context.user);
  const c = await PoolCorrection.findById(context.params.id);
  if (!c || c.status !== 'REVIEW_REQUIRED')
    throw new AppError(409, 'Correction not awaiting review');
  if (context.body.priceAdjustment && !context.body.approve)
    throw new AppError(422, 'A price adjustment needs an approved correction');
  let adjustment = null;
  if (context.body.approve) {
    const p = await Pool.findById(c.poolId);
    if (c.source === 'TECHNICIAN') p.correctedByTechnician = true;
    await setFields(p, c.changes);
    // Client #4: pricing may change after verification. The signed contract record is kept
    // as signed; the difference is offered to the customer as a price adjustment quote, which
    // is invoiced when the customer accepts it.
    if (context.body.priceAdjustment) {
      const policy = await getPolicy('commercialPoolCorrectionPolicy');
      if (policy.allowPriceAdjustment === false)
        throw new AppError(409, 'Price adjustments are disabled in the correction policy');
      const { taxRate, validDays } = await getPolicy('quoteDefaults');
      const a = context.body.priceAdjustment;
      const totals = sumLines(
        [
          {
            description:
              a.description || `Price adjustment after verified pool details (${p.name})`,
            quantity: 1,
            unitPrice: a.amount,
          },
        ],
        taxRate,
      );
      adjustment = await Quote.create({
        number: await nextNumber('QT'),
        customerId: p.customerId,
        poolId: p._id,
        createdBy: context.user._id,
        kind: 'OTHER',
        category: 'OTHER',
        title: 'Price adjustment — pool details corrected',
        items: totals.lineItems,
        subtotal: totals.subtotal,
        taxRate,
        taxAmount: totals.taxAmount,
        total: totals.total,
        validUntil: new Date(Date.now() + (a.validForDays || validDays) * 86400000),
        status: 'SENT',
        sentAt: new Date(),
        termsVersion: SERVICE_TERMS_VERSION,
        message: c.changes
          .map((x) => `${x.field}: ${x.oldValue ?? '—'} → ${x.newValue}`)
          .join('; '),
      });
      await notify(
        p.customerId,
        'QUOTE',
        'Price adjustment to review',
        'Your pool details were verified and the price changed',
        'Quote',
        adjustment._id,
      );
    }
    await audit(
      context.user,
      'POOL_CORRECTION_APPROVE',
      'Pool',
      p.id,
      {},
      { correctionId: c.id, priceAdjustmentQuoteId: adjustment?.id || null },
    );
  }
  c.status = context.body.approve ? 'APPROVED' : 'REJECTED';
  c.reviewNote = context.body.reason || '';
  c.reviewedBy = context.user.id;
  c.reviewedAt = new Date();
  await c.save();
  await notify(
    c.requestedBy || c.technicianId,
    'POOL_CORRECTION_REVIEW',
    context.body.approve ? 'Pool change approved' : 'Pool change not approved',
    context.body.approve
      ? adjustment
        ? 'The change is saved and a price adjustment was sent to the customer.'
        : 'The change is saved.'
      : c.reviewNote,
    'Pool',
    c.poolId,
  );
  return { data: { ...c.toObject(), priceAdjustmentQuote: adjustment } };
};

const warrantyEnd = (body) => {
  if (body.warrantyEndsAt) return body.warrantyEndsAt;
  if (body.warrantyYears) {
    const d = new Date(body.installedAt || Date.now());
    d.setUTCFullYear(d.getUTCFullYear() + Number(body.warrantyYears));
    return d;
  }
  return undefined;
};

async function technicianActiveVisit(user, poolId) {
  return Visit.findOne({ poolId, technicianId: user.id, status: 'IN_PROGRESS' });
}

export const addEquipment = async (context) => {
  const p = await poolAccess(context.user, context.body.poolId);
  if (context.user.role === 'CUSTOMER' && !['DRAFT', 'PENDING_VERIFICATION'].includes(p.status))
    throw new AppError(403, 'Only office can modify verified equipment');
  let visit = null;
  if (context.user.role === 'TECHNICIAN') {
    visit = await technicianActiveVisit(context.user, p.id);
    if (!visit) throw new AppError(403, 'Active visit required');
  }
  if (
    context.body.replacedFromId &&
    !(await Equipment.exists({ _id: context.body.replacedFromId, poolId: p.id }))
  )
    throw new AppError(422, 'Replaced equipment must belong to pool');
  const e = await Equipment.create({
    ...pick(context.body, [
      'poolId',
      'type',
      'brand',
      'model',
      'serialNumber',
      'status',
      'condition',
      'notes',
      'replacedFromId',
    ]),
    installedAt: context.body.installedAt || new Date(),
    warrantyEndsAt: warrantyEnd(context.body),
    addedByVisitId: visit?.id,
  });
  await audit(context.user, 'EQUIPMENT_CREATE', 'Equipment', e.id);
  return { data: e, created: true };
};

// Work done > Equipment > Replace: retires the old unit and registers the new one.
export const replaceEquipment = async (context) => {
  const old = await Equipment.findById(context.params.id);
  if (!old) throw new AppError(404, 'Equipment not found');
  const p = await poolAccess(context.user, old.poolId);
  if (context.user.role === 'CUSTOMER') throw new AppError(403, 'Field role required');
  let visit = null;
  if (context.user.role === 'TECHNICIAN') {
    visit = await technicianActiveVisit(context.user, p.id);
    if (!visit) throw new AppError(403, 'Active visit required');
  }
  if (old.status === 'REPLACED') throw new AppError(409, 'Equipment already replaced');
  const replacement = await Equipment.create({
    poolId: p.id,
    type: context.body.type || old.type,
    brand: context.body.brand ?? old.brand,
    model: context.body.model,
    serialNumber: context.body.serialNumber,
    installedAt: context.body.installedAt || new Date(),
    warrantyEndsAt: warrantyEnd(context.body),
    notes: context.body.notes,
    replacedFromId: old.id,
    addedByVisitId: visit?.id,
  });
  old.status = 'REPLACED';
  old.replacedAt = new Date();
  await old.save();
  await audit(
    context.user,
    'EQUIPMENT_REPLACE',
    'Equipment',
    old.id,
    {},
    {
      replacementId: replacement.id,
      visitId: visit?.id,
    },
  );
  return { data: { replaced: old, replacement }, created: true };
};

export const updateEquipment = async (context) => {
  const e = await Equipment.findById(context.params.id);
  if (!e) throw new AppError(404, 'Equipment not found');
  await poolAccess(context.user, e.poolId);
  if (context.user.role === 'CUSTOMER') throw new AppError(403, 'Office or technician required');
  if (context.user.role === 'TECHNICIAN' && !(await technicianActiveVisit(context.user, e.poolId)))
    throw new AppError(403, 'Active visit required');
  const before = e.toObject();
  Object.assign(
    e,
    pick(context.body, [
      'type',
      'brand',
      'model',
      'serialNumber',
      'installedAt',
      'status',
      'condition',
      'notes',
    ]),
  );
  const end = warrantyEnd({
    ...context.body,
    installedAt: context.body.installedAt || e.installedAt,
  });
  if (end) e.warrantyEndsAt = end;
  await e.save();
  await audit(context.user, 'EQUIPMENT_UPDATE', 'Equipment', e.id, before, e.toObject());
  return { data: e };
};

export const listEquipment = async (context) => {
  const p = await poolAccess(context.user, context.params.poolId);
  const filter = { poolId: p.id };
  if (context.query.status) filter.status = context.query.status;
  const result = await list(Equipment, filter, context);
  const now = new Date();
  result.data = result.data.map((e) => ({
    ...e,
    warrantyStatus: !e.warrantyEndsAt
      ? 'UNKNOWN'
      : new Date(e.warrantyEndsAt) >= now
        ? 'VALID'
        : 'EXPIRED',
  }));
  return result;
};

export const createDocument = async (context) => {
  const d = pick(context.body, [
    'customerId',
    'poolId',
    'equipmentId',
    'contractId',
    'visitId',
    'kind',
    'title',
    'url',
    'mimeType',
    'visibility',
  ]);
  if (d.poolId) {
    const p = await poolAccess(context.user, d.poolId);
    if (!isOffice(context.user)) throw new AppError(403, 'Office upload only');
    d.customerId = p.customerId;
  }
  let linkedPool = d.poolId ? String(d.poolId) : null;
  let linkedCustomer = d.customerId ? String(d.customerId) : null;
  for (const [field, model] of [
    ['equipmentId', Equipment],
    ['contractId', Contract],
    ['visitId', Visit],
  ]) {
    if (!d[field]) continue;
    const linked = await model.findById(d[field]);
    if (!linked) throw new AppError(422, 'Linked document record not found');
    if (linkedPool && String(linked.poolId) !== linkedPool)
      throw new AppError(422, 'Document references must belong to same pool');
    linkedPool = String(linked.poolId);
    const pool = await Pool.findById(linkedPool);
    if (!pool) throw new AppError(422, 'Document pool not found');
    if (linkedCustomer && String(pool.customerId) !== linkedCustomer)
      throw new AppError(422, 'Document customer does not match references');
    linkedCustomer = String(pool.customerId);
  }
  if (linkedPool) d.poolId = linkedPool;
  if (linkedCustomer) d.customerId = linkedCustomer;
  d.uploadedBy = context.user.id;
  const doc = await Document.create(d);
  if (d.equipmentId && d.kind === 'MANUAL')
    await Equipment.updateOne({ _id: d.equipmentId }, { $set: { manualDocumentId: doc._id } });
  return { data: doc, created: true };
};

export const documents = async (context) => {
  let filter;
  if (isOffice(context.user)) filter = {};
  else if (context.user.role === 'TECHNICIAN') {
    if (!context.query.poolId) throw new AppError(422, 'poolId required for technicians');
    filter = { visibility: 'CUSTOMER' };
  } else filter = { customerId: context.user.id, visibility: 'CUSTOMER' };
  if (context.query.poolId) {
    await poolAccess(context.user, context.query.poolId);
    filter.poolId = context.query.poolId;
  }
  if (context.query.kind) filter.kind = context.query.kind;
  if (context.query.customerId && isOffice(context.user))
    filter.customerId = context.query.customerId;
  const sort =
    context.query.sort === 'oldest'
      ? 'createdAt'
      : context.query.sort === 'name'
        ? 'title'
        : '-createdAt';
  return list(Document, filter, context, sort);
};
