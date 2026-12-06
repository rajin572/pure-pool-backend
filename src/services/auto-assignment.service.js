import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { Visit, Schedule } from '../models/index.js';
import { env } from '../config/env.js';
import { autoAssign, generateVisits } from './scheduling.service.js';
import { runHousekeeping } from './housekeeping.service.js';

const jobId = 'visit-auto-assignment';
const leaseDurationMs = 5 * 60 * 1000;

// Leases serialize each job across API processes without adding business models.
async function acquireLease(id, now) {
  const collection = mongoose.connection.collection('job_leases');
  const ownerId = randomUUID();
  try {
    await collection.updateOne(
      { _id: id, leaseUntil: { $lte: now } },
      { $set: { ownerId, leaseUntil: new Date(now.getTime() + leaseDurationMs) } },
      { upsert: true },
    );
  } catch (error) {
    if (error.code === 11000) return null;
    throw error;
  }
  return {
    read: () => collection.findOne({ _id: id, ownerId }),
    async renew() {
      const changed = await collection.updateOne(
        { _id: id, ownerId, leaseUntil: { $gt: new Date() } },
        { $set: { leaseUntil: new Date(Date.now() + leaseDurationMs) } },
      );
      if (!changed.matchedCount) throw new Error('Automation lease lost');
    },
    write: (fields) => collection.updateOne({ _id: id, ownerId }, { $set: fields }),
    release: () =>
      collection.updateOne(
        { _id: id, ownerId },
        { $set: { leaseUntil: new Date(0) }, $unset: { ownerId: '' } },
      ),
  };
}

export async function runAutoAssignment({
  now = new Date(),
  horizonDays = env.autoAssignHorizonDays,
  batchSize = env.autoAssignBatchSize,
  isStopping = () => false,
} = {}) {
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 366)
    throw new Error('Invalid assignment horizon');
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100)
    throw new Error('Invalid assignment batch size');
  if (isStopping()) return { skipped: 'stopped' };
  const lock = await acquireLease(jobId, now);
  if (!lock) return { skipped: 'another_worker_running' };
  try {
    const filter = {
      status: 'SCHEDULED',
      technicianId: null,
      scheduledAt: { $gte: now, $lte: new Date(now.getTime() + horizonDays * 86400000) },
    };
    const lease = await lock.read();
    const cursor =
      lease?.cursorScheduledAt && lease?.cursorId
        ? {
            $or: [
              { scheduledAt: { $gt: lease.cursorScheduledAt } },
              { scheduledAt: lease.cursorScheduledAt, _id: { $gt: lease.cursorId } },
            ],
          }
        : {};
    let visits = await Visit.find({ ...filter, ...cursor })
      .sort({ scheduledAt: 1, _id: 1 })
      .limit(batchSize);
    if (!visits.length && Object.keys(cursor).length)
      visits = await Visit.find(filter).sort({ scheduledAt: 1, _id: 1 }).limit(batchSize);
    const results = [];
    for (const visit of visits) {
      if (isStopping()) break;
      await lock.renew();
      results.push(...(await autoAssign([visit])));
      await lock.write({ cursorScheduledAt: visit.scheduledAt, cursorId: visit._id });
    }
    return {
      examined: results.length,
      assigned: results.filter((result) => result.status === 'assigned').length,
      manualQueue: results.filter((result) => result.status === 'manual_queue').length,
      results,
    };
  } finally {
    await lock.release();
  }
}

export async function runVisitGeneration({
  now = new Date(),
  horizonDays = env.visitGenerationHorizonDays,
  batchSize = env.visitGenerationBatchSize,
  isStopping = () => false,
} = {}) {
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 366)
    throw new Error('Invalid generation horizon');
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100)
    throw new Error('Invalid generation batch size');
  if (isStopping()) return { skipped: 'stopped' };
  const lock = await acquireLease('maintenance-visit-generation', now);
  if (!lock) return { skipped: 'another_worker_running' };
  try {
    const schedules = await Schedule.find({
      active: true,
      $and: [
        { $or: [{ nextGenerationAt: null }, { nextGenerationAt: { $lte: now } }] },
        { $or: [{ endDate: null }, { endDate: { $gt: now } }] },
        {
          $or: [
            { startDate: null },
            { startDate: { $lte: new Date(now.getTime() + horizonDays * 86400000) } },
          ],
        },
      ],
    })
      .sort({ nextGenerationAt: 1, _id: 1 })
      .limit(batchSize);
    let created = 0;
    const results = [];
    for (const schedule of schedules) {
      if (isStopping()) break;
      await lock.renew();
      try {
        const result = await generateVisits(schedule, horizonDays);
        created += result.created;
        await Schedule.updateOne(
          { _id: schedule.id },
          {
            $set: {
              nextGenerationAt: new Date(Date.now() + env.visitGenerationIntervalSeconds * 1000),
            },
          },
        );
        results.push({ id: schedule.id, ...result });
      } catch (error) {
        if (!error.status || error.status >= 500) throw error;
        await Schedule.updateOne(
          { _id: schedule.id },
          { $set: { nextGenerationAt: new Date(Date.now() + 5 * 60000) } },
        );
        results.push({ id: schedule.id, failed: true, reason: error.message });
      }
    }
    return {
      created,
      examined: results.length,
      failedSchedules: results.filter((result) => result.failed).length,
      results,
    };
  } finally {
    await lock.release();
  }
}

// Housekeeping runs at most once per interval across all API processes.
export async function runHousekeepingCycle({
  now = new Date(),
  intervalSeconds = env.housekeepingIntervalSeconds,
} = {}) {
  const lock = await acquireLease('business-housekeeping', now);
  if (!lock) return { skipped: 'another_worker_running' };
  try {
    const lease = await lock.read();
    if (lease?.lastRunAt && now - lease.lastRunAt < intervalSeconds * 1000)
      return { skipped: 'not_due' };
    const result = await runHousekeeping(now);
    await lock.write({ lastRunAt: now });
    return result;
  } finally {
    await lock.release();
  }
}

export async function runVisitAutomation({
  assignEnabled = env.autoAssignEnabled,
  generationEnabled = env.autoVisitGenerationEnabled,
  housekeepingEnabled = false,
  isStopping = () => false,
} = {}) {
  const generation = generationEnabled ? await runVisitGeneration({ isStopping }) : null;
  const assignment =
    assignEnabled && !isStopping() ? await runAutoAssignment({ isStopping }) : null;
  const housekeeping = housekeepingEnabled && !isStopping() ? await runHousekeepingCycle() : null;
  return {
    generated: generation?.created || 0,
    failedSchedules: generation?.failedSchedules || 0,
    assigned: assignment?.assigned || 0,
    manualQueue: assignment?.manualQueue || 0,
    generation,
    assignment,
    housekeeping,
  };
}

export function startAutoAssignment({
  enabled = env.autoAssignEnabled,
  generationEnabled = false,
  housekeepingEnabled = false,
  intervalSeconds = env.autoAssignIntervalSeconds,
  runCycle = runVisitAutomation,
  logger = console,
} = {}) {
  let stopped = false;
  let running = null;
  const any = enabled || generationEnabled || housekeepingEnabled;
  const runNow = () => {
    if (!any || stopped) return Promise.resolve({ skipped: any ? 'stopped' : 'disabled' });
    if (running) return running;
    running = Promise.resolve()
      .then(() =>
        runCycle({
          isStopping: () => stopped,
          assignEnabled: enabled,
          generationEnabled,
          housekeepingEnabled,
        }),
      )
      .then((result) => {
        if (result.assigned || result.manualQueue)
          logger.info(
            `[auto-assign] assigned=${result.assigned || 0} manual_queue=${result.manualQueue || 0}`,
          );
        if (result.generated || result.failedSchedules)
          logger.info(
            `[visit-generation] created=${result.generated || 0} failed_schedules=${result.failedSchedules || 0}`,
          );
        const h = result.housekeeping;
        if (h && (h.quotesExpired || h.contractsExpired || h.renewalReminders || h.overdueInvoices))
          logger.info(
            `[housekeeping] quotes_expired=${h.quotesExpired} contracts_expired=${h.contractsExpired} renewal_reminders=${h.renewalReminders} overdue_invoices=${h.overdueInvoices}`,
          );
        return result;
      })
      .catch((error) => {
        logger.error(`[auto-assign] cycle failed (${error.name}); will retry next interval`);
        return { failed: true };
      })
      .finally(() => {
        running = null;
      });
    return running;
  };
  const timer = any ? setInterval(runNow, intervalSeconds * 1000) : null;
  timer?.unref();
  if (enabled) {
    logger.info(`[auto-assign] enabled; interval=${intervalSeconds}s`);
  } else logger.info('[auto-assign] disabled; manual assignment API remains available');
  if (generationEnabled) logger.info('[visit-generation] enabled; rolling schedule generation');
  if (housekeepingEnabled) logger.info('[housekeeping] enabled; quotes/contracts/invoices hourly');
  if (any) void runNow();
  return {
    runNow,
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      if (running) await running;
    },
  };
}
