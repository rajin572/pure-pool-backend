import jwt from 'jsonwebtoken';
import { User } from '../models/index.js';
import { env } from '../config/env.js';
import { asyncHandler } from '../utils/async-handler.js';
import { AppError } from '../errors/app-error.js';
export const authenticate = asyncHandler(async (req, res, next) => {
  const token = (req.headers.authorization || '').match(/^Bearer (.+)$/)?.[1];
  if (!token) throw new AppError(401, 'Bearer token required', 'AUTH_REQUIRED');
  let decoded;
  try {
    decoded = jwt.verify(token, env.jwtAccess, {
      algorithms: ['HS256'],
      issuer: 'pure-pool',
      audience: 'pure-pool-api',
    });
  } catch {
    throw new AppError(401, 'Invalid or expired access token', 'AUTH_INVALID');
  }
  if (decoded.type !== 'access') throw new AppError(401, 'Invalid token type');
  const u = await User.findById(decoded.sub).select('+tokenVersion');
  if (
    !u ||
    (decoded.ver || 0) !== (u.tokenVersion || 0) ||
    u.accountStatus === 'SUSPENDED' ||
    u.accountStatus === 'REJECTED'
  )
    throw new AppError(401, 'User unavailable');
  req.user = u;
  next();
});
export const authorize =
  (...allow) =>
  (req, res, next) =>
    allow.includes(req.user?.role) ? next() : next(new AppError(403, 'Forbidden', 'FORBIDDEN'));
