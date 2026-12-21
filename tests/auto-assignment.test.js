import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { stopMongo } from './helpers/mongo.js';
import {
  User,
  Property,
  Pool,
  Visit,
  TechnicianProfile,
  Schedule,
  Contract,
} from '../src/models/index.js';
import {
  runAutoAssignment,
  startAutoAssignment,
  runVisitGeneration,
  runVisitAutomation,
} from '../src/services/auto-assignment.service.js';
import { assignVisit } from '../src/services/scheduling.service.js';
import { localToUtc, localDateISO, addCalendarDays } from '../src/utils/time.js';
import { env } from '../src/config/env.js';

// Never send real email from tests (read at send time; dotenv does not override it).
process.env.SMTP_HOST = '';
const quiet = { info() {}, error() {} };

test(
  'background assignment uses the real transactional assignment flow',
  { timeout: 240000 },
  async (t) => {
    const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    try {
      await mongoose.connect(mongo.getUri());
      await Promise.all(
        [User, Property, Pool, Visit, TechnicianProfile, Schedule, Contract].map((model) =>
          model.init(),
        ),
      );
      const [customer, technician] = await User.create([
        {
          name: 'Customer',
          email: 'customer@worker.example',
          role: 'CUSTOMER',
          accountStatus: 'APPROVED',
        },
        {
          name: 'Technician',
          email: 'tech@worker.example',
          role: 'TECHNICIAN',
          accountStatus: 'APPROVED',
        },
      ]);
      await TechnicianProfile.create({
        userId: technician.id,
        workingDays: [0, 1, 2, 3, 4, 5, 6],
        shiftStart: '08:00',
        shiftEnd: '17:00',
        dailyCapacity: 8,
      });
      const property = await Property.create({
        customerId: customer.id,
        name: 'Home',
        address: 'Worker test',
      });
      const pool = await Pool.create({
        customerId: customer.id,
        propertyId: property.id,
        name: 'Pool',
      });
      const when = (days, time) =>
        localToUtc(
          addCalendarDays(localDateISO(Date.now(), env.timezone), days),
          time,
          env.timezone,
        );
      const create = (days, time, extra = {}) =>
        Visit.create({
          poolId: pool.id,
          customerId: customer.id,
          type: 'INSPECTION',
          scheduledAt: when(days, time),
          ...extra,
        });
      const leases = mongoose.connection.collection('job_leases');

      await t.test(
        'assigns future jobs, leaves unavailable jobs queued and preserves assigned/cancelled jobs',
        async () => {
          const ready = await create(1, '09:00');
          const unavailable = await create(1, '23:00');
          const assigned = await create(1, '11:00', {
            status: 'ASSIGNED',
            technicianId: technician.id,
          });
          const cancelled = await create(1, '10:00', { status: 'CANCELLED' });
          const farFuture = await create(8, '09:00');
          const result = await runAutoAssignment();
          assert.equal(result.assigned, 1);
          assert.equal(result.manualQueue, 1);
          assert.equal((await Visit.findById(ready.id)).assignmentSource, 'AUTO');
          assert.equal((await Visit.findById(unavailable.id)).status, 'SCHEDULED');
          assert.equal((await Visit.findById(cancelled.id)).status, 'CANCELLED');
          assert.equal((await Visit.findById(farFuture.id)).status, 'SCHEDULED');
          assert.equal(String((await Visit.findById(assigned.id)).technicianId), technician.id);
          assert.equal((await runAutoAssignment()).assigned, 0);
        },
      );

      await t.test(
        'another process holding the database lease prevents a second cycle',
        async () => {
          const visit = await create(2, '12:00');
          await leases.updateOne(
            { _id: 'visit-auto-assignment' },
            { $set: { ownerId: 'another-process', leaseUntil: new Date(Date.now() + 60000) } },
          );
          assert.equal((await runAutoAssignment()).skipped, 'another_worker_running');
          assert.equal((await Visit.findById(visit.id)).status, 'SCHEDULED');
          await leases.updateOne(
            { _id: 'visit-auto-assignment' },
            { $set: { leaseUntil: new Date(0) } },
          );
          await runAutoAssignment();
          assert.equal((await Visit.findById(visit.id)).status, 'ASSIGNED');
        },
      );

      await t.test(
        'a small batch progresses beyond unavailable jobs instead of starving later jobs',
        async () => {
          await Visit.updateMany({ status: 'SCHEDULED' }, { $set: { status: 'CANCELLED' } });
          await leases.deleteOne({ _id: 'visit-auto-assignment' });
          const blocked = await create(3, '07:00');
          const ready = await create(3, '09:00');
          assert.equal((await runAutoAssignment({ batchSize: 1 })).manualQueue, 1);
          assert.equal((await runAutoAssignment({ batchSize: 1 })).assigned, 1);
          assert.equal((await Visit.findById(blocked.id)).status, 'SCHEDULED');
          assert.equal((await Visit.findById(ready.id)).status, 'ASSIGNED');
        },
      );

      await t.test('a short visit fitting at shift end is assignable', async () => {
        const visit = await create(4, '16:45', { plannedDurationMinutes: 15 });
        await runAutoAssignment();
        assert.equal((await Visit.findById(visit.id)).status, 'ASSIGNED');
      });

      await t.test('a stale automatic decision cannot overwrite a manual assignment', async () => {
        const second = await User.create({
          name: 'Second',
          email: 'second@worker.example',
          role: 'TECHNICIAN',
          accountStatus: 'APPROVED',
        });
        await TechnicianProfile.create({ userId: second.id, workingDays: [0, 1, 2, 3, 4, 5, 6] });
        const visit = await create(5, '09:00');
        const stale = await Visit.findById(visit.id);
        await assignVisit(visit, technician.id);
        await assert.rejects(assignVisit(stale, second.id, 'AUTO'), /already assigned/);
        assert.equal(String((await Visit.findById(visit.id)).technicianId), technician.id);
      });
      await t.test(
        'rolling generation creates weekly visits before automatic assignment and is idempotent',
        async () => {
          const recurringPool = await Pool.create({
            customerId: customer.id,
            propertyId: property.id,
            name: 'Recurring pool',
            maintenanceActive: true,
          });
          const term = await Contract.create({
            customerId: customer.id,
            poolId: recurringPool.id,
            kind: 'RENEWAL',
            status: 'ACTIVE',
            startsAt: when(-1, '00:00'),
            endsAt: when(90, '00:00'),
          });
          const schedule = await Schedule.create({
            poolId: recurringPool.id,
            contractId: term.id,
            frequency: 'WEEKLY',
            weekDay: when(2, '14:00').getUTCDay(),
            startTime: '14:00',
            startDate: when(-1, '00:00'),
            endDate: term.endsAt,
          });
          const result = await runVisitAutomation({ assignEnabled: true, generationEnabled: true });
          assert.ok(result.generated >= 4);
          const visits = await Visit.find({ scheduleId: schedule.id }).sort('scheduledAt');
          assert.ok(visits.length >= 4);
          assert.equal(visits[0].status, 'ASSIGNED');
          assert.equal(visits[0].assignmentSource, 'AUTO');
          assert.ok((await Schedule.findById(schedule.id)).nextGenerationAt > new Date());
          assert.equal((await runVisitGeneration()).created, 0);
          await Schedule.updateOne(
            { _id: schedule.id },
            { $set: { nextGenerationAt: new Date(0) } },
          );
          const count = await Visit.countDocuments({ scheduleId: schedule.id });
          assert.equal((await runVisitGeneration()).created, 0);
          assert.equal(await Visit.countDocuments({ scheduleId: schedule.id }), count);
          await Schedule.updateOne(
            { _id: schedule.id },
            { $set: { active: false, nextGenerationAt: new Date(0) } },
          );
          assert.equal((await runVisitGeneration()).examined, 0);
        },
      );

      await t.test(
        'one invalid schedule does not block other valid recurring schedules',
        async () => {
          const activePool = await Pool.create({
            customerId: customer.id,
            propertyId: property.id,
            name: 'Valid generation',
            maintenanceActive: true,
          });
          const inactivePool = await Pool.create({
            customerId: customer.id,
            propertyId: property.id,
            name: 'Unpaid pool',
            maintenanceActive: false,
          });
          const term = await Contract.create({
            customerId: customer.id,
            poolId: activePool.id,
            status: 'ACTIVE',
            startsAt: when(-1, '00:00'),
            endsAt: when(90, '00:00'),
          });
          const brokenPool = await Pool.create({
            customerId: customer.id,
            propertyId: property.id,
            name: 'Invalid schedule pool',
            maintenanceActive: true,
          });
          const brokenTerm = await Contract.create({
            customerId: customer.id,
            poolId: brokenPool.id,
            status: 'ACTIVE',
            startsAt: term.startsAt,
            endsAt: term.endsAt,
          });
          const invalid = await Schedule.create({
            poolId: brokenPool.id,
            contractId: brokenTerm.id,
            frequency: 'CUSTOM',
            weekDay: 1,
            startDate: term.startsAt,
            endDate: term.endsAt,
          });
          const valid = await Schedule.create({
            poolId: activePool.id,
            contractId: term.id,
            frequency: 'FORTNIGHTLY',
            weekDay: 1,
            startTime: '15:00',
            startDate: term.startsAt,
            endDate: term.endsAt,
          });
          const inactive = await Schedule.create({
            poolId: inactivePool.id,
            contractId: term.id,
            frequency: 'WEEKLY',
            weekDay: 1,
            startDate: term.startsAt,
            endDate: term.endsAt,
          });
          const result = await runVisitGeneration();
          assert.equal(result.failedSchedules, 1);
          assert.ok(result.created > 0);
          assert.equal(await Visit.countDocuments({ scheduleId: invalid.id }), 0);
          assert.ok((await Visit.countDocuments({ scheduleId: valid.id })) > 0);
          assert.equal(await Visit.countDocuments({ scheduleId: inactive.id }), 0);
        },
      );

      await t.test('server startup actually starts the enabled assignment worker', async () => {
        const visit = await create(6, '13:00');
        const reservation = createServer();
        await new Promise((resolve, reject) => {
          reservation.once('error', reject);
          reservation.listen(0, '127.0.0.1', resolve);
        });
        const port = reservation.address().port;
        await new Promise((resolve) => reservation.close(resolve));
        const child = spawn(process.execPath, ['src/server.js'], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            NODE_ENV: 'test',
            PORT: String(port),
            MONGODB_URI: mongo.getUri(),
            JWT_ACCESS_SECRET: 'a'.repeat(48),
            JWT_REFRESH_SECRET: 'b'.repeat(48),
            AUTO_ASSIGN_CRON_ENABLED: 'true',
            AUTO_VISIT_GENERATION_ENABLED: 'true',
            AUTO_ASSIGN_INTERVAL_SECONDS: '5',
          },
        });
        let output = '';
        child.stdout.on('data', (chunk) => {
          output += chunk.toString();
        });
        child.stderr.on('data', () => {});
        try {
          const deadline = Date.now() + 15000;
          while (Date.now() < deadline) {
            if (child.exitCode !== null) throw new Error('Test server stopped before assignment');
            if ((await Visit.findById(visit.id)).status === 'ASSIGNED') break;
            await new Promise((resolve) => setTimeout(resolve, 40));
          }
          assert.equal((await Visit.findById(visit.id)).assignmentSource, 'AUTO');
          assert.match(output, /\[auto-assign\] enabled/);
          assert.match(output, /\[visit-generation\] enabled/);
          assert.equal((await fetch('http://127.0.0.1:' + port + '/health')).status, 200);
        } finally {
          if (child.exitCode === null && child.signalCode === null) {
            const exit = new Promise((resolve) => child.once('exit', resolve));
            child.kill('SIGTERM');
            await exit;
          }
        }
      });
    } finally {
      await mongoose.disconnect();
      await stopMongo(mongo);
    }
  },
);

test('disabled scheduler does not run or touch the database', async () => {
  let calls = 0;
  const worker = startAutoAssignment({
    enabled: false,
    runCycle: async () => {
      calls++;
    },
    logger: quiet,
  });
  assert.equal((await worker.runNow()).skipped, 'disabled');
  await worker.stop();
  assert.equal(calls, 0);
});

test('scheduler runs at startup and on interval, and stops cleanly', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let calls = 0;
  const worker = startAutoAssignment({
    enabled: true,
    intervalSeconds: 5,
    runCycle: async () => {
      calls++;
      return {};
    },
    logger: quiet,
  });
  try {
    await worker.runNow();
    assert.equal(calls, 1);
    t.mock.timers.tick(5000);
    await worker.runNow();
    assert.equal(calls, 2);
    await worker.stop();
    t.mock.timers.tick(10000);
    await Promise.resolve();
    assert.equal(calls, 2);
  } finally {
    await worker.stop();
  }
});

test('overlapping ticks share the active cycle and shutdown waits for it', async () => {
  let release,
    calls = 0;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const worker = startAutoAssignment({
    enabled: true,
    intervalSeconds: 5,
    runCycle: async () => {
      calls++;
      return pending;
    },
    logger: quiet,
  });
  const first = worker.runNow();
  assert.equal(worker.runNow(), first);
  await Promise.resolve();
  assert.equal(calls, 1);
  const stopped = worker.stop();
  release({});
  await first;
  await stopped;
  assert.equal((await worker.runNow()).skipped, 'stopped');
  assert.equal(calls, 1);
});

test('failed cycles are reported and can retry on the next tick', async () => {
  let calls = 0;
  const worker = startAutoAssignment({
    enabled: true,
    intervalSeconds: 5,
    runCycle: async () => {
      if (++calls === 1) throw new Error('Test failure');
      return { assigned: 1 };
    },
    logger: quiet,
  });
  try {
    assert.equal((await worker.runNow()).failed, true);
    assert.equal((await worker.runNow()).assigned, 1);
    assert.equal(calls, 2);
  } finally {
    await worker.stop();
  }
});

test('recurrence can run while automatic assignment is disabled', async () => {
  let calls = 0;
  const worker = startAutoAssignment({
    enabled: false,
    generationEnabled: true,
    intervalSeconds: 5,
    logger: quiet,
    runCycle: async (options) => {
      calls++;
      assert.equal(options.assignEnabled, false);
      assert.equal(options.generationEnabled, true);
      return { generated: 1 };
    },
  });
  try {
    assert.equal((await worker.runNow()).generated, 1);
    assert.equal(calls, 1);
  } finally {
    await worker.stop();
  }
});
