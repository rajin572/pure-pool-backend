import { AppError } from '../errors/app-error.js';

/*
 * Designer #1: a customer can use the portal only after Back Office approves the sign-up.
 * Until then the session is limited to finishing registration (profile, verification code,
 * pool wizard, uploads), reading notifications and contacting support.
 */
const ONBOARDING_ROUTES = [
  /^\/auth\//,
  /^\/onboarding(\/|$)/,
  /^\/uploads$/,
  /^\/notifications(\/|$)/,
  /^\/properties(\/|$)/,
  /^\/pools(\/|$)/,
  /^\/plans$/,
  /^\/conversations(\/|$)/,
];

export function restrictPendingCustomers(req, res, next) {
  const u = req.user;
  if (!u || u.role !== 'CUSTOMER' || u.accountStatus === 'APPROVED') return next();
  if (ONBOARDING_ROUTES.some((rx) => rx.test(req.path))) return next();
  next(
    new AppError(
      403,
      'Your account is being reviewed. This section opens once it is approved.',
      'ACCOUNT_PENDING_REVIEW',
    ),
  );
}
