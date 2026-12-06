// Generates the saved example responses of the Postman collection.
//
// It runs the real API against a throw-away in-memory MongoDB (never the configured
// database), walks the whole business flow (registration → installation → maintenance →
// requests → repairs → billing → support), records the actual response of every endpoint
// and stores it as the "Example response" of the matching Postman request.
//
//   npm run postman:examples
//
// Outgoing email is captured in memory (nothing is sent). Two calls that need external
// providers (Stripe payment intent, OpenAI reply) get documented static examples.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';

process.env.NODE_ENV = 'development';
process.env.JWT_ACCESS_SECRET = 'e'.repeat(48);
process.env.JWT_REFRESH_SECRET = 'f'.repeat(48);
process.env.ACCESS_TOKEN_TTL = '15m';
process.env.REFRESH_TOKEN_DAYS = '14';
process.env.STORAGE_DRIVER = 'local';
process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-pool-examples-'));
process.env.SMTP_HOST = 'smtp.example.invalid';
process.env.STRIPE_SECRET_KEY = '';
process.env.OPENAI_API_KEY = '';
const mails = [];
nodemailer.createTransport = () => ({
  sendMail: async (message) => {
    mails.push(message);
    return { messageId: `example-${mails.length}` };
  },
});

const { app } = await import('../src/app.js');
const M = await import('../src/models/index.js');
const { default: routes } = await import('../src/routes/index.js');
const { authenticate } = await import('../src/middleware/auth.js');
const { hash } = await import('../src/utils/crypto.js');
const { localToUtc, localDateISO, addCalendarDays } = await import('../src/utils/time.js');

const COLLECTION = 'postman/Pure_Pool_API.postman_collection.json';
const examples = new Map();
let base;

const nextWeekday = (offset, time = '10:00') => {
  let day = addCalendarDays(localDateISO(Date.now()), offset);
  while ([0, 6].includes(new Date(day + 'T12:00:00Z').getUTCDay())) day = addCalendarDays(day, 1);
  return localToUtc(day, time);
};
const token = (u) =>
  jwt.sign({ sub: String(u._id || u.id), type: 'access', ver: 0 }, process.env.JWT_ACCESS_SECRET, {
    issuer: 'pure-pool',
    audience: 'pure-pool-api',
    expiresIn: '15m',
  });
// Long lists are shortened to 3 items so the examples stay readable.
const trim = (value) => {
  if (Array.isArray(value)) return value.slice(0, 3).map(trim);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, trim(v)]));
  if (typeof value === 'string' && /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(value))
    return 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.<payload>.<signature>';
  return value;
};

/** Calls the API; the first response per route (or `force`) becomes the example. */
async function call(route, user, url, { method, body, form, force = false } = {}) {
  method ||= route.split(' ')[0];
  const headers = {};
  if (user) headers.Authorization = `Bearer ${typeof user === 'string' ? user : token(user)}`;
  let payload;
  if (form) payload = form;
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const response = await fetch(base + url, { method, headers, body: payload });
  const type = response.headers.get('content-type') || '';
  const data = type.includes('application/json')
    ? await response.json()
    : { binary: true, bytes: (await response.arrayBuffer()).byteLength };
  if (response.status >= 400 && !route.endsWith('!'))
    throw new Error(`${route} ${url} -> ${response.status} ${JSON.stringify(data)}`);
  const key = route.replace(/!$/, '');
  if (force || !examples.has(key))
    examples.set(key, {
      status: response.status,
      contentType: type,
      disposition: response.headers.get('content-disposition'),
      body: data.binary ? null : trim(data),
    });
  return data;
}

const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
let server;
try {
  await mongoose.connect(mongo.getUri());
  await Promise.all(Object.values(M).map((model) => model.init()));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;

  const passwordHash = await bcrypt.hash('Example-pass-2026', 4);
  const admin = await M.User.create({
    name: 'Laura García',
    email: 'laura.garcia@purepool.example',
    phone: '+34 600 000 001',
    role: 'ADMIN',
    accountStatus: 'APPROVED',
    emailVerified: true,
    passwordHash,
  });

  /* ------------------------------ Public + catalog ------------------------------ */
  await call('POST /public/leads', null, '/public/leads', {
    body: {
      name: 'Lucía Fernández',
      email: 'lucia.fdez@example.com',
      phone: '+34 600 111 222',
      kind: 'QUOTE',
      selectedPlanCode: 'PRO',
      poolLocation: 'Pozuelo de Alarcón',
      poolSize: '8 x 4 m',
      message: 'We would like a quote for weekly maintenance.',
    },
  });
  const plans = {};
  for (const plan of [
    {
      name: 'Essential',
      annualPrice: 880,
      visitFrequency: 'FORTNIGHTLY',
      visitsPerYear: 26,
      inclusions: ['Fortnightly maintenance visit', 'Water testing and chemical balancing'],
    },
    {
      name: 'Pro',
      annualPrice: 2640,
      visitFrequency: 'WEEKLY',
      visitsPerYear: 52,
      inclusions: ['Weekly maintenance visit', 'Equipment inspection and warranty tracking'],
    },
    {
      name: 'Elite',
      annualPrice: 4400,
      visitFrequency: 'WEEKLY',
      visitsPerYear: 52,
      priorityResponse: true,
      inclusions: ['Weekly cleaning visit', 'Priority support', 'Annual equipment audit'],
    },
  ])
    plans[plan.name] = (await call('POST /plans', admin, '/plans', { body: plan })).data;
  await call('PATCH /plans/:id', admin, `/plans/${plans.Pro._id}`, {
    body: { description: 'Weekly visits. What most of our customers choose.' },
  });
  await call('GET /plans', admin, '/plans');
  await call('GET /public/plans', null, '/public/plans');
  const part = (
    await call('POST /catalog', admin, '/catalog', {
      body: { kind: 'PART', name: 'Pump seal', category: 'Pump', sku: 'SEAL-58-T6', unitPrice: 34 },
    })
  ).data;
  await call('POST /catalog', admin, '/catalog', {
    body: { kind: 'CHEMICAL', name: 'Chlorine', unit: 'kg', defaultQuantity: 1, unitPrice: 12 },
  });
  const tasks = [];
  for (const name of ['Skim the surface', 'Brush the walls', 'Vacuum the floor'])
    tasks.push(
      (await call('POST /catalog', admin, '/catalog', { body: { kind: 'CHECKLIST_TASK', name } }))
        .data,
    );
  await call('POST /catalog', admin, '/catalog', {
    body: {
      kind: 'WATER_RANGE',
      name: 'pH',
      unit: '',
      minValue: 6.8,
      goodFrom: 7.2,
      goodTo: 7.6,
      maxValue: 8.2,
    },
  });
  await call('GET /catalog', admin, '/catalog?kind=PART');
  await call('PATCH /catalog/:id', admin, `/catalog/${part._id}`, { body: { unitPrice: 36 } });
  await call('PUT /catalog/order', admin, '/catalog/order', {
    body: { ids: tasks.map((t) => t._id).reverse() },
  });
  await call('GET /catalog/field', admin, '/catalog/field');
  await call('GET /water-ranges', admin, '/water-ranges');
  const unused = (
    await call('POST /catalog', admin, '/catalog', {
      body: { kind: 'EQUIPMENT_BRAND', name: 'Unused brand' },
    })
  ).data;
  await call('DELETE /catalog/:id', admin, `/catalog/${unused._id}`);
  await call('PUT /settings/:key', admin, '/settings/labourRate', {
    body: { value: { hourlyRateEUR: 40 } },
  });
  await call('GET /settings', admin, '/settings');
  await call('GET /settings/policies', admin, '/settings/policies');

  /* ------------------------------------ Staff ------------------------------------ */
  const invite = (
    await call('POST /staff/invite', admin, '/staff/invite', {
      body: {
        name: 'Ana López',
        email: 'ana.lopez@purepool.example',
        phone: '+34 600 000 002',
        role: 'BACK_OFFICE',
      },
    })
  ).data;
  const inviteToken = mails.at(-1).text.match(/[0-9a-f]{64}/)[0];
  await call('POST /staff/accept-invite', null, '/staff/accept-invite', {
    body: { token: inviteToken, password: 'Office-pass-2026' },
  });
  await call('GET /staff', admin, '/staff');
  await call('PATCH /staff/:id', admin, `/staff/${invite.id}`, {
    body: { phone: '+34 600 000 003' },
  });

  /* --------------------------------- Technicians --------------------------------- */
  const techBody = (name, email, area, lat, lng) => ({
    name,
    email,
    password: 'Tech-password-2026',
    phone: '+34 611 234 567',
    jobTitle: 'Certified Pool Specialist',
    area,
    specialties: ['Saltwater', 'Heat pumps'],
    dailyCapacity: 8,
    workingDays: [1, 2, 3, 4, 5],
    shiftStart: '08:00',
    shiftEnd: '18:00',
    baseLocation: { lat, lng },
  });
  const carlos = (
    await call('POST /technicians', admin, '/technicians', {
      body: techBody(
        'Carlos Martínez',
        'carlos.martinez@purepool.example',
        'Madrid Norte',
        40.47,
        -3.69,
      ),
    })
  ).data;
  const elena = (
    await call('POST /technicians!', admin, '/technicians', {
      body: techBody('Elena Torres', 'elena.torres@purepool.example', 'Madrid Oeste', 40.43, -3.8),
    })
  ).data;
  const carlosUser = await M.User.findById(carlos.user.id);
  const elenaUser = await M.User.findById(elena.user.id);
  await call('GET /technicians', admin, '/technicians');
  await call('GET /technicians/:id', admin, `/technicians/${carlos.profile._id}`);
  await call('PATCH /technicians/:id', admin, `/technicians/${carlos.profile._id}`, {
    body: { notes: 'Prefers morning routes', dailyCapacity: 8 },
  });

  /* ------------------------------ Customer sign-up ------------------------------ */
  const registered = (
    await call('POST /auth/register', null, '/auth/register', {
      body: {
        name: 'Elena Marín',
        email: 'elena.marin@example.com',
        password: 'Customer-pass-2026',
        phone: '+34 622 345 678',
        preferredLocale: 'es',
      },
    })
  ).data;
  const customerToken = registered.accessToken;
  const customerId = registered.user.id;
  await call('POST /auth/resend-verification', null, '/auth/resend-verification', {
    body: { email: 'elena.marin@example.com' },
  });
  await M.User.updateOne(
    { _id: customerId },
    {
      verificationHash: hash(`verify:${customerId}:482913`),
      verificationExpiresAt: new Date(Date.now() + 600000),
      verificationAttempts: 0,
    },
  );
  await call('POST /auth/verify-email', null, '/auth/verify-email', {
    body: { email: 'elena.marin@example.com', code: '482913' },
  });
  await call('POST /auth/request-verification', customerToken, '/auth/request-verification', {
    body: {},
  });
  const form = new FormData();
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
  form.append('files', new Blob([png], { type: 'image/png' }), 'pool.png');
  const photo = (await call('POST /uploads', customerToken, '/uploads', { form })).data[0].url;
  const onboarding = (
    await call('POST /onboarding/pool', customerToken, '/onboarding/pool', {
      body: {
        poolName: 'Main Residence Pool',
        location: {
          address: 'Calle Robles 15',
          city: 'Majadahonda',
          postalCode: '28220',
          accessInstructions: 'Gate code 4471, dog in the garden',
          location: { lat: 40.4732, lng: -3.8721 },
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
        photos: [photo],
        equipmentNotes: 'AstralPool 1HP pump, sand filter',
        submit: true,
      },
    })
  ).data;
  const poolId = onboarding.pool._id;
  await call('GET /onboarding', customerToken, '/onboarding');
  const signups = await call('GET /signups', admin, '/signups');
  await call('GET /signups/:id', admin, `/signups/${signups.data[0]._id}`);
  const review = (
    await call('POST /signups/:id/review', admin, `/signups/${signups.data[0]._id}/review`, {
      body: { approve: true },
    })
  ).data;
  const installQuoteId = review.installationQuoteIds[0];
  await call('GET /auth/me', customerToken, '/auth/me');
  await call('PATCH /auth/me', customerToken, '/auth/me', { body: { preferredLocale: 'en' } });

  /* ------------------------------ Customers + pools ------------------------------ */
  await call('GET /customers', admin, '/customers');
  await call('POST /customers/:id/notes', admin, `/customers/${customerId}/notes`, {
    body: { text: 'Prefers visits before 11:00. Follow up on heat pump in September.' },
  });
  await call('GET /customers/:id/notes', admin, `/customers/${customerId}/notes`);
  const garden = (
    await call('POST /properties', admin, '/properties', {
      body: {
        customerId,
        name: 'Garden house',
        address: 'Calle del Sol 8',
        city: 'Majadahonda',
        postalCode: '28220',
        location: { lat: 40.474, lng: -3.873 },
      },
    })
  ).data;
  await call('GET /properties', admin, `/properties?customerId=${customerId}`);
  await call('PATCH /properties/:id', admin, `/properties/${garden._id}`, {
    body: { postalCode: '28221' },
  });
  const gardenPool = (
    await call('POST /pools', admin, '/pools', {
      body: {
        propertyId: garden._id,
        name: 'Garden Pool',
        poolType: 'RESIDENTIAL',
        shape: 'KIDNEY_CURVED',
        volumeM3: 30,
        waterType: 'CHLORINE',
        surfaceType: 'LINER_VINYL',
      },
    })
  ).data;
  await call('PATCH /pools/:id', admin, `/pools/${gardenPool._id}`, {
    body: { notes: 'Cover kept in the shed' },
  });
  await call('GET /pools', customerToken, '/pools');
  const pump = (
    await call('POST /equipment', admin, '/equipment', {
      body: {
        poolId,
        type: 'Pump',
        brand: 'AstralPool',
        model: 'Victoria Plus Silent 1.5CV',
        serialNumber: 'AP-2022-88192-M',
        installedAt: '2022-04-12',
        warrantyYears: 3,
        condition: 'GOOD',
      },
    })
  ).data;
  await call('GET /pools/:poolId/equipment', customerToken, `/pools/${poolId}/equipment`);
  await call('PATCH /equipment/:id', admin, `/equipment/${pump._id}`, {
    body: { condition: 'AGEING', notes: 'Bearing noise' },
  });
  await call('POST /documents', admin, '/documents', {
    body: {
      poolId,
      equipmentId: pump._id,
      kind: 'WARRANTY',
      title: 'AstralPool Pump Warranty',
      url: 'https://example.com/docs/astralpool-warranty.pdf',
      mimeType: 'application/pdf',
      visibility: 'CUSTOMER',
    },
  });
  await call('GET /documents', customerToken, '/documents');

  /* --------------------------- Installation lifecycle --------------------------- */
  const start = nextWeekday(3, '09:00');
  await call('PATCH /quotes/:id/price', admin, `/quotes/${installQuoteId}/price`, {
    body: {
      items: [
        {
          description: 'Pool equipment installation',
          details: 'Filtration, salt chlorinator and commissioning',
          quantity: 1,
          unitPrice: 1800,
        },
        { description: 'First-year maintenance — Pro plan', quantity: 1, unitPrice: 2640 },
      ],
      validForDays: 14,
      proposedStartAt: start.toISOString(),
      preferredStartTime: '09:00',
      planId: plans.Pro._id,
      message: 'Installation and the first year of weekly maintenance.',
    },
  });
  await call('POST /quotes/:id/send', admin, `/quotes/${installQuoteId}/send`, { body: {} });
  await call('GET /quotes', customerToken, '/quotes');
  await call('GET /quotes/:id', customerToken, `/quotes/${installQuoteId}`);
  await call('GET /quotes/:id/pdf', customerToken, `/quotes/${installQuoteId}/pdf`);
  const accepted = (
    await call('POST /quotes/:id/respond', customerToken, `/quotes/${installQuoteId}/respond`, {
      body: { accept: true },
    })
  ).data;
  const contractId = accepted.contractId;
  await call('GET /contracts', customerToken, '/contracts');
  await call('PATCH /contracts/:id', admin, `/contracts/${contractId}`, {
    body: { notes: 'Start as soon as the payment is received' },
  });
  const signed = (
    await call('POST /contracts/:id/sign', customerToken, `/contracts/${contractId}/sign`, {
      body: { agree: true, signerName: 'Elena Marín', signerTitle: 'Owner' },
    })
  ).data;
  await call('GET /invoices/:id', customerToken, `/invoices/${signed.invoice._id}`);
  await call('GET /invoices/:id/pdf', customerToken, `/invoices/${signed.invoice._id}/pdf`);
  await call(
    'POST /invoices/:id/manual-payment',
    admin,
    `/invoices/${signed.invoice._id}/manual-payment`,
    { body: {} },
  );
  await call('GET /contracts/:id', admin, `/contracts/${contractId}`);
  await call('GET /contracts/:id/pdf', customerToken, `/contracts/${contractId}/pdf`);
  const installation = await M.Visit.findOne({ contractId, type: 'INSTALLATION' });
  await call(
    'GET /visits/technician-suggestions',
    admin,
    `/visits/technician-suggestions?visitId=${installation.id}`,
  );
  await call('POST /visits/auto-assign', admin, '/visits/auto-assign', {
    body: { date: localDateISO(installation.scheduledAt) },
  });
  const installer = await M.User.findById((await M.Visit.findById(installation.id)).technicianId);
  await call('GET /visits', admin, '/visits?type=INSTALLATION');
  await call('GET /visits/:id', installer, `/visits/${installation.id}`);
  await call('PATCH /visits/:id/status', installer, `/visits/${installation.id}/status`, {
    body: { status: 'EN_ROUTE' },
  });
  await call('PATCH /visits/:id/status!', installer, `/visits/${installation.id}/status`, {
    body: { status: 'IN_PROGRESS' },
  });
  await call('PUT /visits/:id/report/draft', installer, `/visits/${installation.id}/report/draft`, {
    body: { beforePhotos: [{ url: photo }], waterReadings: [{ name: 'pH', value: 7.4 }] },
  });
  const correction = (
    await call('POST /pools/:poolId/corrections', installer, `/pools/${poolId}/corrections`, {
      body: {
        visitId: installation.id,
        changes: { volumeM3: 50, accessInstructions: 'Gate code 4472' },
      },
    })
  ).data;
  const replaced = (
    await call('POST /equipment/:id/replace', installer, `/equipment/${pump._id}/replace`, {
      body: {
        brand: 'AstralPool',
        model: 'Victoria Plus Silent 1.5HP',
        serialNumber: 'AP-VPS-2026-99120',
        warrantyYears: 3,
      },
    })
  ).data;
  const installReport = (
    await call('POST /visits/:id/report', installer, `/visits/${installation.id}/report`, {
      body: {
        beforePhotos: [{ url: photo }, { url: photo }],
        afterPhotos: [{ url: photo }, { url: photo }],
        waterReadings: [
          { name: 'pH', value: 7.4 },
          { name: 'Chlorine', value: 1.5, unit: 'ppm' },
          { name: 'Alkalinity', value: 105, unit: 'ppm' },
          { name: 'Temperature', value: 24, unit: '°C' },
        ],
        checklist: [{ task: 'Skim the surface', done: true }],
        customerNotes: 'Installation finished and water balanced.',
        internalNotes: 'Old pump replaced with a variable speed model.',
      },
    })
  ).data;
  await call(
    'POST /visits/:id/complete-installation',
    installer,
    `/visits/${installation.id}/complete-installation`,
    { body: {} },
  );
  await call('GET /visit-reports', admin, '/visit-reports?status=TO_CHECK');
  await call('GET /visit-reports/:id', admin, `/visit-reports/${installReport._id}`);
  await call(
    'POST /visit-reports/:id/review',
    admin,
    `/visit-reports/${installReport._id}/review`,
    { body: { approve: true } },
  );
  await call('GET /pool-corrections', admin, '/pool-corrections?status=REVIEW_REQUIRED');
  await call(
    'POST /pool-corrections/:id/review',
    admin,
    `/pool-corrections/${correction.record._id}/review`,
    { body: { approve: true } },
  );
  await call('GET /pools/:id', customerToken, `/pools/${poolId}`);
  await call('GET /pools/:id/water', customerToken, `/pools/${poolId}/water`);
  await call('GET /customers/:id', admin, `/customers/${customerId}`);
  const schedules = await call('GET /schedules', admin, '/schedules');
  const day = localDateISO(nextWeekday(4, '10:00'));
  await call('GET /schedule/board', admin, `/schedule/board?date=${day}`);
  await call('GET /schedule/calendar', admin, '/schedule/calendar');
  await call('GET /routes/:technicianId', installer, `/routes/${installer.id}?date=${day}`);
  await call('GET /technician/home', installer, `/technician/home?date=${day}`);
  await call('POST /technician/location', installer, '/technician/location', {
    body: { lat: 40.4168, lng: -3.7038 },
  });
  const newSchedule = (
    await call('POST /schedules', admin, '/schedules', {
      body: {
        poolId,
        contractId,
        frequency: 'WEEKLY',
        weekDay: new Date(day + 'T12:00:00Z').getUTCDay(),
        startTime: '10:00',
        technicianId: installer.id,
        replace: true,
      },
    })
  ).data;
  await call('POST /schedules/:id/generate', admin, `/schedules/${newSchedule._id}/generate`, {
    body: { horizonDays: 30 },
  });
  void schedules;

  /* ------------------------------ Office visit actions ------------------------------ */
  const other = installer.id === carlosUser.id ? elenaUser : carlosUser;
  const job = (
    await call('POST /visits', admin, '/visits', {
      body: {
        poolId,
        category: 'INSPECTION',
        urgency: 'NORMAL',
        title: 'Heater inspection',
        scheduledAt: nextWeekday(6, '15:00').toISOString(),
        technicianId: installer.id,
        notes: 'Customer reports the heater makes noise',
      },
    })
  ).data;
  await call('PATCH /visits/:id/reschedule', admin, `/visits/${job._id}/reschedule`, {
    body: { scheduledAt: nextWeekday(6, '16:00').toISOString() },
  });
  await call('POST /visits/:id/assign', admin, `/visits/${job._id}/assign`, {
    body: { technicianId: other.id },
  });
  await call('PATCH /visits/:id/status!', admin, `/visits/${job._id}/status`, {
    body: {
      status: 'CANCELLED',
      reasonCode: 'CUSTOMER_REQUESTED',
      reason: 'Customer is away that week',
    },
  });
  await call('POST /visits/:id/restore', admin, `/visits/${job._id}/restore`, { body: {} });
  await M.Visit.updateOne(
    { _id: job._id },
    { status: 'IN_PROGRESS', startedAt: new Date(Date.now() - 50 * 60000) },
  );
  await call('POST /visit-reports', admin, '/visit-reports', {
    body: {
      visitId: job._id,
      beforePhotos: [{ url: photo }],
      afterPhotos: [{ url: photo }],
      customerNotes: 'Heater checked; working normally.',
    },
  });

  /* ---------------------------- Requests + extra visit ---------------------------- */
  const request = (
    await call('POST /service-requests', customerToken, '/service-requests', {
      body: {
        poolId,
        kind: 'WATER_QUALITY',
        urgency: 'NORMAL',
        description: 'Water is slightly cloudy since yesterday after heavy rain.',
        attachments: [photo],
      },
    })
  ).data;
  await call('GET /service-requests', admin, '/service-requests');
  const reqWhen = nextWeekday(7, '12:00').toISOString();
  await call(
    'POST /service-requests/:id/assign',
    admin,
    `/service-requests/${request._id}/assign`,
    { body: { technicianId: installer.id, scheduledAt: reqWhen } },
  );
  await call(
    'POST /service-requests/:id/unassign',
    admin,
    `/service-requests/${request._id}/unassign`,
    { body: { reason: 'Technician needed elsewhere' } },
  );
  const reassigned = (
    await call(
      'POST /service-requests/:id/assign!',
      admin,
      `/service-requests/${request._id}/assign`,
      { body: { technicianId: installer.id, scheduledAt: reqWhen } },
    )
  ).data;
  await call('PATCH /visits/:id/status!', installer, `/visits/${reassigned.visit._id}/status`, {
    body: { status: 'IN_PROGRESS' },
  });
  const extraReport = (
    await call('POST /visits/:id/report!', installer, `/visits/${reassigned.visit._id}/report`, {
      body: {
        beforePhotos: [{ url: photo }, { url: photo }],
        afterPhotos: [{ url: photo }, { url: photo }],
        customerNotes: 'Shock treatment done; water clear by tomorrow.',
      },
    })
  ).data;
  await call('POST /visit-reports/:id/review!', admin, `/visit-reports/${extraReport._id}/review`, {
    body: { approve: true },
  });
  await call('GET /service-requests/:id', customerToken, `/service-requests/${request._id}`);
  await call(
    'POST /visits/:id/complimentary-entitlement',
    admin,
    `/visits/${reassigned.visit._id}/complimentary-entitlement`,
    { body: {} },
  );
  await call(
    'GET /pools/:poolId/extra-visit-entitlements',
    customerToken,
    `/pools/${poolId}/extra-visit-entitlements`,
  );
  const toCancel = (
    await call('POST /service-requests!', customerToken, '/service-requests', {
      body: { poolId, kind: 'CLEANING', description: 'Extra cleaning before a party on Saturday.' },
    })
  ).data;
  await call(
    'POST /service-requests/:id/cancel',
    customerToken,
    `/service-requests/${toCancel._id}/cancel`,
    { body: { reason: 'Party postponed' } },
  );
  const officeCancel = (
    await call('POST /service-requests!', customerToken, '/service-requests', {
      body: { poolId, kind: 'OTHER', description: 'Question about winter cover.' },
    })
  ).data;
  await call(
    'PATCH /service-requests/:id/status',
    admin,
    `/service-requests/${officeCancel._id}/status`,
    { body: { status: 'CANCELLED', reason: 'Answered by phone' } },
  );

  /* --------------------------- Chemical excess charge --------------------------- */
  const maintenance = await M.Visit.findOne({
    poolId,
    type: 'MAINTENANCE',
    technicianId: { $ne: null },
  }).sort('scheduledAt');
  const maintTech = await M.User.findById(maintenance.technicianId);
  await call('PATCH /visits/:id/status!', maintTech, `/visits/${maintenance.id}/status`, {
    body: { status: 'IN_PROGRESS' },
  });
  await call('POST /visits/:id/report!', maintTech, `/visits/${maintenance.id}/report`, {
    body: {
      beforePhotos: [{ url: photo }, { url: photo }],
      afterPhotos: [{ url: photo }, { url: photo }],
      chemicals: [
        { name: 'Chlorine', quantity: 3, unit: 'kg', reason: 'Algae bloom after the storm' },
      ],
    },
  });
  const charges = await call('GET /pending-charges', admin, '/pending-charges');
  await call(
    'POST /pending-charges/:id/review',
    admin,
    `/pending-charges/${charges.data[0]._id}/review`,
    { body: { approve: true, notes: 'Storm clean-up confirmed with photos' } },
  );
  await call(
    'POST /pending-charges/:id/invoice',
    admin,
    `/pending-charges/${charges.data[0]._id}/invoice`,
    { body: {} },
  );

  /* ---------------------------------- Repair ---------------------------------- */
  const repair = (
    await call('POST /quotes', installer, '/quotes', {
      body: {
        poolId,
        category: 'WORN_PART',
        affectedEquipment: 'AstralPool Victoria Plus 1.5HP',
        replacementPartId: part._id,
        partQuantity: 1,
        labourHours: 2,
        urgency: 'DO_SOON',
        photos: [photo, photo],
        customerNote: 'The pump seal is leaking; replacing it avoids motor damage.',
        officeNote: 'Seal in stock at the warehouse.',
      },
    })
  ).data;
  await call('PATCH /quotes/:id/price!', admin, `/quotes/${repair._id}/price`, {
    body: {
      items: [
        { description: 'Pump seal', quantity: 1, unitPrice: 36 },
        { description: 'Labour (2 hours)', quantity: 2, unitPrice: 40 },
      ],
      validForDays: 14,
      proposedStartAt: nextWeekday(8, '10:00').toISOString(),
      send: true,
    },
  });
  await call('POST /quotes/:id/respond!', customerToken, `/quotes/${repair._id}/respond`, {
    body: { accept: false, reason: 'DISCUSS_FIRST', note: 'Can we do it next month?' },
  });
  await call('POST /quotes/:id/reopen', customerToken, `/quotes/${repair._id}/reopen`, {
    body: {},
  });
  await call('POST /quotes/:id/respond!', customerToken, `/quotes/${repair._id}/respond`, {
    body: { accept: true },
  });
  const deposit = (
    await call('POST /quotes/:id/repair-sign', customerToken, `/quotes/${repair._id}/repair-sign`, {
      body: { agree: true, signerName: 'Elena Marín' },
    })
  ).data.invoice;
  await call(
    'POST /invoices/:id/manual-payment!',
    admin,
    `/invoices/${deposit._id}/manual-payment`,
    { body: {} },
  );
  const repairJob = await M.Visit.findOne({ quoteId: repair._id, type: 'REPAIR' });
  await M.Visit.updateOne(
    { _id: repairJob._id },
    {
      status: 'IN_PROGRESS',
      technicianId: installer._id,
      startedAt: new Date(Date.now() - 90 * 60000),
    },
  );
  const repairReport = (
    await call('POST /visits/:id/report!', installer, `/visits/${repairJob.id}/report`, {
      body: {
        beforePhotos: [{ url: photo }, { url: photo }],
        afterPhotos: [{ url: photo }, { url: photo }],
        parts: [{ name: 'Pump seal', quantity: 1, unit: 'units' }],
        customerNotes: 'Seal replaced, no leaks.',
      },
    })
  ).data;
  await call(
    'POST /visit-reports/:id/review!',
    admin,
    `/visit-reports/${repairReport._id}/review`,
    { body: { approve: true } },
  );
  await call('POST /quotes/:id/repair-balance', admin, `/quotes/${repair._id}/repair-balance`, {
    body: { repairVisitId: repairJob.id },
  });

  /* ------------------------------ Quote follow-ups ------------------------------ */
  const extra = (
    await call('POST /quotes!', admin, '/quotes', {
      body: { poolId, kind: 'EXTRA', title: 'Pool cover repair' },
    })
  ).data;
  await call('PATCH /quotes/:id/price!', admin, `/quotes/${extra._id}/price`, {
    body: {
      items: [{ description: 'Cover strap replacement', quantity: 2, unitPrice: 25 }],
      validForDays: 7,
      send: true,
    },
  });
  await call('POST /quotes/:id/remind', admin, `/quotes/${extra._id}/remind`, { body: {} });
  await call('POST /quotes/:id/revise', admin, `/quotes/${extra._id}/revise`, { body: {} });
  await call('POST /quotes/:id/cancel', admin, `/quotes/${extra._id}/cancel`, {
    body: { reason: 'Customer called to cancel' },
  });

  /* ---------------------------------- Invoices ---------------------------------- */
  await call('GET /invoices', admin, '/invoices');
  await call('GET /invoices/summary', admin, '/invoices/summary');
  await call('GET /invoices/next-number', admin, '/invoices/next-number');
  const draft = (
    await call('POST /invoices', admin, '/invoices', {
      body: {
        customerId,
        poolId,
        kind: 'EXTRA',
        status: 'DRAFT',
        items: [{ description: 'Extra cleaning before event', quantity: 1, unitPrice: 120 }],
        notes: 'Requested by phone',
      },
    })
  ).data;
  await call('POST /invoices/:id/issue', admin, `/invoices/${draft._id}/issue`, { body: {} });
  await call('POST /invoices/:id/remind', admin, `/invoices/${draft._id}/remind`, { body: {} });
  const wrong = (
    await call('POST /invoices!', admin, '/invoices', {
      body: {
        customerId,
        kind: 'MANUAL',
        items: [{ description: 'Duplicate', quantity: 1, unitPrice: 10 }],
      },
    })
  ).data;
  await call('POST /invoices/:id/void', admin, `/invoices/${wrong._id}/void`, {
    body: { reason: 'Issued twice' },
  });

  /* --------------------------------- Emergencies --------------------------------- */
  const incident = (
    await call('POST /incidents', installer, '/incidents', {
      body: {
        poolId,
        severity: 'CRITICAL',
        type: 'Water leak',
        description: 'Pipe burst near the pump room. Customer informed.',
        attachments: [photo],
      },
    })
  ).data;
  await call('GET /incidents', admin, '/incidents');
  // Captured while there is open work, so the overview example shows real attention items.
  await call('GET /dashboard/overview', admin, '/dashboard/overview');
  await call('GET /dashboard/navigation-counts', admin, '/dashboard/navigation-counts');
  await call('GET /incidents/:id', admin, `/incidents/${incident._id}`);
  await call('POST /incidents/:id/dispatch', admin, `/incidents/${incident._id}/dispatch`, {
    body: { technicianId: other.id, scheduledAt: nextWeekday(5, '14:00').toISOString() },
  });
  await call('PATCH /incidents/:id', admin, `/incidents/${incident._id}`, {
    body: { status: 'RESOLVED', note: 'Pipe replaced' },
  });

  /* ---------------------------------- Contracts ---------------------------------- */
  await call('POST /contracts', admin, '/contracts', {
    body: {
      customerId,
      poolId: gardenPool._id,
      planId: plans.Essential._id,
      signerName: 'Elena Marín',
      signerTitle: 'Owner',
      notes: 'Second pool, paper contract migrated',
    },
  });
  await call('POST /contracts/renewals', admin, '/contracts/renewals', {
    body: { previousContractId: contractId, total: 2640, visitsIncluded: 52 },
  });

  /* --------------------------- Technician availability --------------------------- */
  await call(
    'GET /technicians/:id/availability-impact',
    admin,
    `/technicians/${carlos.profile._id}/availability-impact?from=${day}&to=${day}`,
  );
  await call(
    'POST /technicians/:id/unavailability',
    admin,
    `/technicians/${elena.profile._id}/unavailability`,
    { body: { from: day, to: day, kind: 'SICK', reason: 'Flu', action: 'LEAVE_UNASSIGNED' } },
  );
  await call(
    'DELETE /technicians/:id/unavailability',
    admin,
    `/technicians/${elena.profile._id}/unavailability`,
  );
  const leaving = (
    await call('POST /technicians!', admin, '/technicians', {
      body: { name: 'Miguel Santos', email: 'miguel.santos@purepool.example', area: 'Madrid Este' },
    })
  ).data;
  await call('POST /technicians/:id/remove', admin, `/technicians/${leaving.profile._id}/remove`, {
    body: { action: 'LEAVE_UNASSIGNED' },
  });

  /* --------------------------------- Support/chat --------------------------------- */
  const support = (
    await call('POST /conversations', customerToken, '/conversations', {
      body: { kind: 'CUSTOMER_SUPPORT', participants: [] },
    })
  ).data;
  await call(
    'POST /conversations/:id/messages',
    customerToken,
    `/conversations/${support._id}/messages`,
    { body: { text: 'Hi, when is my next visit?' } },
  );
  await call('GET /conversations/:id/messages', admin, `/conversations/${support._id}/messages`);
  await call('POST /conversations/:id/read', admin, `/conversations/${support._id}/read`, {
    body: {},
  });
  const ai = (
    await call('POST /conversations!', customerToken, '/conversations', {
      body: { kind: 'AI_SUPPORT' },
    })
  ).data;
  await call(
    'POST /conversations/:id/messages!',
    customerToken,
    `/conversations/${ai._id}/messages`,
    { body: { text: 'My pump is making a grinding noise.' } },
  );
  await call('POST /conversations/:id/handoff', customerToken, `/conversations/${ai._id}/handoff`, {
    body: {},
  });
  const group = (
    await call('POST /conversations!', admin, '/conversations', {
      body: { kind: 'GROUP', name: 'North Zone Technicians', participants: [carlosUser.id] },
    })
  ).data;
  await call('PATCH /conversations/:id', admin, `/conversations/${group._id}`, {
    body: { addParticipants: [elenaUser.id] },
  });
  await call('GET /conversations', admin, '/conversations');

  /* ------------------------------- Admin overviews ------------------------------- */
  await call('GET /notifications', customerToken, '/notifications?limit=3');
  const unread = await M.Notification.findOne({ userId: customerId, readAt: null });
  await call('PATCH /notifications/:id/read', customerToken, `/notifications/${unread.id}/read`, {
    body: {},
  });
  await call('GET /notifications/unread-count', customerToken, '/notifications/unread-count');
  await call('POST /notifications/read-all', customerToken, '/notifications/read-all', {
    body: {},
  });
  await call('GET /dashboard/overview', admin, '/dashboard/overview');
  await call('GET /dashboard/navigation-counts', admin, '/dashboard/navigation-counts');
  await call('GET /search', admin, '/search?q=Mar');
  await call('GET /audit-logs', admin, '/audit-logs?limit=3');
  await call('GET /leads', admin, '/leads');
  const lead = await M.Lead.findOne();
  await call('PATCH /leads/:id', admin, `/leads/${lead.id}`, {
    body: { status: 'CONTACTED', notes: 'Called, sending a quote' },
  });

  /* ------------------------- Session and account actions ------------------------- */
  const throwaway = await M.User.create({
    name: 'Pablo Serrano',
    email: 'pablo.serrano@example.com',
    role: 'CUSTOMER',
    accountStatus: 'APPROVED',
    emailVerified: true,
    passwordHash,
  });
  await call('PATCH /customers/:id/status', admin, `/customers/${throwaway.id}/status`, {
    body: { accountStatus: 'SUSPENDED', reason: 'Unpaid invoices' },
  });
  await M.User.updateOne({ _id: throwaway.id }, { accountStatus: 'APPROVED', tokenVersion: 0 });
  const login = (
    await call('POST /auth/login', null, '/auth/login', {
      body: { email: 'pablo.serrano@example.com', password: 'Example-pass-2026' },
    })
  ).data;
  const refreshed = (
    await call('POST /auth/refresh', null, '/auth/refresh', {
      body: { refreshToken: login.refreshToken },
    })
  ).data;
  await call('POST /auth/forgot-password', null, '/auth/forgot-password', {
    body: { email: 'pablo.serrano@example.com' },
  });
  await M.User.updateOne(
    { _id: throwaway.id },
    {
      resetHash: hash(`reset:${throwaway.id}:731905`),
      resetExpiresAt: new Date(Date.now() + 600000),
      resetAttempts: 0,
    },
  );
  const reset = (
    await call('POST /auth/verify-reset-code', null, '/auth/verify-reset-code', {
      body: { email: 'pablo.serrano@example.com', code: '731905' },
    })
  ).data;
  await call('POST /auth/reset-password', null, '/auth/reset-password', {
    body: { resetToken: reset.resetToken, newPassword: 'New-example-pass-2026' },
  });
  const relog = (
    await call('POST /auth/login!', null, '/auth/login', {
      body: { email: 'pablo.serrano@example.com', password: 'New-example-pass-2026' },
    })
  ).data;
  await call('POST /auth/change-password', relog.accessToken, '/auth/change-password', {
    body: { currentPassword: 'New-example-pass-2026', newPassword: 'Changed-example-pass-2026' },
  });
  const relog2 = (
    await call('POST /auth/login!', null, '/auth/login', {
      body: { email: 'pablo.serrano@example.com', password: 'Changed-example-pass-2026' },
    })
  ).data;
  await call('POST /auth/me/deletion-request', relog2.accessToken, '/auth/me/deletion-request', {
    body: {},
  });
  await call('POST /auth/logout', relog2.accessToken, '/auth/logout', { body: {} });
  void refreshed;
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongo.stop();
  fs.rmSync(process.env.UPLOAD_DIR, { recursive: true, force: true });
}

/* ---------------------- Static examples for external providers ---------------------- */
examples.set('POST /invoices/:id/payment-intent', {
  status: 200,
  contentType: 'application/json; charset=utf-8',
  body: {
    success: true,
    data: {
      clientSecret: 'pi_3QExample0000001_secret_ExampleClientSecret',
      paymentIntentId: 'pi_3QExample0000001',
    },
  },
});
examples.set('POST /conversations/:id/ai-reply', {
  status: 200,
  contentType: 'application/json; charset=utf-8',
  body: {
    success: true,
    data: {
      userMessage: {
        _id: '674a1f0c2b1e4a0012ab0001',
        conversationId: '674a1f0c2b1e4a0012ab0000',
        source: 'HUMAN',
        text: 'When is my next visit?',
      },
      reply: {
        _id: '674a1f0c2b1e4a0012ab0002',
        conversationId: '674a1f0c2b1e4a0012ab0000',
        source: 'AI',
        text: 'Your next maintenance visit is on Wednesday at 10:00 with Carlos Martínez.',
      },
    },
  },
});

/* ------------------------- Attach examples to the collection ------------------------- */
function inventory(router, guarded = false) {
  const out = [];
  for (const layer of router.stack) {
    if (layer.handle === authenticate) {
      guarded = true;
      continue;
    }
    if (layer.route)
      for (const method of Object.keys(layer.route.methods))
        out.push(`${method.toUpperCase()} ${layer.route.path}`);
    else if (layer.handle?.stack) out.push(...inventory(layer.handle, guarded));
  }
  return out;
}
const registered = inventory(routes);
const flat = (items) => items.flatMap((i) => (i.item ? flat(i.item) : [i]));
const collection = JSON.parse(fs.readFileSync(COLLECTION, 'utf8'));
const STATUS = { 200: 'OK', 201: 'Created', 409: 'Conflict' };
const missing = [];
for (const item of flat(collection.item)) {
  const raw = typeof item.request.url === 'string' ? item.request.url : item.request.url.raw;
  const pathname = raw.replace('{{baseUrl}}/api/v1', '').split('?')[0];
  const route = registered.find((r) => {
    const [method, p] = r.split(' ');
    const pattern = p
      .split('/')
      .map((s) => (s.startsWith(':') ? '\\{\\{\\w+\\}\\}' : s))
      .join('/');
    return method === item.request.method && new RegExp('^' + pattern + '$').test(pathname);
  });
  const ex = examples.get(route);
  if (!ex) {
    missing.push(route || item.name);
    continue;
  }
  const original = JSON.parse(JSON.stringify(item.request));
  delete original.description;
  const pdf = ex.contentType?.includes('pdf');
  item.response = [
    {
      name: `${ex.status} ${STATUS[ex.status] || ''} — example`.replace('  ', ' '),
      originalRequest: original,
      status: STATUS[ex.status] || 'OK',
      code: ex.status,
      _postman_previewlanguage: pdf ? 'text' : 'json',
      header: [
        { key: 'Content-Type', value: pdf ? 'application/pdf' : 'application/json; charset=utf-8' },
        ...(ex.disposition ? [{ key: 'Content-Disposition', value: ex.disposition }] : []),
      ],
      cookie: [],
      body: pdf
        ? '%PDF-1.4 … (binary PDF document; use Send and Download in Postman)'
        : JSON.stringify(ex.body, null, 2),
    },
  ];
}
fs.writeFileSync(COLLECTION, JSON.stringify(collection, null, 2) + '\n');
console.log(
  `Examples attached: ${flat(collection.item).length - missing.length}/${flat(collection.item).length}`,
);
if (missing.length) {
  console.error('Missing examples:', missing.join(', '));
  process.exitCode = 1;
}
