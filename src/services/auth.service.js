import {
  User,
  Signup,
  TechnicianProfile,
  Visit,
  Quote,
  Pool,
  VisitReport,
  Notification,
  Schedule,
} from '../models/index.js';
import { AppError } from '../errors/app-error.js';
import bcrypt from 'bcryptjs';
import { hash } from '../utils/crypto.js';
import { audit, notify, notifyOffice } from './shared/activity.js';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { sendMail, deliverMail, mailConfigured } from './providers/mail.js';
import { pick } from '../utils/object.js';
import { nextEmployeeCode } from './shared/sequence.js';
import { hasShift, autoAssign } from './scheduling.service.js';
import { localDayBounds, localDateISO, localToUtc, addCalendarDays } from '../utils/time.js';

const CODE_TTL_MINUTES = 15;
const MAX_CODE_ATTEMPTS = 5;
const otp = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

const sanitize = (u) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  phone: u.phone,
  role: u.role,
  accountStatus: u.accountStatus,
  emailVerified: u.emailVerified,
  preferredLocale: u.preferredLocale,
  avatarUrl: u.avatarUrl,
  notificationPreferences: u.notificationPreferences,
  deletionRequestedAt: u.deletionRequestedAt,
  lastLoginAt: u.lastLoginAt,
});

async function sendVerificationCode(user) {
  const code = otp();
  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        verificationHash: hash(`verify:${user.id}:${code}`),
        verificationExpiresAt: new Date(Date.now() + CODE_TTL_MINUTES * 60000),
        verificationAttempts: 0,
      },
    },
  );
  await deliverMail(
    user.email,
    'Pure Pool verification code',
    `Your Pure Pool verification code is ${code}. It expires in ${CODE_TTL_MINUTES} minutes.`,
  );
}

export const register = async (context) => {
  const { email, password, name, phone, preferredLocale } = context.body;
  if (await User.exists({ email: email.toLowerCase() }))
    throw new AppError(409, 'Email already registered');
  const u = await User.create({
    email,
    name,
    phone,
    preferredLocale,
    passwordHash: await bcrypt.hash(password, 12),
    role: 'CUSTOMER',
    accountStatus: 'PENDING_REVIEW',
  });
  await Signup.create({ customerId: u._id, status: 'WAITING' });
  await audit(u, 'REGISTER', 'User', u._id);
  await sendVerificationCode(u);
  const fresh = await User.findById(u._id).select('+refreshHash +tokenVersion');
  const tokens = await tokenPair(fresh);
  return {
    data: {
      user: sanitize(fresh),
      ...tokens,
      nextStep: 'VERIFY_EMAIL',
      message: 'Account created. Enter the 6-digit code sent to your email.',
    },
    created: true,
  };
};

export const login = async (context) => {
  const u = await User.findOne({ email: context.body.email.toLowerCase() }).select(
    '+passwordHash +refreshHash +tokenVersion',
  );
  const valid =
    u && u.passwordHash && (await bcrypt.compare(context.body.password, u.passwordHash));
  if (!valid) throw new AppError(401, 'Invalid email or password');
  if (['SUSPENDED', 'REJECTED'].includes(u.accountStatus))
    throw new AppError(403, 'Account not available');
  u.lastLoginAt = new Date();
  const tokens = await tokenPair(u);
  return { data: { user: sanitize(u), ...tokens } };
};

const tokenPair = async (u) => {
  const accessToken = sign(u),
    refreshToken = sign(u, 'refresh');
  u.refreshHash = hash(refreshToken);
  u.refreshExpiresAt = new Date(Date.now() + env.refreshDays * 86400000);
  await u.save();
  return { accessToken, refreshToken, tokenType: 'Bearer' };
};

const sign = (u, type = 'access') =>
  jwt.sign(
    {
      sub: String(u._id),
      type,
      jti: crypto.randomUUID(),
      ver: u.tokenVersion || 0,
    },
    type === 'access' ? env.jwtAccess : env.jwtRefresh,
    {
      algorithm: 'HS256',
      issuer: 'pure-pool',
      audience: 'pure-pool-api',
      expiresIn: type === 'access' ? env.accessTTL : `${env.refreshDays}d`,
    },
  );

export const refresh = async (context) => {
  const token = context.body.refreshToken;
  if (!token) throw new AppError(400, 'Refresh token required');
  let d;
  try {
    d = jwt.verify(token, env.jwtRefresh, {
      algorithms: ['HS256'],
      issuer: 'pure-pool',
      audience: 'pure-pool-api',
    });
  } catch {
    throw new AppError(401, 'Invalid refresh token');
  }
  if (d.type !== 'refresh') throw new AppError(401, 'Wrong token type');
  const u = await User.findById(d.sub).select('+refreshHash +tokenVersion');
  if (!u || !u.refreshHash || u.refreshHash !== hash(token) || u.refreshExpiresAt < new Date())
    throw new AppError(401, 'Refresh token revoked');
  if (['SUSPENDED', 'REJECTED'].includes(u.accountStatus))
    throw new AppError(403, 'Account not available');
  const accessToken = sign(u),
    refreshToken = sign(u, 'refresh');
  const rotated = await User.updateOne(
    {
      _id: u._id,
      refreshHash: hash(token),
      refreshExpiresAt: { $gt: new Date() },
    },
    {
      $set: {
        refreshHash: hash(refreshToken),
        refreshExpiresAt: new Date(Date.now() + env.refreshDays * 86400000),
      },
    },
  );
  if (!rotated.modifiedCount) throw new AppError(401, 'Refresh token revoked');
  return { data: { accessToken, refreshToken, tokenType: 'Bearer' } };
};

export const logout = async (context) => {
  await User.updateOne(
    { _id: context.user._id },
    {
      $unset: { refreshHash: 1, refreshExpiresAt: 1 },
      $inc: { tokenVersion: 1 },
    },
  );
  return { data: { message: 'Logged out' } };
};

export const me = async (context) => {
  const data = sanitize(context.user);
  // Technician app: installers and technicians share the app; it shows which one this is.
  if (context.user.role === 'TECHNICIAN') {
    const profile = await TechnicianProfile.findOne({ userId: context.user._id }).select('kind');
    return { data: { ...data, technicianKind: profile?.kind || 'TECHNICIAN' } };
  }
  return { data };
};

export const updateMe = async (context) => {
  // Technician app: email and phone are managed by the office ("contact Support").
  if (context.user.role === 'TECHNICIAN' && context.body.phone !== undefined)
    throw new AppError(403, 'Technicians must ask the office to change their phone number');
  for (const k of ['name', 'phone', 'preferredLocale', 'avatarUrl'])
    if (context.body[k] !== undefined) context.user[k] = context.body[k];
  if (context.body.notificationPreferences)
    context.user.notificationPreferences = {
      ...(context.user.notificationPreferences?.toObject?.() ||
        context.user.notificationPreferences ||
        {}),
      ...context.body.notificationPreferences,
    };
  await context.user.save();
  return { data: sanitize(context.user) };
};

export const requestAccountDeletion = async (context) => {
  if (['ADMIN'].includes(context.user.role))
    throw new AppError(409, 'Administrator accounts are removed by governance');
  if (!context.user.deletionRequestedAt) {
    context.user.deletionRequestedAt = new Date();
    await context.user.save();
    await notifyOffice(
      'ACCOUNT_DELETION',
      'Account deletion requested',
      `${context.user.name} (${context.user.role}) asked to delete their account`,
      'User',
      context.user._id,
    );
    await audit(context.user, 'ACCOUNT_DELETION_REQUEST', 'User', context.user._id);
  }
  return {
    data: {
      deletionRequestedAt: context.user.deletionRequestedAt,
      message: 'Deletion request received. The office will confirm by email.',
    },
  };
};

export const changePassword = async (context) => {
  const u = await User.findById(context.user._id).select('+passwordHash +tokenVersion');
  if (!u.passwordHash || !(await bcrypt.compare(context.body.currentPassword, u.passwordHash)))
    throw new AppError(401, 'Wrong current password');
  u.passwordHash = await bcrypt.hash(context.body.newPassword, 12);
  u.refreshHash = undefined;
  u.refreshExpiresAt = undefined;
  u.tokenVersion = (u.tokenVersion || 0) + 1;
  await u.save();
  return { data: { message: 'Password changed; refresh tokens revoked' } };
};

// Forgot password (Enter email -> 6-digit code -> new password).
export const requestPasswordReset = async (context) => {
  const u = await User.findOne({ email: context.body.email.toLowerCase() });
  if (u && !['SUSPENDED', 'REJECTED'].includes(u.accountStatus)) {
    const code = otp();
    await User.updateOne(
      { _id: u._id },
      {
        $set: {
          resetHash: hash(`reset:${u.id}:${code}`),
          resetExpiresAt: new Date(Date.now() + CODE_TTL_MINUTES * 60000),
          resetAttempts: 0,
        },
      },
    );
    await deliverMail(
      u.email,
      'Pure Pool password reset code',
      `Your password reset code is ${code}. It expires in ${CODE_TTL_MINUTES} minutes. ` +
        'If you did not ask for this, ignore this email.',
    );
  }
  return { data: { message: 'If the email exists, a reset code has been sent' } };
};

async function consumeResetCode(email, code) {
  const u = await User.findOne({ email: String(email).toLowerCase() }).select(
    '+resetHash +resetAttempts +tokenVersion',
  );
  if (!u?.resetHash || !u.resetExpiresAt || u.resetExpiresAt < new Date())
    throw new AppError(400, 'Invalid or expired code', 'INVALID_CODE');
  if ((u.resetAttempts || 0) >= MAX_CODE_ATTEMPTS)
    throw new AppError(429, 'Too many attempts. Request a new code.', 'TOO_MANY_ATTEMPTS');
  if (u.resetHash !== hash(`reset:${u.id}:${code}`)) {
    await User.updateOne({ _id: u._id }, { $inc: { resetAttempts: 1 } });
    throw new AppError(400, 'Invalid or expired code', 'INVALID_CODE');
  }
  return u;
}

// Step 2 of forgot password: exchanges the emailed code for a short-lived reset token.
export const verifyResetCode = async (context) => {
  const u = await consumeResetCode(context.body.email, context.body.code);
  const resetToken = crypto.randomBytes(32).toString('hex');
  await User.updateOne(
    { _id: u._id },
    {
      $set: {
        resetHash: hash(resetToken),
        resetExpiresAt: new Date(Date.now() + CODE_TTL_MINUTES * 60000),
        resetAttempts: 0,
      },
    },
  );
  return { data: { resetToken, expiresInMinutes: CODE_TTL_MINUTES } };
};

export const resetPassword = async (context) => {
  let u;
  if (context.body.email && context.body.code) {
    u = await consumeResetCode(context.body.email, context.body.code);
  } else {
    const token = context.body.resetToken || context.body.token;
    if (!token) throw new AppError(422, 'resetToken (or email and code) required');
    u = await User.findOne({
      resetHash: hash(token),
      resetExpiresAt: { $gt: new Date() },
      role: { $in: ['CUSTOMER', 'TECHNICIAN', 'BACK_OFFICE', 'MANAGER', 'ADMIN'] },
    }).select('+resetHash +tokenVersion +passwordHash');
    if (!u) throw new AppError(400, 'Invalid or expired token');
  }
  u.passwordHash = await bcrypt.hash(context.body.newPassword, 12);
  u.resetHash = undefined;
  u.resetExpiresAt = undefined;
  u.resetAttempts = 0;
  u.refreshHash = undefined;
  u.refreshExpiresAt = undefined;
  u.tokenVersion = (u.tokenVersion || 0) + 1;
  await u.save();
  return { data: { message: 'Password reset successfully' } };
};

// Email verification with the 6-digit code ({email, code}) or a legacy token ({token}).
export const verifyEmail = async (context) => {
  let u;
  if (context.body.email && context.body.code) {
    u = await User.findOne({ email: context.body.email.toLowerCase() }).select(
      '+verificationHash +verificationAttempts',
    );
    if (u?.emailVerified) return { data: { verified: true } };
    if (!u?.verificationHash || !u.verificationExpiresAt || u.verificationExpiresAt < new Date())
      throw new AppError(400, 'Invalid or expired code', 'INVALID_CODE');
    if ((u.verificationAttempts || 0) >= MAX_CODE_ATTEMPTS)
      throw new AppError(429, 'Too many attempts. Request a new code.', 'TOO_MANY_ATTEMPTS');
    if (u.verificationHash !== hash(`verify:${u.id}:${context.body.code}`)) {
      await User.updateOne({ _id: u._id }, { $inc: { verificationAttempts: 1 } });
      throw new AppError(400, 'Invalid or expired code', 'INVALID_CODE');
    }
  } else {
    if (!context.body.token) throw new AppError(422, 'email and code required');
    u = await User.findOne({
      verificationHash: hash(context.body.token),
      verificationExpiresAt: { $gt: new Date() },
    });
    if (!u) throw new AppError(400, 'Invalid verification token');
  }
  u.emailVerified = true;
  u.verificationHash = undefined;
  u.verificationExpiresAt = undefined;
  u.verificationAttempts = 0;
  await u.save();
  return { data: { verified: true } };
};

export const resendVerification = async (context) => {
  const u = await User.findOne({ email: context.body.email.toLowerCase() });
  if (u && !u.emailVerified) await sendVerificationCode(u);
  return { data: { message: 'If the account needs verification, a new code has been sent' } };
};

export const requestVerification = async (context) => {
  if (context.user.emailVerified) return { data: { verified: true } };
  await sendVerificationCode(context.user);
  return { data: { message: 'Verification code sent' } };
};

export const listStaff = async () => ({
  data: await User.find({ role: { $in: ['BACK_OFFICE', 'MANAGER', 'ADMIN'] } })
    .select('name email phone role accountStatus lastLoginAt avatarUrl')
    .sort('name'),
});

export const inviteStaff = async (context) => {
  const email = context.body.email.toLowerCase();
  if (await User.exists({ email })) throw new AppError(409, 'Email registered');
  if (!['BACK_OFFICE', 'MANAGER'].includes(context.body.role))
    throw new AppError(422, 'Invalid staff role');
  if (context.user.role === 'MANAGER' && context.body.role !== 'BACK_OFFICE')
    throw new AppError(403, 'Managers may invite Back Office staff only');
  if (!mailConfigured()) throw new AppError(503, 'SMTP required for staff invitations');
  const raw = crypto.randomBytes(32).toString('hex');
  const u = await User.create({
    email,
    name: context.body.name,
    phone: context.body.phone,
    role: context.body.role,
    accountStatus: 'APPROVED',
    emailVerified: false,
    resetHash: hash(raw),
    resetExpiresAt: new Date(Date.now() + 48 * 3600000),
  });
  await sendMail(
    email,
    'Pure Pool staff invitation',
    env.adminUrl
      ? `You have been invited to the Pure Pool back office. Open this link within 48 hours to ` +
          `choose your password:\n${env.adminUrl}/accept-invite?token=${raw}`
      : `You have been invited to the Pure Pool back office. Accept the invitation with this ` +
          `48-hour token (POST /api/v1/staff/accept-invite): ${raw}`,
  );
  await audit(context.user, 'STAFF_INVITE', 'User', u.id);
  return { data: { id: u.id, email, role: u.role }, created: true };
};

export const acceptInvite = async (context) => {
  const u = await User.findOne({
    resetHash: hash(context.body.token),
    resetExpiresAt: { $gt: new Date() },
    role: { $in: ['ADMIN', 'MANAGER', 'BACK_OFFICE'] },
  }).select('+resetHash +passwordHash');
  if (!u || u.passwordHash) throw new AppError(400, 'Invalid invitation');
  u.passwordHash = await bcrypt.hash(context.body.password, 12);
  u.emailVerified = true;
  u.resetHash = undefined;
  u.resetExpiresAt = undefined;
  await u.save();
  return { data: { message: 'Invitation accepted' } };
};

export const updateStaff = async (context) => {
  const u = await User.findById(context.params.id);
  if (!u || !['ADMIN', 'MANAGER', 'BACK_OFFICE'].includes(u.role))
    throw new AppError(404, 'Staff not found');
  if (u.role === 'ADMIN' || context.body.role === 'ADMIN')
    throw new AppError(403, 'Admin role changes require out-of-band governance');
  const before = { role: u.role, accountStatus: u.accountStatus };
  for (const k of ['name', 'phone', 'role', 'accountStatus'])
    if (context.body[k] !== undefined) u[k] = context.body[k];
  if (context.body.accountStatus === 'SUSPENDED')
    await User.updateOne({ _id: u._id }, { $inc: { tokenVersion: 1 } });
  await u.save();
  await audit(context.user, 'STAFF_UPDATE', 'User', u.id, before, {
    role: u.role,
    accountStatus: u.accountStatus,
  });
  return {
    data: {
      id: u.id,
      name: u.name,
      role: u.role,
      accountStatus: u.accountStatus,
    },
  };
};

/* ---------------------------- Technicians ---------------------------- */

const ACTIVE_VISIT = { $nin: ['CANCELLED', 'MISSED'] };
const DONE = ['SUBMITTED', 'COMPLETED'];

async function technicianToday(userIds, now = new Date()) {
  const { start, end } = localDayBounds(now, env.timezone);
  const rows = await Visit.find({
    technicianId: { $in: userIds },
    scheduledAt: { $gte: start, $lt: end },
    status: ACTIVE_VISIT,
  })
    .select('technicianId status scheduledAt poolId lastStatusAt startedAt enRouteAt')
    .populate('poolId', 'name')
    .lean();
  const map = new Map();
  for (const id of userIds) map.set(String(id), { total: 0, done: 0, current: null, last: null });
  for (const v of rows) {
    const entry = map.get(String(v.technicianId));
    if (!entry) continue;
    entry.total++;
    if (DONE.includes(v.status)) entry.done++;
    if (v.status === 'IN_PROGRESS')
      entry.current = { state: 'AT', pool: v.poolId?.name, visitId: v._id };
    else if (v.status === 'EN_ROUTE' && entry.current?.state !== 'AT')
      entry.current = { state: 'EN_ROUTE', pool: v.poolId?.name, visitId: v._id };
    const at = v.lastStatusAt || v.startedAt || v.enRouteAt;
    if (at && (!entry.last || at > entry.last)) entry.last = at;
  }
  return map;
}

const statusLine = (today) =>
  today.current?.state === 'AT'
    ? `At ${today.current.pool}`
    : today.current?.state === 'EN_ROUTE'
      ? `En route to ${today.current.pool}`
      : today.last
        ? 'Idle'
        : 'Not started';

export const listTechnicians = async (context) => {
  const filter = {};
  if (context.query.active === 'true') filter.active = true;
  if (context.query.area) filter.area = context.query.area;
  const profiles = await TechnicianProfile.find(filter, { __v: 0 })
    .populate('userId', 'name email phone role accountStatus avatarUrl')
    .sort('area');
  const today = await technicianToday(profiles.map((p) => p.userId?._id).filter(Boolean));
  const now = new Date();
  let data = profiles.map((p) => {
    const t = today.get(String(p.userId?._id)) || { total: 0, done: 0 };
    const workingToday = hasShift(p, now, 1) || (t.total > 0 && p.active && !p.unavailable);
    return {
      ...p.toObject(),
      workingToday,
      today: {
        done: t.done,
        total: t.total,
        status: statusLine(t),
        lastUpdateAt: t.last,
        current: t.current,
      },
    };
  });
  if (context.query.workingToday === 'true') data = data.filter((x) => x.workingToday);
  if (context.query.search) {
    const q = context.query.search.toLowerCase();
    data = data.filter((x) =>
      [x.userId?.name, x.userId?.email, x.area, x.employeeCode]
        .filter(Boolean)
        .some((v) => v.toLowerCase().includes(q)),
    );
  }
  return {
    data,
    meta: {
      total: data.length,
      workingToday: data.filter((x) => x.workingToday).length,
      areas: [...new Set(profiles.map((p) => p.area).filter(Boolean))].sort(),
    },
  };
};

export const technicianDetails = async (context) => {
  const p = await TechnicianProfile.findById(context.params.id).populate(
    'userId',
    'name email phone role accountStatus avatarUrl createdAt',
  );
  if (!p) throw new AppError(404, 'Technician not found');
  const userId = p.userId._id;
  const todayISO = localDateISO(new Date(), env.timezone);
  const { start: dayStart, end: dayEnd } = localDayBounds(new Date(), env.timezone);
  const weekday = (new Date(todayISO + 'T12:00:00Z').getUTCDay() + 6) % 7;
  const weekStart = localToUtc(addCalendarDays(todayISO, -weekday), '00:00', env.timezone);
  const weekEnd = localToUtc(addCalendarDays(todayISO, 7 - weekday), '00:00', env.timezone);
  const since = new Date(Date.now() - 30 * 86400000);
  const [todayVisits, weekVisits, recent, quotesRaised, punctual] = await Promise.all([
    Visit.find({
      technicianId: userId,
      scheduledAt: { $gte: dayStart, $lt: dayEnd },
      status: ACTIVE_VISIT,
    })
      .sort('scheduledAt')
      .populate({
        path: 'poolId',
        select: 'name propertyId',
        populate: { path: 'propertyId', select: 'address city' },
      })
      .populate('customerId', 'name'),
    Visit.find({
      technicianId: userId,
      scheduledAt: { $gte: weekStart, $lt: weekEnd },
      status: ACTIVE_VISIT,
    })
      .sort('scheduledAt')
      .populate('poolId', 'name')
      .populate('customerId', 'name'),
    Visit.find({ technicianId: userId, status: { $in: DONE } })
      .sort('-scheduledAt')
      .limit(20)
      .populate('poolId', 'name')
      .populate('customerId', 'name'),
    Quote.find({ createdBy: userId }).sort('-createdAt').limit(20).populate('poolId', 'name'),
    Visit.find({ technicianId: userId, startedAt: { $gte: since } })
      .select('scheduledAt startedAt')
      .lean(),
  ]);
  const onTime = punctual.filter(
    (v) => new Date(v.startedAt) - new Date(v.scheduledAt) <= 15 * 60000,
  ).length;
  return {
    data: {
      profile: p,
      stats: {
        today: {
          done: todayVisits.filter((v) => DONE.includes(v.status)).length,
          total: todayVisits.length,
        },
        thisWeek: weekVisits.length,
        onTimePercent: punctual.length ? Math.round((onTime / punctual.length) * 100) : null,
        withUsSince: p.startDate || p.userId.createdAt,
      },
      today: todayVisits,
      thisWeek: weekVisits,
      // "This week" tab: one card per day with visits and done.
      weekDays: Array.from({ length: 7 }, (_, i) => {
        const date = addCalendarDays(localDateISO(weekStart, env.timezone), i);
        const own = weekVisits.filter((v) => localDateISO(v.scheduledAt, env.timezone) === date);
        return {
          date,
          visits: own.length,
          done: own.filter((v) => DONE.includes(v.status)).length,
          dayOff: !p.workingDays.includes(new Date(date + 'T12:00:00Z').getUTCDay()),
        };
      }),
      recentVisits: recent,
      quotesRaised,
    },
  };
};

export const createTechnician = async (context) => {
  if ((context.body.shiftStart || '08:00') >= (context.body.shiftEnd || '17:00'))
    throw new AppError(422, 'Shift end must follow shift start');
  const email = context.body.email.toLowerCase();
  if (await User.exists({ email })) throw new AppError(409, 'Email already registered');
  // Design: "They'll receive an email to set their own password. You don't need to create
  // one." A password can still be given (e.g. for testing).
  // Optional TECHNICIAN_DEFAULT_PASSWORD (12 to 72 chars) replaces the email setup flow.
  const defaultPassword = (process.env.TECHNICIAN_DEFAULT_PASSWORD || '').trim();
  const given =
    context.body.password ||
    (defaultPassword.length >= 12 && defaultPassword.length <= 72 ? defaultPassword : '');
  const invited = !given;
  const password = given || crypto.randomBytes(24).toString('base64url');
  const setupToken = invited ? crypto.randomBytes(32).toString('hex') : null;
  const u = await User.create({
    name: context.body.name,
    email,
    phone: context.body.phone,
    passwordHash: await bcrypt.hash(password, 12),
    role: 'TECHNICIAN',
    accountStatus: 'APPROVED',
    emailVerified: true,
    avatarUrl: context.body.avatarUrl,
    ...(invited
      ? { resetHash: hash(setupToken), resetExpiresAt: new Date(Date.now() + 7 * 86400000) }
      : {}),
  });
  let p;
  try {
    p = await TechnicianProfile.create({
      userId: u.id,
      employeeCode: context.body.employeeCode || (await nextEmployeeCode()),
      startDate: context.body.startDate || new Date(),
      ...pick(context.body, [
        'kind',
        'jobTitle',
        'specialties',
        'area',
        'notes',
        'dailyCapacity',
        'workingDays',
        'shiftStart',
        'shiftEnd',
        'baseLocation',
      ]),
    });
  } catch (error) {
    await User.deleteOne({ _id: u._id });
    throw error;
  }
  let invitationEmailed = false;
  if (invited)
    invitationEmailed = await deliverMail(
      email,
      'Set up your Pure Pool technician account',
      `Welcome to Pure Pool, ${u.name}. Open the technician app, choose "Set password" and use ` +
        `this code (valid 7 days): ${setupToken}\nAPI: POST /api/v1/auth/reset-password {"resetToken": "<code>", "newPassword": "..."}`,
    );
  await audit(context.user, 'TECHNICIAN_CREATE', 'TechnicianProfile', p.id);
  return {
    data: {
      user: { id: u.id, name: u.name, email: u.email, role: u.role },
      profile: p,
      invited,
      invitationEmailed,
      // Returned once only when the email could not be sent, so the office can hand it over.
      ...(invited && !invitationEmailed ? { setupToken } : {}),
    },
    created: true,
  };
};

export const updateTechnician = async (context) => {
  const p = await TechnicianProfile.findById(context.params.id);
  if (!p) throw new AppError(404, 'Not found');
  const before = p.toObject();
  if ((context.body.shiftStart || p.shiftStart) >= (context.body.shiftEnd || p.shiftEnd))
    throw new AppError(422, 'Shift end must follow shift start');
  Object.assign(
    p,
    pick(context.body, [
      'kind',
      'jobTitle',
      'specialties',
      'area',
      'notes',
      'startDate',
      'dailyCapacity',
      'workingDays',
      'shiftStart',
      'shiftEnd',
      'leaves',
      'baseLocation',
      'unavailable',
      'active',
    ]),
  );
  if (context.body.employeeCode !== undefined) p.employeeCode = context.body.employeeCode;
  await p.save();
  const userUpdate = pick(context.body, ['name', 'phone']);
  if (context.body.email) {
    const email = context.body.email.toLowerCase();
    if (await User.exists({ email, _id: { $ne: p.userId } }))
      throw new AppError(409, 'Email already registered');
    userUpdate.email = email;
  }
  if (Object.keys(userUpdate).length) await User.updateOne({ _id: p.userId }, { $set: userUpdate });
  if (before.active && p.active === false) await releaseVisits(p.userId, {});
  await audit(context.user, 'TECHNICIAN_UPDATE', 'TechnicianProfile', p.id, before, p.toObject());
  return { data: await p.populate('userId', 'name email phone') };
};

/* --------------------- Availability and removal (Back Office) --------------------- */

const OPEN_VISIT = { $in: ['SCHEDULED', 'ASSIGNED'] };

async function bookedVisits(userId, from, to) {
  const range = { $gte: from && from > new Date() ? from : new Date() };
  if (to) range.$lte = to;
  return Visit.find({ technicianId: userId, status: OPEN_VISIT, scheduledAt: range })
    .sort('scheduledAt')
    .populate('poolId', 'name')
    .populate('customerId', 'name');
}

// Unassigns the technician's open visits; REASSIGN offers them to the other technicians.
async function releaseVisits(userId, { from, to, reassign = false }) {
  const visits = await bookedVisits(userId, from, to);
  const ids = visits.map((v) => v._id);
  if (!ids.length) return { released: 0, reassigned: 0, unassigned: 0 };
  await Visit.updateMany(
    { _id: { $in: ids } },
    {
      $set: { status: 'SCHEDULED', assignmentSource: 'MANUAL', lastStatusAt: new Date() },
      $unset: { technicianId: 1 },
    },
  );
  let reassigned = 0;
  if (reassign) {
    const fresh = await Visit.find({ _id: { $in: ids } }).sort('scheduledAt');
    reassigned = (await autoAssign(fresh)).filter((r) => r.status === 'assigned').length;
  }
  await notifyOffice(
    'VISITS_RELEASED',
    'Visits need a technician',
    `${ids.length - reassigned} visit(s) are waiting in the manual queue`,
    'User',
    userId,
  );
  return { released: ids.length, reassigned, unassigned: ids.length - reassigned };
}

// "Mark as not available" dialog: how many visits are booked in that period.
export const availabilityImpact = async (context) => {
  const p = await TechnicianProfile.findById(context.params.id);
  if (!p) throw new AppError(404, 'Technician not found');
  const from = context.query.from ? new Date(context.query.from) : new Date();
  const to = context.query.to ? new Date(`${context.query.to.slice(0, 10)}T23:59:59Z`) : undefined;
  if (Number.isNaN(from.getTime()) || (to && Number.isNaN(to.getTime())))
    throw new AppError(422, 'Invalid date');
  const visits = await bookedVisits(p.userId, from, to);
  return { data: { bookedVisits: visits.length, visits } };
};

export const setUnavailability = async (context) => {
  const p = await TechnicianProfile.findById(context.params.id);
  if (!p) throw new AppError(404, 'Technician not found');
  const from = new Date(context.body.from);
  const to = new Date(`${String(context.body.to).slice(0, 10)}T23:59:59Z`);
  if (to < from) throw new AppError(422, 'Until must be after From');
  p.leaves.push({
    from,
    to,
    kind: context.body.kind,
    reason: context.body.reason,
    createdBy: context.user._id,
  });
  await p.save();
  const result = await releaseVisits(p.userId, {
    from,
    to,
    reassign: context.body.action !== 'LEAVE_UNASSIGNED',
  });
  await notify(
    p.userId,
    'AVAILABILITY',
    'You are marked as not available',
    `${context.body.from} – ${context.body.to}`,
    'TechnicianProfile',
    p._id,
  );
  await audit(
    context.user,
    'TECHNICIAN_UNAVAILABLE',
    'TechnicianProfile',
    p.id,
    {},
    { from, to, ...result },
  );
  return { data: { profile: p, ...result } };
};

// "Mark as available": ends the current or upcoming absence.
export const clearUnavailability = async (context) => {
  const p = await TechnicianProfile.findById(context.params.id);
  if (!p) throw new AppError(404, 'Technician not found');
  const now = new Date();
  const before = p.leaves.length;
  p.leaves = p.leaves.filter((l) => new Date(l.to) < now);
  p.unavailable = false;
  await p.save();
  await audit(
    context.user,
    'TECHNICIAN_AVAILABLE',
    'TechnicianProfile',
    p.id,
    {},
    { removedLeaves: before - p.leaves.length },
  );
  return { data: p };
};

// "Remove from team": can no longer sign in; booked visits become unassigned; history is kept.
export const removeTechnician = async (context) => {
  const p = await TechnicianProfile.findById(context.params.id);
  if (!p) throw new AppError(404, 'Technician not found');
  if (p.removedAt) throw new AppError(409, 'Technician already removed');
  p.active = false;
  p.removedAt = new Date();
  await p.save();
  await User.updateOne(
    { _id: p.userId },
    { $set: { accountStatus: 'SUSPENDED' }, $inc: { tokenVersion: 1 }, $unset: { refreshHash: 1 } },
  );
  await Schedule.updateMany(
    { technicianId: p.userId, active: true },
    { $unset: { technicianId: 1 } },
  );
  await Pool.updateMany({ primaryTechnicianId: p.userId }, { $unset: { primaryTechnicianId: 1 } });
  const result = await releaseVisits(p.userId, { reassign: context.body.action === 'REASSIGN' });
  await audit(context.user, 'TECHNICIAN_REMOVE', 'TechnicianProfile', p.id, {}, result);
  return { data: { profile: p, ...result } };
};

// Technician app heartbeat (used for "Today's team" status and distance suggestions).
export const updateMyLocation = async (context) => {
  if (context.user.role !== 'TECHNICIAN') throw new AppError(403, 'Technician only');
  const p = await TechnicianProfile.findOneAndUpdate(
    { userId: context.user._id },
    { $set: { lastLocation: { lat: context.body.lat, lng: context.body.lng, at: new Date() } } },
    { new: true },
  );
  if (!p) throw new AppError(404, 'Technician profile missing');
  return { data: { lastLocation: p.lastLocation } };
};

// Technician app home: in-progress job, up next, completed today, counters.
export const technicianHome = async (context) => {
  if (context.user.role !== 'TECHNICIAN') throw new AppError(403, 'Technician only');
  const { start, end } = localDayBounds(context.query.date || Date.now(), env.timezone);
  const visits = await Visit.find({
    technicianId: context.user._id,
    scheduledAt: { $gte: start, $lt: end },
    status: ACTIVE_VISIT,
  })
    .sort('scheduledAt')
    .populate({
      path: 'poolId',
      select: 'name photos propertyId poolType',
      populate: { path: 'propertyId', select: 'address city postalCode location' },
    })
    .populate('customerId', 'name phone avatarUrl');
  const unread = await Notification.countDocuments({
    userId: context.user._id,
    readAt: null,
  });
  const pending = await VisitReport.countDocuments({
    technicianId: context.user._id,
    status: 'SENT_BACK',
  });
  return {
    data: {
      date: localDateISO(start, env.timezone),
      greetingName: context.user.name?.split(' ')[0],
      inProgress: visits.find((v) => ['IN_PROGRESS', 'EN_ROUTE'].includes(v.status)) || null,
      upNext: visits.filter((v) => ['SCHEDULED', 'ASSIGNED'].includes(v.status)),
      completed: visits.filter((v) => DONE.includes(v.status)),
      counts: {
        total: visits.length,
        done: visits.filter((v) => DONE.includes(v.status)).length,
        unreadNotifications: unread,
        reportsSentBack: pending,
      },
      pools: await Pool.countDocuments({ primaryTechnicianId: context.user._id }),
    },
  };
};
