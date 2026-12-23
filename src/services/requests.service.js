import { poolAllowed, office } from './shared/access.js';
import {
  Visit,
  ServiceRequest,
  Incident,
  Pool,
  Contract,
  User,
  VisitReport,
} from '../models/index.js';
import { AppError } from '../errors/app-error.js';
import { audit, notify, notifyOffice } from './shared/activity.js';
import { isOffice } from '../config/roles.js';
import { assignVisit, autoAssign } from './scheduling.service.js';
import { nextNumber } from './shared/sequence.js';
import { queryPage } from '../utils/pagination.js';

const KIND_LABEL = {
  EQUIPMENT: 'Equipment breakdown',
  WATER_QUALITY: 'Water quality issue',
  CLEANING: 'Special cleaning / pre-event',
  EMERGENCY: 'Emergency leak or flood',
  INSPECTION: 'General inquiry / inspection',
  OTHER: 'General question',
};
const KIND_CATEGORY = {
  EQUIPMENT: 'EQUIPMENT_REPAIR',
  WATER_QUALITY: 'CHEMICAL_TREATMENT',
  CLEANING: 'CLEANING',
  EMERGENCY: 'EMERGENCY',
  INSPECTION: 'INSPECTION',
  OTHER: 'OTHER',
};

const requestView = (r) => {
  const o = r.toObject ? r.toObject() : r;
  return {
    ...o,
    title: KIND_LABEL[o.kind] || o.kind,
    customerStatus:
      o.status === 'NEW'
        ? 'SUBMITTED'
        : o.status === 'ASSIGNED'
          ? 'SCHEDULED'
          : o.status === 'DONE'
            ? 'COMPLETED'
            : o.status,
  };
};

export const createRequest = async (context) => {
  const p = await poolAllowed(context.user, context.body.poolId);
  if (
    context.user.role === 'TECHNICIAN' &&
    !(await Visit.exists({ poolId: p.id, technicianId: context.user.id }))
  )
    throw new AppError(403, 'Not assigned');
  // Client document, 22 December 2026: until the plan is paid (or after it ends) the customer
  // cannot request services.
  if (
    context.user.role === 'CUSTOMER' &&
    (!p.paymentConfirmedAt || (p.maintenanceEndAt && new Date(p.maintenanceEndAt) < new Date()))
  )
    throw new AppError(
      403,
      'Your plan is not active. Accept your quote and pay it to request services.',
      'PLAN_NOT_ACTIVE',
    );
  const kind = context.body.kind || 'OTHER';
  const urgency = context.body.urgency || (kind === 'EMERGENCY' ? 'URGENT' : 'NORMAL');
  const d = await ServiceRequest.create({
    number: await nextNumber('SR'),
    customerId: p.customerId,
    poolId: p.id,
    createdBy: context.user.id,
    kind,
    urgency,
    description: context.body.description,
    attachments: context.body.attachments || [],
  });
  let incident = null;
  if (d.kind === 'EMERGENCY' || ['URGENT', 'EMERGENCY'].includes(d.urgency))
    incident = await Incident.create({
      number: await nextNumber('EM'),
      customerId: p.customerId,
      poolId: p.id,
      serviceRequestId: d.id,
      reportedBy: context.user.id,
      title: KIND_LABEL[d.kind],
      type: d.kind,
      description: d.description,
      attachments: d.attachments,
      severity: d.urgency === 'EMERGENCY' ? 'CRITICAL' : 'HIGH',
      status: 'OPEN',
    });
  await notifyOffice(
    incident ? 'EMERGENCY' : 'REQUEST',
    incident ? `Emergency — ${KIND_LABEL[d.kind]}` : 'Request unassigned',
    `${KIND_LABEL[d.kind]} at ${p.name}`,
    incident ? 'Incident' : 'ServiceRequest',
    incident?._id || d._id,
  );
  await audit(context.user, 'REQUEST_CREATE', 'ServiceRequest', d.id);
  return { data: { ...requestView(d), incidentId: incident?.id }, created: true };
};

export const requests = async (context) => {
  const f = isOffice(context.user)
    ? {}
    : context.user.role === 'TECHNICIAN'
      ? { technicianId: context.user._id }
      : { customerId: context.user._id };
  const q = context.query;
  if (q.status) f.status = { $in: q.status.split(',') };
  if (q.tab === 'open') f.status = { $in: ['NEW', 'IN_PROGRESS'] };
  if (q.tab === 'scheduled') f.status = 'ASSIGNED';
  if (q.tab === 'resolved') f.status = { $in: ['DONE', 'CANCELLED'] };
  if (q.poolId) f.poolId = q.poolId;
  if (q.urgency) f.urgency = q.urgency;
  if (q.customerId && isOffice(context.user)) f.customerId = q.customerId;
  const { page, limit } = queryPage(context);
  const scope = { ...f };
  delete scope.status;
  const [rows, total, counts] = await Promise.all([
    ServiceRequest.find(f)
      .sort('-createdAt')
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('customerId', 'name phone')
      .populate('poolId', 'name')
      .populate('technicianId', 'name')
      .populate('visitId', 'scheduledAt status technicianId'),
    ServiceRequest.countDocuments(f),
    ServiceRequest.aggregate([{ $match: scope }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  return {
    data: rows.map(requestView),
    meta: { page, limit, total, counts: Object.fromEntries(counts.map((c) => [c._id, c.n])) },
  };
};

export const requestDetails = async (context) => {
  const r = await ServiceRequest.findById(context.params.id)
    .populate('customerId', 'name phone email')
    .populate({
      path: 'poolId',
      select: 'name propertyId',
      populate: { path: 'propertyId', select: 'address city' },
    })
    .populate('technicianId', 'name phone')
    .populate('assignedBy', 'name')
    .populate('visitId');
  if (!r) throw new AppError(404, 'Request not found');
  if (
    !isOffice(context.user) &&
    String(r.customerId?._id) !== String(context.user._id) &&
    String(r.technicianId?._id) !== String(context.user._id)
  )
    throw new AppError(403, 'Forbidden');
  const incident = await Incident.findOne({ serviceRequestId: r._id }).select(
    'status severity number',
  );
  // Done requests show the visit summary (arrived, left, what was done, link to the report).
  let visitSummary = null;
  if (r.visitId) {
    const report = await VisitReport.findOne({
      visitId: r.visitId._id,
      ...(isOffice(context.user) ? {} : { status: 'APPROVED' }),
    }).select('status customerNotes durationMinutes');
    visitSummary = {
      scheduledAt: r.visitId.scheduledAt,
      arrivedAt: r.visitId.startedAt,
      leftAt: r.visitId.fieldCompletedAt,
      durationMinutes: report?.durationMinutes,
      whatWasDone: report?.customerNotes,
      reportId: report?._id,
      reportStatus: report?.status,
    };
  }
  return { data: { ...requestView(r), incident, visitSummary } };
};

// Request page "Cancel assignment": the job is cancelled and the request goes back to New.
export const unassignRequest = async (context) => {
  office(context.user);
  const r = await ServiceRequest.findById(context.params.id);
  if (!r) throw new AppError(404, 'Request not found');
  if (r.status !== 'ASSIGNED') throw new AppError(409, 'Only assigned requests can be unassigned');
  const visit = r.visitId ? await Visit.findById(r.visitId) : null;
  if (visit && !['SCHEDULED', 'ASSIGNED'].includes(visit.status))
    throw new AppError(409, 'The technician has already started this job');
  if (visit) {
    visit.status = 'CANCELLED';
    visit.cancelReasonCode = 'OTHER';
    visit.cancelReason = context.body.reason || 'Assignment cancelled from the request';
    visit.cancelledAt = new Date();
    visit.lastStatusAt = new Date();
    await visit.save();
    if (visit.technicianId)
      await notify(
        visit.technicianId,
        'JOB_UNASSIGNED',
        'Job removed from your schedule',
        KIND_LABEL[r.kind],
        'Visit',
        visit._id,
      );
  }
  r.status = 'NEW';
  r.visitId = undefined;
  r.technicianId = undefined;
  r.assignedBy = undefined;
  r.assignedAt = undefined;
  await r.save();
  await audit(context.user, 'REQUEST_UNASSIGN', 'ServiceRequest', r.id);
  return { data: requestView(r) };
};

async function createRequestVisit(r, scheduledAt, extra = {}) {
  const contract = await Contract.findOne({ poolId: r.poolId, status: 'ACTIVE' }).sort('-startsAt');
  return Visit.create({
    poolId: r.poolId,
    customerId: r.customerId,
    serviceRequestId: r.id,
    contractId: contract?._id,
    scheduledAt,
    // Requests become extra visits (diagnosis, cleaning, water treatment). Repairs need an
    // accepted quote first (designer #5), so they are never REPAIR jobs here.
    type: r.kind === 'EMERGENCY' ? 'EMERGENCY' : 'EXTRA',
    category: KIND_CATEGORY[r.kind],
    urgency:
      r.kind === 'EMERGENCY' || r.urgency === 'EMERGENCY'
        ? 'EMERGENCY'
        : r.urgency === 'URGENT'
          ? 'URGENT'
          : 'NORMAL',
    title: `${KIND_LABEL[r.kind]}`,
    status: 'SCHEDULED',
    lastStatusAt: new Date(),
    ...extra,
  });
}

export const assignRequest = async (context) => {
  office(context.user);
  const r = await ServiceRequest.findById(context.params.id);
  if (!r || r.status !== 'NEW') throw new AppError(409, 'Request unavailable');
  const date = new Date(context.body.scheduledAt);
  if (Number.isNaN(date.getTime())) throw new AppError(422, 'Invalid date');
  if (r.visitId && (await Visit.exists({ _id: r.visitId, status: { $nin: ['CANCELLED'] } })))
    throw new AppError(409, 'Request already has a job; assign that visit instead');
  const visit = await createRequestVisit(r, date, {
    plannedDurationMinutes: context.body.plannedDurationMinutes || 60,
  });
  let technicianId = context.body.technicianId;
  if (technicianId) {
    try {
      await assignVisit(visit, technicianId, 'MANUAL', {
        ignoreShift: visit.urgency === 'EMERGENCY',
      });
    } catch (err) {
      await Visit.deleteOne({ _id: visit.id });
      throw err;
    }
  } else {
    const [result] = await autoAssign([visit]);
    technicianId = result.status === 'assigned' ? result.technicianId : undefined;
  }
  r.visitId = visit.id;
  if (technicianId) {
    r.technicianId = technicianId;
    r.status = 'ASSIGNED';
    r.assignedBy = context.user._id;
    r.assignedAt = new Date();
  }
  await r.save();
  await Incident.updateMany(
    { serviceRequestId: r._id, status: { $in: ['OPEN', 'ACKNOWLEDGED'] } },
    {
      $set: {
        status: 'ASSIGNED',
        visitId: visit._id,
        ...(technicianId ? { assigneeId: technicianId } : {}),
      },
    },
  );
  if (technicianId)
    await notify(
      r.customerId,
      'REQUEST',
      'Service appointment scheduled',
      'Your request has been assigned',
      'ServiceRequest',
      r.id,
    );
  if (technicianId)
    await notify(
      technicianId,
      'JOB_ASSIGNED',
      'New job assigned',
      KIND_LABEL[r.kind],
      'Visit',
      visit.id,
    );
  return {
    data: {
      request: requestView(r),
      visit: await Visit.findById(visit.id),
      queued: !technicianId,
    },
  };
};

export const updateRequest = async (context) => {
  office(context.user);
  const r = await ServiceRequest.findById(context.params.id);
  if (!r) throw new AppError(404, 'Not found');
  const allowed = {
    NEW: ['CANCELLED'],
    ASSIGNED: ['IN_PROGRESS', 'CANCELLED'],
    IN_PROGRESS: ['DONE', 'CANCELLED'],
    DONE: [],
    CANCELLED: [],
  };
  if (!allowed[r.status].includes(context.body.status))
    throw new AppError(409, 'Invalid request status transition');
  if (r.visitId) {
    const visit = await Visit.findById(r.visitId);
    if (context.body.status === 'CANCELLED' && visit) {
      if (!['SCHEDULED', 'ASSIGNED', 'EN_ROUTE'].includes(visit.status))
        throw new AppError(409, 'Started or completed visit cannot be cancelled through request');
      visit.status = 'CANCELLED';
      visit.lastStatusAt = new Date();
      await visit.save();
    }
    if (context.body.status === 'DONE' && visit?.status !== 'COMPLETED')
      throw new AppError(409, 'Completed visit required');
    if (context.body.status === 'IN_PROGRESS' && visit?.status !== 'IN_PROGRESS')
      throw new AppError(409, 'Visit must be in progress');
  }
  r.status = context.body.status;
  if (context.body.reason) r.cancelReason = context.body.reason;
  if (r.status === 'DONE') r.resolvedAt = new Date();
  await r.save();
  if (r.status === 'CANCELLED')
    await notify(
      r.customerId,
      'REQUEST',
      'Request cancelled',
      context.body.reason || '',
      'ServiceRequest',
      r.id,
    );
  return { data: requestView(r) };
};

// Customer withdraws a request before a technician starts.
export const cancelMyRequest = async (context) => {
  const r = await ServiceRequest.findById(context.params.id);
  if (!r) throw new AppError(404, 'Not found');
  if (String(r.customerId) !== String(context.user._id)) throw new AppError(403, 'Forbidden');
  if (!['NEW', 'ASSIGNED'].includes(r.status))
    throw new AppError(409, 'Request can no longer be cancelled');
  if (r.visitId) {
    const visit = await Visit.findById(r.visitId);
    if (visit && !['SCHEDULED', 'ASSIGNED'].includes(visit.status))
      throw new AppError(409, 'The technician is already on the way');
    if (visit) {
      visit.status = 'CANCELLED';
      visit.cancelReason = 'Cancelled by customer';
      visit.lastStatusAt = new Date();
      await visit.save();
    }
  }
  r.status = 'CANCELLED';
  r.cancelReason = context.body.reason || 'Cancelled by customer';
  await r.save();
  await Incident.updateMany(
    { serviceRequestId: r._id, status: { $ne: 'RESOLVED' } },
    {
      $set: { status: 'RESOLVED', resolvedAt: new Date(), resolutionNote: 'Cancelled by customer' },
    },
  );
  await notifyOffice(
    'REQUEST_CANCELLED',
    'Request cancelled by customer',
    r.number || '',
    'ServiceRequest',
    r._id,
  );
  return { data: requestView(r) };
};

/* ------------------------------ Incidents ------------------------------ */

const incidentView = (d) => {
  const o = d.toObject ? d.toObject() : d;
  return {
    ...o,
    displayStatus:
      o.status === 'RESOLVED' ? 'SORTED' : o.status === 'OPEN' ? 'OPEN' : 'BEING_HANDLED',
    isEmergency: ['HIGH', 'CRITICAL'].includes(o.severity) && o.status !== 'RESOLVED',
  };
};

export const incidents = async (context) => {
  const f = isOffice(context.user)
    ? {}
    : context.user.role === 'TECHNICIAN'
      ? { reportedBy: context.user._id }
      : { customerId: context.user._id };
  if (context.query.status) f.status = { $in: context.query.status.split(',') };
  if (context.query.tab === 'open') f.status = 'OPEN';
  if (context.query.tab === 'handling')
    f.status = { $in: ['ACKNOWLEDGED', 'ASSIGNED', 'IN_PROGRESS'] };
  if (context.query.tab === 'sorted') f.status = 'RESOLVED';
  if (context.query.tab === 'emergencies')
    Object.assign(f, { severity: { $in: ['HIGH', 'CRITICAL'] }, status: { $ne: 'RESOLVED' } });
  const scope = isOffice(context.user) ? {} : { ...f, status: undefined };
  delete scope.status;
  delete scope.severity;
  const [rows, open, handling, sorted, emergencies] = await Promise.all([
    Incident.find(f)
      .sort('-createdAt')
      .limit(100)
      .populate('customerId', 'name')
      .populate('poolId', 'name')
      .populate('reportedBy', 'name role')
      .populate('assigneeId', 'name'),
    Incident.countDocuments({ ...scope, status: 'OPEN' }),
    Incident.countDocuments({
      ...scope,
      status: { $in: ['ACKNOWLEDGED', 'ASSIGNED', 'IN_PROGRESS'] },
    }),
    Incident.countDocuments({ ...scope, status: 'RESOLVED' }),
    Incident.countDocuments({
      ...scope,
      severity: { $in: ['HIGH', 'CRITICAL'] },
      status: { $ne: 'RESOLVED' },
    }),
  ]);
  return {
    data: rows.map(incidentView),
    meta: { counts: { emergencies, open, beingHandled: handling, sorted } },
  };
};

export const incidentDetails = async (context) => {
  const d = await Incident.findById(context.params.id)
    .populate('customerId', 'name phone')
    .populate({
      path: 'poolId',
      select: 'name propertyId',
      populate: { path: 'propertyId', select: 'address city location' },
    })
    .populate('reportedBy', 'name role')
    .populate('assigneeId', 'name')
    .populate('visitId', 'scheduledAt status technicianId');
  if (!d) throw new AppError(404, 'Not found');
  if (
    !isOffice(context.user) &&
    String(d.customerId?._id) !== String(context.user._id) &&
    String(d.reportedBy?._id) !== String(context.user._id)
  )
    throw new AppError(403, 'Forbidden');
  return { data: incidentView(d) };
};

// Technician app "Report incident / Emergency" (severity Caution or Critical).
export const reportIncident = async (context) => {
  const b = context.body;
  const p = await poolAllowed(context.user, b.poolId);
  if (context.user.role === 'CUSTOMER')
    throw new AppError(403, 'Customers report issues as service requests');
  const severity =
    b.severity === 'CRITICAL'
      ? 'CRITICAL'
      : b.severity === 'CAUTION'
        ? 'HIGH'
        : b.severity || 'HIGH';
  const visit = b.visitId
    ? await Visit.findOne({ _id: b.visitId, poolId: p.id })
    : await Visit.findOne({
        poolId: p.id,
        technicianId: context.user._id,
        status: { $in: ['EN_ROUTE', 'IN_PROGRESS'] },
      });
  const d = await Incident.create({
    number: await nextNumber('EM'),
    poolId: p.id,
    customerId: p.customerId,
    visitId: visit?._id,
    reportedBy: context.user._id,
    title: b.title || b.type,
    type: b.type,
    description: b.description,
    attachments: b.attachments || [],
    severity,
    status: 'OPEN',
  });
  await notifyOffice(
    'EMERGENCY',
    `Emergency at ${p.name}`,
    `${b.type || 'Incident'} — reported by ${context.user.name}`,
    'Incident',
    d._id,
  );
  await audit(context.user, 'INCIDENT_REPORT', 'Incident', d.id);
  return { data: incidentView(d), created: true };
};

// Emergency page "Send technician": creates an EMERGENCY job and assigns it immediately.
export const dispatchIncident = async (context) => {
  office(context.user);
  const d = await Incident.findById(context.params.id);
  if (!d) throw new AppError(404, 'Not found');
  if (d.status === 'RESOLVED') throw new AppError(409, 'Incident already sorted');
  const pool = await Pool.findById(d.poolId);
  const when = context.body.scheduledAt
    ? new Date(context.body.scheduledAt)
    : new Date(Date.now() + 5 * 60000);
  if (!(await User.exists({ _id: context.body.technicianId, role: 'TECHNICIAN' })))
    throw new AppError(422, 'Technician not found');
  const contract = await Contract.findOne({ poolId: pool._id, status: 'ACTIVE' }).sort('-startsAt');
  const visit = await Visit.create({
    poolId: pool._id,
    customerId: pool.customerId,
    incidentId: d._id,
    serviceRequestId: d.serviceRequestId,
    contractId: contract?._id,
    type: 'EMERGENCY',
    category: 'EMERGENCY',
    urgency: 'EMERGENCY',
    title: d.title || 'Emergency',
    scheduledAt: when,
    plannedDurationMinutes: context.body.plannedDurationMinutes || 60,
    status: 'SCHEDULED',
    lastStatusAt: new Date(),
  });
  try {
    await assignVisit(visit, context.body.technicianId, 'MANUAL', { ignoreShift: true });
  } catch (error) {
    await Visit.deleteOne({ _id: visit._id });
    throw error;
  }
  d.status = 'ASSIGNED';
  d.assigneeId = context.body.technicianId;
  d.visitId = visit._id;
  d.acknowledgedAt ??= new Date();
  await d.save();
  if (d.serviceRequestId)
    await ServiceRequest.updateOne(
      { _id: d.serviceRequestId, status: 'NEW' },
      { $set: { status: 'ASSIGNED', visitId: visit._id, technicianId: context.body.technicianId } },
    );
  await notify(
    context.body.technicianId,
    'EMERGENCY_JOB',
    'Emergency job assigned',
    `${pool.name}: ${d.title || d.type || ''}`,
    'Visit',
    visit._id,
  );
  await notify(
    d.customerId,
    'EMERGENCY_DISPATCH',
    'A technician is on the way',
    pool.name,
    'Incident',
    d._id,
  );
  await audit(context.user, 'INCIDENT_DISPATCH', 'Incident', d.id, {}, { visitId: visit.id });
  return { data: { incident: incidentView(d), visit: await Visit.findById(visit._id) } };
};

export const updateIncident = async (context) => {
  office(context.user);
  const d = await Incident.findById(context.params.id);
  if (!d) throw new AppError(404, 'Not found');
  const rules = {
    OPEN: ['ACKNOWLEDGED', 'ASSIGNED', 'RESOLVED'],
    ACKNOWLEDGED: ['ASSIGNED', 'IN_PROGRESS', 'RESOLVED'],
    ASSIGNED: ['IN_PROGRESS', 'RESOLVED'],
    IN_PROGRESS: ['RESOLVED'],
    RESOLVED: [],
  };
  if (!rules[d.status].includes(context.body.status))
    throw new AppError(409, 'Invalid incident transition');
  d.status = context.body.status;
  if (context.body.assigneeId) d.assigneeId = context.body.assigneeId;
  if (context.body.note) d.resolutionNote = context.body.note;
  if (d.status === 'ACKNOWLEDGED') d.acknowledgedAt = new Date();
  if (d.status === 'RESOLVED') d.resolvedAt = new Date();
  await d.save();
  await audit(context.user, 'INCIDENT_UPDATE', 'Incident', d.id, {}, { status: d.status });
  return { data: incidentView(d) };
};
