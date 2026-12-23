import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { stopMongo } from './helpers/mongo.js';

// Client answers of 23 December 2026: every visit booked at payment from the plan calendar,
// installers apart from technicians, warranty claims (3 years) and plans paid in instalments.
process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = 'g'.repeat(48);
process.env.JWT_REFRESH_SECRET = 'h'.repeat(48);
process.env.SMTP_HOST = '';
const { app } = await import('../src/app.js');
const M = await import('../src/models/index.js');
const { calendarDays, scheduleCalendar } = await import('../src/utils/visit-calendar.js');
const { autoAssign, generateVisits } = await import('../src/services/scheduling.service.js');
const { issueDueInstalments } = await import('../src/services/housekeeping.service.js');
const { localToUtc, localDateISO, addCalendarDays } = await import('../src/utils/time.js');

const CALENDAR = [
  { period: 'Enero a junio', visits: 21 },
  { period: 'Julio y agosto', visits: 16 },
  { period: 'Septiembre a diciembre', visits: 17 },
];
const madridWeekday = (d) => new Date(`${localDateISO(d)}T12:00:00Z`).getUTCDay();
const madridTime = (d) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Madrid',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(d);
const periodOf = (d) => {
  const m = Number(localDateISO(d).slice(5, 7));
  return m <= 6 ? 'H1' : m <= 8 ? 'SUMMER' : 'AUTUMN';
};
const weekdayOn = (offset) => {
  let day = addCalendarDays(localDateISO(Date.now()), offset);
  while ([0, 6].includes(new Date(day + 'T12:00:00Z').getUTCDay())) day = addCalendarDays(day, 1);
  return day;
};

test('visit calendar: periods spread evenly, more visits in summer', () => {
  const calendar = scheduleCalendar(CALENDAR);
  assert.deepEqual(
    calendar.map((p) => [p.fromMonth, p.toMonth, p.visits]),
    [
      [1, 6, 21],
      [7, 8, 16],
      [9, 12, 17],
    ],
  );
  // A period without months (and none in its label), or a month in two periods, is refused.
  assert.equal(
    scheduleCalendar([
      { period: 'Summer', visits: 4 },
      { period: 'Winter', visits: 4 },
    ]),
    null,
  );
  assert.deepEqual(scheduleCalendar([{ period: 'Todo el año', visits: 12 }]), [
    { fromMonth: 1, toMonth: 12, visits: 12 },
  ]);
  assert.equal(
    scheduleCalendar([
      { period: 'a', visits: 2, fromMonth: 11, toMonth: 2 },
      { period: 'b', visits: 2, fromMonth: 2, toMonth: 4 },
    ]),
    null,
  );
  for (const [fromISO, toISO, weekDay] of [
    ['2027-01-15', '2028-01-15', 2],
    ['2027-03-31', '2028-03-31', 5],
    ['2027-07-20', '2028-07-20', 3],
  ]) {
    const days = calendarDays({ calendar, fromISO, toISO, weekDay });
    assert.equal(days.length, 54, fromISO);
    const count = (from, to) =>
      days.filter((d) => +d.slice(5, 7) >= from && +d.slice(5, 7) <= to).length;
    assert.deepEqual([count(1, 6), count(7, 8), count(9, 12)], [21, 16, 17]);
    assert.ok(days.every((d) => d >= fromISO && d < toISO));
    assert.equal(new Set(days).size, 54);
    // Outside summer one visit a week on the customer's day; in summer a second weekday.
    const wd = (d) => new Date(d + 'T12:00:00Z').getUTCDay();
    assert.ok(
      days.filter((d) => +d.slice(5, 7) > 8 || +d.slice(5, 7) < 7).every((d) => wd(d) === weekDay),
    );
    assert.ok(days.every((d) => wd(d) >= 1 && wd(d) <= 5));
    // Same inputs, same days: generation can run again safely.
    assert.deepEqual(calendarDays({ calendar, fromISO, toISO, weekDay }), days);
  }
  // Smart Check: 3 / 2 / 3 visits.
  const smart = scheduleCalendar([
    { period: 'Enero a junio', visits: 3 },
    { period: 'Julio y agosto', visits: 2 },
    { period: 'Septiembre a diciembre', visits: 3 },
  ]);
  assert.equal(
    calendarDays({ calendar: smart, fromISO: '2027-02-01', toISO: '2028-02-01', weekDay: 1 })
      .length,
    8,
  );
});

test('client answers of 23 December 2026', { timeout: 300000 }, async (t) => {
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
    const call = async (path, user, body, method = body === undefined ? 'GET' : 'POST') => {
      const headers = { 'Content-Type': 'application/json' };
      if (user) headers.Authorization = `Bearer ${token(user)}`;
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

    const passwordHash = await bcrypt.hash('Valid-password-123', 4);
    const user = (name, email, role) => ({
      name,
      email,
      role,
      accountStatus: 'APPROVED',
      passwordHash,
      emailVerified: true,
    });
    const [admin, office, customer, other, tech, installer, stranger] = await M.User.create([
      user('Ana Admin', 'admin@w.test', 'ADMIN'),
      user('Olga Office', 'office@w.test', 'BACK_OFFICE'),
      user('Carmen Cliente', 'carmen@w.test', 'CUSTOMER'),
      user('Otro Cliente', 'otro@w.test', 'CUSTOMER'),
      user('Pablo Piscinero', 'pablo@w.test', 'TECHNICIAN'),
      user('Iván Instalador', 'ivan@w.test', 'TECHNICIAN'),
      user('Sara Sin Visitas', 'sara@w.test', 'TECHNICIAN'),
    ]);
    const shift = {
      workingDays: [1, 2, 3, 4, 5],
      shiftStart: '08:00',
      shiftEnd: '18:00',
      dailyCapacity: 8,
    };
    await M.TechnicianProfile.create([
      { userId: tech.id, ...shift, baseLocation: { lat: 38.7, lng: 0.05 } },
      { userId: stranger.id, ...shift, baseLocation: { lat: 40, lng: -3 } },
    ]);
    // The installer is made through the office API, as the admin page does.
    const madeInstaller = await call(
      `/technicians/${(await M.TechnicianProfile.create({ userId: installer.id, ...shift })).id}`,
      admin,
      { kind: 'INSTALLER' },
      'PATCH',
    );
    assert.equal(madeInstaller.status, 200, JSON.stringify(madeInstaller));
    assert.equal((await M.TechnicianProfile.findOne({ userId: installer.id })).kind, 'INSTALLER');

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
      preferredVisitWeekDay: 2,
      preferredVisitTime: '10:00',
    });
    const ozone = await M.StockItem.create({
      name: 'Generador de ozono',
      quantity: 5,
      averageCost: 300,
    });
    const balance = await M.Plan.create({
      name: 'PurePool Balance',
      code: 'BALANCE',
      annualPrice: 3793.39,
      instalmentPrice: 4206.61,
      visitFrequency: 'WEEKLY',
      visitsPerYear: 54,
      visitCalendar: CALENDAR,
      equipment: [{ stockItemId: ozone.id, quantity: 1 }],
    });

    let contractId, installation, firstInvoiceId;

    await t.test('plan calendar: months required, saved with the plan', async () => {
      const bad = await call(
        `/plans/${balance.id}`,
        office,
        {
          visitCalendar: [
            { period: 'Verano', visits: 10 },
            { period: 'Invierno', visits: 4 },
          ],
        },
        'PATCH',
      );
      assert.equal(bad.status, 422);
      const overlap = await call(
        `/plans/${balance.id}`,
        office,
        {
          visitCalendar: [
            { period: 'A', visits: 10, fromMonth: 1, toMonth: 7 },
            { period: 'B', visits: 10, fromMonth: 7, toMonth: 12 },
          ],
        },
        'PATCH',
      );
      assert.equal(overlap.status, 422);
      const ok = await call(
        `/plans/${balance.id}`,
        office,
        {
          visitCalendar: CALENDAR.map((r, i) => ({
            ...r,
            ...[
              { fromMonth: 1, toMonth: 6 },
              { fromMonth: 7, toMonth: 8 },
              { fromMonth: 9, toMonth: 12 },
            ][i],
          })),
          instalmentPrice: 4206.61,
        },
        'PATCH',
      );
      assert.equal(ok.status, 200);
      assert.equal(ok.data.visitCalendar[1].fromMonth, 7);
      assert.equal(ok.data.instalmentPrice, 4206.61);
    });

    await t.test('quote in instalments: 50 % now, then 5 monthly payments', async () => {
      const extra = await call('/quotes', office, {
        poolId: pool.id,
        kind: 'EXTRA',
        title: 'Extra',
      });
      const refused = await call(
        `/quotes/${extra.data._id}/price`,
        office,
        {
          paymentPlan: 'INSTALMENTS',
          items: [{ description: 'Extra', quantity: 1, unitPrice: 100 }],
        },
        'PATCH',
      );
      assert.equal(refused.status, 422);

      const q = await call('/quotes', office, {
        poolId: pool.id,
        kind: 'INSTALLATION',
        title: 'Balance',
      });
      assert.equal(q.status, 201);
      const priced = await call(
        `/quotes/${q.data._id}/price`,
        office,
        {
          planId: balance.id,
          paymentPlan: 'INSTALMENTS',
          proposedStartAt: weekdayOn(8),
          preferredStartTime: '09:00',
          items: [
            { description: 'PurePool Balance · pago fraccionado', quantity: 1, unitPrice: 4206.61 },
          ],
        },
        'PATCH',
      );
      assert.equal(priced.status, 200, JSON.stringify(priced));
      assert.equal(priced.data.total, 5090);
      assert.deepEqual(
        priced.data.instalments.map((i) => [i.number, i.percent, i.amount]),
        [
          [1, 50, 2545],
          [2, 10, 509],
          [3, 10, 509],
          [4, 10, 509],
          [5, 10, 509],
          [6, 10, 509],
        ],
      );
      const net = priced.data.instalments.reduce((n, i) => n + i.net, 0);
      assert.equal(Math.round(net * 100) / 100, priced.data.subtotal);
      assert.equal((await call(`/quotes/${q.data._id}/send`, office, {})).status, 200);
      const seen = await call(`/quotes/${q.data._id}`, customer);
      assert.equal(seen.data.paymentPlan, 'INSTALMENTS');
      assert.equal(seen.data.instalments.length, 6);
      const pdf = await call(`/quotes/${q.data._id}/pdf`, customer);
      assert.equal(pdf.status, 200);

      const accepted = await call(`/quotes/${q.data._id}/respond`, customer, {
        accept: true,
        termsAccepted: true,
      });
      contractId = accepted.data.contractId;
      const contract = await M.Contract.findById(contractId);
      assert.equal(contract.paymentPlan, 'INSTALMENTS');
      assert.equal(contract.instalments.length, 6);
      const signed = await call(`/contracts/${contractId}/sign`, customer, {
        agree: true,
        signerName: 'Carmen Cliente',
      });
      assert.equal(signed.status, 200);
      const invoice = signed.data.invoice;
      firstInvoiceId = invoice._id;
      assert.equal(invoice.total, 2545);
      assert.equal(invoice.kind, 'INSTALLATION');
      assert.equal(invoice.instalmentNumber, 1);
      assert.equal(invoice.instalmentCount, 6);
      assert.match(invoice.lineItems[0].description, /payment 1 of 6 \(50 %\)/);
      // Signing again does not issue a second first payment.
      const again = await call(`/contracts/${contractId}/sign`, customer, {
        agree: true,
        signerName: 'Carmen Cliente',
      });
      assert.equal(again.data.invoice._id, firstInvoiceId);
    });

    await t.test('paying the first instalment books the installation and every visit', async () => {
      assert.equal(
        (await call(`/invoices/${firstInvoiceId}/manual-payment`, admin, {})).status,
        200,
      );
      const contract = await M.Contract.findById(contractId);
      assert.equal(contract.status, 'ACTIVE');
      const paidAt = (await M.Invoice.findById(firstInvoiceId)).paidAt;
      for (const i of contract.instalments.slice(1)) {
        const expected = new Date(paidAt);
        expected.setUTCDate(1);
        expected.setUTCMonth(expected.getUTCMonth() + i.number - 1);
        assert.equal(i.dueAt.getUTCMonth(), expected.getUTCMonth(), `due month of ${i.number}`);
        assert.equal(i.invoiceId, undefined);
      }
      installation = await M.Visit.findOne({ contractId, type: 'INSTALLATION' });
      assert.ok(installation, 'installation job');
      assert.equal(madridTime(installation.scheduledAt), '09:00');
      // The installer takes the installation; the technician never does.
      const [assigned] = await autoAssign([installation]);
      assert.equal(assigned.status, 'assigned');
      assert.equal(String(assigned.technicianId), String(installer.id));

      const schedule = await M.Schedule.findOne({ contractId, active: true });
      assert.equal(schedule.calendar.length, 3);
      assert.equal(
        localDateISO(schedule.calendarFrom),
        addCalendarDays(localDateISO(installation.scheduledAt), 1),
      );
      const visits = await M.Visit.find({ scheduleId: schedule.id }).sort('scheduledAt');
      assert.equal(visits.length, 54);
      const byPeriod = { H1: 0, SUMMER: 0, AUTUMN: 0 };
      for (const v of visits) byPeriod[periodOf(v.scheduledAt)]++;
      assert.deepEqual(byPeriod, { H1: 21, SUMMER: 16, AUTUMN: 17 });
      assert.ok(visits[0].scheduledAt > installation.scheduledAt);
      assert.ok(visits.every((v) => madridTime(v.scheduledAt) === '10:00'));
      assert.ok(visits.every((v) => [2, 5].includes(madridWeekday(v.scheduledAt))));
      assert.ok(
        visits
          .filter((v) => periodOf(v.scheduledAt) === 'H1')
          .every((v) => madridWeekday(v.scheduledAt) === 2),
      );
      // Same technician every week, never the installer.
      assert.ok(visits.every((v) => String(v.technicianId) === String(tech.id)));
      assert.equal(String((await M.Pool.findById(pool.id)).primaryTechnicianId), String(tech.id));
      // Running the generator again creates nothing.
      assert.equal((await generateVisits(schedule, 366)).created, 0);

      const machines = await M.Equipment.find({ poolId: pool.id });
      assert.equal(machines.length, 1);
      assert.equal(machines[0].type, 'Generador de ozono');
      assert.equal(machines[0].installedAt, undefined);
      assert.ok(await M.Notification.exists({ userId: customer.id, kind: 'INSTALLATION_PAYMENT' }));
    });

    await t.test('later instalments are invoiced once, shortly before they are due', async () => {
      const contract = await M.Contract.findById(contractId);
      const second = contract.instalments[1];
      // Nothing is due yet.
      assert.equal(await issueDueInstalments(new Date()), 0);
      const soon = new Date(second.dueAt.getTime() - 3 * 86400000);
      assert.equal(await issueDueInstalments(soon), 1);
      assert.equal(await issueDueInstalments(soon), 0);
      const fresh = await M.Contract.findById(contractId);
      const inv = await M.Invoice.findById(fresh.instalments[1].invoiceId);
      assert.equal(inv.kind, 'INSTALMENT');
      assert.equal(inv.total, 509);
      assert.equal(inv.instalmentNumber, 2);
      assert.equal(inv.dueAt.getTime(), second.dueAt.getTime());
      assert.ok(await M.Notification.exists({ userId: customer.id, resourceId: inv._id }));
      // Each one a week before its own date: by the week before the last, all are invoiced.
      const last = fresh.instalments[5];
      assert.equal(await issueDueInstalments(new Date(last.dueAt.getTime() - 8 * 86400000)), 3);
      assert.equal(await issueDueInstalments(new Date(last.dueAt.getTime() - 86400000)), 1);
      const all = await M.Invoice.find({ contractId }).sort('instalmentNumber');
      assert.equal(all.length, 6);
      assert.equal(Math.round(all.reduce((n, i) => n + i.total, 0) * 100) / 100, 5090);
      const details = await call(`/contracts/${contractId}`, customer);
      assert.equal(details.data.instalments[1].invoiceId.number, inv.number);
      // Paying a later instalment is plan revenue in the costs, not a second sale.
      assert.equal((await call(`/invoices/${inv.id}/manual-payment`, admin, {})).status, 200);
      const costs = await call('/costs/summary', office);
      const row = costs.data.sales.find((s) => s.name === 'PurePool Balance');
      assert.equal(row.units, 1);
      const paid = await M.Invoice.find({ contractId, status: 'PAID' });
      assert.equal(paid.length, 2);
      assert.equal(row.revenue, Math.round(paid.reduce((n, i) => n + i.subtotal, 0) * 100) / 100);
    });

    await t.test('the installation moves: the visits start again the day after it', async () => {
      const later = localToUtc(weekdayOn(15), '09:00');
      const moved = await call(
        `/visits/${installation.id}/reschedule`,
        office,
        { scheduledAt: later.toISOString(), force: true },
        'PATCH',
      );
      assert.equal(moved.status, 200, JSON.stringify(moved));
      const schedule = await M.Schedule.findOne({ contractId, active: true });
      assert.equal(localDateISO(schedule.calendarFrom), addCalendarDays(localDateISO(later), 1));
      const open = await M.Visit.find({
        contractId,
        type: 'MAINTENANCE',
        status: { $in: ['SCHEDULED', 'ASSIGNED'] },
      });
      assert.equal(open.length, 54);
      assert.ok(open.every((v) => v.scheduledAt > later));
      assert.ok(
        await M.Notification.exists({ userId: customer.id, title: 'Maintenance visits updated' }),
      );
      installation = await M.Visit.findById(installation.id);
    });

    await t.test('a moved visit keeps its old slot; a new weekday moves the rest', async () => {
      const schedule = await M.Schedule.findOne({ contractId, active: true });
      const visit = await M.Visit.findOne({ scheduleId: schedule.id }).sort('scheduledAt');
      const r = await call(
        `/visits/${visit.id}/reschedule`,
        office,
        {
          scheduledAt: new Date(visit.scheduledAt.getTime() + 2 * 3600000).toISOString(),
          force: true,
        },
        'PATCH',
      );
      assert.equal(r.status, 200);
      assert.equal((await generateVisits(schedule, 366)).created, 0);
      assert.equal(await M.Visit.countDocuments({ scheduleId: schedule.id }), 54);

      const slot = await call(
        `/pools/${pool.id}/visit-slot`,
        customer,
        { weekDay: 4, startTime: '11:30' },
        'PUT',
      );
      assert.equal(slot.status, 200, JSON.stringify(slot));
      const next = await M.Schedule.findOne({ contractId, active: true });
      assert.notEqual(String(next.id), String(schedule.id));
      assert.equal(next.calendar.length, 3);
      const open = await M.Visit.find({ scheduleId: next.id });
      assert.ok(open.length >= 52 && open.length <= 54, `${open.length}`);
      assert.ok(open.every((v) => madridTime(v.scheduledAt) === '11:30'));
      assert.ok(open.every((v) => [4, 1].includes(madridWeekday(v.scheduledAt))));
      assert.ok(
        open
          .filter((v) => periodOf(v.scheduledAt) === 'H1')
          .every((v) => madridWeekday(v.scheduledAt) === 4),
      );
      assert.ok(open.every((v) => v.scheduledAt > installation.scheduledAt));
    });

    await t.test('the installer records the machine; its 3-year warranty starts', async () => {
      const machine = await M.Equipment.findOne({ poolId: pool.id });
      // Only during the visit.
      assert.equal(
        (
          await call(
            `/equipment/${machine.id}`,
            installer,
            { model: 'OZ-300', serialNumber: 'SN-1' },
            'PATCH',
          )
        ).status,
        403,
      );
      await M.Visit.updateOne(
        { _id: installation.id },
        { $set: { technicianId: installer.id, status: 'ASSIGNED' } },
      );
      for (const status of ['EN_ROUTE', 'IN_PROGRESS'])
        assert.equal(
          (await call(`/visits/${installation.id}/status`, installer, { status }, 'PATCH')).status,
          200,
        );
      const saved = await call(
        `/equipment/${machine.id}`,
        installer,
        { model: 'OZ-300', serialNumber: 'SN-0001' },
        'PATCH',
      );
      assert.equal(saved.status, 200);
      // A machine the installer adds during the installation is the company's: 3-year warranty.
      const extra = await call('/equipment', installer, {
        poolId: pool.id,
        type: 'Clorador salino',
        model: 'CS-1',
        serialNumber: 'CS-0009',
      });
      assert.equal(extra.status, 201);
      const extraEnd = new Date(extra.data.installedAt);
      extraEnd.setUTCFullYear(extraEnd.getUTCFullYear() + 3);
      assert.equal(new Date(extra.data.warrantyEndsAt).getTime(), extraEnd.getTime());
      const report = await call(`/visits/${installation.id}/report`, installer, {
        beforePhotos: [{ url: 'https://example.com/b.jpg' }],
        afterPhotos: [{ url: 'https://example.com/a.jpg' }],
      });
      assert.equal(report.status, 200, JSON.stringify(report));
      const done = await call(`/visits/${installation.id}/complete-installation`, installer, {});
      assert.equal(done.status, 200, JSON.stringify(done));
      const installed = await M.Equipment.findById(machine.id);
      assert.ok(installed.installedAt);
      const threeYears = new Date(installed.installedAt);
      threeYears.setUTCFullYear(threeYears.getUTCFullYear() + 3);
      assert.equal(installed.warrantyEndsAt.getTime(), threeYears.getTime());
      // The pool keeps its technician; the installer does not take over the visits.
      assert.equal(String((await M.Pool.findById(pool.id)).primaryTechnicianId), String(tech.id));
      const schedule = await M.Schedule.findOne({ contractId, active: true });
      assert.equal((await generateVisits(schedule, 366)).created, 0);
      // The customer's own older equipment recorded by the office gets no warranty unless given.
      const old = await call('/equipment', office, { poolId: pool.id, type: 'Bomba vieja' });
      assert.equal(old.status, 201);
      assert.equal(old.data.warrantyEndsAt, undefined);
      const added = await call('/equipment', office, {
        poolId: pool.id,
        type: 'Bomba pH',
        installedAt: '2026-01-10',
        warrantyYears: 3,
      });
      assert.equal(localDateISO(new Date(added.data.warrantyEndsAt)), '2029-01-10');
      // Editing a machine never invents a warranty.
      const edited = await call(
        `/equipment/${old.data._id}`,
        office,
        { notes: 'Ruidosa' },
        'PATCH',
      );
      assert.equal(edited.data.warrantyEndsAt, undefined);
    });

    await t.test('warranty claims: anyone opens, the office decides', async () => {
      const machine = await M.Equipment.findOne({ poolId: pool.id, serialNumber: 'SN-0001' });
      assert.equal(
        (await call('/warranty-claims', customer, { poolId: pool.id, description: 'No funciona' }))
          .status,
        422,
      );
      const claim = await call('/warranty-claims', customer, {
        poolId: pool.id,
        equipmentId: machine.id,
        description: 'El generador no enciende',
        photos: ['https://example.com/fallo.jpg'],
      });
      assert.equal(claim.status, 201, JSON.stringify(claim));
      assert.match(claim.data.number, /^WAR-\d{4}-\d{4}$/);
      assert.equal(claim.data.withinWarranty, true);
      assert.equal(claim.data.model, 'OZ-300');
      assert.equal(claim.data.serialNumber, 'SN-0001');
      assert.equal((await M.Equipment.findById(machine.id)).status, 'REPAIR_NEEDED');
      assert.ok(
        await M.Notification.exists({ kind: 'WARRANTY_CLAIM', resourceId: claim.data._id }),
      );
      const twice = await call('/warranty-claims', tech, {
        poolId: pool.id,
        equipmentId: machine.id,
        description: 'Again',
      });
      assert.equal(twice.status, 409);
      // A technician of the pool opens one for a machine not on the system.
      const loose = await call('/warranty-claims', tech, {
        poolId: pool.id,
        machine: 'Clorador salino',
        serialNumber: 'X-9',
        description: 'Pierde agua',
      });
      assert.equal(loose.status, 201);
      assert.equal(loose.data.withinWarranty, null);
      assert.equal(loose.data.openedByRole, 'TECHNICIAN');
      // Somebody with no link to the pool cannot.
      assert.equal(
        (
          await call('/warranty-claims', stranger, {
            poolId: pool.id,
            machine: 'x',
            description: 'y',
          })
        ).status,
        403,
      );
      assert.equal(
        (await call('/warranty-claims', other, { poolId: pool.id, machine: 'x', description: 'y' }))
          .status,
        403,
      );
      assert.equal((await call(`/warranty-claims/${claim.data._id}`, other)).status, 403);
      assert.equal((await call(`/warranty-claims/${claim.data._id}`, stranger)).status, 403);
      assert.equal((await call('/warranty-claims', other)).data.length, 0);
      assert.equal((await call('/warranty-claims', customer)).data.length, 2);
      assert.equal((await call('/warranty-claims', tech)).data.length, 2);
      assert.equal((await call('/warranty-claims?tab=open', office)).meta.total, 2);
      assert.equal((await call('/warranty-claims?searchTerm=SN-0001', office)).data.length, 1);
      const filtered = await call(`/warranty-claims?poolId=${pool.id}`, office);
      assert.equal(filtered.meta.counts.OPEN, 2);
      assert.equal((await call('/warranty-claims?poolId=nope', office)).status, 422);
      const long = await call(`/warranty-claims?searchTerm=${'a'.repeat(59)}.`, office);
      assert.equal(long.status, 200);

      const id = claim.data._id;
      assert.equal(
        (await call(`/warranty-claims/${id}`, customer, { status: 'APPROVED' }, 'PATCH')).status,
        403,
      );
      assert.equal(
        (await call(`/warranty-claims/${id}`, office, { status: 'REJECTED' }, 'PATCH')).status,
        422,
      );
      assert.equal(
        (await call(`/warranty-claims/${id}`, office, { status: 'RESOLVED' }, 'PATCH')).status,
        409,
      );
      const approved = await call(
        `/warranty-claims/${id}`,
        office,
        { status: 'APPROVED', note: 'Cubierto' },
        'PATCH',
      );
      assert.equal(approved.status, 200);
      assert.ok(
        await M.Notification.exists({ userId: customer.id, title: 'Warranty claim update' }),
      );
      assert.equal(
        (await call(`/warranty-claims/${id}`, office, { status: 'RESOLVED' }, 'PATCH')).status,
        422,
      );
      const visit = await M.Visit.findOne({ poolId: pool.id, type: 'MAINTENANCE' });
      const resolved = await call(
        `/warranty-claims/${id}`,
        office,
        { status: 'RESOLVED', resolution: 'Generador sustituido', visitId: String(visit._id) },
        'PATCH',
      );
      assert.equal(resolved.status, 200);
      assert.equal((await M.Equipment.findById(machine.id)).status, 'ACTIVE');
      const detail = await call(`/warranty-claims/${id}`, customer);
      assert.equal(detail.data.status, 'RESOLVED');
      assert.deepEqual(
        detail.data.events.map((e) => e.status),
        ['OPEN', 'APPROVED', 'RESOLVED'],
      );
      assert.equal(detail.data.visitId._id, String(visit._id));
      assert.equal(
        (await call(`/warranty-claims/${id}`, office, { status: 'IN_REVIEW' }, 'PATCH')).status,
        409,
      );
      // Closed: the same machine may get a new claim.
      assert.equal(
        (
          await call('/warranty-claims', customer, {
            poolId: pool.id,
            equipmentId: machine.id,
            description: 'Otra vez',
          })
        ).status,
        201,
      );
    });

    await t.test(
      'term changed after payment, payment without a date, late installation',
      async () => {
        // A second customer pool paid with no installation date: nothing booked until it is set.
        const pool2 = await M.Pool.create({
          customerId: customer.id,
          propertyId: property.id,
          name: 'Piscina pequeña',
          status: 'ACTIVE',
          preferredVisitWeekDay: 3,
          preferredVisitTime: '09:30',
        });
        const q = await call('/quotes', office, { poolId: pool2.id, kind: 'INSTALLATION' });
        await call(
          `/quotes/${q.data._id}/price`,
          office,
          {
            planId: balance.id,
            items: [{ description: 'Balance', quantity: 1, unitPrice: 3793.39 }],
          },
          'PATCH',
        );
        await call(`/quotes/${q.data._id}/send`, office, {});
        const acc = await call(`/quotes/${q.data._id}/respond`, customer, {
          accept: true,
          termsAccepted: true,
        });
        const c2 = acc.data.contractId;
        const signed = await call(`/contracts/${c2}/sign`, customer, {
          agree: true,
          signerName: 'C',
        });
        assert.equal(signed.data.invoice.total, 4590);
        assert.equal(signed.data.invoice.instalmentNumber, undefined);
        await call(`/invoices/${signed.data.invoice._id}/manual-payment`, admin, {});
        assert.equal(await M.Visit.countDocuments({ contractId: c2 }), 0);
        // The office books the installation: the visits follow from the day after it.
        const installDay = localToUtc(weekdayOn(10), '09:00');
        const job = await call('/visits', office, {
          poolId: pool2.id,
          type: 'INSTALLATION',
          scheduledAt: installDay.toISOString(),
          plannedDurationMinutes: 240,
        });
        assert.equal(job.status, 201, JSON.stringify(job));
        const booked = await M.Visit.find({ contractId: c2, type: 'MAINTENANCE' });
        assert.equal(booked.length, 54);
        assert.ok(booked.every((v) => v.scheduledAt > installDay));

        // The office shortens the term before the installation: no visit after the new end.
        const term = await M.Contract.findById(c2);
        const newEnd = new Date(term.endsAt.getTime() - 60 * 86400000);
        const changed = await call(
          `/contracts/${c2}`,
          office,
          { endsAt: newEnd.toISOString() },
          'PATCH',
        );
        assert.equal(changed.status, 200, JSON.stringify(changed));
        const live = await M.Visit.find({
          contractId: c2,
          type: 'MAINTENANCE',
          status: { $in: ['SCHEDULED', 'ASSIGNED'] },
        });
        // The plan's visits are kept (the customer paid for them), all inside the new term.
        assert.equal(live.length, 54);
        assert.ok(await M.Visit.exists({ contractId: c2, status: 'CANCELLED' }));
        const outside = live.filter((v) => !(v.scheduledAt < newEnd && v.scheduledAt > installDay));
        assert.deepEqual(
          outside.map((v) => [v.scheduledAt.toISOString(), v.scheduleId && String(v.scheduleId)]),
          [],
          `newEnd ${newEnd.toISOString()} install ${installDay.toISOString()}`,
        );
        const schedule = await M.Schedule.findOne({ contractId: c2, active: true });
        assert.equal((await generateVisits(schedule, 366)).created, 0);

        // Installed two days late: visits before the real installation day are cancelled.
        const lateDay = addCalendarDays(localDateISO(installDay), 2);
        const realNow = Date.now;
        const jobDoc = await M.Visit.findById(job.data._id);
        await M.Visit.updateOne(
          { _id: jobDoc.id },
          { $set: { technicianId: installer.id, status: 'SUBMITTED' } },
        );
        Date.now = () => localToUtc(lateDay, '15:00').getTime();
        const RealDate = Date;
        global.Date = class extends RealDate {
          constructor(...a) {
            super(...(a.length ? a : [Date.now()]));
          }
          static now() {
            return localToUtc(lateDay, '15:00').getTime();
          }
        };
        try {
          const { completeInstallation } = await import('../src/services/activation.service.js');
          await completeInstallation(await M.Visit.findById(jobDoc.id), installer);
        } finally {
          global.Date = RealDate;
          Date.now = realNow;
        }
        const after = await M.Visit.find({
          contractId: c2,
          type: 'MAINTENANCE',
          status: { $in: ['SCHEDULED', 'ASSIGNED'] },
        });
        assert.ok(after.length > 0);
        assert.ok(after.every((v) => localDateISO(v.scheduledAt) > lateDay));
      },
    );

    await t.test('an instalment claim left without its invoice is released', async () => {
      const c = await M.Contract.findById(contractId);
      // Simulate a stop between the claim and the invoice on a fake extra payment line.
      await M.Contract.updateOne(
        { _id: contractId },
        {
          $push: {
            instalments: {
              number: 7,
              percent: 0,
              amount: 1,
              net: 0.83,
              dueAt: new Date(Date.now() - 86400000),
              invoiceId: new mongoose.Types.ObjectId(),
              issuedAt: new Date(Date.now() - 3600000),
            },
          },
        },
      );
      assert.equal(await issueDueInstalments(new Date()), 1);
      const fresh = await M.Contract.findById(contractId);
      const line = fresh.instalments.find((i) => i.number === 7);
      assert.ok(await M.Invoice.exists({ _id: line.invoiceId }));
      assert.equal(c.instalments.length, 6);
    });

    await t.test('rate limit: credential endpoints only, never the signed-in profile', async () => {
      for (let i = 0; i < 45; i++) assert.equal((await call('/auth/me', customer)).status, 200);
      const statuses = [];
      for (let i = 0; i < 41; i++)
        statuses.push(
          (await call('/auth/login', null, { email: 'nobody@w.test', password: 'Wrong-pass-1' }))
            .status,
        );
      assert.equal(statuses.at(-1), 429);
      assert.equal((await call('/auth/me', customer)).status, 200);
      const me = await call('/auth/me', installer);
      assert.equal(me.data.technicianKind, 'INSTALLER');
      assert.equal((await call('/auth/me', tech)).data.technicianKind, 'TECHNICIAN');
    });

    await t.test('second year: a renewal in instalments with another plan', async () => {
      const smart = await M.Plan.create({
        name: 'Smart Check',
        code: 'SMART',
        annualPrice: 727.27,
        instalmentPrice: 793.39,
        visitsPerYear: 8,
        visitCalendar: [
          { period: 'Enero a junio', visits: 3 },
          { period: 'Julio y agosto', visits: 2 },
          { period: 'Septiembre a diciembre', visits: 3 },
        ],
      });
      const renewal = await call('/contracts/renewals', office, {
        previousContractId: contractId,
        planId: smart.id,
        total: 960,
        paymentPlan: 'INSTALMENTS',
      });
      assert.equal(renewal.status, 201, JSON.stringify(renewal));
      assert.equal(renewal.data.visitsIncluded, 8);
      assert.deepEqual(
        renewal.data.instalments.map((i) => i.amount),
        [480, 96, 96, 96, 96, 96],
      );
      const signed = await call(`/contracts/${renewal.data._id}/sign`, customer, {
        agree: true,
        signerName: 'Carmen Cliente',
      });
      assert.equal(signed.data.invoice.total, 480);
      assert.equal(signed.data.invoice.kind, 'RENEWAL');
    });
  } finally {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    await mongoose.disconnect();
    await stopMongo(mongo);
  }
});
