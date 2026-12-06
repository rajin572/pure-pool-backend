import {
  Setting,
  AuditLog,
  User,
  Visit,
  Incident,
  Quote,
  Signup,
  Invoice,
  TechnicianProfile,
  ServiceRequest,
  PoolCorrection,
  VisitReport,
  PendingCharge,
  Contract,
} from '../models/index.js';
import { AppError } from '../errors/app-error.js';
import { audit } from './shared/activity.js';
import { list } from './shared/list.js';
import { localDayBounds, localDateISO } from '../utils/time.js';
import { env } from '../config/env.js';
import {
  COMMERCIAL_POLICY_KEYS,
  POLICY_DEFAULTS,
  validatePolicyValue,
  allPolicies,
} from './shared/policy.js';
import { hasShift } from './scheduling.service.js';

export const getSettings = async () => ({
  data: await Setting.find({}),
  meta: { effectivePolicies: await allPolicies() },
});

export const getPolicies = async () => ({
  data: await allPolicies(),
  meta: { defaults: POLICY_DEFAULTS },
});

export const setSetting = async (context) => {
  if (COMMERCIAL_POLICY_KEYS.includes(context.params.key) && context.user.role !== 'ADMIN')
    throw new AppError(403, 'Only admin may change commercial policy');
  const value = validatePolicyValue(context.params.key, context.body.value);
  const d = await Setting.findOneAndUpdate(
    { key: context.params.key },
    { value, updatedBy: context.user.id },
    { upsert: true, new: true },
  );
  await audit(context.user, 'SETTING_UPDATE', 'Setting', d.id, {}, { key: d.key, value });
  return { data: d };
};

export const auditLogs = async (context) =>
  list(
    AuditLog,
    {
      ...(context.query.entity ? { entity: context.query.entity } : {}),
      ...(context.query.entityId ? { entityId: context.query.entityId } : {}),
    },
    context,
  );

export const dashboard = async () => {
  const now = new Date();
  const { start: today, end: tomorrow } = localDayBounds(now, env.timezone);
  const [
    customers,
    visitsToday,
    visitsDone,
    problems,
    quotes,
    signups,
    invoices,
    technicians,
    reportsToCheck,
    pendingCharges,
  ] = await Promise.all([
    User.countDocuments({ role: 'CUSTOMER', accountStatus: 'APPROVED' }),
    Visit.countDocuments({
      scheduledAt: { $gte: today, $lt: tomorrow },
      status: { $nin: ['CANCELLED'] },
    }),
    Visit.countDocuments({
      scheduledAt: { $gte: today, $lt: tomorrow },
      status: { $in: ['SUBMITTED', 'COMPLETED'] },
    }),
    Incident.countDocuments({ status: { $ne: 'RESOLVED' } }),
    Quote.countDocuments({ status: 'TO_PRICE' }),
    Signup.countDocuments({ status: 'WAITING' }),
    Invoice.aggregate([
      { $match: { status: 'ISSUED' } },
      { $group: { _id: null, total: { $sum: '$total' } } },
    ]),
    TechnicianProfile.countDocuments({ active: true }),
    VisitReport.countDocuments({ status: 'TO_CHECK' }),
    PendingCharge.countDocuments({ status: 'PENDING_REVIEW' }),
  ]);

  // "Needs your attention" feed, newest first, each with the action the button performs.
  const [emergencies, toPrice, waiting, unassigned, corrections] = await Promise.all([
    Incident.find({ status: { $ne: 'RESOLVED' }, severity: { $in: ['HIGH', 'CRITICAL'] } })
      .sort('-createdAt')
      .limit(5)
      .populate('poolId', 'name'),
    Quote.find({ status: 'TO_PRICE' }).sort('createdAt').limit(5).populate('customerId', 'name'),
    Signup.find({ status: 'WAITING' }).sort('createdAt').limit(5).populate('customerId', 'name'),
    ServiceRequest.find({ status: 'NEW' })
      .sort('createdAt')
      .limit(5)
      .populate('customerId', 'name'),
    PoolCorrection.find({ status: 'REVIEW_REQUIRED' })
      .sort('createdAt')
      .limit(5)
      .populate('poolId', 'name'),
  ]);
  const attention = [
    ...emergencies.map((x) => ({
      type: 'EMERGENCY',
      severity: 'HIGH',
      title: `Emergency — ${x.title || x.type || 'incident'} at ${x.poolId?.name || 'pool'}`,
      at: x.createdAt,
      action: 'VIEW',
      resourceType: 'Incident',
      resourceId: x._id,
    })),
    ...toPrice.map((x) => ({
      type: 'QUOTE_TO_PRICE',
      severity: 'MEDIUM',
      title:
        `Quote needs pricing — ${x.title || x.kind.toLowerCase()} for ${x.customerId?.name || ''}`.trim(),
      at: x.createdAt,
      action: 'PRICE',
      resourceType: 'Quote',
      resourceId: x._id,
    })),
    ...waiting.map((x) => ({
      type: 'SIGNUP_WAITING',
      severity: 'MEDIUM',
      title: `Sign-up waiting — ${x.customerId?.name || ''}`,
      at: x.createdAt,
      action: 'REVIEW',
      resourceType: 'Signup',
      resourceId: x._id,
    })),
    ...unassigned.map((x) => ({
      type: 'REQUEST_UNASSIGNED',
      severity: 'MEDIUM',
      title: `Request unassigned — ${x.kind.toLowerCase().replace('_', ' ')}, ${x.customerId?.name || ''}`,
      at: x.createdAt,
      action: 'ASSIGN',
      resourceType: 'ServiceRequest',
      resourceId: x._id,
    })),
    ...corrections.map((x) => ({
      type: 'POOL_DETAILS_TO_CHECK',
      severity: 'LOW',
      title: `Pool details to check — ${x.poolId?.name || ''}`,
      at: x.createdAt,
      action: 'CHECK',
      resourceType: 'PoolCorrection',
      resourceId: x._id,
    })),
  ].sort((a, b) => (a.type === 'EMERGENCY' ? -1 : b.type === 'EMERGENCY' ? 1 : b.at - a.at));

  // "Today's team".
  const profiles = await TechnicianProfile.find({ active: true }).populate(
    'userId',
    'name avatarUrl',
  );
  const visits = await Visit.find({
    scheduledAt: { $gte: today, $lt: tomorrow },
    technicianId: { $in: profiles.map((p) => p.userId?._id).filter(Boolean) },
    status: { $nin: ['CANCELLED'] },
  })
    .select('technicianId status lastStatusAt poolId')
    .populate('poolId', 'name');
  const team = profiles
    .filter((p) => p.userId)
    .map((p) => {
      const own = visits.filter((v) => String(v.technicianId) === String(p.userId._id));
      const at = own.find((v) => v.status === 'IN_PROGRESS');
      const enRoute = own.find((v) => v.status === 'EN_ROUTE');
      const lastUpdate = own.reduce(
        (m, v) => (v.lastStatusAt && (!m || v.lastStatusAt > m) ? v.lastStatusAt : m),
        p.lastLocation?.at || null,
      );
      return {
        technicianId: p.userId._id,
        profileId: p._id,
        name: p.userId.name,
        avatarUrl: p.userId.avatarUrl,
        area: p.area,
        working: hasShift(p, now, 1) || own.length > 0,
        done: own.filter((v) => ['SUBMITTED', 'COMPLETED'].includes(v.status)).length,
        total: own.filter((v) => v.status !== 'MISSED').length,
        status: at
          ? `At ${at.poolId?.name || 'a pool'}`
          : enRoute
            ? `En route to ${enRoute.poolId?.name || 'a pool'}`
            : null,
        lastUpdateAt: lastUpdate,
      };
    })
    .filter((t) => t.working || t.total)
    .sort((a, b) => b.total - a.total);

  return {
    data: {
      date: localDateISO(now, env.timezone),
      customers,
      visitsToday,
      visitsDone,
      openProblems: problems,
      quotesToPrice: quotes,
      newSignups: signups,
      unpaidAmount: invoices[0]?.total || 0,
      technicians,
      reportsToCheck,
      pendingCharges,
      needsAttention: attention.slice(0, 15),
      todaysTeam: team,
    },
  };
};

// Sidebar badge counts for the back office navigation.
export const navigationCounts = async () => {
  const [emergency, requests, quotes, signups, reports, invoices, contracts] = await Promise.all([
    Incident.countDocuments({
      status: { $ne: 'RESOLVED' },
      severity: { $in: ['HIGH', 'CRITICAL'] },
    }),
    ServiceRequest.countDocuments({ status: { $in: ['NEW', 'ASSIGNED', 'IN_PROGRESS'] } }),
    Quote.countDocuments({ status: 'TO_PRICE' }),
    Signup.countDocuments({ status: 'WAITING' }),
    VisitReport.countDocuments({ status: 'TO_CHECK' }),
    Invoice.countDocuments({ status: 'ISSUED' }),
    Contract.countDocuments({ status: 'AWAITING_SIGNATURE' }),
  ]);
  return {
    data: { emergency, requests, quotes, signups, visitReports: reports, invoices, contracts },
  };
};
