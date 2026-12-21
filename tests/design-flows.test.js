import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { stopMongo } from './helpers/mongo.js';

process.env.NODE_ENV = 'test';
process.env.REFRESH_TOKEN_DAYS = '14';
process.env.ACCESS_TOKEN_TTL = '15m';
process.env.JWT_ACCESS_SECRET = 'c'.repeat(48);
process.env.JWT_REFRESH_SECRET = 'd'.repeat(48);
// Empty (not deleted) so dotenv cannot load the real SMTP server from .env: tests never send email.
process.env.SMTP_HOST = '';
// Same reason: with a default password in .env, new technicians would not get the setup code tested here.
process.env.TECHNICIAN_DEFAULT_PASSWORD = '';
const { app } = await import('../src/app.js');
const M = await import('../src/models/index.js');
const { hash } = await import('../src/utils/crypto.js');
const { localToUtc, localDateISO, addCalendarDays } = await import('../src/utils/time.js');
const { runHousekeeping } = await import('../src/services/housekeeping.service.js');

const nextWeekday = (offset, time = '10:00') => {
  let day = addCalendarDays(localDateISO(Date.now()), offset);
  while ([0, 6].includes(new Date(day + 'T12:00:00Z').getUTCDay())) day = addCalendarDays(day, 1);
  return localToUtc(day, time);
};

test(
  'design flows: onboarding to maintenance, field work, billing and automation',
  { timeout: 300000 },
  async (t) => {
    const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    let server;
    try {
      await mongoose.connect(mongo.getUri());
      await Promise.all(Object.values(M).map((model) => model.init()));
      server = app.listen(0, '127.0.0.1');
      await new Promise((resolve) => server.once('listening', resolve));
      const base = `http://127.0.0.1:${server.address().port}/api/v1`;
      const token = (u) =>
        jwt.sign(
          { sub: String(u._id || u.id), type: 'access', ver: 0 },
          process.env.JWT_ACCESS_SECRET,
          {
            issuer: 'pure-pool',
            audience: 'pure-pool-api',
            expiresIn: '15m',
          },
        );
      const call = async (
        path,
        user,
        body,
        method = body === undefined ? 'GET' : 'POST',
        raw = false,
      ) => {
        const headers = { 'Content-Type': 'application/json' };
        if (typeof user === 'string') headers.Authorization = `Bearer ${user}`;
        else if (user) headers.Authorization = `Bearer ${token(user)}`;
        const response = await fetch(base + path, {
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (raw) return response;
        return { status: response.status, ...(await response.json()) };
      };

      const passwordHash = await bcrypt.hash('Valid-password-123', 4);
      const [admin, techUser, tech2User] = await M.User.create([
        {
          name: 'Laura Admin',
          email: 'admin@flow.test',
          role: 'ADMIN',
          accountStatus: 'APPROVED',
          passwordHash,
          emailVerified: true,
        },
        {
          name: 'Carlos Tech',
          email: 'carlos@flow.test',
          role: 'TECHNICIAN',
          accountStatus: 'APPROVED',
          passwordHash,
        },
        {
          name: 'Elena Tech',
          email: 'elena@flow.test',
          role: 'TECHNICIAN',
          accountStatus: 'APPROVED',
          passwordHash,
        },
      ]);
      await M.TechnicianProfile.create([
        {
          userId: techUser.id,
          workingDays: [1, 2, 3, 4, 5],
          shiftStart: '08:00',
          shiftEnd: '18:00',
          dailyCapacity: 8,
          area: 'Madrid Norte',
          baseLocation: { lat: 40.45, lng: -3.69 },
        },
        {
          userId: tech2User.id,
          workingDays: [1, 2, 3, 4, 5],
          shiftStart: '08:00',
          shiftEnd: '18:00',
          dailyCapacity: 8,
          area: 'Madrid Sur',
          baseLocation: { lat: 40.35, lng: -3.7 },
        },
      ]);
      await M.CatalogItem.create([
        { kind: 'CHEMICAL', name: 'Chlorine', unit: 'kg', defaultQuantity: 1, unitPrice: 12 },
        { kind: 'PART', name: 'Pump seal', category: 'Pump', unitPrice: 34 },
        { kind: 'CHECKLIST_TASK', name: 'Skim the surface', sortOrder: 1 },
      ]);
      const plan = await M.Plan.create({
        name: 'Pro',
        code: 'PRO',
        annualPrice: 2640,
        visitFrequency: 'WEEKLY',
        visitsPerYear: 52,
        inclusions: ['Weekly visit'],
      });

      let customerToken, customerId, poolId, signupId, installQuoteId, contractId, invoiceId;

      await t.test(
        'registration uses a 6-digit email code and a pending account is limited',
        async () => {
          const reg = await call('/auth/register', null, {
            name: 'Elena Marín',
            email: 'elena.marin@flow.test',
            password: 'Valid-password-123',
            phone: '+34 622 345 678',
          });
          assert.equal(reg.status, 201);
          assert.equal(reg.data.nextStep, 'VERIFY_EMAIL');
          customerToken = reg.data.accessToken;
          customerId = reg.data.user.id;
          assert.equal((await call('/invoices', customerToken)).status, 403);
          const user = await M.User.findById(customerId);
          await M.User.updateOne(
            { _id: customerId },
            {
              verificationHash: hash(`verify:${customerId}:123456`),
              verificationExpiresAt: new Date(Date.now() + 60000),
            },
          );
          assert.equal(
            (await call('/auth/verify-email', null, { email: user.email, code: '000000' })).status,
            400,
          );
          assert.equal(
            (await call('/auth/verify-email', null, { email: user.email, code: '123456' })).data
              .verified,
            true,
          );
        },
      );

      await t.test('pool wizard stores property and pool, then submits the sign-up', async () => {
        const saved = await call('/onboarding/pool', customerToken, {
          location: {
            address: 'Calle Robles 15',
            city: 'Majadahonda',
            postalCode: '28220',
            accessInstructions: 'Gate code 4471',
            location: { lat: 40.47, lng: -3.87 },
          },
          specifications: {
            poolType: 'RESIDENTIAL',
            volumeLitres: 48000,
            length: 8,
            width: 4,
            depth: 1.5,
            waterType: 'SALTWATER',
            surfaceType: 'TILE',
          },
          shape: 'RECTANGULAR',
          photos: ['https://example.com/pool1.jpg'],
          equipmentNotes: 'AstralPool 1HP pump',
          submit: true,
        });
        assert.equal(saved.status, 201);
        poolId = saved.data.pool._id;
        assert.equal(saved.data.pool.volumeM3, 48);
        assert.deepEqual(saved.data.missingFields, []);
        const signups = await call('/signups', admin);
        signupId = signups.data[0]._id;
        assert.equal(signups.data[0].progress, 'READY_FOR_REVIEW');
        assert.equal(
          (await call('/onboarding', customerToken)).data.nextStep,
          'WAITING_FOR_APPROVAL',
        );
      });

      await t.test(
        'approval activates the account only and creates an installation quote to price',
        async () => {
          const reviewed = await call(`/signups/${signupId}/review`, admin, { approve: true });
          assert.equal(reviewed.status, 200);
          assert.equal(reviewed.data.installationQuoteIds.length, 1);
          installQuoteId = reviewed.data.installationQuoteIds[0];
          const pool = await M.Pool.findById(poolId);
          assert.equal(pool.maintenanceActive, false);
          assert.equal(pool.onboardingStatus, 'APPROVED');
          const quote = await M.Quote.findById(installQuoteId);
          assert.match(quote.number, /^QT-\d{4}-\d{4}$/);
          assert.equal(quote.status, 'TO_PRICE');
          const dash = await call('/dashboard/overview', admin);
          assert.ok(dash.data.needsAttention.some((x) => x.type === 'QUOTE_TO_PRICE'));
        },
      );

      await t.test(
        'quote price/send/accept/sign/pay books the installation job automatically',
        async () => {
          const start = nextWeekday(3, '09:00');
          const priced = await call(
            `/quotes/${installQuoteId}/price`,
            admin,
            {
              items: [
                { description: 'Installation and first year (Pro)', quantity: 1, unitPrice: 3000 },
              ],
              validForDays: 14,
              proposedStartAt: start.toISOString(),
              preferredStartTime: '09:00',
              planId: plan.id,
              send: true,
            },
            'PATCH',
          );
          assert.equal(priced.status, 200);
          assert.equal(priced.data.status, 'SENT');
          assert.equal((await M.Pool.findById(poolId)).onboardingStatus, 'QUOTED');
          const customerQuote = await call(`/quotes/${installQuoteId}`, customerToken);
          assert.equal(customerQuote.status, 200);
          assert.equal('officeNote' in customerQuote.data, false);
          // The customer sees the terms, never the internal sign-up text, and must accept them.
          assert.equal('message' in customerQuote.data, false);
          assert.equal(customerQuote.data.terms.clauses.length, 9);
          const quoteFile = await call(
            `/quotes/${installQuoteId}/pdf`,
            customerToken,
            undefined,
            'GET',
            true,
          );
          assert.match(Buffer.from(await quoteFile.arrayBuffer()).toString('latin1'), /Count 2 /);
          const refused = await call(`/quotes/${installQuoteId}/respond`, customerToken, {
            accept: true,
            termsAccepted: false,
          });
          assert.equal(refused.status, 422);
          const accepted = await call(`/quotes/${installQuoteId}/respond`, customerToken, {
            accept: true,
            termsAccepted: true,
          });
          const agreed = (await M.Quote.findById(installQuoteId)).acceptedSnapshot;
          assert.equal(agreed.terms.version, customerQuote.data.terms.version);
          assert.equal(accepted.data.nextStep, 'SIGN_CONTRACT');
          contractId = accepted.data.contractId;
          const contract = await M.Contract.findById(contractId);
          assert.equal(contract.visitsIncluded, 52);
          assert.match(contract.number, /^CT-/);
          const signed = await call(`/contracts/${contractId}/sign`, customerToken, {
            agree: true,
            signerName: 'Elena Marín',
            signerTitle: 'Owner',
          });
          invoiceId = signed.data.invoice._id;
          assert.match(signed.data.invoice.number, /^INV-\d{4}-\d{4}$/);
          assert.equal(
            (await call(`/invoices/${invoiceId}/manual-payment`, admin, {})).status,
            200,
          );
          const job = await M.Visit.findOne({ contractId, type: 'INSTALLATION' });
          assert.ok(job, 'installation job created from the quote start date');
          assert.equal(job.scheduledAt.getTime(), start.getTime());
          // Client #1: the 12-month term runs from the contract start (payment here);
          // visits only start once the installation is completed.
          const term = await M.Contract.findById(contractId);
          const paidInvoice = await M.Invoice.findById(invoiceId);
          assert.equal(term.startsAt.getTime(), paidInvoice.paidAt.getTime());
          const yearOn = new Date(term.startsAt);
          yearOn.setUTCFullYear(yearOn.getUTCFullYear() + 1);
          assert.equal(term.endsAt.getTime(), yearOn.getTime());
          const paidPool = await M.Pool.findById(poolId);
          assert.equal(paidPool.maintenanceActive, false);
          assert.equal(paidPool.maintenanceStartAt.getTime(), term.startsAt.getTime());
          const pdf = await call(
            `/invoices/${invoiceId}/pdf`,
            customerToken,
            undefined,
            'GET',
            true,
          );
          assert.equal(pdf.headers.get('content-type'), 'application/pdf');
          assert.equal((await pdf.arrayBuffer()).byteLength > 400, true);
        },
      );

      let installation;
      await t.test(
        'assignment suggestions, auto-assign and the technician visit flow',
        async () => {
          installation = await M.Visit.findOne({ contractId, type: 'INSTALLATION' });
          const suggestions = await call(
            `/visits/technician-suggestions?visitId=${installation.id}`,
            admin,
          );
          assert.equal(suggestions.status, 200);
          assert.ok(suggestions.data[0].suggested);
          assert.equal(suggestions.data[0].name, 'Carlos Tech');
          const bulk = await call('/visits/auto-assign', admin, {
            date: localDateISO(installation.scheduledAt),
          });
          assert.equal(bulk.data.assigned, 1);
          installation = await M.Visit.findById(installation.id);
          const tech = await M.User.findById(installation.technicianId);
          const details = await call(`/visits/${installation.id}`, tech);
          assert.equal(details.status, 200);
          assert.equal(details.data.visit.customerId.phone, '+34 622 345 678');
          assert.equal(details.data.firstVisit, true);
          assert.equal(
            (await call(`/visits/${installation.id}/status`, tech, { status: 'EN_ROUTE' }, 'PATCH'))
              .status,
            200,
          );
          assert.ok(
            await M.Notification.exists({ userId: customerId, kind: 'TECHNICIAN_EN_ROUTE' }),
          );
          assert.equal(
            (
              await call(
                `/visits/${installation.id}/status`,
                tech,
                { status: 'IN_PROGRESS' },
                'PATCH',
              )
            ).status,
            200,
          );
          const draft = await call(
            `/visits/${installation.id}/report/draft`,
            tech,
            { beforePhotos: [{ url: 'https://example.com/b1.jpg' }] },
            'PUT',
          );
          assert.equal(draft.data.status, 'DRAFT');
          const correction = await call(`/pools/${poolId}/corrections`, tech, {
            visitId: installation.id,
            changes: { volumeM3: 50, accessInstructions: 'Gate code 4472' },
          });
          assert.equal(correction.status, 201);
          assert.deepEqual(correction.data.applied, false);
          const pool = await M.Pool.findById(poolId);
          assert.equal(pool.accessInstructions, 'Gate code 4472');
          assert.equal(pool.volumeM3, 48);
          const pending = await call('/pool-corrections?status=REVIEW_REQUIRED', admin);
          assert.equal(pending.data.length, 1);
          const report = await call(`/visits/${installation.id}/report`, tech, {
            afterPhotos: [{ url: 'https://example.com/a1.jpg' }],
            beforePhotos: [{ url: 'https://example.com/b1.jpg' }],
            waterReadings: [
              { name: 'pH', value: 7.8 },
              { name: 'Chlorine', value: 0.2, unit: 'ppm' },
            ],
          });
          assert.equal(report.status, 200);
          const codes = report.data.flags.map((f) => f.code);
          assert.ok(codes.includes('PH_HIGH'));
          assert.ok(codes.includes('CHLORINE_LOW'));
          assert.ok(codes.includes('FEW_PHOTOS'));
          const completed = await call(
            `/visits/${installation.id}/complete-installation`,
            tech,
            {},
          );
          assert.equal(completed.status, 200);
          assert.equal(completed.data.scheduling.schedule, 'GENERATED');
          const activePool = await M.Pool.findById(poolId);
          assert.equal(activePool.maintenanceActive, true);
          const termAfter = await M.Contract.findById(contractId);
          assert.equal(
            activePool.maintenanceStartAt.getTime(),
            termAfter.startsAt.getTime(),
            'installation does not move the contract term',
          );
          assert.ok(termAfter.installationCompletedAt > termAfter.startsAt);
          assert.equal(String(activePool.primaryTechnicianId), String(installation.technicianId));
          const schedule = await M.Schedule.findOne({ poolId, active: true });
          assert.equal(String(schedule.technicianId), String(installation.technicianId));
          assert.ok((await M.Visit.countDocuments({ scheduleId: schedule.id })) >= 50);
          const reviewed = await call(`/visit-reports/${report.data._id}/review`, admin, {
            approve: true,
          });
          assert.equal(reviewed.status, 200);
          const water = await call(`/pools/${poolId}/water`, customerToken);
          // 7.8 pH and 0.2 ppm chlorine sit between "good" and the lowest/highest limits.
          assert.equal(water.data.overall, 'WATCH');
          assert.ok(water.data.readings.every((r) => r.status === 'WARNING'));
          const home = await call('/technician/home', tech);
          assert.equal(home.status, 200);
        },
      );

      await t.test(
        'customer pool settings: notes apply directly, size needs approval',
        async () => {
          const update = await call(
            `/pools/${poolId}`,
            customerToken,
            { equipmentNotes: 'New heat pump', length: 9 },
            'PATCH',
          );
          assert.equal(update.status, 200);
          assert.deepEqual(update.data.applied, ['equipmentNotes']);
          assert.deepEqual(update.data.reviewRequired, ['length']);
          const corr = await M.PoolCorrection.findOne({
            source: 'CUSTOMER',
            status: 'REVIEW_REQUIRED',
          });
          // Client #4: approval may change the price via an adjustment quote.
          const approved = await call(`/pool-corrections/${corr.id}/review`, admin, {
            approve: true,
            priceAdjustment: { amount: 100 },
          });
          assert.equal(approved.status, 200);
          assert.equal((await M.Pool.findById(poolId)).length, 9);
          const adjustment = approved.data.priceAdjustmentQuote;
          assert.equal(adjustment.status, 'SENT');
          assert.equal(adjustment.total, 121);
          const accepted = await call(`/quotes/${adjustment._id}/respond`, customerToken, {
            accept: true,
          });
          assert.equal(accepted.status, 200);
          const adjInvoice = await M.Invoice.findOne({ quoteId: adjustment._id });
          assert.equal(adjInvoice.kind, 'EXTRA');
          assert.equal(adjInvoice.total, 121);
          // Address and surface corrections also need verification now.
          const property = await M.Property.findOne({ customerId });
          const moved = await call(
            `/properties/${property.id}`,
            customerToken,
            { address: 'Calle Robles 99' },
            'PATCH',
          );
          assert.deepEqual(moved.data.reviewRequired, ['address']);
          assert.equal((await M.Property.findById(property.id)).address, 'Calle Robles 15');
        },
      );

      await t.test(
        'service request becomes an extra visit; first extra visit per contract year is free',
        async () => {
          const req = await call('/service-requests', customerToken, {
            poolId,
            kind: 'WATER_QUALITY',
            description: 'Cloudy water',
          });
          assert.equal(req.status, 201);
          assert.match(req.data.number, /^SR-/);
          const when = nextWeekday(2, '15:00');
          const assigned = await call(`/service-requests/${req.data._id}/assign`, admin, {
            scheduledAt: when.toISOString(),
          });
          assert.equal(assigned.status, 200);
          assert.equal(assigned.data.visit.type, 'EXTRA');
          assert.equal(assigned.data.queued, false);
          const visit = await M.Visit.findById(assigned.data.visit._id);
          const tech = await M.User.findById(visit.technicianId);
          await call(`/visits/${visit.id}/status`, tech, { status: 'IN_PROGRESS' }, 'PATCH');
          const report = await call(`/visits/${visit.id}/report`, tech, {
            beforePhotos: [
              { url: 'https://example.com/b.jpg' },
              { url: 'https://example.com/b2.jpg' },
            ],
            afterPhotos: [
              { url: 'https://example.com/a.jpg' },
              { url: 'https://example.com/a2.jpg' },
            ],
            chemicals: [{ name: 'Chlorine', quantity: 1.2, unit: 'kg' }],
          });
          assert.equal(report.status, 200);
          const approved = await call(`/visit-reports/${report.data._id}/review`, admin, {
            approve: true,
          });
          assert.equal(approved.meta.followUps.extraVisit.free, true);
          assert.equal((await M.ServiceRequest.findById(req.data._id)).status, 'DONE');
        },
      );

      await t.test(
        'chemical excess creates a pending charge the office invoices explicitly',
        async () => {
          const visit = await M.Visit.findOne({
            poolId,
            type: 'MAINTENANCE',
            status: 'ASSIGNED',
          }).sort('scheduledAt');
          const tech = await M.User.findById(visit.technicianId);
          await call(`/visits/${visit.id}/status`, tech, { status: 'IN_PROGRESS' }, 'PATCH');
          const invoices = await M.Invoice.countDocuments();
          assert.equal(
            (
              await call(`/visits/${visit.id}/report`, tech, {
                beforePhotos: [{ url: 'https://example.com/b.jpg' }],
                afterPhotos: [{ url: 'https://example.com/a.jpg' }],
                chemicals: [{ name: 'Chlorine', quantity: 3, unit: 'kg' }],
              })
            ).status,
            422,
          );
          const report = await call(`/visits/${visit.id}/report`, tech, {
            beforePhotos: [{ url: 'https://example.com/b.jpg' }],
            afterPhotos: [{ url: 'https://example.com/a.jpg' }],
            chemicals: [
              { name: 'Chlorine', quantity: 3, unit: 'kg', reason: 'Algae bloom after storm' },
            ],
          });
          assert.equal(report.status, 200);
          assert.equal(await M.Invoice.countDocuments(), invoices);
          const charge = await M.PendingCharge.findOne({ visitId: visit.id });
          assert.equal(charge.allowance, 1.5);
          assert.equal(charge.amount, 18);
          // Client #3: the customer pays; office verification issues the invoice directly.
          const reviewed = await call(`/pending-charges/${charge.id}/review`, admin, {
            approve: true,
          });
          assert.equal(reviewed.status, 200);
          assert.equal(reviewed.data.status, 'INVOICED');
          assert.equal(reviewed.data.invoice.kind, 'EXTRA');
          assert.equal(reviewed.data.invoice.total, 21.78);
          const again = await call(`/pending-charges/${charge.id}/invoice`, admin, {});
          assert.equal(again.status, 200);
          assert.equal(again.data._id, reviewed.data.invoice._id);
        },
      );

      await t.test(
        'technician quote request needs photos and pre-fills part and labour lines',
        async () => {
          const tech = await M.User.findById((await M.Pool.findById(poolId)).primaryTechnicianId);
          const part = await M.CatalogItem.findOne({ kind: 'PART' });
          assert.equal(
            (
              await call('/quotes', tech, {
                poolId,
                category: 'WORN_PART',
                replacementPartId: part.id,
                labourHours: 2,
                photos: ['https://example.com/1.jpg'],
              })
            ).status,
            422,
          );
          const q = await call('/quotes', tech, {
            poolId,
            category: 'WORN_PART',
            replacementPartId: part.id,
            partQuantity: 1,
            labourHours: 2,
            urgency: 'DO_SOON',
            photos: ['https://example.com/1.jpg', 'https://example.com/2.jpg'],
            customerNote: 'Seal is leaking',
            officeNote: 'Check stock',
          });
          assert.equal(q.status, 201);
          assert.deepEqual(
            q.data.items.map((i) => i.total),
            [34, 80],
          );
          assert.equal((await call(`/quotes/${q.data._id}`, tech)).status, 200);
          const priced = await call(
            `/quotes/${q.data._id}/price`,
            admin,
            {
              items: q.data.items.map(({ description, quantity, unitPrice }) => ({
                description,
                quantity,
                unitPrice,
              })),
              validForDays: 7,
              proposedStartAt: nextWeekday(5, '15:00').toISOString(),
              send: true,
            },
            'PATCH',
          );
          assert.equal(priced.data.status, 'SENT');
          const declined = await call(`/quotes/${q.data._id}/respond`, customerToken, {
            accept: false,
            reason: 'DISCUSS_FIRST',
          });
          assert.equal(declined.data.quote.declineReason, 'DISCUSS_FIRST');
          assert.equal(
            (await call(`/quotes/${q.data._id}/reopen`, customerToken, {})).data.status,
            'SENT',
          );
          const accepted = await call(`/quotes/${q.data._id}/respond`, customerToken, {
            accept: true,
          });
          assert.equal(accepted.status, 200);
          // Client #5: every repair needs a signature, then 50 % upfront + 50 % on completion.
          assert.equal(accepted.data.nextStep, 'SIGN_REPAIR');
          assert.equal(await M.Invoice.countDocuments({ quoteId: q.data._id }), 0);
          const signed = await call(`/quotes/${q.data._id}/repair-sign`, customerToken, {
            agree: true,
            signerName: 'Elena Marín',
          });
          assert.equal(signed.status, 200);
          const invoice = await M.Invoice.findOne({ quoteId: q.data._id });
          assert.equal(invoice.kind, 'REPAIR_DEPOSIT');
          assert.equal(invoice.total, 68.97);
          assert.equal(
            (await call(`/invoices/${invoice.id}/manual-payment`, admin, {})).status,
            200,
          );
          const job = await M.Visit.findOne({ quoteId: q.data._id, type: 'REPAIR' });
          assert.ok(job, 'repair job booked after the deposit is paid');
          await M.Visit.updateOne(
            { _id: job._id },
            { status: 'IN_PROGRESS', technicianId: tech._id },
          );
          const report = await call(`/visits/${job.id}/report`, tech, {
            beforePhotos: [{ url: 'https://example.com/b.jpg' }],
            afterPhotos: [{ url: 'https://example.com/a.jpg' }],
          });
          const done = await call(`/visit-reports/${report.data._id}/review`, admin, {
            approve: true,
          });
          assert.equal(done.meta.followUps.repairBalance.kind, 'REPAIR_BALANCE');
          assert.equal(done.meta.followUps.repairBalance.total, 68.97);
        },
      );

      await t.test('emergency report, dispatch and incident counters', async () => {
        const tech = await M.User.findById((await M.Pool.findById(poolId)).primaryTechnicianId);
        const reported = await call('/incidents', tech, {
          poolId,
          severity: 'CRITICAL',
          type: 'Water leak',
          description: 'Pipe burst near pump room',
        });
        assert.equal(reported.status, 201);
        assert.equal(reported.data.severity, 'CRITICAL');
        const list = await call('/incidents', admin);
        assert.equal(list.meta.counts.emergencies >= 1, true);
        const other = await M.User.findOne({ email: 'elena@flow.test' });
        const dispatched = await call(`/incidents/${reported.data._id}/dispatch`, admin, {
          technicianId: other.id,
          scheduledAt: nextWeekday(1, '11:00').toISOString(),
        });
        assert.equal(dispatched.status, 200);
        assert.equal(dispatched.data.incident.displayStatus, 'BEING_HANDLED');
        assert.equal(dispatched.data.visit.type, 'EMERGENCY');
      });

      await t.test(
        'an emergency may go to a technician who is off shift, not on leave',
        async () => {
          const tech = await M.User.findById((await M.Pool.findById(poolId)).primaryTechnicianId);
          const night = nextWeekday(3, '23:00').toISOString();
          const query = `/visits/technician-suggestions?poolId=${poolId}&scheduledAt=${night}`;
          const normal = await call(query, admin);
          assert.equal(
            normal.data.some((r) => r.available),
            false,
          );
          const urgent = await call(`${query}&emergency=true`, admin);
          const row = urgent.data.find((r) => String(r.technicianId) === tech.id);
          assert.equal(row.available, true);
          assert.equal(row.outsideShift, true);

          const report = async () =>
            (
              await call('/incidents', tech, {
                poolId,
                severity: 'CRITICAL',
                type: 'Leak',
                description: 'Burst pipe',
              })
            ).data._id;
          const send = (id) =>
            call(`/incidents/${id}/dispatch`, admin, { technicianId: tech.id, scheduledAt: night });
          await M.TechnicianProfile.updateOne(
            { userId: tech.id },
            { $push: { leaves: { from: nextWeekday(3, '00:00'), to: nextWeekday(3, '23:30') } } },
          );
          const incident = await report();
          assert.equal((await send(incident)).status, 409);
          await M.TechnicianProfile.updateOne({ userId: tech.id }, { $set: { leaves: [] } });
          assert.equal((await send(incident)).status, 200);
          assert.equal((await send(await report())).status, 409, 'overlapping job still blocks');
          // Ordinary jobs keep the working-hours rule.
          const ordinary = await call('/visits', admin, {
            poolId,
            type: 'EXTRA',
            scheduledAt: nextWeekday(4, '23:00').toISOString(),
            technicianId: tech.id,
          });
          assert.equal(ordinary.status, 409);
        },
      );

      await t.test(
        'back office lists: customers, invoices summary, schedule board, contracts',
        async () => {
          const customers = await call('/customers', admin);
          const row = customers.data.find((c) => String(c._id) === customerId);
          assert.equal(row.poolCount, 1);
          assert.equal(row.area, 'Majadahonda');
          assert.equal(row.contractStatus, 'ACTIVE');
          const summary = await call('/invoices/summary', admin);
          assert.ok(summary.data.totalOwed > 0);
          const board = await call(
            `/schedule/board?date=${localDateISO(nextWeekday(2, '15:00'))}`,
            admin,
          );
          assert.equal(board.status, 200);
          assert.ok(Array.isArray(board.data.technicians));
          const contracts = await call('/contracts', admin);
          assert.equal(contracts.meta.counts.active, 1);
          const techs = await call('/technicians', admin);
          assert.equal(techs.data.length, 2);
          const tp = await M.TechnicianProfile.findOne({ userId: techUser.id });
          assert.equal((await call(`/technicians/${tp.id}`, admin)).status, 200);
          const note = await call(`/customers/${customerId}/notes`, admin, {
            text: 'Follow up before September',
          });
          assert.equal(note.status, 201);
          const detail = await call(`/customers/${customerId}`, admin);
          assert.equal(detail.data.notes.length, 1);
          assert.equal((await call('/search?q=Mar', admin)).data.customers.length, 1);
        },
      );

      await t.test(
        'back office Figma actions: reschedule, cancel/undo, unassign, quote follow-ups',
        async () => {
          const at = nextWeekday(8, '11:00');
          const created = await call('/visits', admin, {
            poolId,
            category: 'INSPECTION',
            scheduledAt: at.toISOString(),
            technicianId: techUser.id,
          });
          assert.equal(created.status, 201);
          const visitId = created.data._id;
          assert.ok(await M.Notification.exists({ userId: techUser.id, kind: 'JOB_ASSIGNED' }));
          const other = await call('/visits', admin, {
            poolId,
            category: 'INSPECTION',
            scheduledAt: nextWeekday(8, '14:00').toISOString(),
            technicianId: techUser.id,
          });
          // Change time onto another visit: warning first, then save anyway.
          const clash = await call(
            `/visits/${visitId}/reschedule`,
            admin,
            { scheduledAt: other.data.scheduledAt },
            'PATCH',
          );
          assert.equal(clash.status, 409);
          assert.equal(clash.error.code, 'VISIT_CONFLICT');
          const forced = await call(
            `/visits/${visitId}/reschedule`,
            admin,
            { scheduledAt: other.data.scheduledAt, force: true },
            'PATCH',
          );
          assert.equal(forced.status, 200);
          assert.ok(forced.meta.warning);
          // Cancel with a reason (customer notified), then Undo.
          const cancelled = await call(
            `/visits/${visitId}/status`,
            admin,
            { status: 'CANCELLED', reasonCode: 'CUSTOMER_REQUESTED', reason: 'Away on holiday' },
            'PATCH',
          );
          assert.equal(cancelled.data.cancelReasonCode, 'CUSTOMER_REQUESTED');
          assert.ok(await M.Notification.exists({ userId: customerId, kind: 'VISIT_CANCELLED' }));
          const restored = await call(`/visits/${visitId}/restore`, admin, {});
          assert.equal(restored.data.status, 'ASSIGNED');
          // Request: assign, then "Cancel assignment" returns it to New.
          const req = await call('/service-requests', customerToken, {
            poolId,
            kind: 'CLEANING',
            description: 'Party on Saturday',
          });
          const assigned = await call(`/service-requests/${req.data._id}/assign`, admin, {
            technicianId: tech2User.id,
            scheduledAt: nextWeekday(9, '10:00').toISOString(),
          });
          assert.equal(assigned.data.request.status, 'ASSIGNED');
          const detail = await call(`/service-requests/${req.data._id}`, admin);
          assert.equal(detail.data.assignedBy.name, 'Laura Admin');
          const unassigned = await call(`/service-requests/${req.data._id}/unassign`, admin, {});
          assert.equal(unassigned.data.status, 'NEW');
          assert.equal((await M.Visit.findById(assigned.data.visit._id)).status, 'CANCELLED');
          // Quote follow-ups: reminder, change and resend, cancel.
          const q = await call('/quotes', admin, { poolId, kind: 'EXTRA', title: 'Cover repair' });
          await call(
            `/quotes/${q.data._id}/price`,
            admin,
            { items: [{ description: 'Cover', quantity: 1, unitPrice: 50 }], send: true },
            'PATCH',
          );
          assert.equal(
            (await call(`/quotes/${q.data._id}/remind`, admin, {})).data.quote.reminderCount,
            1,
          );
          assert.equal(
            (await call(`/quotes/${q.data._id}/revise`, admin, {})).data.status,
            'DRAFT',
          );
          assert.equal(
            (await call(`/quotes/${q.data._id}/cancel`, admin, { reason: 'Customer called' })).data
              .status,
            'CANCELLED',
          );
          // A cancelled quote can be reopened and priced again.
          await M.Quote.updateOne({ _id: q.data._id }, { viewedAt: new Date() });
          const reopened = await call(`/quotes/${q.data._id}/revise`, admin, {});
          assert.equal(reopened.data.status, 'DRAFT');
          assert.equal(reopened.data.cancelReason, undefined);
          // Resending clears "viewed by customer": the new version has not been seen yet.
          await call(
            `/quotes/${q.data._id}/price`,
            admin,
            { items: [{ description: 'Cover', quantity: 1, unitPrice: 60 }], send: true },
            'PATCH',
          );
          assert.equal((await M.Quote.findById(q.data._id)).viewedAt, undefined);
          // Report "Send back" with what needs sorting.
          const tech = await M.User.findById(techUser.id);
          await M.Visit.updateOne({ _id: visitId }, { status: 'IN_PROGRESS' });
          const rep = await call(`/visits/${visitId}/report`, tech, {
            beforePhotos: [{ url: 'https://example.com/b.jpg' }],
            afterPhotos: [{ url: 'https://example.com/a.jpg' }],
          });
          const back = await call(`/visit-reports/${rep.data._id}/review`, admin, {
            approve: false,
            issues: ['NOT_ENOUGH_PHOTOS', 'VISIT_TOO_SHORT'],
            reason: 'Please add photos',
          });
          assert.deepEqual(back.data.returnIssues, ['NOT_ENOUGH_PHOTOS', 'VISIT_TOO_SHORT']);
        },
      );

      await t.test('a server default password replaces the setup code', async () => {
        process.env.TECHNICIAN_DEFAULT_PASSWORD = 'Default-pass-2026';
        try {
          const created = await call('/technicians', admin, {
            name: 'Default Password',
            email: 'default@flow.test',
          });
          assert.equal(created.data.invited, false);
          assert.equal('setupToken' in created.data, false);
          const login = { email: 'default@flow.test', password: 'Default-pass-2026' };
          assert.equal((await call('/auth/login', null, login)).status, 200);
          const { user, profile } = created.data;
          await M.TechnicianProfile.deleteOne({ _id: profile._id });
          await M.User.deleteOne({ _id: user.id });
        } finally {
          process.env.TECHNICIAN_DEFAULT_PASSWORD = '';
        }
      });

      await t.test('technician invite, availability and removal', async () => {
        const created = await call('/technicians', admin, {
          name: 'Miguel Santos',
          email: 'miguel@flow.test',
          area: 'Madrid Este',
          workingDays: [1, 2, 3, 4, 5],
        });
        assert.equal(created.status, 201);
        assert.equal(created.data.invited, true);
        assert.ok(created.data.setupToken, 'returned when no email could be sent');
        assert.equal(
          (
            await call('/auth/reset-password', null, {
              resetToken: created.data.setupToken,
              newPassword: 'Miguel-pass-2026',
            })
          ).status,
          200,
        );
        assert.equal(
          (
            await call('/auth/login', null, {
              email: 'miguel@flow.test',
              password: 'Miguel-pass-2026',
            })
          ).status,
          200,
        );
        const profileId = created.data.profile._id;
        const edited = await call(
          `/technicians/${profileId}`,
          admin,
          { email: 'miguel.santos@flow.test', employeeCode: 'PT-099' },
          'PATCH',
        );
        assert.equal(edited.data.userId.email, 'miguel.santos@flow.test');
        const job = await call('/visits', admin, {
          poolId,
          category: 'INSPECTION',
          scheduledAt: nextWeekday(10, '09:00').toISOString(),
          technicianId: created.data.user.id,
        });
        const day = localDateISO(new Date(job.data.scheduledAt));
        const impact = await call(
          `/technicians/${profileId}/availability-impact?from=${day}&to=${day}`,
          admin,
        );
        assert.equal(impact.data.bookedVisits, 1);
        const off = await call(`/technicians/${profileId}/unavailability`, admin, {
          from: day,
          to: day,
          kind: 'SICK',
          action: 'LEAVE_UNASSIGNED',
        });
        assert.equal(off.data.unassigned, 1);
        assert.equal((await M.Visit.findById(job.data._id)).technicianId, undefined);
        const back = await call(
          `/technicians/${profileId}/unavailability`,
          admin,
          undefined,
          'DELETE',
        );
        assert.equal(back.data.leaves.length, 0);
        await call(`/visits/${job.data._id}/assign`, admin, { technicianId: created.data.user.id });
        const removed = await call(`/technicians/${profileId}/remove`, admin, {});
        assert.equal(removed.data.released, 1);
        assert.equal((await M.User.findById(created.data.user.id)).accountStatus, 'SUSPENDED');
        const detail = await call(`/technicians/${profileId}`, admin);
        assert.equal(detail.data.weekDays.length, 7);
      });

      await t.test('housekeeping expires quotes and flags overdue invoices once', async () => {
        const q = await M.Quote.create({
          customerId,
          poolId,
          createdBy: admin.id,
          kind: 'REPAIR',
          status: 'SENT',
          validUntil: new Date(Date.now() - 1000),
          total: 10,
        });
        const inv = await M.Invoice.create({
          number: 'INV-OVERDUE-1',
          customerId,
          kind: 'MANUAL',
          status: 'ISSUED',
          total: 10,
          dueAt: new Date(Date.now() - 86400000),
        });
        const first = await runHousekeeping();
        assert.ok(first.quotesExpired >= 1);
        assert.ok(first.overdueInvoices >= 1);
        assert.equal((await M.Quote.findById(q.id)).status, 'EXPIRED');
        const second = await runHousekeeping();
        assert.equal(second.overdueInvoices, 0);
        assert.ok((await M.Invoice.findById(inv.id)).events.some((e) => e.type === 'OVERDUE'));
      });

      await t.test('settings validate commercial policy overrides', async () => {
        assert.equal(
          (
            await call(
              '/settings/repairBillingPolicy',
              admin,
              { value: { depositPercentage: 150 } },
              'PUT',
            )
          ).status,
          422,
        );
        assert.equal(
          (
            await call(
              '/settings/repairBillingPolicy',
              admin,
              { value: { depositPercentage: 40, clientApproved: true } },
              'PUT',
            )
          ).status,
          200,
        );
        const policies = await call('/settings/policies', admin);
        assert.equal(policies.data.repairBillingPolicy.depositPercentage, 40);
        assert.equal(policies.data.repairBillingPolicy.depositThresholdEUR, 0);
      });
    } finally {
      if (server) await new Promise((resolve) => server.close(resolve));
      await mongoose.disconnect();
      await stopMongo(mongo);
    }
  },
);
