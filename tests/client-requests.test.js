import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { stopMongo } from './helpers/mongo.js';

// Client requirements document of 22 December 2026: leads, customer passwords, quote links and
// plan terms, line discounts, inventory and costs, "could not go ahead", weekly visit slot.
process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = 'e'.repeat(48);
process.env.JWT_REFRESH_SECRET = 'f'.repeat(48);
process.env.SMTP_HOST = '';
process.env.WEBSITE_URL = 'https://site.test';
const { app } = await import('../src/app.js');
const M = await import('../src/models/index.js');
const { readTable, writeXlsx } = await import('../src/utils/xlsx.js');
const { deductPlanEquipment } = await import('../src/services/inventory.service.js');
const { autoAssign } = await import('../src/services/scheduling.service.js');
const { localToUtc, localDateISO, addCalendarDays } = await import('../src/utils/time.js');

const nextWeekday = (offset, time = '10:00') => {
  let day = addCalendarDays(localDateISO(Date.now()), offset);
  while ([0, 6].includes(new Date(day + 'T12:00:00Z').getUTCDay())) day = addCalendarDays(day, 1);
  return localToUtc(day, time);
};

test('client requests of 22 December 2026', { timeout: 300000 }, async (t) => {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  let server;
  try {
    await mongoose.connect(mongo.getUri());
    await Promise.all(Object.values(M).map((model) => model.init()));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const token = (u, ver = 0) =>
      jwt.sign({ sub: String(u._id || u.id), type: 'access', ver }, process.env.JWT_ACCESS_SECRET, {
        issuer: 'pure-pool',
        audience: 'pure-pool-api',
        expiresIn: '15m',
      });
    const call = async (path, user, body, method = body === undefined ? 'GET' : 'POST') => {
      const headers = { 'Content-Type': 'application/json' };
      if (user) headers.Authorization = `Bearer ${typeof user === 'string' ? user : token(user)}`;
      const r = await fetch(base + path, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const type = r.headers.get('content-type') || '';
      return type.includes('json')
        ? { status: r.status, ...(await r.json()) }
        : { status: r.status, type, buffer: Buffer.from(await r.arrayBuffer()) };
    };
    const upload = async (path, user, name, content, type) => {
      const form = new FormData();
      form.append('file', new Blob([content], { type }), name);
      const r = await fetch(base + path, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token(user)}` },
        body: form,
      });
      return { status: r.status, ...(await r.json()) };
    };

    const passwordHash = await bcrypt.hash('Valid-password-123', 4);
    const [admin, office, customer, tech1, tech2] = await M.User.create([
      {
        name: 'Ana Admin',
        email: 'admin@cr.test',
        role: 'ADMIN',
        accountStatus: 'APPROVED',
        passwordHash,
        emailVerified: true,
      },
      {
        name: 'Olga Office',
        email: 'office@cr.test',
        role: 'BACK_OFFICE',
        accountStatus: 'APPROVED',
        passwordHash,
        emailVerified: true,
      },
      {
        name: 'Carmen Cliente',
        email: 'carmen@cr.test',
        phone: '+34 600 111 222',
        role: 'CUSTOMER',
        accountStatus: 'APPROVED',
        passwordHash,
        emailVerified: true,
      },
      {
        name: 'Tomás Tech',
        email: 'tomas@cr.test',
        role: 'TECHNICIAN',
        accountStatus: 'APPROVED',
        passwordHash,
      },
      {
        name: 'Irene Tech',
        email: 'irene@cr.test',
        role: 'TECHNICIAN',
        accountStatus: 'APPROVED',
        passwordHash,
      },
    ]);
    await M.TechnicianProfile.create(
      [tech1, tech2].map((u) => ({
        userId: u.id,
        workingDays: [1, 2, 3, 4, 5],
        shiftStart: '08:00',
        shiftEnd: '18:00',
        dailyCapacity: 8,
        baseLocation: { lat: 38.72, lng: 0.05 },
      })),
    );
    const property = await M.Property.create({
      customerId: customer.id,
      name: 'Casa',
      address: 'Calle Mar 1',
      city: 'Benissa',
      location: { lat: 38.71, lng: 0.05 },
    });
    const pool = await M.Pool.create({
      customerId: customer.id,
      propertyId: property.id,
      name: 'Piscina principal',
      status: 'ACTIVE',
    });

    await t.test('leads: add by hand, export to Excel, import from Excel', async () => {
      assert.equal((await call('/leads', customer, { name: 'X', email: 'x@y.es' })).status, 403);
      const created = await call('/leads', office, { name: 'Marta Pérez', phone: '600999888' });
      assert.equal(created.status, 201);
      assert.equal(created.data.source, 'MANUAL');
      assert.equal(created.data.email, undefined);
      assert.equal(
        (await call('/leads', office, { name: 'Again', phone: '600999888' })).status,
        409,
      );

      const sheet = writeXlsx(
        [
          ['Nombre', 'Correo', 'Teléfono', 'Estado', 'Población'],
          ['Luis Gómez', 'luis@example.com', '', 'Contactado', 'Altea'],
          ['Duplicado', '', '600999888', '', ''],
          ['Sin datos', '', '', '', ''],
          ['Mal correo', 'not-an-email', '', '', ''],
        ],
        'Hoja1',
      );
      const imported = await upload(
        '/leads/import',
        office,
        'leads.xlsx',
        sheet,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      assert.equal(imported.status, 201, JSON.stringify(imported.error));
      assert.equal(imported.data.created, 1);
      assert.equal(imported.data.skipped, 1);
      assert.deepEqual(
        imported.data.errors.map((e) => e.row),
        [4, 5],
      );
      const luis = await M.Lead.findOne({ email: 'luis@example.com' });
      assert.equal(luis.status, 'CONTACTED');
      assert.equal(luis.source, 'IMPORT');
      assert.equal(luis.poolLocation, 'Altea');

      const csv = await upload(
        '/leads/import',
        office,
        'leads.csv',
        'name;email\n"Rosa; R";rosa@example.com\n',
        'text/csv',
      );
      assert.equal(csv.data.created, 1);
      assert.equal(
        (await upload('/leads/import', office, 'leads.pdf', '%PDF', 'application/pdf')).status,
        415,
      );

      const exported = await call('/leads/export', office);
      assert.equal(exported.status, 200);
      assert.match(exported.type, /spreadsheetml/);
      const rows = readTable(exported.buffer);
      assert.deepEqual(rows[0].slice(0, 4), ['Name', 'Email', 'Phone', 'Status']);
      assert.ok(rows.some((r) => r[0] === 'Luis Gómez' && r[3] === 'Contacted'));
      assert.equal(rows.length, 4);
    });

    let stockOzone, stockPump, infinity, quoteId, shareUrl;
    await t.test('inventory: received stock re-weights the average cost', async () => {
      stockOzone = (await call('/stock-items', office, { name: 'Ozone generator' })).data;
      stockPump = (await call('/stock-items', office, { name: 'pH dosing pump' })).data;
      await call(`/stock-items/${stockOzone._id}/movements`, office, {
        type: 'IN',
        quantity: 4,
        unitCost: 100,
      });
      const second = await call(`/stock-items/${stockOzone._id}/movements`, office, {
        type: 'IN',
        quantity: 2,
        unitCost: 130,
      });
      assert.equal(second.data.item.quantity, 6);
      assert.equal(second.data.item.averageCost, 110);
      assert.equal(
        (
          await call(`/stock-items/${stockOzone._id}/movements`, office, {
            type: 'IN',
            quantity: 2,
          })
        ).status,
        422,
      );
      await call(`/stock-items/${stockPump._id}/movements`, office, {
        type: 'IN',
        quantity: 1,
        unitCost: 250,
      });
      assert.equal((await call('/stock-items', customer)).status, 403);
    });

    await t.test(
      'plan terms, cost fields hidden from customers, quote link and discount',
      async () => {
        const created = await call('/plans', office, {
          name: 'Infinity',
          annualPrice: 2725.22,
          visitsPerYear: 54,
          tagline: 'Agua perfecta',
          visitCalendar: [
            { period: 'Enero a junio', visits: 21 },
            { period: 'Julio y agosto', visits: 16 },
            { period: 'Septiembre a diciembre', visits: 17 },
          ],
          extraClauses: [
            {
              title: 'Cláusula específica · Bomba reguladora de pH',
              text: 'El plan incluye una bomba dosificadora.',
            },
          ],
          costPrice: 400,
          equipment: [
            { stockItemId: stockOzone._id, quantity: 1 },
            { stockItemId: stockPump._id, quantity: 1 },
          ],
        });
        assert.equal(created.status, 201);
        infinity = created.data;
        const officePlans = await call('/plans', office);
        assert.equal(officePlans.data.find((p) => p.name === 'Infinity').costPrice, 400);
        const customerPlans = await call('/plans', customer);
        const seen = customerPlans.data.find((p) => p.name === 'Infinity');
        assert.equal(seen.costPrice, undefined);
        assert.equal(seen.equipment, undefined);

        const q = await call('/quotes', office, {
          poolId: pool.id,
          kind: 'INSTALLATION',
          title: 'Infinity',
        });
        assert.equal(q.status, 201);
        quoteId = q.data._id;
        const priced = await call(
          `/quotes/${quoteId}/price`,
          office,
          {
            planId: infinity._id,
            items: [
              {
                description: 'Infinity · pago único',
                quantity: 1,
                unitPrice: 2725.22,
                discountPercent: 25,
              },
              {
                description: 'Instalación y puesta en marcha',
                quantity: 1,
                unitPrice: 413.22,
                discountPercent: 25,
              },
            ],
          },
          'PATCH',
        );
        assert.equal(priced.status, 200);
        // The client's own example PRE-2026-0002: 681,31 € discount, base 2043,91 €, total 2848,13 €.
        assert.equal(priced.data.items[0].discount, 681.31);
        assert.equal(priced.data.items[0].total, 2043.91);
        assert.equal(priced.data.subtotal, 2353.83);
        assert.equal(priced.data.total, 2848.13);

        assert.equal((await call(`/quotes/${quoteId}/share`, office, {})).status, 409);
        assert.equal((await call(`/quotes/${quoteId}/send`, office, {})).status, 200);
        assert.equal((await call(`/quotes/${quoteId}/share`, customer, {})).status, 403);
        const shared = await call(`/quotes/${quoteId}/share`, office, {});
        assert.equal(shared.status, 200);
        shareUrl = shared.data.url;
        assert.match(shareUrl, /^https:\/\/site\.test\/quote\/[A-Za-z0-9_-]{32}$/);
        assert.equal(shared.data.customerPhone, '+34 600 111 222');
        assert.equal((await call(`/quotes/${quoteId}/share`, office, {})).data.url, shareUrl);
        // The token never leaks through the normal quote endpoints.
        assert.equal((await call(`/quotes/${quoteId}`, customer)).data.shareToken, undefined);

        const linkToken = shareUrl.split('/').pop();
        const view = await call(`/quote-links/${linkToken}`);
        assert.equal(view.status, 200);
        assert.equal(view.data.total, 2848.13);
        assert.equal(view.data.customerName, 'Carmen Cliente');
        assert.equal(view.data.officeNote, undefined);
        const titles = view.data.terms.clauses.map((c) => c.title);
        assert.equal(titles[4], 'Cláusula específica · Bomba reguladora de pH');
        assert.equal(titles.length, 10);
        assert.match(view.data.terms.clauses[8].paragraphs[0], /app y la plataforma web/);
        const pdf = await call(`/quote-links/${linkToken}/pdf`);
        assert.equal(pdf.status, 200);
        assert.equal(pdf.buffer.subarray(0, 5).toString(), '%PDF-');
        const text = pdf.buffer.toString('latin1');
        for (const s of [
          'Enero a junio | 21',
          'Total anual | 54 visitas',
          'Visita ordinaria: 20,37',
          'Bomba reguladora de pH',
          '681,31',
        ])
          assert.ok(text.includes(s.replace(/[()\\]/g, (c) => '\\' + c)), s);
        assert.equal((await call('/quote-links/abcdefabcdefabcdefabcdefabcdefab')).status, 404);
        assert.equal((await call('/quote-links/short')).status, 404);
      },
    );

    await t.test(
      'a paid plan takes its equipment out of stock once; costs show the margin',
      async () => {
        const contract = await M.Contract.create({
          customerId: customer.id,
          poolId: pool.id,
          planId: infinity._id,
          number: 'CT-T1',
        });
        await deductPlanEquipment(contract);
        await deductPlanEquipment(contract);
        assert.equal((await M.StockItem.findById(stockOzone._id)).quantity, 5);
        assert.equal((await M.StockItem.findById(stockPump._id)).quantity, 0);
        assert.equal(await M.StockMovement.countDocuments({ contractId: contract.id }), 2);
        assert.ok(await M.Notification.exists({ title: 'Out of stock' }));

        const summary = await call('/costs/summary', office);
        assert.equal(summary.status, 200);
        const row = summary.data.products.find((p) => p.name === 'Infinity');
        // 400 own cost + 110 ozone generator + 250 pH pump
        assert.equal(row.cost, 760);
        assert.equal(row.profit, 1965.22);
        // keep 30 %: the price may drop to 760 / 0.7 = 1085.71 → at most 60.1 % off
        assert.equal(row.maxDiscountPercent, 60.1);
        assert.equal((await call('/costs/summary', customer)).status, 403);
      },
    );

    await t.test('could not go ahead: reason recorded, visit moved or released', async () => {
      const when = nextWeekday(3);
      const visit = await M.Visit.create({
        poolId: pool.id,
        customerId: customer.id,
        type: 'MAINTENANCE',
        title: 'Mantenimiento',
        scheduledAt: when,
        plannedDurationMinutes: 60,
        status: 'ASSIGNED',
        technicianId: tech1.id,
      });
      assert.equal(
        (await call(`/visits/${visit.id}/replan`, office, { reasonCode: 'OTHER' })).status,
        422,
      );
      const released = await call(`/visits/${visit.id}/replan`, office, {
        reasonCode: 'TECHNICIAN_SICK',
        reason: 'Gripe',
      });
      assert.equal(released.status, 200);
      assert.equal(released.data.technicianId, undefined);
      assert.equal(released.data.status, 'SCHEDULED');
      assert.equal(released.data.replans[0].reason, 'Gripe');
      assert.equal(String(released.data.replans[0].fromTechnicianId), tech1.id);
      // Automatic assignment never gives it back to the ill technician.
      await M.TechnicianProfile.updateOne({ userId: tech2.id }, { unavailable: true });
      const [result] = await autoAssign([await M.Visit.findById(visit.id)]);
      assert.notEqual(result.status, 'assigned');
      assert.equal((await M.Visit.findById(visit.id)).technicianId, undefined);
      await M.TechnicianProfile.updateOne({ userId: tech2.id }, { unavailable: false });

      const later = nextWeekday(4, '11:00');
      const moved = await call(`/visits/${visit.id}/replan`, office, {
        reasonCode: 'WEATHER',
        technicianId: tech2.id,
        scheduledAt: later.toISOString(),
      });
      assert.equal(moved.status, 200);
      assert.equal(String(moved.data.technicianId), tech2.id);
      assert.equal(new Date(moved.data.scheduledAt).getTime(), later.getTime());
      assert.equal(moved.data.replans.length, 2);
      assert.ok(await M.Notification.exists({ userId: tech2.id, kind: 'JOB_ASSIGNED' }));
    });

    await t.test('weekly visit slot and no service requests before the plan is paid', async () => {
      const me = token(customer);
      assert.equal(
        (await call(`/pools/${pool.id}/visit-slot`, me, { weekDay: 3, startTime: '21:00' }, 'PUT'))
          .status,
        422,
      );
      assert.equal(
        (await call(`/pools/${pool.id}/visit-slot`, me, { weekDay: 0, startTime: '10:00' }, 'PUT'))
          .status,
        422,
      );
      const slot = await call(
        `/pools/${pool.id}/visit-slot`,
        me,
        { weekDay: 3, startTime: '10:30' },
        'PUT',
      );
      assert.equal(slot.status, 200);
      assert.equal(slot.data.moved, null);
      const saved = await M.Pool.findById(pool.id);
      assert.equal(saved.preferredVisitWeekDay, 3);
      assert.equal(saved.preferredVisitTime, '10:30');

      // With maintenance running, the visits from tomorrow move to the new day and time.
      const contract = await M.Contract.create({
        customerId: customer.id,
        poolId: pool.id,
        number: 'CT-S1',
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 200 * 86400000),
        status: 'ACTIVE',
      });
      await M.Pool.updateOne(
        { _id: pool.id },
        {
          maintenanceActive: true,
          maintenanceEndAt: new Date(Date.now() + 200 * 86400000),
          primaryTechnicianId: tech2.id,
        },
      );
      const schedule = await M.Schedule.create({
        poolId: pool.id,
        contractId: contract.id,
        technicianId: tech2.id,
        frequency: 'WEEKLY',
        weekDay: 1,
        startTime: '09:00',
        startDate: new Date(),
        endDate: new Date(Date.now() + 200 * 86400000),
        serviceMinutes: 60,
      });
      const { generateVisits } = await import('../src/services/scheduling.service.js');
      await generateVisits(schedule, 35);
      const before = await M.Visit.countDocuments({
        scheduleId: schedule.id,
        status: { $ne: 'CANCELLED' },
      });
      assert.ok(before >= 4);
      const moved = await call(
        `/pools/${pool.id}/visit-slot`,
        me,
        { weekDay: 4, startTime: '16:00' },
        'PUT',
      );
      assert.equal(moved.status, 200);
      assert.ok(moved.data.moved.cancelled >= 4);
      // The whole rest of the term (about 200 days), not only the next five weeks.
      assert.ok(moved.data.moved.created >= 25, String(moved.data.moved.created));
      const fresh = await M.Schedule.findOne({ poolId: pool.id, active: true });
      assert.equal(fresh.weekDay, 4);
      assert.equal(String(fresh.technicianId), tech2.id);
      const upcoming = await M.Visit.find({ scheduleId: fresh.id, status: { $ne: 'CANCELLED' } });
      assert.ok(upcoming.length >= 4);
      for (const v of upcoming) {
        const local = new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Europe/Madrid',
          weekday: 'short',
          hour: '2-digit',
          minute: '2-digit',
        }).format(v.scheduledAt);
        assert.equal(local, 'Thu 16:00');
      }
      assert.ok(
        await M.Notification.exists({ userId: tech2.id, title: 'Weekly visit day changed' }),
      );

      const blocked = await call('/service-requests', me, {
        poolId: pool.id,
        kind: 'OTHER',
        description: 'Agua verde',
      });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.error.code, 'PLAN_NOT_ACTIVE');
      await M.Pool.updateOne({ _id: pool.id }, { paymentConfirmedAt: new Date() });
      assert.equal(
        (
          await call('/service-requests', me, {
            poolId: pool.id,
            kind: 'OTHER',
            description: 'Agua verde',
          })
        ).status,
        201,
      );
    });
    await t.test(
      'review fixes: frozen quote terms, stock lines, plan sales, conflicts',
      async () => {
        // A sent quote keeps the plan terms it was sent with, whatever the plan says later.
        const linkToken = shareUrl.split('/').pop();
        const edited = await call(
          `/plans/${infinity._id}`,
          office,
          {
            extraClauses: [{ title: 'Otra clausula nueva', text: 'Texto nuevo.' }],
            visitCalendar: [{ period: 'Todo el periodo', visits: 10 }],
          },
          'PATCH',
        );
        assert.equal(edited.status, 200);
        const pinned = 'Cláusula específica · Bomba reguladora de pH';
        assert.equal((await call(`/quote-links/${linkToken}`)).data.terms.clauses[4].title, pinned);
        assert.equal(
          (await call(`/quotes/${quoteId}`, customer)).data.terms.clauses[4].title,
          pinned,
        );
        const pdfText = (await call(`/quote-links/${linkToken}/pdf`)).buffer.toString('latin1');
        assert.ok(pdfText.includes('Enero a junio | 21'));
        assert.ok(!pdfText.includes('Todo el periodo'));
        assert.ok(!pdfText.includes('Otra clausula nueva'));

        // One line per stock item in a plan.
        const dup = await call(
          `/plans/${infinity._id}`,
          office,
          {
            equipment: [
              { stockItemId: stockOzone._id, quantity: 1 },
              { stockItemId: stockOzone._id, quantity: 1 },
            ],
          },
          'PATCH',
        );
        assert.equal(dup.status, 422);

        // An extra charge on the plan's contract is not a second plan sale; a plain "to" date
        // includes that whole day.
        const ct = await M.Contract.findOne({ number: 'CT-T1' });
        const paidAt = new Date();
        await M.Invoice.create([
          {
            number: 'F-T1',
            customerId: customer.id,
            contractId: ct.id,
            kind: 'INSTALLATION',
            status: 'PAID',
            paidAt,
            subtotal: 2353.83,
          },
          {
            number: 'F-T2',
            customerId: customer.id,
            contractId: ct.id,
            kind: 'EXTRA',
            status: 'PAID',
            paidAt,
            subtotal: 20.37,
          },
        ]);
        const today = localDateISO(new Date());
        const sum = await call(`/costs/summary?from=${today}&to=${today}`, office);
        assert.equal(sum.status, 200);
        const sale = sum.data.sales.find((r) => r.kind === 'PLAN');
        assert.equal(sale.units, 1);
        assert.equal(sale.revenue, 2353.83);
        // 400 own cost + the equipment taken out for CT-T1 (110 + 250)
        assert.equal(sale.cost, 760);
        assert.equal(
          (await call(`/costs/summary?from=${today}&to=2000-01-01`, office)).status,
          422,
        );

        // Same technician at a time outside their shift: a warning the office may override.
        const v = await M.Visit.create({
          poolId: pool.id,
          customerId: customer.id,
          type: 'MAINTENANCE',
          title: 'Mantenimiento',
          scheduledAt: nextWeekday(5),
          plannedDurationMinutes: 60,
          status: 'ASSIGNED',
          technicianId: tech1.id,
        });
        const late = nextWeekday(5, '20:00').toISOString();
        const conflict = await call(`/visits/${v.id}/replan`, office, {
          reasonCode: 'WEATHER',
          scheduledAt: late,
        });
        assert.equal(conflict.status, 409);
        assert.equal(conflict.error.code, 'VISIT_CONFLICT');
        assert.equal((await M.Visit.findById(v.id)).replans.length, 0);
        const forced = await call(`/visits/${v.id}/replan`, office, {
          reasonCode: 'WEATHER',
          scheduledAt: late,
          force: true,
        });
        assert.equal(forced.status, 200);
        assert.equal(new Date(forced.data.scheduledAt).toISOString(), late);
      },
    );

    await t.test('the office bills an extra service from a request or a visit', async () => {
      const visit = await M.Visit.create({
        poolId: pool.id,
        customerId: customer.id,
        type: 'EXTRA',
        title: 'Avería del equipo',
        scheduledAt: new Date(Date.now() - 86400000),
        plannedDurationMinutes: 60,
        status: 'COMPLETED',
        technicianId: tech1.id,
      });
      const request = await M.ServiceRequest.create({
        number: 'SR-T1',
        customerId: customer.id,
        poolId: pool.id,
        createdBy: customer.id,
        kind: 'EQUIPMENT',
        description: 'Tengo una avería en mi equipo',
        status: 'DONE',
        visitId: visit.id,
      });
      const part = await M.CatalogItem.create({ kind: 'PART', name: 'Junta', unitPrice: 12.5 });
      const body = {
        requestId: request.id,
        description: 'Cambio de junta',
        quantity: 2,
        unitPrice: 12.5,
        catalogItemId: part.id,
        notes: 'Solo oficina',
      };
      assert.equal((await call('/pending-charges', customer, body)).status, 403);
      assert.equal(
        (await call('/pending-charges', office, { description: 'x', unitPrice: 1 })).status,
        422,
      );
      const otherPool = await M.Pool.create({
        customerId: customer.id,
        propertyId: pool.propertyId,
        name: 'Otra',
      });
      assert.equal(
        (await call('/pending-charges', office, { ...body, poolId: otherPool.id })).status,
        422,
      );
      assert.equal(
        (await call('/pending-charges', office, { ...body, catalogItemId: otherPool.id })).status,
        422,
      );
      assert.equal((await call('/pending-charges', office, { ...body, unitPrice: 0 })).status, 422);

      const cancelled = await M.ServiceRequest.create({
        number: 'SR-T2',
        customerId: customer.id,
        poolId: pool.id,
        createdBy: customer.id,
        description: 'Ya no hace falta',
        status: 'CANCELLED',
      });
      assert.equal(
        (
          await call('/pending-charges', office, {
            requestId: cancelled.id,
            description: 'x',
            unitPrice: 10,
          })
        ).status,
        409,
      );

      const made = await call('/pending-charges', office, body);
      assert.equal(made.status, 201);
      assert.equal(made.data.kind, 'SERVICE');
      assert.equal(made.data.status, 'PENDING_REVIEW');
      assert.equal(made.data.amount, 25);
      assert.equal(String(made.data.poolId), pool.id);
      assert.equal(String(made.data.visitId), visit.id); // taken from the request
      const listed = await call(`/pending-charges?requestId=${request.id}`, office);
      assert.equal(listed.data.length, 1);
      assert.equal(listed.data[0].requestId.number, 'SR-T1');

      // Approving keeps quantity × unit price and the price-list link on the invoice line.
      const approved = await call(`/pending-charges/${made.data._id}/review`, office, {
        approve: true,
      });
      assert.equal(approved.status, 200);
      assert.equal(approved.data.status, 'INVOICED');
      const inv = await M.Invoice.findById(approved.data.invoice._id);
      assert.equal(inv.kind, 'EXTRA');
      assert.equal(String(inv.customerId), customer.id);
      assert.equal(inv.lineItems[0].description, 'Cambio de junta');
      assert.equal(inv.lineItems[0].quantity, 2);
      assert.equal(inv.lineItems[0].unitPrice, 12.5);
      assert.equal(String(inv.lineItems[0].catalogItemId), part.id);
      assert.equal(inv.subtotal, 25);
      assert.equal(inv.total, 30.25);
      assert.ok(!JSON.stringify(inv).includes('Solo oficina'));

      // A changed amount at review becomes one line of that amount.
      const second = await call('/pending-charges', office, {
        visitId: visit.id,
        description: 'Mano de obra',
        unitPrice: 40,
      });
      assert.equal(second.status, 201);
      assert.equal(String(second.data.poolId), pool.id);
      const changed = await call(`/pending-charges/${second.data._id}/review`, office, {
        approve: true,
        amount: 55.5,
      });
      const inv2 = await M.Invoice.findById(changed.data.invoice._id);
      assert.equal(inv2.lineItems[0].quantity, 1);
      assert.equal(inv2.lineItems[0].unitPrice, 55.5);

      // Invoiced at once.
      const now = await call('/pending-charges', office, {
        poolId: pool.id,
        description: 'Limpieza extra',
        unitPrice: 30,
        invoiceNow: true,
      });
      assert.equal(now.status, 201);
      assert.equal(now.data.status, 'INVOICED');
      assert.equal(now.data.invoice.total, 36.3);
      assert.ok(
        await M.Notification.exists({ userId: customer.id, resourceId: now.data.invoice._id }),
      );
    });

    await t.test('an admin sets a new customer password and the old sessions end', async () => {
      assert.equal(
        (await call(`/customers/${customer.id}/password`, office, { password: 'New-password-456' }))
          .status,
        403,
      );
      assert.equal(
        (await call(`/customers/${customer.id}/password`, admin, { password: 'short' })).status,
        422,
      );
      assert.equal(
        (await call(`/customers/${admin.id}/password`, admin, { password: 'New-password-456' }))
          .status,
        404,
      );
      const oldSession = token(customer);
      assert.equal((await call('/auth/me', oldSession)).status, 200);
      const set = await call(`/customers/${customer.id}/password`, admin, {
        password: 'New-password-456',
      });
      assert.equal(set.status, 200);
      assert.equal((await call('/auth/me', oldSession)).status, 401);
      const login = await call('/auth/login', null, {
        email: 'carmen@cr.test',
        password: 'New-password-456',
      });
      assert.equal(login.status, 200);
      const audit = await M.AuditLog.findOne({ action: 'CUSTOMER_PASSWORD_SET' });
      assert.equal(String(audit.entityId), customer.id);
    });
  } finally {
    server?.close();
    await mongoose.disconnect();
    await stopMongo(mongo);
  }
});
