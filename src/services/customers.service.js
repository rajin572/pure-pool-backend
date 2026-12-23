import bcrypt from 'bcryptjs';
import { list } from './shared/list.js';
import {
  User,
  Property,
  Pool,
  Visit,
  Contract,
  Invoice,
  Quote,
  Signup,
  Lead,
  CustomerNote,
  Plan,
  Schedule,
  ServiceRequest,
  VisitReport,
  Equipment,
} from '../models/index.js';
import { owned } from './shared/access.js';
import { isOffice } from '../config/roles.js';
import { AppError } from '../errors/app-error.js';
import { notify, notifyOffice, audit } from './shared/activity.js';
import { pick } from '../utils/object.js';
import { queryPage } from '../utils/pagination.js';
import { getPolicy } from './shared/policy.js';
import { deliverMail } from './providers/mail.js';
import { AUTO_QUOTE_MESSAGE } from './shared/documents.js';
import { env } from '../config/env.js';
import { nextNumber } from './shared/sequence.js';
import { customerAddressCorrection } from './pools.service.js';

const DAY = 86400000;
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Fields Back Office checks on the sign-up review page ("2 fields missing").
const REQUIRED_POOL_FIELDS = {
  poolType: 'Type',
  size: 'Size',
  waterType: 'Water type',
  surfaceType: 'Surface',
  shape: 'Shape',
};
export const missingPoolFields = (pool, property) => {
  const missing = [];
  if (!property?.address) missing.push('Address');
  for (const [field, label] of Object.entries(REQUIRED_POOL_FIELDS)) {
    if (field === 'size') {
      if (!pool.volumeM3 && !(pool.length && pool.width && pool.depth)) missing.push(label);
    } else if (!pool[field] || pool[field] === 'UNKNOWN') missing.push(label);
  }
  return missing;
};

async function customerSummaries(customers) {
  const ids = customers.map((c) => c._id);
  const [pools, properties, contracts, overdue, visits] = await Promise.all([
    Pool.find({ customerId: { $in: ids } })
      .select('customerId poolType status maintenanceEndAt')
      .lean(),
    Property.find({ customerId: { $in: ids } })
      .select('customerId city')
      .lean(),
    Contract.find({
      customerId: { $in: ids },
      status: { $in: ['ACTIVE', 'SIGNED', 'AWAITING_SIGNATURE'] },
    })
      .populate('planId', 'name code')
      .sort('-createdAt')
      .lean(),
    Invoice.aggregate([
      { $match: { customerId: { $in: ids }, status: 'ISSUED', dueAt: { $lt: new Date() } } },
      { $group: { _id: '$customerId', count: { $sum: 1 }, total: { $sum: '$total' } } },
    ]),
    Visit.aggregate([
      { $match: { customerId: { $in: ids }, status: { $in: ['SUBMITTED', 'COMPLETED'] } } },
      { $group: { _id: '$customerId', last: { $max: '$scheduledAt' } } },
    ]),
  ]);
  const { endingSoonDays } = await getPolicy('contractDefaults');
  const by = (rows, key = 'customerId') => {
    const map = new Map();
    for (const row of rows) {
      const k = String(row[key]);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(row);
    }
    return map;
  };
  const poolMap = by(pools),
    propMap = by(properties),
    contractMap = by(contracts);
  const overdueMap = new Map(overdue.map((o) => [String(o._id), o]));
  const visitMap = new Map(visits.map((v) => [String(v._id), v.last]));
  return customers.map((c) => {
    const id = String(c._id);
    const cp = poolMap.get(id) || [];
    const active = (contractMap.get(id) || []).find((x) => x.status === 'ACTIVE');
    const firstYear = active?.kind === 'INSTALLATION';
    const endsAt = active?.endsAt;
    const daysLeft = endsAt ? Math.ceil((new Date(endsAt) - Date.now()) / DAY) : null;
    return {
      ...c,
      customerType: cp.some((p) => /commercial|business/i.test(p.poolType || ''))
        ? 'BUSINESS'
        : 'RESIDENTIAL',
      poolCount: cp.length,
      area: (propMap.get(id) || []).map((p) => p.city).find(Boolean) || null,
      billing: active
        ? firstYear
          ? { label: endsAt ? 'First year' : 'First year — installation pending', until: endsAt }
          : { label: active.planId?.name ? `${active.planId.name} plan` : 'Plan', until: endsAt }
        : null,
      contractStatus: active
        ? daysLeft !== null && daysLeft <= endingSoonDays
          ? 'ENDING_SOON'
          : 'ACTIVE'
        : (contractMap.get(id) || [])[0]?.status || 'NONE',
      paymentStatus: overdueMap.has(id) ? 'OVERDUE' : 'UP_TO_DATE',
      overdueAmount: overdueMap.get(id)?.total || 0,
      lastVisitAt: visitMap.get(id) || null,
    };
  });
}

export const listCustomers = async (context) => {
  const filter = { role: 'CUSTOMER' };
  if (context.query.status) filter.accountStatus = context.query.status;
  if (context.query.blocked === 'true') filter.accountStatus = 'SUSPENDED';
  // Customers waiting for the office to act on their "delete my account" request.
  if (context.query.deletionRequested === 'true') filter.deletionRequestedAt = { $ne: null };
  // Deleted (anonymized) customers stay in the database for billing history but not in the list.
  filter.deletedAt = null;
  if (context.query.search) {
    const rx = new RegExp(escapeRegex(context.query.search), 'i');
    filter.$or = [{ name: rx }, { email: rx }, { phone: rx }];
  }
  const { page, limit } = queryPage(context);
  const [rows, total] = await Promise.all([
    User.find(filter)
      .sort(context.query.sort === 'name' ? 'name' : '-createdAt')
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    User.countDocuments(filter),
  ]);
  return { data: await customerSummaries(rows), meta: { page, limit, total } };
};

export const customerDetails = async (context) => {
  const customer = await owned(context.user, User, context.params.id, '_id');
  const office = isOffice(context.user);
  const [properties, pools, contracts, invoices, quotes, notes, schedules, openRequests, visits] =
    await Promise.all([
      Property.find({ customerId: customer._id }),
      Pool.find({ customerId: customer._id }),
      Contract.find({ customerId: customer._id }).populate('planId').sort('-createdAt'),
      Invoice.find({ customerId: customer._id }).sort('-createdAt').limit(50),
      Quote.find({ customerId: customer._id })
        .select(office ? '' : '-officeNote')
        .sort('-createdAt')
        .limit(50),
      office
        ? CustomerNote.find({ customerId: customer._id })
            .sort('-createdAt')
            .limit(100)
            .populate('authorId', 'name role')
        : [],
      Schedule.find({
        poolId: { $in: await Pool.distinct('_id', { customerId: customer._id }) },
        active: true,
      }).populate('technicianId', 'name'),
      ServiceRequest.countDocuments({
        customerId: customer._id,
        status: { $in: ['NEW', 'ASSIGNED', 'IN_PROGRESS'] },
      }),
      Visit.find({ customerId: customer._id })
        .sort('-scheduledAt')
        .limit(100)
        .populate('technicianId', 'name')
        .populate('poolId', 'name')
        .lean(),
    ]);
  const reports = await VisitReport.find({ visitId: { $in: visits.map((v) => v._id) } })
    .select('visitId status waterReadings durationMinutes flags')
    .lean();
  const reportMap = new Map(reports.map((r) => [String(r.visitId), r]));
  const reading = (r, name) => r?.waterReadings?.find((w) => w.name?.toLowerCase() === name)?.value;
  const visitRows = visits.map((v) => {
    const r = reportMap.get(String(v._id));
    return {
      ...v,
      report: r
        ? {
            id: r._id,
            status: r.status,
            durationMinutes: r.durationMinutes,
            ph: reading(r, 'ph'),
            chlorine: reading(r, 'chlorine'),
            flags: office ? r.flags : undefined,
          }
        : null,
    };
  });
  const [summary] = await customerSummaries([customer.toObject()]);
  const activeContract = contracts.find((c) => c.status === 'ACTIVE');
  return {
    data: {
      customer,
      summary: {
        customerType: summary.customerType,
        area: summary.area,
        billing: summary.billing,
        contractStatus: summary.contractStatus,
        paymentStatus: summary.paymentStatus,
        overdueAmount: summary.overdueAmount,
        pools: pools.length,
        lastVisitAt: summary.lastVisitAt,
        openItems: openRequests,
        plan: activeContract?.planId
          ? {
              name: activeContract.planId.name,
              annualPrice: activeContract.lockedPrice || activeContract.planId.annualPrice,
              renewsAt: activeContract.endsAt,
            }
          : null,
      },
      properties,
      pools,
      contracts,
      invoices,
      quotes,
      schedules,
      visits: visitRows,
      notes,
    },
  };
};

export const addCustomerNote = async (context) => {
  if (!(await User.exists({ _id: context.params.id, role: 'CUSTOMER' })))
    throw new AppError(404, 'Customer not found');
  const note = await CustomerNote.create({
    customerId: context.params.id,
    authorId: context.user._id,
    text: context.body.text,
  });
  return { data: await note.populate('authorId', 'name role'), created: true };
};

export const listCustomerNotes = async (context) =>
  list(CustomerNote, { customerId: context.params.id }, context);

// Back Office "blocked" customers (Show blocked only). Blocking revokes sessions.
export const setCustomerStatus = async (context) => {
  const u = await User.findOne({ _id: context.params.id, role: 'CUSTOMER' });
  if (!u) throw new AppError(404, 'Customer not found');
  const before = u.accountStatus;
  if (context.body.accountStatus === 'APPROVED' && !['SUSPENDED', 'APPROVED'].includes(before))
    throw new AppError(409, 'Use the sign-up review to approve new customers');
  u.accountStatus = context.body.accountStatus;
  await u.save();
  if (u.accountStatus === 'SUSPENDED')
    await User.updateOne({ _id: u._id }, { $inc: { tokenVersion: 1 } });
  await audit(
    context.user,
    'CUSTOMER_STATUS',
    'User',
    u._id,
    { accountStatus: before },
    {
      accountStatus: u.accountStatus,
      reason: context.body.reason,
    },
  );
  return { data: { id: u.id, accountStatus: u.accountStatus } };
};

/**
 * Account deletion (customer asked through POST /auth/me/deletion-request, the office confirms here).
 * The account is anonymized, not removed: contracts, invoices and visit reports stay for billing and
 * history, but they now point at "Deleted customer" and every personal detail is wiped. Refused while
 * the customer still has a live contract or an unpaid invoice.
 */
export const deleteCustomer = async (context) => {
  const customer = await User.findOne({ _id: context.params.id, role: 'CUSTOMER' });
  if (!customer) throw new AppError(404, 'Customer not found');
  if (customer.deletedAt) throw new AppError(409, 'This account was already deleted');

  const [openContracts, unpaidInvoices] = await Promise.all([
    Contract.countDocuments({
      customerId: customer._id,
      status: { $in: ['ACTIVE', 'SIGNED', 'AWAITING_SIGNATURE'] },
    }),
    Invoice.countDocuments({ customerId: customer._id, status: 'ISSUED' }),
  ]);
  if (openContracts || unpaidInvoices)
    throw new AppError(
      409,
      `Cannot delete this account yet: ${openContracts} open contract(s) and ${unpaidInvoices} unpaid invoice(s). End the contracts and settle the invoices first.`,
    );

  const now = new Date();
  const poolIds = await Pool.distinct('_id', { customerId: customer._id });
  // Stop everything that would still touch the customer.
  await Schedule.updateMany({ poolId: { $in: poolIds }, active: true }, { active: false });
  await Visit.updateMany(
    {
      customerId: customer._id,
      status: { $in: ['SCHEDULED', 'ASSIGNED'] },
      scheduledAt: { $gt: now },
    },
    { status: 'CANCELLED' },
  );
  await ServiceRequest.updateMany(
    { customerId: customer._id, status: { $in: ['NEW', 'ASSIGNED'] } },
    { status: 'CANCELLED', cancelReason: 'Account deleted' },
  );
  // Wipe personal details, keep the records.
  await Property.updateMany(
    { customerId: customer._id },
    {
      name: 'Removed',
      address: 'Removed',
      $unset: { city: '', postalCode: '', location: '' },
      contacts: [],
    },
  );
  await Pool.updateMany(
    { customerId: customer._id },
    {
      photos: [],
      maintenanceActive: false,
      $unset: { notes: '', accessInstructions: '', locationNotes: '', equipmentNotes: '' },
    },
  );
  await Lead.updateMany(
    { customerId: customer._id },
    {
      name: 'Deleted customer',
      email: `deleted-${customer.id}@deleted.invalid`,
      $unset: { phone: '', message: '', notes: '', poolLocation: '' },
    },
  );
  // Last, so a failed run can simply be repeated: the account is renamed, locked and signed out.
  await User.updateOne(
    { _id: customer._id },
    {
      name: 'Deleted customer',
      email: `deleted-${customer.id}@deleted.invalid`,
      accountStatus: 'SUSPENDED',
      emailVerified: false,
      deletedAt: now,
      notificationPreferences: {
        email: false,
        push: false,
        visitReminders: false,
        reports: false,
        billing: false,
      },
      $unset: {
        phone: '',
        avatarUrl: '',
        passwordHash: '',
        refreshHash: '',
        refreshExpiresAt: '',
        resetHash: '',
        resetExpiresAt: '',
        verificationHash: '',
        verificationExpiresAt: '',
      },
      $inc: { tokenVersion: 1 },
    },
  );
  await audit(context.user, 'CUSTOMER_DELETED', 'User', customer._id, {}, { deletedAt: now });
  return { data: { id: customer.id, deletedAt: now } };
};

async function signupView(s) {
  const customer = await User.findById(s.customerId).select(
    'name email phone emailVerified accountStatus createdAt preferredLocale',
  );
  const pools = await Pool.find({ customerId: s.customerId }).populate('propertyId');
  const poolViews = pools.map((p) => ({
    ...p.toObject(),
    missingFields: missingPoolFields(p, p.propertyId),
  }));
  return {
    ...s.toObject(),
    customer,
    pools: poolViews,
    waitingDays: Math.floor((Date.now() - new Date(s.createdAt)) / DAY),
    missingFieldCount: poolViews.reduce((n, p) => n + p.missingFields.length, 0),
    progress: !customer?.emailVerified
      ? 'EMAIL_NOT_VERIFIED'
      : !pools.length
        ? 'POOL_DETAILS_MISSING'
        : s.submittedAt
          ? 'READY_FOR_REVIEW'
          : 'IN_PROGRESS',
  };
}

export const listSignups = async (context) => {
  const filter = context.query.status ? { status: context.query.status } : {};
  const { page, limit } = queryPage(context);
  const [rows, total, counts] = await Promise.all([
    Signup.find(filter)
      .sort('-createdAt')
      .skip((page - 1) * limit)
      .limit(limit),
    Signup.countDocuments(filter),
    Signup.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  return {
    data: await Promise.all(rows.map(signupView)),
    meta: { page, limit, total, counts: Object.fromEntries(counts.map((c) => [c._id, c.n])) },
  };
};

export const signupDetails = async (context) => {
  const s = await Signup.findById(context.params.id);
  if (!s) throw new AppError(404, 'Sign-up not found');
  return { data: await signupView(s) };
};

export const reviewSignup = async (context) => {
  const s = await Signup.findById(context.params.id);
  if (!s) throw new AppError(404, 'Sign-up not found');
  if (s.status !== 'WAITING') throw new AppError(409, 'Already reviewed');
  const customer = await User.findById(s.customerId);
  if (context.body.approve && !customer?.emailVerified)
    throw new AppError(409, 'Customer email must be verified before approval');
  const status = context.body.approve ? 'APPROVED' : 'TURNED_DOWN';
  s.status = status;
  s.reason = context.body.reason || '';
  s.reviewedBy = context.user._id;
  s.reviewedAt = new Date();
  await s.save();
  await User.updateOne(
    { _id: s.customerId },
    { accountStatus: context.body.approve ? 'APPROVED' : 'REJECTED' },
  );
  await Pool.updateMany(
    { customerId: s.customerId, status: { $in: ['DRAFT', 'PENDING_VERIFICATION'] } },
    {
      $set: {
        status: context.body.approve ? 'VERIFIED' : 'DRAFT',
        onboardingStatus: context.body.approve ? 'APPROVED' : 'DRAFT',
      },
    },
  );
  // Designer #1: approval activates the account only. Installation is mandatory, so every
  // approved pool gets an installation quote in "Quotes to price". Maintenance stays off.
  const createdQuotes = [];
  if (context.body.approve) {
    const pools = await Pool.find({ customerId: s.customerId, onboardingStatus: 'APPROVED' });
    for (const pool of pools) {
      if (
        await Quote.exists({
          poolId: pool._id,
          kind: 'INSTALLATION',
          status: { $nin: ['DECLINED', 'EXPIRED'] },
        })
      )
        continue;
      const q = await Quote.create({
        number: await nextNumber('QT'),
        customerId: s.customerId,
        poolId: pool._id,
        createdBy: context.user._id,
        kind: 'INSTALLATION',
        category: 'INSTALLATION',
        title: `Installation and first-year maintenance — ${pool.name}`,
        status: 'TO_PRICE',
        message: AUTO_QUOTE_MESSAGE,
      });
      createdQuotes.push(q.id);
    }
  }
  await notify(
    s.customerId,
    'SIGNUP_REVIEW',
    context.body.approve ? 'Account approved' : 'Application reviewed',
    context.body.approve
      ? 'Your account is active. We are preparing your installation quote.'
      : s.reason || 'Your application could not be approved.',
  );
  // Not awaited: the review is already saved, so the office gets its answer without waiting
  // for the SMTP server. deliverMail never throws.
  if (customer)
    void deliverMail(
      customer.email,
      context.body.approve ? 'Your Pure Pool account is active' : 'Your Pure Pool application',
      context.body.approve
        ? 'Your account has been approved. You can now sign in to see your pool and your installation quote.'
        : `Your application was reviewed and could not be approved. ${s.reason || ''}`.trim(),
    );
  await audit(context.user, 'SIGNUP_REVIEW', 'Signup', s._id, {}, { status, createdQuotes });
  return { data: { ...s.toObject(), installationQuoteIds: createdQuotes } };
};

/*
 * Customer registration wizard (Location -> Specifications -> Shape -> Photos -> Equipment
 * -> Review). One call stores the property and the pool; it can be called again to edit
 * before review. `submit: true` marks the sign-up ready for Back Office review.
 */
export const savePoolOnboarding = async (context) => {
  if (context.user.role !== 'CUSTOMER') throw new AppError(403, 'Customer account required');
  const b = context.body;
  let pool = b.poolId ? await Pool.findOne({ _id: b.poolId, customerId: context.user._id }) : null;
  if (b.poolId && !pool) throw new AppError(404, 'Pool not found');
  if (pool && !['DRAFT', 'PENDING_VERIFICATION'].includes(pool.status))
    throw new AppError(409, 'Approved pools are changed from Pool settings');
  const propertyFields = {
    name: b.location.propertyName || b.location.address,
    address: b.location.address,
    city: b.location.city,
    postalCode: b.location.postalCode,
    ...(b.location.location ? { location: b.location.location } : {}),
  };
  let property = pool ? await Property.findById(pool.propertyId) : null;
  if (property) Object.assign(property, propertyFields);
  else property = new Property({ ...propertyFields, customerId: context.user._id });
  await property.save();
  const spec = b.specifications || {};
  const volumeM3 =
    spec.volumeLitres !== undefined
      ? Math.round((spec.volumeLitres / 1000) * 100) / 100
      : spec.volumeM3;
  const poolFields = {
    name: b.poolName || pool?.name || 'Main Pool',
    accessInstructions: b.location.accessInstructions,
    poolType: spec.poolType,
    length: spec.length,
    width: spec.width,
    depth: spec.depth,
    maxDepth: spec.maxDepth,
    volumeM3,
    waterType: spec.waterType,
    surfaceType: spec.surfaceType,
    shape: b.shape,
    photos: b.photos,
    equipmentNotes: b.equipmentNotes,
    preferredVisitWeekDay: b.preferredVisitWeekDay,
    preferredVisitTime: b.preferredVisitTime,
  };
  for (const k of Object.keys(poolFields)) if (poolFields[k] === undefined) delete poolFields[k];
  if (pool) Object.assign(pool, poolFields);
  else
    pool = new Pool({
      ...poolFields,
      customerId: context.user._id,
      propertyId: property._id,
      status: 'PENDING_VERIFICATION',
      onboardingStatus: 'PENDING_REVIEW',
    });
  await pool.save();
  const signup = await Signup.findOneAndUpdate(
    { customerId: context.user._id, status: 'WAITING' },
    {
      $addToSet: { poolIds: pool._id },
      ...(b.submit ? { $set: { submittedAt: new Date() } } : {}),
    },
    { new: true },
  );
  if (b.submit && signup)
    await notifyOffice(
      'SIGNUP_SUBMITTED',
      'Sign-up waiting',
      `${context.user.name} submitted pool details for review`,
      'Signup',
      signup._id,
    );
  return {
    data: {
      property,
      pool,
      signup,
      missingFields: missingPoolFields(pool, property),
      message: b.submit
        ? 'Your account is being reviewed by our team. We will email you as soon as it is active.'
        : 'Saved',
    },
    created: !b.poolId,
  };
};

export const myOnboarding = async (context) => {
  const signup = await Signup.findOne({ customerId: context.user._id }).sort('-createdAt');
  const pools = await Pool.find({ customerId: context.user._id }).populate('propertyId');
  return {
    data: {
      accountStatus: context.user.accountStatus,
      emailVerified: context.user.emailVerified,
      signup,
      pools: pools.map((p) => ({
        ...p.toObject(),
        missingFields: missingPoolFields(p, p.propertyId),
      })),
      nextStep: !context.user.emailVerified
        ? 'VERIFY_EMAIL'
        : !pools.length
          ? 'POOL_DETAILS'
          : signup?.status === 'WAITING' && !signup.submittedAt
            ? 'SUBMIT_FOR_REVIEW'
            : signup?.status === 'WAITING'
              ? 'WAITING_FOR_APPROVAL'
              : context.user.accountStatus === 'APPROVED'
                ? 'DONE'
                : 'REVIEWED',
    },
  };
};

export const createProperty = async (context) => {
  const customerId =
    isOffice(context.user) && context.body.customerId ? context.body.customerId : context.user._id;
  if (!isOffice(context.user) && String(customerId) !== String(context.user._id))
    throw new AppError(403, 'Forbidden');
  if (!(await User.exists({ _id: customerId, role: 'CUSTOMER' })))
    throw new AppError(422, 'Customer required');
  const doc = await Property.create({
    ...pick(context.body, ['name', 'address', 'city', 'postalCode', 'location', 'contacts']),
    customerId,
  });
  return { data: doc, created: true };
};

// Address changes are not pricing-affecting (designer #9), so they apply directly with audit.
export const updateProperty = async (context) => {
  const p = await Property.findById(context.params.id);
  if (!p) throw new AppError(404, 'Property not found');
  if (!isOffice(context.user) && String(p.customerId) !== String(context.user._id))
    throw new AppError(403, 'Forbidden');
  const before = p.toObject();
  if (context.user.role === 'CUSTOMER') {
    const correction = await customerAddressCorrection(p, context.body, context.user);
    if (correction) {
      Object.assign(p, pick(context.body, ['name', 'location']));
      await p.save();
      return {
        data: {
          property: p,
          applied: correction.applied,
          reviewRequired: correction.reviewRequired,
        },
      };
    }
  }
  Object.assign(p, pick(context.body, ['name', 'address', 'city', 'postalCode', 'location']));
  // An edited address without new coordinates would keep pointing at the old place.
  if (
    context.body.location === undefined &&
    ['address', 'city', 'postalCode'].some(
      (k) => context.body[k] !== undefined && context.body[k] !== before[k],
    )
  )
    p.location = undefined;
  await p.save();
  await audit(context.user, 'PROPERTY_UPDATE', 'Property', p._id, before, p.toObject());
  return { data: p };
};

export const properties = async (context) =>
  list(
    Property,
    isOffice(context.user)
      ? context.query.customerId
        ? { customerId: context.query.customerId }
        : {}
      : { customerId: context.user._id },
    context,
  );

export const publicLead = async (context) => {
  const d = await Lead.create({
    name: context.body.name,
    email: context.body.email,
    phone: context.body.phone,
    kind: context.body.kind || 'QUOTE',
    selectedPlanCode: context.body.selectedPlanCode,
    poolLocation: context.body.poolLocation,
    poolSize: context.body.poolSize,
    message: context.body.message,
  });
  await notifyOffice(
    'LEAD',
    d.kind === 'CONTACT' ? 'New contact message' : 'New quote request',
    `${d.name} (${d.email})`,
    'Lead',
    d._id,
  );
  if (env.officeEmail) {
    const lines = [
      `Name: ${d.name}`,
      `Email: ${d.email}`,
      d.phone && `Phone: ${d.phone}`,
      d.selectedPlanCode && `Plan: ${d.selectedPlanCode}`,
      d.poolLocation && `Pool location: ${d.poolLocation}`,
      d.poolSize && `Pool size: ${d.poolSize}`,
      d.message && `\n${d.message}`,
    ].filter(Boolean);
    // Best effort: the lead is already saved, a mail failure must not fail the request.
    await deliverMail(
      env.officeEmail,
      d.kind === 'CONTACT' ? 'New contact message' : 'New quote request',
      lines.join('\n'),
    );
  }
  return {
    data: {
      id: d.id,
      reference: `LEAD-${String(d.id).slice(-8).toUpperCase()}`,
      message: 'Inquiry received',
    },
    created: true,
  };
};

// Public pricing for the marketing website (no internal fields).
export const publicPlans = async () => ({
  data: await Plan.find({ active: true })
    .select(
      'name code description annualPrice currency visitFrequency visitsPerYear inclusions priorityResponse taxRate',
    )
    .sort('annualPrice'),
});

export const leads = async (context) =>
  list(Lead, context.query.status ? { status: context.query.status } : {}, context);

/*
 * Client document, 22 December 2026, item 6: the office wanted to keep every customer's password.
 * Passwords are stored only as a hash, so nobody can read them; instead an admin or manager sets a
 * new one and gives it to the customer. All the customer's sessions are signed out.
 */
export const setCustomerPassword = async (context) => {
  const u = await User.findOne({ _id: context.params.id, role: 'CUSTOMER' }).select(
    '+passwordHash +tokenVersion',
  );
  if (!u) throw new AppError(404, 'Customer not found');
  u.passwordHash = await bcrypt.hash(context.body.password, 12);
  u.refreshHash = undefined;
  u.refreshExpiresAt = undefined;
  u.resetHash = undefined;
  u.resetExpiresAt = undefined;
  u.tokenVersion = (u.tokenVersion || 0) + 1;
  await u.save();
  await audit(context.user, 'CUSTOMER_PASSWORD_SET', 'User', u.id);
  // Best effort, and never with the password itself.
  await deliverMail(
    u.email,
    'Your Pure Pool password was changed',
    `Hello ${u.name}, the Pure Pool office has set a new password for your account. ` +
      'They will give it to you. If you did not ask for this, please contact the office.',
  );
  return { data: { message: 'Password set; the customer has been signed out everywhere' } };
};

export const updateLead = async (context) => {
  const d = await Lead.findById(context.params.id);
  if (!d) throw new AppError(404, 'Lead not found');
  for (const k of ['status', 'notes', 'assignedTo', 'customerId'])
    if (context.body[k] !== undefined) d[k] = context.body[k];
  await d.save();
  await audit(context.user, 'LEAD_UPDATE', 'Lead', d.id);
  return { data: d };
};

// Back Office global search (header search box): customers, pools and technicians.
export const globalSearch = async (context) => {
  const q = (context.query.q || '').trim();
  if (q.length < 2) return { data: { customers: [], pools: [], technicians: [] } };
  const rx = new RegExp(escapeRegex(q), 'i');
  const [customers, pools, technicians, equipment] = await Promise.all([
    User.find({ role: 'CUSTOMER', $or: [{ name: rx }, { email: rx }, { phone: rx }] })
      .select('name email phone accountStatus')
      .limit(10),
    Pool.find({ name: rx })
      .select('name customerId status')
      .populate('customerId', 'name')
      .limit(10),
    User.find({ role: 'TECHNICIAN', $or: [{ name: rx }, { email: rx }] })
      .select('name email phone')
      .limit(10),
    Equipment.find({ serialNumber: rx }).select('poolId type brand model serialNumber').limit(5),
  ]);
  return { data: { customers, pools, technicians, equipment } };
};
