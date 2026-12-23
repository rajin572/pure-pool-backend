import express from 'express';
import { safeInput } from './middleware/input.js';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import path from 'node:path';
import { env } from './config/env.js';
import routes from './routes/index.js';
import { stripeWebhook } from './controllers/billing.controller.js';
import { health } from './controllers/admin.controller.js';
import { notFound, errorHandler } from './middleware/error.js';
export const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);
app.use(helmet());
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || env.origins.includes(origin)) return callback(null, true);
      callback(new Error('CORS origin disallowed'));
    },
    credentials: false,
  }),
);
app.use(compression());
if (env.nodeEnv === 'development') app.use(morgan('dev'));
app.post(
  '/api/v1/webhooks/stripe',
  express.raw({ type: 'application/json', limit: '1mb' }),
  stripeWebhook,
);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use(
  '/api/v1/public',
  rateLimit({ windowMs: 15 * 60000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false }),
);
app.use(
  '/api/v1/quote-links',
  rateLimit({ windowMs: 15 * 60000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false }),
);
app.use(
  '/api/v1/auth',
  rateLimit({ windowMs: 15 * 60000, limit: 40, standardHeaders: 'draft-7', legacyHeaders: false }),
);
app.use(
  '/api/v1/conversations',
  rateLimit({ windowMs: 60000, limit: 100, standardHeaders: 'draft-7', legacyHeaders: false }),
);
app.get('/health', health);
app.use('/api/v1', safeInput, routes);
// Local dev uploads only; production should serve signed Cloudinary/S3 URLs instead.
if (env.nodeEnv === 'development')
  app.use(
    '/uploads',
    express.static(path.resolve(env.uploadDir), { dotfiles: 'deny', index: false }),
  );
app.use(notFound);
app.use(errorHandler);
