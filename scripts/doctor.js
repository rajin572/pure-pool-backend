import mongoose from 'mongoose';
import nodemailer from 'nodemailer';
import { env, validateEnv } from '../src/config/env.js';

const missing = (keys) => keys.filter((key) => !process.env[key]);
const status = (label, keys) => {
  const absent = missing(keys);
  console.log(`${label}: ${absent.length ? `missing ${absent.join(', ')}` : 'configured'}`);
  return !absent.length;
};

try {
  validateEnv();
  console.log('Core environment: OK');
  await mongoose.connect(env.mongo, { serverSelectionTimeoutMS: 10000 });
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  if (!hello.setName && hello.msg !== 'isdbgrid') throw new Error('REPLICA_SET_REQUIRED');
  console.log('MongoDB connection and transactions: OK');
  const { User, Visit, Schedule } = await import('../src/models/index.js');
  console.log(
    `Approved admin accounts: ${await User.countDocuments({ role: 'ADMIN', accountStatus: 'APPROVED' })}`,
  );
  if (env.autoVisitGenerationEnabled)
    console.log(
      'Active maintenance schedules: ' + (await Schedule.countDocuments({ active: true })),
    );
  if (env.autoAssignEnabled) {
    const queued = await Visit.countDocuments({
      status: 'SCHEDULED',
      technicianId: null,
      scheduledAt: {
        $gte: new Date(),
        $lte: new Date(Date.now() + env.autoAssignHorizonDays * 86400000),
      },
    });
    console.log('Eligible unassigned visits in worker window: ' + queued);
  }
} catch (error) {
  console.error(
    `Core readiness: FAILED (${error.name}). Check environment and MongoDB replica set.`,
  );
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}

console.log(
  `Auto-assignment: ${env.autoAssignEnabled ? 'enabled' : 'disabled'}; interval=${env.autoAssignIntervalSeconds}s; horizon=${env.autoAssignHorizonDays}d; batch=${env.autoAssignBatchSize}`,
);
console.log(
  `Recurring visit generation: ${env.autoVisitGenerationEnabled ? 'enabled' : 'disabled'}; horizon=${env.visitGenerationHorizonDays}d; refresh=${env.visitGenerationIntervalSeconds}s`,
);
console.log(`Uploads: ${process.env.STORAGE_DRIVER || 'local'} driver`);
status('Cloudinary', ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET']);
status('Stripe checkout', ['STRIPE_SECRET_KEY']);
status('Stripe payment confirmation', ['STRIPE_WEBHOOK_SECRET']);
status('AI support', ['OPENAI_API_KEY']);
const mailReady = status('SMTP', ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM']);
if (process.argv.includes('--providers')) {
  if (!missing(['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET']).length) {
    const { v2: cloudinary } = await import('cloudinary');
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
      secure: true,
    });
    try {
      await cloudinary.api.ping({ timeout: 10000 });
      console.log('Cloudinary credentials: verified (read only)');
    } catch {
      console.log('Cloudinary credentials: FAILED (check configured cloud credentials)');
    }
  }
  if (mailReady) {
    const transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 10000,
    });
    try {
      await transport.verify();
      console.log('SMTP connection/authentication: OK (no email sent)');
    } catch {
      console.log('SMTP connection/authentication: FAILED (check app password and network)');
    } finally {
      transport.close();
    }
  }
  if (env.stripeSecret) {
    try {
      const { default: Stripe } = await import('stripe');
      await new Stripe(env.stripeSecret, {
        timeout: 10000,
        maxNetworkRetries: 0,
      }).balance.retrieve();
      console.log('Stripe credentials: verified (read only)');
    } catch {
      console.log('Stripe credentials: FAILED (check secret key and permissions)');
    }
  }
  if (env.openaiKey) {
    try {
      const { default: OpenAI } = await import('openai');
      await new OpenAI({ apiKey: env.openaiKey, timeout: 10000, maxRetries: 0 }).models.retrieve(
        env.openaiModel,
      );
      console.log('AI model access: verified (no generation request)');
    } catch {
      console.log('AI model access: FAILED (check key and OPENAI_MODEL)');
    }
  }
}
