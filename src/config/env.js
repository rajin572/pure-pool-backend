import 'dotenv/config';
export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT || 5000),
  mongo: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/pure_pool',
  jwtAccess: process.env.JWT_ACCESS_SECRET || '',
  jwtRefresh: process.env.JWT_REFRESH_SECRET || '',
  accessTTL: process.env.ACCESS_TOKEN_TTL || '15m',
  refreshDays: Number((process.env.REFRESH_TOKEN_DAYS || '14').trim().replace(/d$/i, '')),
  origins: (process.env.CORS_ORIGINS || 'http://localhost:3000').split(',').map((x) => x.trim()),
  timezone: process.env.COMPANY_TIMEZONE || 'Europe/Madrid',
  // Admin dashboard origin (staff invitation link) and the inbox for website contact/quote messages.
  adminUrl: (process.env.ADMIN_URL || '').trim().replace(/\/+$/, ''),
  // Customer website origin: quote links sent by WhatsApp open <WEBSITE_URL>/quote/<token>.
  websiteUrl: (process.env.WEBSITE_URL || '').trim().replace(/\/+$/, ''),
  officeEmail: (process.env.OFFICE_EMAIL || process.env.ADMIN_EMAIL || '').trim(),
  autoVisitGenerationEnabled:
    (process.env.AUTO_VISIT_GENERATION_ENABLED || 'false').toLowerCase() === 'true',
  visitGenerationHorizonDays: Number(process.env.VISIT_GENERATION_HORIZON_DAYS || 35),
  visitGenerationIntervalSeconds: Number(process.env.VISIT_GENERATION_INTERVAL_SECONDS || 3600),
  visitGenerationBatchSize: Number(process.env.VISIT_GENERATION_BATCH_SIZE || 25),
  autoAssignEnabled: (process.env.AUTO_ASSIGN_CRON_ENABLED || 'false').toLowerCase() === 'true',
  autoAssignIntervalSeconds: Number(process.env.AUTO_ASSIGN_INTERVAL_SECONDS || 60),
  autoAssignHorizonDays: Number(process.env.AUTO_ASSIGN_HORIZON_DAYS || 7),
  autoAssignBatchSize: Number(process.env.AUTO_ASSIGN_BATCH_SIZE || 50),
  housekeepingEnabled: (process.env.AUTO_HOUSEKEEPING_ENABLED || 'true').toLowerCase() === 'true',
  housekeepingIntervalSeconds: Number(process.env.HOUSEKEEPING_INTERVAL_SECONDS || 3600),
  defaultCapacity: Number(process.env.DEFAULT_TECHNICIAN_DAILY_CAPACITY || 8),
  uploadDir: process.env.UPLOAD_DIR || 'uploads',
  stripeSecret: process.env.STRIPE_SECRET_KEY || '',
  webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
  openaiKey: process.env.OPENAI_API_KEY || '',
  openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
};
export function validateEnv() {
  if (env.jwtAccess.length < 32 || env.jwtRefresh.length < 32 || env.jwtAccess === env.jwtRefresh)
    throw new Error('Set distinct JWT_ACCESS_SECRET and JWT_REFRESH_SECRET (minimum 32 chars)');
  if (!Number.isInteger(env.refreshDays) || env.refreshDays < 1 || env.refreshDays > 365)
    throw new Error('Invalid REFRESH_TOKEN_DAYS');
  if (!['true', 'false'].includes((process.env.AUTO_ASSIGN_CRON_ENABLED || 'false').toLowerCase()))
    throw new Error('AUTO_ASSIGN_CRON_ENABLED must be true or false');
  if (
    !['true', 'false'].includes(
      (process.env.AUTO_VISIT_GENERATION_ENABLED || 'false').toLowerCase(),
    )
  )
    throw new Error('AUTO_VISIT_GENERATION_ENABLED must be true or false');
  for (const [key, value, min, max] of [
    ['VISIT_GENERATION_HORIZON_DAYS', env.visitGenerationHorizonDays, 1, 366],
    ['VISIT_GENERATION_INTERVAL_SECONDS', env.visitGenerationIntervalSeconds, 60, 86400],
    ['VISIT_GENERATION_BATCH_SIZE', env.visitGenerationBatchSize, 1, 100],
    ['AUTO_ASSIGN_INTERVAL_SECONDS', env.autoAssignIntervalSeconds, 5, 3600],
    ['AUTO_ASSIGN_HORIZON_DAYS', env.autoAssignHorizonDays, 1, 366],
    ['AUTO_ASSIGN_BATCH_SIZE', env.autoAssignBatchSize, 1, 100],
    ['HOUSEKEEPING_INTERVAL_SECONDS', env.housekeepingIntervalSeconds, 60, 86400],
  ])
    if (!Number.isInteger(value) || value < min || value > max) throw new Error('Invalid ' + key);
  if (!['true', 'false'].includes((process.env.AUTO_HOUSEKEEPING_ENABLED || 'true').toLowerCase()))
    throw new Error('AUTO_HOUSEKEEPING_ENABLED must be true or false');
  new Intl.DateTimeFormat('en', { timeZone: env.timezone });
  if (env.jwtAccess.startsWith('REPLACE_') || env.jwtRefresh.startsWith('REPLACE_'))
    throw new Error('Replace example JWT secrets');
  if (!Number.isInteger(env.port) || env.port < 1 || env.port > 65535)
    throw new Error('Invalid PORT');
}
