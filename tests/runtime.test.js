import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import Stripe from 'stripe';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { stopMongo } from './helpers/mongo.js';

process.env.NODE_ENV = 'test';
process.env.SMTP_HOST = ''; // never send real email from tests (dotenv does not override it)
process.env.REFRESH_TOKEN_DAYS = '14';
process.env.ACCESS_TOKEN_TTL = '15m';
process.env.JWT_ACCESS_SECRET = 'a'.repeat(48);
process.env.JWT_REFRESH_SECRET = 'b'.repeat(48);
process.env.STRIPE_SECRET_KEY = 'sk_test_local_regression_only';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_local_regression_only';
const { app } = await import('../src/app.js');
const M = await import('../src/models/index.js');
const { setRealtime } = await import('../src/services/shared/activity.js');
const { activatePaidService } = await import('../src/services/activation.service.js');
const { generateVisits, assignVisit } = await import('../src/services/scheduling.service.js');
const { localToUtc, localDateISO, addCalendarDays } = await import('../src/utils/time.js');
const { sumLines } = await import('../src/utils/money.js');

test('MongoDB and HTTP regression suite', { timeout: 240000 }, async (t) => {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  let server;
  try {
    await mongoose.connect(mongo.getUri());
    await Promise.all(Object.values(M).map((model) => model.init()));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const passwordHash = await bcrypt.hash('Valid-password-123', 4);
    const [customer, other, admin, tech] = await M.User.create([
      {
        name: 'Customer',
        email: 'customer@test.example',
        role: 'CUSTOMER',
        accountStatus: 'APPROVED',
        passwordHash,
      },
      { name: 'Other', email: 'other@test.example', role: 'CUSTOMER', accountStatus: 'APPROVED' },
      { name: 'Admin', email: 'admin@test.example', role: 'ADMIN', accountStatus: 'APPROVED' },
      { name: 'Tech', email: 'tech@test.example', role: 'TECHNICIAN', accountStatus: 'APPROVED' },
    ]);
    const token = (u) =>
      jwt.sign({ sub: u.id, type: 'access', ver: 0 }, process.env.JWT_ACCESS_SECRET, {
        issuer: 'pure-pool',
        audience: 'pure-pool-api',
        expiresIn: '15m',
      });
    const api = async (path, user, body, method = 'POST') => {
      const response = await fetch(base + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(user ? { Authorization: `Bearer ${token(user)}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, ...(await response.json()) };
    };
    const property = await M.Property.create({
      customerId: customer.id,
      name: 'Home',
      address: 'Test address',
    });
    const pool = await M.Pool.create({
      customerId: customer.id,
      propertyId: property.id,
      name: 'Pool',
    });

    await t.test('default direct chat cannot add another customer', async () => {
      assert.equal(
        (await api('/conversations', customer, { participants: [other.id] })).status,
        403,
      );
      assert.equal(
        (await api('/conversations', customer, { participants: [admin.id] })).status,
        201,
      );
    });
    await t.test(
      'technician opens one office chat without a user id and gets live updates',
      async () => {
        const events = [];
        setRealtime({
          to: (room) => ({ emit: (event, payload) => events.push({ room, event, payload }) }),
        });
        try {
          const first = await api('/conversations', tech, {});
          assert.equal(first.status, 201);
          assert.equal(first.data.kind, 'DIRECT');
          assert.ok(first.data.participants.includes(admin.id));
          assert.equal(first.data.participants.length, 2);
          const again = await api('/conversations', tech, {});
          assert.equal(again.status, 200);
          assert.equal(again.data._id, first.data._id);
          assert.equal(
            (await api(`/conversations/${first.data._id}/messages`, tech, { text: 'Hello office' }))
              .status,
            201,
          );
          const updated = events.filter(
            (e) =>
              e.event === 'conversation:updated' && e.payload.conversationId === first.data._id,
          );
          assert.ok(
            updated.some((e) => e.room === `user:${admin.id}` && e.payload.unreadCount === 1),
          );
          assert.ok(
            updated.some((e) => e.room === `user:${tech.id}` && e.payload.unreadCount === 0),
          );
          assert.equal(updated.at(-1).payload.lastMessage.text, 'Hello office');
        } finally {
          setRealtime(null);
        }
      },
    );
    await t.test('pool corrections accept the onboarding enums including BROMINE', async () => {
      const own = await M.Pool.create({
        customerId: customer.id,
        propertyId: property.id,
        name: 'Corrected pool',
      });
      const visit = await M.Visit.create({
        customerId: customer.id,
        poolId: own.id,
        technicianId: tech.id,
        type: 'INSPECTION',
        status: 'IN_PROGRESS',
        scheduledAt: new Date(Date.now() + 40 * 86400000),
      });
      const post = (changes) =>
        api(`/pools/${own.id}/corrections`, tech, { visitId: visit.id, changes });
      assert.equal((await post({ waterType: 'Bromine' })).status, 422);
      assert.equal((await post({ shape: 'round' })).status, 422);
      const ok = await post({ waterType: 'BROMINE', surfaceType: 'TILE' });
      assert.equal(ok.status, 201);
      assert.deepEqual(ok.data.reviewRequired.sort(), ['surfaceType', 'waterType']);
    });
    await t.test('customer and unassigned technician cannot read another pool', async () => {
      assert.equal((await api(`/pools/${pool.id}`, other, undefined, 'GET')).status, 403);
      assert.equal((await api(`/pools/${pool.id}`, tech, undefined, 'GET')).status, 403);
    });
    await t.test('invalid money and consent are rejected', async () => {
      assert.throws(() => sumLines([], 21), /Items/);
      assert.throws(
        () => sumLines([{ description: 'X', quantity: 1, unitPrice: 10 }], -5),
        /tax rate/,
      );
      assert.equal(
        (
          await api(`/visit-reports/${new mongoose.Types.ObjectId()}/review`, admin, {
            approve: 'false',
          })
        ).status,
        422,
      );
      assert.equal(
        (
          await api('/contracts/renewals', admin, {
            previousContractId: new mongoose.Types.ObjectId().toString(),
            total: -1,
          })
        ).status,
        422,
      );
      assert.equal(
        (
          await api('/invoices', admin, {
            customerId: customer.id,
            kind: 'INSTALLATION',
            items: [{ description: 'X', quantity: 1, unitPrice: 100 }],
          })
        ).status,
        422,
      );
    });
    await t.test('Mongo filter injection and cross-customer invoices are rejected', async () => {
      assert.equal(
        (await api('/service-requests', customer, { poolId: { $ne: null }, description: 'test' }))
          .status,
        422,
      );
      assert.equal((await api('/pools?customerId[$ne]=x', admin, undefined, 'GET')).status, 422);
      assert.equal(
        (
          await api('/invoices', admin, {
            customerId: other.id,
            poolId: pool.id,
            items: [{ description: 'X', quantity: 1, unitPrice: 10 }],
          })
        ).status,
        422,
      );
    });
    await t.test('signed Stripe webhooks validate amount and handle duplicates', async () => {
      const inv = await M.Invoice.create({
        number: 'STRIPE-TEST',
        customerId: customer.id,
        kind: 'MANUAL',
        status: 'ISSUED',
        total: 123,
        currency: 'EUR',
      });
      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
      const send = async (amount) => {
        const payload = JSON.stringify({
          id: 'evt_regression',
          type: 'payment_intent.succeeded',
          data: {
            object: {
              id: 'pi_regression',
              currency: 'eur',
              amount_received: amount,
              metadata: { invoiceId: inv.id },
            },
          },
        });
        const signature = stripe.webhooks.generateTestHeaderString({
          payload,
          secret: process.env.STRIPE_WEBHOOK_SECRET,
        });
        return fetch(base + '/webhooks/stripe', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'stripe-signature': signature },
          body: payload,
        });
      };
      assert.equal((await send(1)).status, 409);
      assert.equal((await M.Invoice.findById(inv.id)).status, 'ISSUED');
      assert.equal((await send(12300)).status, 200);
      assert.equal((await send(12300)).status, 200);
      assert.equal(await M.Payment.countDocuments({ providerIntentId: 'pi_regression' }), 1);
      assert.equal((await M.Invoice.findById(inv.id)).status, 'PAID');
      assert.equal(
        (
          await fetch(base + '/webhooks/stripe', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'stripe-signature': 'invalid' },
            body: '{}',
          })
        ).status,
        400,
      );
    });
    await t.test(
      'refresh rotation has one concurrent winner and suspended users cannot refresh',
      async () => {
        const login = await api('/auth/login', null, {
          email: customer.email,
          password: 'Valid-password-123',
        });
        assert.equal(login.status, 200);
        const results = await Promise.all([
          api('/auth/refresh', null, { refreshToken: login.data.refreshToken }),
          api('/auth/refresh', null, { refreshToken: login.data.refreshToken }),
        ]);
        assert.deepEqual(results.map((x) => x.status).sort(), [200, 401]);
        const fresh = results.find((x) => x.status === 200);
        assert.notEqual(fresh.data.refreshToken, login.data.refreshToken);
        await M.User.updateOne({ _id: customer.id }, { accountStatus: 'SUSPENDED' });
        assert.equal(
          (await api('/auth/refresh', null, { refreshToken: fresh.data.refreshToken })).status,
          403,
        );
        await M.User.updateOne({ _id: customer.id }, { accountStatus: 'APPROVED' });
      },
    );
    let contract, invoice, installation;
    await t.test('accept, sign, concurrent manual payments keep maintenance inactive', async () => {
      const q = await M.Quote.create({
        customerId: customer.id,
        poolId: pool.id,
        createdBy: admin.id,
        kind: 'INSTALLATION',
        status: 'SENT',
        validUntil: new Date(Date.now() + 86400000),
        items: [{ description: 'Installation', quantity: 1, unitPrice: 100, total: 100 }],
        subtotal: 100,
        taxAmount: 21,
        total: 121,
      });
      const accepted = await api(`/quotes/${q.id}/respond`, customer, { accept: true });
      assert.equal(accepted.status, 200);
      const signed = await api(`/contracts/${accepted.data.contractId}/sign`, customer, {
        agree: true,
        signerName: 'Customer',
      });
      assert.equal(signed.status, 200);
      invoice = signed.data.invoice;
      contract = await M.Contract.findById(accepted.data.contractId);
      const results = await Promise.all([
        api(`/invoices/${invoice._id}/manual-payment`, admin, {}),
        api(`/invoices/${invoice._id}/manual-payment`, admin, {}),
      ]);
      assert.deepEqual(
        results.map((x) => x.status),
        [200, 200],
      );
      assert.equal(
        await M.Payment.countDocuments({ invoiceId: invoice._id, status: 'SUCCEEDED' }),
        1,
      );
      assert.equal((await M.Pool.findById(pool.id)).maintenanceActive, false);
      assert.equal((await M.Contract.findById(contract.id)).status, 'ACTIVE');
      installation = await M.Visit.create({
        poolId: pool.id,
        customerId: customer.id,
        contractId: contract.id,
        technicianId: tech.id,
        type: 'INSTALLATION',
        status: 'IN_PROGRESS',
        scheduledAt: new Date(),
      });
    });
    await t.test('report submission and physical completion activate only once', async () => {
      assert.equal(
        (await api(`/visits/${installation.id}/status`, tech, { status: 'SUBMITTED' }, 'PATCH'))
          .status,
        409,
      );
      const submitted = await api(`/visits/${installation.id}/report`, tech, {
        beforePhotos: [{ url: 'https://example.com/before.jpg' }],
        afterPhotos: [{ url: 'https://example.com/after.jpg' }],
      });
      assert.equal(submitted.status, 200);
      const first = await api(`/visits/${installation.id}/complete-installation`, tech, {});
      assert.equal(first.status, 200);
      const second = await api(`/visits/${installation.id}/complete-installation`, tech, {});
      assert.equal(second.data.alreadyCompleted, true);
      assert.equal((await M.Pool.findById(pool.id)).maintenanceActive, true);
      await api(`/invoices/${invoice._id}/manual-payment`, admin, {});
      assert.equal((await M.Pool.findById(pool.id)).onboardingStatus, 'ACTIVE');
    });
    await t.test('replaying renewal activation preserves the paid term', async () => {
      const renewal = await M.Contract.create({
        customerId: customer.id,
        poolId: pool.id,
        kind: 'RENEWAL',
        status: 'SIGNED',
        lockedPrice: 100,
      });
      const inv = await M.Invoice.create({
        number: 'RENEWAL-TEST',
        customerId: customer.id,
        poolId: pool.id,
        contractId: renewal.id,
        kind: 'RENEWAL',
        status: 'PAID',
        total: 100,
        paidAt: new Date(),
      });
      await activatePaidService(inv);
      const first = await M.Contract.findById(renewal.id);
      await activatePaidService(inv);
      const second = await M.Contract.findById(renewal.id);
      assert.equal(first.startsAt.getTime(), second.startsAt.getTime());
      assert.equal(first.endsAt.getTime(), second.endsAt.getTime());
    });
    await t.test('repair balance requires the exact quoted job', async () => {
      const q = await M.Quote.create({
        customerId: customer.id,
        poolId: pool.id,
        createdBy: admin.id,
        kind: 'REPAIR',
        status: 'ACCEPTED',
        repairBillingStatus: 'DEPOSIT_INVOICED',
        subtotal: 100,
        taxAmount: 21,
        total: 121,
      });
      await M.Invoice.create({
        number: 'REPAIR-DEP-TEST',
        customerId: customer.id,
        poolId: pool.id,
        quoteId: q.id,
        kind: 'REPAIR_DEPOSIT',
        status: 'PAID',
        subtotal: 50,
        taxAmount: 10.5,
        total: 60.5,
      });
      const visit = await M.Visit.create({
        poolId: pool.id,
        customerId: customer.id,
        type: 'REPAIR',
        status: 'COMPLETED',
        scheduledAt: new Date(),
      });
      assert.equal(
        (await api(`/quotes/${q.id}/repair-balance`, admin, { repairVisitId: visit.id })).status,
        409,
      );
      visit.quoteId = q.id;
      await visit.save();
      const result = await api(`/quotes/${q.id}/repair-balance`, admin, {
        repairVisitId: visit.id,
      });
      assert.equal(result.status, 201);
      assert.equal(result.data.total, 60.5);
      assert.equal(
        (await api(`/quotes/${q.id}/repair-balance`, admin, { repairVisitId: visit.id })).status,
        200,
      );
    });
    await t.test('shift end, overlap, generation idempotence and contract boundary', async () => {
      await M.TechnicianProfile.create({
        userId: tech.id,
        workingDays: [0, 1, 2, 3, 4, 5, 6],
        shiftStart: '08:00',
        shiftEnd: '17:00',
      });
      const c = await M.Contract.findById(contract.id);
      const future = new Date(Date.now() + 3 * 86400000);
      future.setUTCHours(8, 0, 0, 0);
      const s = await M.Schedule.create({
        poolId: pool.id,
        contractId: c.id,
        technicianId: tech.id,
        frequency: 'WEEKLY',
        weekDay: future.getUTCDay(),
        startTime: '09:00',
        startDate: future,
        endDate: c.endsAt,
      });
      await generateVisits(s, 30);
      const count = await M.Visit.countDocuments({ scheduleId: s.id });
      assert.ok(count > 0);
      await generateVisits(s, 30);
      assert.equal(await M.Visit.countDocuments({ scheduleId: s.id }), count);
      const assigned = await M.Visit.findOne({ scheduleId: s.id, status: 'ASSIGNED' });
      assert.ok(assigned);
      const overlapping = await M.Visit.create({
        poolId: pool.id,
        customerId: customer.id,
        type: 'INSPECTION',
        scheduledAt: assigned.scheduledAt,
      });
      await assert.rejects(assignVisit(overlapping, tech.id), /overlapping/);
      const late = new Date(future);
      late.setUTCHours(15, 30, 0, 0);
      const lateVisit = await M.Visit.create({
        poolId: pool.id,
        customerId: customer.id,
        scheduledAt: late,
        plannedDurationMinutes: 180,
      });
      await assert.rejects(assignVisit(lateVisit, tech.id), /shift/);
      await assert.rejects(generateVisits(s, NaN), /horizonDays/);
    });
    await t.test('concurrent overlapping assignments have only one winner', async () => {
      const when = new Date(Date.now() + 10 * 86400000);
      when.setUTCHours(9, 0, 0, 0);
      const visits = await M.Visit.create(
        [1, 2].map(() => ({
          poolId: pool.id,
          customerId: customer.id,
          type: 'INSPECTION',
          scheduledAt: when,
        })),
      );
      const results = await Promise.allSettled(visits.map((visit) => assignVisit(visit, tech.id)));
      assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
      assert.equal(await M.Visit.countDocuments({ technicianId: tech.id, scheduledAt: when }), 1);
    });

    await t.test(
      'submitted evidence becomes a customer report only after office approval',
      async () => {
        const request = await M.ServiceRequest.create({
          customerId: customer.id,
          poolId: pool.id,
          createdBy: customer.id,
          description: 'Service follow-up',
          status: 'IN_PROGRESS',
        });
        const visit = await M.Visit.create({
          customerId: customer.id,
          poolId: pool.id,
          technicianId: tech.id,
          serviceRequestId: request.id,
          type: 'REPAIR',
          status: 'IN_PROGRESS',
          scheduledAt: new Date(),
          startedAt: new Date(Date.now() - 45 * 60000),
        });
        request.visitId = visit.id;
        await request.save();
        const submitted = await api('/visits/' + visit.id + '/report', tech, {
          beforePhotos: [{ url: 'https://example.com/before.jpg' }],
          afterPhotos: [{ url: 'https://example.com/after.jpg' }],
          customerNotes: 'Completed service',
          internalNotes: 'Office only',
          recommendation: 'Brush the steps weekly',
          chemicals: [{ name: 'Chlorine tablets', quantity: 1, unit: 'kg' }],
        });
        assert.equal(submitted.status, 200);
        const reportId = submitted.data._id;
        assert.equal(
          (await api('/visit-reports/' + reportId, customer, undefined, 'GET')).status,
          403,
        );
        const pdfUrl = `${base}/visit-reports/${reportId}/pdf`;
        const pdf = (user) =>
          fetch(pdfUrl, { headers: { Authorization: `Bearer ${token(user)}` } });
        assert.equal((await pdf(customer)).status, 403);
        assert.equal(
          (
            await api(`/visits/${visit.id}/report`, tech, {
              beforePhotos: [{ url: 'https://example.com/before.jpg' }],
              afterPhotos: [{ url: 'https://example.com/after.jpg' }],
              recommendation: 'x'.repeat(2001),
            })
          ).status,
          422,
        );
        assert.ok(
          await M.Notification.exists({
            userId: admin.id,
            kind: 'REPORT_SUBMITTED',
            resourceId: reportId,
          }),
        );
        const fieldCompletedAt = (await M.Visit.findById(visit.id)).fieldCompletedAt;
        assert.equal(
          (await api('/visit-reports/' + reportId + '/review', admin, { approve: true })).status,
          200,
        );
        const visible = await api('/visit-reports/' + reportId, customer, undefined, 'GET');
        assert.equal(visible.status, 200);
        assert.equal(visible.data.customerNotes, 'Completed service');
        assert.equal('internalNotes' in visible.data, false);
        assert.equal('history' in visible.data, false);
        assert.equal('flags' in visible.data, false);
        assert.equal(visible.data.recommendation, 'Brush the steps weekly');
        assert.equal(visible.data.technician.name, 'Tech');
        assert.ok(visible.data.arrivedAt);
        assert.ok(visible.data.departedAt);
        assert.equal(
          visible.data.chemicals[0].description,
          'Chlorine tablets added to balance the water',
        );
        const pdfOwn = await pdf(customer);
        assert.equal(pdfOwn.status, 200);
        assert.equal(pdfOwn.headers.get('content-type'), 'application/pdf');
        assert.equal(
          Buffer.from(await pdfOwn.arrayBuffer())
            .subarray(0, 4)
            .toString(),
          '%PDF',
        );
        assert.equal((await pdf(admin)).status, 200);
        assert.equal((await pdf(other)).status, 403);
        const complete = await M.Visit.findById(visit.id);
        assert.equal(complete.status, 'COMPLETED');
        assert.equal(complete.fieldCompletedAt.getTime(), fieldCompletedAt.getTime());
        assert.equal((await M.ServiceRequest.findById(request.id)).status, 'DONE');
        assert.equal(
          await M.Notification.countDocuments({
            userId: customer.id,
            kind: 'REPORT_APPROVED',
            resourceId: reportId,
          }),
          1,
        );
        assert.equal(
          (await api('/visit-reports/' + reportId + '/review', admin, { approve: true })).status,
          409,
        );
        assert.equal(
          await M.Notification.countDocuments({ resourceId: reportId, kind: 'REPORT_APPROVED' }),
          1,
        );
        const list = await api('/visit-reports', customer, undefined, 'GET');
        assert.ok(list.data.some((report) => report.id === reportId));
      },
    );

    await t.test(
      'returned reports stay private until the corrected revision is approved',
      async () => {
        const visit = await M.Visit.create({
          poolId: pool.id,
          customerId: customer.id,
          technicianId: tech.id,
          type: 'INSPECTION',
          status: 'IN_PROGRESS',
          scheduledAt: new Date(),
        });
        const evidence = {
          beforePhotos: [{ url: 'https://example.com/before.jpg' }],
          afterPhotos: [{ url: 'https://example.com/after.jpg' }],
        };
        const first = await api('/visits/' + visit.id + '/report', tech, {
          ...evidence,
          customerNotes: 'First revision',
        });
        const id = first.data._id;
        assert.equal(
          (
            await api('/visit-reports/' + id + '/review', admin, {
              approve: false,
              reason: 'Add detail',
            })
          ).status,
          200,
        );
        assert.ok(
          await M.Notification.exists({ userId: tech.id, kind: 'REPORT_RETURNED', resourceId: id }),
        );
        assert.equal((await api('/visit-reports/' + id, customer, undefined, 'GET')).status, 403);
        const next = await api('/visits/' + visit.id + '/report', tech, {
          ...evidence,
          customerNotes: 'Corrected revision',
        });
        assert.equal(next.status, 200);
        assert.ok(next.data.version > first.data.version);
        assert.equal(
          (await api('/visit-reports/' + id + '/review', admin, { approve: true })).status,
          200,
        );
        assert.equal(
          (await api('/visit-reports/' + id, customer, undefined, 'GET')).data.customerNotes,
          'Corrected revision',
        );
        assert.equal(await M.VisitReport.countDocuments({ visitId: visit.id }), 1);
      },
    );

    await t.test(
      'report approval rolls back all state when its publication notification fails',
      async (t) => {
        const visit = await M.Visit.create({
          poolId: pool.id,
          customerId: customer.id,
          technicianId: tech.id,
          type: 'INSPECTION',
          status: 'IN_PROGRESS',
          scheduledAt: new Date(),
        });
        const submitted = await api('/visits/' + visit.id + '/report', tech, {
          beforePhotos: [{ url: 'https://example.com/before.jpg' }],
          afterPhotos: [{ url: 'https://example.com/after.jpg' }],
        });
        const id = submitted.data._id;
        const save = M.Notification.prototype.save;
        const failure = t.mock.method(M.Notification.prototype, 'save', function (options) {
          if (this.kind === 'REPORT_APPROVED')
            throw new Error('Simulated notification persistence failure');
          return save.call(this, options);
        });
        const silent = t.mock.method(console, 'error', () => {});
        try {
          assert.equal(
            (await api('/visit-reports/' + id + '/review', admin, { approve: true })).status,
            500,
          );
          assert.equal((await M.VisitReport.findById(id)).status, 'TO_CHECK');
          assert.equal((await M.Visit.findById(visit.id)).status, 'SUBMITTED');
          assert.equal(
            await M.Notification.countDocuments({ resourceId: id, kind: 'REPORT_APPROVED' }),
            0,
          );
        } finally {
          failure.mock.restore();
          silent.mock.restore();
        }
        assert.equal(
          (await api('/visit-reports/' + id + '/review', admin, { approve: true })).status,
          200,
        );
      },
    );

    await t.test(
      'weekly technician routes group local dates across DST and reflect reassignment',
      async () => {
        const zone = 'Europe/Madrid';
        const make = (date, time, extra = {}) =>
          M.Visit.create({
            poolId: pool.id,
            customerId: customer.id,
            technicianId: tech.id,
            type: 'INSPECTION',
            status: 'ASSIGNED',
            scheduledAt: localToUtc(date, time, zone),
            ...extra,
          });
        const first = await make('2027-03-22', '09:00');
        const moved = await make('2027-03-24', '11:00');
        await make('2027-03-28', '12:00');
        await make('2027-03-29', '00:00');
        await make('2027-03-23', '09:00', { status: 'CANCELLED' });
        const url = '/routes/' + tech.id + '?weekStart=2027-03-22';
        const weekly = await api(url, tech, undefined, 'GET');
        assert.equal(weekly.status, 200);
        assert.equal(weekly.data.days.length, 7);
        assert.equal(weekly.data.weekEndExclusive, '2027-03-29');
        assert.equal(weekly.data.days.flatMap((day) => day.visits).length, 3);
        assert.equal(weekly.data.days[0].visits[0].visit._id, first.id);
        assert.equal(weekly.data.days[6].visits.length, 1);
        assert.ok(
          weekly.data.days
            .filter((day) => day.visits.length)
            .every((day) => day.visits[0].sequence === 1),
        );
        const daily = await api('/routes/' + tech.id + '?date=2027-03-28', tech, undefined, 'GET');
        assert.equal(daily.status, 200);
        assert.ok(Array.isArray(daily.data));
        assert.equal(daily.data.length, 1);
        assert.equal((await api(url, customer, undefined, 'GET')).status, 403);
        assert.equal(
          (await api('/routes/' + tech.id + '?weekStart=2027-02-30', tech, undefined, 'GET'))
            .status,
          422,
        );
        assert.equal((await api(url + '&date=2027-03-22', tech, undefined, 'GET')).status, 422);
        const second = await M.User.create({
          name: 'Other technician',
          email: 'route-second@test.example',
          role: 'TECHNICIAN',
          accountStatus: 'APPROVED',
        });
        await M.TechnicianProfile.create({ userId: second.id, workingDays: [0, 1, 2, 3, 4, 5, 6] });
        assert.equal(
          (await api('/visits/' + moved.id + '/assign', admin, { technicianId: second.id })).status,
          200,
        );
        const after = await api(url, tech, undefined, 'GET');
        assert.equal(after.data.days.flatMap((day) => day.visits).length, 2);
        const scoped = await api(
          '/routes/' + second.id + '?weekStart=2027-03-22',
          tech,
          undefined,
          'GET',
        );
        assert.equal(scoped.data.days.flatMap((day) => day.visits).length, 2);
        assert.equal(
          (
            await api('/routes/' + second.id + '?weekStart=2027-03-22', admin, undefined, 'GET')
          ).data.days.flatMap((day) => day.visits).length,
          1,
        );
      },
    );

    await t.test(
      'concurrent installation completion creates one maintenance schedule and recurring visits',
      async () => {
        const preferred = addCalendarDays(localDateISO(Date.now()), 2);
        const plan = await M.Plan.create({
          name: 'Included weekly maintenance',
          code: 'AUTO-LIFECYCLE',
          visitFrequency: 'WEEKLY',
          visitsPerYear: 52,
        });
        const nextPool = await M.Pool.create({
          customerId: customer.id,
          propertyId: property.id,
          name: 'Installed pool',
          preferredVisitWeekDay: new Date(preferred + 'T12:00:00Z').getUTCDay(),
          preferredVisitTime: '10:00',
        });
        const term = await M.Contract.create({
          customerId: customer.id,
          poolId: nextPool.id,
          planId: plan.id,
          kind: 'INSTALLATION',
          status: 'ACTIVE',
          paymentConfirmedAt: new Date(),
        });
        const visit = await M.Visit.create({
          poolId: nextPool.id,
          customerId: customer.id,
          technicianId: tech.id,
          contractId: term.id,
          type: 'INSTALLATION',
          status: 'IN_PROGRESS',
          scheduledAt: new Date(),
        });
        assert.equal(
          (
            await api('/visits/' + visit.id + '/report', tech, {
              beforePhotos: [{ url: 'https://example.com/before.jpg' }],
              afterPhotos: [{ url: 'https://example.com/after.jpg' }],
            })
          ).status,
          200,
        );
        const completed = await Promise.all([
          api('/visits/' + visit.id + '/complete-installation', tech, {}),
          api('/visits/' + visit.id + '/complete-installation', tech, {}),
        ]);
        assert.ok(completed.every((result) => result.status === 200));
        assert.equal(
          await M.Schedule.countDocuments({
            poolId: nextPool.id,
            contractId: term.id,
            active: true,
          }),
          1,
        );
        const schedule = await M.Schedule.findOne({ poolId: nextPool.id, contractId: term.id });
        const count = await M.Visit.countDocuments({ scheduleId: schedule.id });
        assert.ok(count >= 50);
        assert.equal((await M.Pool.findById(nextPool.id)).maintenanceActive, true);
        await api('/visits/' + visit.id + '/complete-installation', tech, {});
        assert.equal(await M.Visit.countDocuments({ scheduleId: schedule.id }), count);
      },
    );

    await t.test(
      'approved repair policy automatically issues a deposit without activating maintenance',
      async () => {
        const repairPool = await M.Pool.create({
          customerId: customer.id,
          propertyId: property.id,
          name: 'Repair-only test pool',
        });
        await M.Setting.findOneAndUpdate(
          { key: 'repairBillingPolicy' },
          {
            value: {
              clientApproved: true,
              depositThresholdEUR: 500,
              depositPercentage: 40,
              signatureThresholdEUR: 1000,
            },
          },
          { upsert: true },
        );
        try {
          const quote = await M.Quote.create({
            customerId: customer.id,
            poolId: repairPool.id,
            createdBy: admin.id,
            kind: 'REPAIR',
            status: 'SENT',
            validUntil: new Date(Date.now() + 86400000),
            subtotal: 500,
            taxAmount: 105,
            total: 605,
          });
          assert.equal(
            (await api('/quotes/' + quote.id + '/respond', customer, { accept: true })).status,
            200,
          );
          const invoice = await M.Invoice.findOne({ quoteId: quote.id });
          assert.equal(invoice.kind, 'REPAIR_DEPOSIT');
          assert.equal(invoice.total, 242);
          assert.equal(
            (await api('/invoices/' + invoice.id + '/manual-payment', admin, {})).status,
            200,
          );
          assert.equal((await M.Pool.findById(repairPool.id)).maintenanceActive, false);
          const big = await M.Quote.create({
            customerId: customer.id,
            poolId: repairPool.id,
            createdBy: admin.id,
            kind: 'REPAIR',
            status: 'SENT',
            validUntil: new Date(Date.now() + 86400000),
            subtotal: 1000,
            taxAmount: 210,
            total: 1210,
          });
          await api('/quotes/' + big.id + '/respond', customer, { accept: true });
          assert.equal(await M.Invoice.countDocuments({ quoteId: big.id }), 0);
          assert.equal(
            (
              await api('/quotes/' + big.id + '/repair-sign', customer, {
                agree: true,
                signerName: 'Customer',
              })
            ).status,
            200,
          );
          assert.equal(await M.Invoice.countDocuments({ quoteId: big.id }), 1);
        } finally {
          await M.Setting.deleteOne({ key: 'repairBillingPolicy' });
        }
      },
    );

    await t.test(
      'chemical excess uses central policy and creates review charges rather than invoices',
      async () => {
        await M.Setting.findOneAndUpdate(
          { key: 'chemicalAllowancePolicy' },
          {
            value: {
              clientApproved: true,
              enabled: true,
              allowances: { Chlorine: { quantity: 1, unit: 'kg' } },
            },
          },
          { upsert: true },
        );
        try {
          const visit = await M.Visit.create({
            poolId: pool.id,
            customerId: customer.id,
            technicianId: tech.id,
            type: 'MAINTENANCE',
            status: 'IN_PROGRESS',
            scheduledAt: new Date(),
          });
          const evidence = {
            beforePhotos: [{ url: 'https://example.com/before.jpg' }],
            afterPhotos: [{ url: 'https://example.com/after.jpg' }],
          };
          const invoices = await M.Invoice.countDocuments();
          assert.equal(
            (
              await api('/visits/' + visit.id + '/report', tech, {
                ...evidence,
                chemicals: [
                  {
                    name: 'Chlorine',
                    quantity: 2,
                    unit: 'kg',
                    reason: 'Recorded abnormal consumption',
                    allowanceQuantity: 100,
                  },
                ],
              })
            ).status,
            422,
          );
          assert.equal(
            (
              await api('/visits/' + visit.id + '/report', tech, {
                ...evidence,
                chemicals: [
                  {
                    name: 'Chlorine',
                    quantity: 2,
                    unit: 'kg',
                    reason: 'Recorded abnormal consumption',
                  },
                ],
              })
            ).status,
            200,
          );
          const charge = await M.PendingCharge.findOne({
            visitId: visit.id,
            kind: 'CHEMICAL_EXCESS',
          });
          assert.equal(charge.status, 'PENDING_REVIEW');
          assert.equal(charge.allowance, 1);
          const officeVisit = await M.Visit.create({
            poolId: pool.id,
            customerId: customer.id,
            technicianId: tech.id,
            type: 'MAINTENANCE',
            status: 'IN_PROGRESS',
            scheduledAt: new Date(),
          });
          assert.equal(
            (
              await api('/visit-reports', admin, {
                visitId: officeVisit.id,
                ...evidence,
                chemicals: [
                  {
                    name: 'Chlorine',
                    quantity: 2,
                    unit: 'kg',
                    reason: 'Office recorded abnormal use',
                  },
                ],
              })
            ).status,
            201,
          );
          assert.ok(
            await M.PendingCharge.exists({ visitId: officeVisit.id, kind: 'CHEMICAL_EXCESS' }),
          );
          assert.equal(await M.Invoice.countDocuments(), invoices);
        } finally {
          await M.Setting.deleteOne({ key: 'chemicalAllowancePolicy' });
        }
      },
    );

    await t.test(
      'designer default gives one free extra visit and the allowance claim is idempotent',
      async () => {
        const visit = await M.Visit.create({
          poolId: pool.id,
          customerId: customer.id,
          contractId: contract.id,
          type: 'EXTRA',
          status: 'COMPLETED',
          scheduledAt: new Date(),
        });
        const scheduled = await M.Visit.create({
          poolId: pool.id,
          customerId: customer.id,
          contractId: contract.id,
          type: 'EXTRA',
          status: 'SCHEDULED',
          scheduledAt: new Date(),
        });
        assert.equal(
          (await api('/visits/' + scheduled.id + '/complimentary-entitlement', admin, {})).status,
          409,
        );
        await M.Setting.findOneAndUpdate(
          { key: 'complimentaryExtraVisitPolicy' },
          {
            value: {
              clientApproved: true,
              scope: 'PER_POOL_PER_CONTRACT_YEAR',
              freeVisitsPerYear: 1,
            },
          },
          { upsert: true },
        );
        try {
          assert.equal(
            (await api('/visits/' + visit.id + '/complimentary-entitlement', admin, {})).data.free,
            true,
          );
          assert.equal(
            (await api('/visits/' + visit.id + '/complimentary-entitlement', admin, {})).data
              .alreadyRecorded,
            true,
          );
          const another = await M.Visit.create({
            poolId: pool.id,
            customerId: customer.id,
            contractId: contract.id,
            type: 'EXTRA',
            status: 'COMPLETED',
            scheduledAt: new Date(),
          });
          const charge = await api(
            '/visits/' + another.id + '/complimentary-entitlement',
            admin,
            {},
          );
          assert.equal(charge.data.free, false);
          assert.equal(charge.data.pendingCharge.status, 'PENDING_REVIEW');
          assert.equal(
            (await M.ExtraVisitEntitlement.findOne({ poolId: pool.id, contractId: contract.id }))
              .freeVisitsUsed,
            1,
          );
        } finally {
          await M.Setting.deleteOne({ key: 'complimentaryExtraVisitPolicy' });
        }
      },
    );

    await t.test(
      'urgent requests open an incident and linked work advances with technician actions',
      async () => {
        const created = await api('/service-requests', customer, {
          poolId: pool.id,
          kind: 'EMERGENCY',
          urgency: 'URGENT',
          description: 'Urgent service inspection',
        });
        assert.equal(created.status, 201);
        const id = created.data._id;
        const incident = await M.Incident.findOne({ serviceRequestId: id });
        assert.ok(incident);
        assert.equal(incident.severity, 'HIGH');
        const day = addCalendarDays(localDateISO(Date.now()), 20);
        const assigned = await api('/service-requests/' + id + '/assign', admin, {
          technicianId: tech.id,
          scheduledAt: localToUtc(day, '13:00').toISOString(),
        });
        assert.equal(assigned.status, 200);
        const visitId = assigned.data.visit._id;
        assert.equal(assigned.data.visit.type, 'EMERGENCY');
        assert.equal(
          (await api('/visits/' + visitId + '/status', tech, { status: 'IN_PROGRESS' }, 'PATCH'))
            .status,
          200,
        );
        assert.equal((await M.ServiceRequest.findById(id)).status, 'IN_PROGRESS');
        const report = await api('/visits/' + visitId + '/report', tech, {
          beforePhotos: [{ url: 'https://example.com/before.jpg' }],
          afterPhotos: [{ url: 'https://example.com/after.jpg' }],
        });
        assert.equal(report.status, 200);
        assert.equal(
          (await api('/visit-reports/' + report.data._id + '/review', admin, { approve: true }))
            .status,
          200,
        );
        assert.equal((await M.ServiceRequest.findById(id)).status, 'DONE');
        // Assigning the request moves its emergency to "being handled"; sorting stays an office action.
        assert.equal((await M.Incident.findById(incident.id)).status, 'ASSIGNED');
      },
    );

    await t.test('saved Postman requests execute the signed-in user flow', async () => {
      const collection = JSON.parse(
        fs.readFileSync('postman/Pure_Pool_API.postman_collection.json', 'utf8'),
      );
      const flatten = (items) => items.flatMap((item) => (item.item ? flatten(item.item) : [item]));
      const requests = flatten(collection.item);
      const variables = new Map([
        ['baseUrl', base.replace('/api/v1', '')],
        ['loginEmail', customer.email],
        ['loginPassword', 'Valid-password-123'],
      ]);
      const replace = (value) =>
        value.replace(/\{\{(\w+)\}\}/g, (_, key) => {
          assert.ok(variables.has(key), 'Missing Postman variable ' + key);
          return variables.get(key);
        });
      for (const name of [
        'Sign In',
        'Get My Profile',
        'List My Notifications',
        'List Pools',
        'List Documents',
      ]) {
        const item = requests.find((request) => request.name === name);
        assert.ok(item, name);
        const headers = { 'Content-Type': 'application/json' };
        if (item.request.auth?.type !== 'noauth')
          headers.Authorization = 'Bearer ' + variables.get('accessToken');
        const response = await fetch(replace(item.request.url.raw), {
          method: item.request.method,
          headers,
          ...(item.request.body?.mode === 'raw' ? { body: replace(item.request.body.raw) } : {}),
        });
        const payload = await response.json();
        const pm = {
          response: { code: response.status, json: () => payload },
          environment: {
            set: (key, value) => variables.set(key, value),
            unset: (key) => variables.delete(key),
          },
          test: (label, callback) => callback(),
          expect: (value) => ({
            to: {
              be: {
                oneOf: (allowed) =>
                  assert.ok(allowed.includes(value), name + ': unexpected status ' + value),
              },
            },
          }),
        };
        for (const event of item.event)
          vm.runInNewContext(event.script.exec.join('\n'), { pm }, { timeout: 1000 });
        if (name === 'Get My Profile') assert.equal(payload.data.id, customer.id);
      }
      assert.equal(variables.get('currentUserId'), customer.id);
      assert.equal(variables.get('currentRole'), 'CUSTOMER');
      assert.ok(variables.get('accessToken'));
      assert.ok(variables.get('refreshToken'));
    });

    await t.test('logout revokes the current access token', async () => {
      assert.equal((await api('/auth/logout', customer, {})).status, 200);
      assert.equal((await api('/auth/me', customer, undefined, 'GET')).status, 401);
    });
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await stopMongo(mongo);
  }
});
