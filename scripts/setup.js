import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';

let source = fs.existsSync('.env')
  ? fs.readFileSync('.env', 'utf8')
  : fs.readFileSync('.env.example', 'utf8');
const values = dotenv.parse(source);
const set = (key, value) => {
  values[key] = String(value);
  const entry = `${key}=${JSON.stringify(String(value))}`;
  const pattern = new RegExp(`^${key}=.*$`, 'm');
  source = pattern.test(source)
    ? source.replace(pattern, () => entry)
    : `${source.trimEnd()}\n${entry}\n`;
};
const unset = (value) => !value || /^(REPLACE_|CHANGE_ME)/.test(value);
for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET']) {
  if (unset(values[key]) || values[key].length < 32) set(key, randomBytes(48).toString('hex'));
}
if (values.JWT_ACCESS_SECRET === values.JWT_REFRESH_SECRET)
  set('JWT_REFRESH_SECRET', randomBytes(48).toString('hex'));
if (/^\d+d$/i.test(values.REFRESH_TOKEN_DAYS || ''))
  set('REFRESH_TOKEN_DAYS', values.REFRESH_TOKEN_DAYS.slice(0, -1));
if (!values.REFRESH_TOKEN_DAYS) set('REFRESH_TOKEN_DAYS', '14');
if (!values.ADMIN_PASSWORD) set('ADMIN_PASSWORD', randomBytes(24).toString('base64url'));
if (!values.ADMIN_EMAIL) set('ADMIN_EMAIL', 'admin@example.com');
if (!values.SMTP_HOST && /@(gmail|googlemail)\.com$/i.test(values.SMTP_USER || ''))
  set('SMTP_HOST', 'smtp.gmail.com');
if (!values.SMTP_FROM && values.SMTP_USER) set('SMTP_FROM', values.SMTP_USER);
if (!values.STORAGE_DRIVER) set('STORAGE_DRIVER', 'local');
fs.writeFileSync('.env', source);
for (const [key, value] of Object.entries(values)) process.env[key] ??= value;

const { env, validateEnv } = await import('../src/config/env.js');
const { User, CatalogItem, Plan, Setting } = await import('../src/models/index.js');

try {
  validateEnv();
  await mongoose.connect(env.mongo, { serverSelectionTimeoutMS: 10000 });
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  if (!hello.setName && hello.msg !== 'isdbgrid')
    throw new Error('MongoDB must run as a replica set (or Atlas) for transactions.');

  if (!process.argv.includes('--catalog')) {
    const email = values.ADMIN_EMAIL.toLowerCase();
    const existing = await User.findOne({ email });
    if (existing && existing.role !== 'ADMIN')
      throw new Error('ADMIN_EMAIL belongs to a non-admin account; choose a different address.');
    if (!existing) {
      if (
        Buffer.byteLength(values.ADMIN_PASSWORD) < 12 ||
        Buffer.byteLength(values.ADMIN_PASSWORD) > 72
      )
        throw new Error('ADMIN_PASSWORD must contain 12 to 72 bytes.');
      await User.create({
        name: 'Pure Pool Administrator',
        email,
        passwordHash: await bcrypt.hash(values.ADMIN_PASSWORD, 12),
        role: 'ADMIN',
        accountStatus: 'APPROVED',
        emailVerified: true,
      });
      console.log('Admin created. Login credentials are in .env (not printed here).');
    } else console.log('Existing admin preserved.');
  }

  if (!process.argv.includes('--admin')) {
    // Back Office "Prices and services" defaults from the approved design. Inserted only when
    // missing; values the office has edited are never overwritten.
    const items = [
      ['CHECKLIST_TASK', 'Skim the surface', { sortOrder: 1 }],
      ['CHECKLIST_TASK', 'Brush the walls', { sortOrder: 2 }],
      ['CHECKLIST_TASK', 'Vacuum the floor', { sortOrder: 3 }],
      ['CHECKLIST_TASK', 'Empty the baskets', { sortOrder: 4 }],
      ['CHECKLIST_TASK', 'Clean the filter', { sortOrder: 5 }],
      ['CHECKLIST_TASK', 'Backwash', { sortOrder: 6 }],
      ['CHECKLIST_TASK', 'Top up the water', { sortOrder: 7 }],
      ['CHEMICAL', 'Chlorine', { unit: 'kg', defaultQuantity: 1 }],
      ['CHEMICAL', 'pH reducer', { unit: 'kg', defaultQuantity: 0.5 }],
      ['CHEMICAL', 'pH increaser', { unit: 'kg', defaultQuantity: 0.5 }],
      ['CHEMICAL', 'Algaecide', { unit: 'L', defaultQuantity: 0.5 }],
      ['CHEMICAL', 'Flocculant', { unit: 'L', defaultQuantity: 0.5 }],
      ['CHEMICAL', 'Salt', { unit: 'kg', defaultQuantity: 25 }],
      ['CHEMICAL', 'Stabiliser', { unit: 'kg', defaultQuantity: 1 }],
      ['PART', 'Filter cartridge', { category: 'Filter', unitPrice: 96, sku: 'CX1200RE' }],
      ['PART', 'Skimmer basket', { category: 'Cleaning', unitPrice: 18, sku: 'AP-BSK-1002' }],
      ['PART', 'Pump seal', { category: 'Pump', unitPrice: 34, sku: 'SEAL-58-T6' }],
      ['PART', 'Chlorinator cell', { category: 'Chlorinator', unitPrice: 280, sku: 'AQR-15' }],
      ['EQUIPMENT_TYPE', 'Pump', { sortOrder: 1 }],
      ['EQUIPMENT_TYPE', 'Filter', { sortOrder: 2 }],
      ['EQUIPMENT_TYPE', 'Chlorinator', { sortOrder: 3 }],
      ['EQUIPMENT_TYPE', 'Heat pump', { sortOrder: 4 }],
      ['EQUIPMENT_TYPE', 'Lighting', { sortOrder: 5 }],
      ['EQUIPMENT_TYPE', 'Control panel', { sortOrder: 6 }],
      ['EQUIPMENT_TYPE', 'Dosing system', { sortOrder: 7 }],
      ['EQUIPMENT_BRAND', 'AstralPool', { sortOrder: 1 }],
      ['EQUIPMENT_BRAND', 'Zodiac', { sortOrder: 2 }],
      ['EQUIPMENT_BRAND', 'Hayward', { sortOrder: 3 }],
      ['EQUIPMENT_BRAND', 'Pentair', { sortOrder: 4 }],
      ['EQUIPMENT_BRAND', 'BWT', { sortOrder: 5 }],
      [
        'WATER_RANGE',
        'pH',
        { unit: '', minValue: 6.8, goodFrom: 7.2, goodTo: 7.6, maxValue: 8.2, sortOrder: 1 },
      ],
      [
        'WATER_RANGE',
        'Chlorine',
        { unit: 'ppm', minValue: 0, goodFrom: 1, goodTo: 2, maxValue: 5, sortOrder: 2 },
      ],
      [
        'WATER_RANGE',
        'Alkalinity',
        { unit: 'ppm', minValue: 40, goodFrom: 80, goodTo: 120, maxValue: 200, sortOrder: 3 },
      ],
      [
        'WATER_RANGE',
        'Temperature',
        { unit: '°C', minValue: 5, goodFrom: 22, goodTo: 28, maxValue: 40, sortOrder: 4 },
      ],
      ['SERVICE', 'Installation', {}],
      ['SERVICE', 'Extra service visit', {}],
    ];
    for (const [kind, name, extra] of items) {
      await CatalogItem.updateOne(
        { kind, name },
        { $setOnInsert: { kind, name, active: true, ...extra } },
        { upsert: true },
      );
      // Fill fields that older seeds left empty (e.g. chemical units); never overwrite values.
      for (const [field, value] of Object.entries(extra))
        await CatalogItem.updateOne(
          { kind, name, [field]: { $exists: false } },
          { $set: { [field]: value } },
        );
    }
    // Older builds seeded generic checklist tasks. Turn those off once (only if never edited)
    // so the technician app shows the designed checklist. Nothing is deleted.
    if (!(await Setting.exists({ key: 'catalogDesignAligned' }))) {
      await CatalogItem.updateMany(
        {
          kind: 'CHECKLIST_TASK',
          version: 1,
          name: {
            $in: [
              'Test water pH',
              'Test free chlorine',
              'Check alkalinity',
              'Clean filter baskets',
              'Inspect pump and filtration',
              'Remove debris',
              'Before and after photos',
            ],
          },
        },
        { $set: { active: false } },
      );
      await Setting.updateOne(
        { key: 'catalogDesignAligned' },
        { $setOnInsert: { key: 'catalogDesignAligned', value: { at: new Date().toISOString() } } },
        { upsert: true },
      );
    }
    const plans = [
      {
        code: 'ESSENTIAL',
        name: 'Essential',
        annualPrice: 880,
        visitFrequency: 'FORTNIGHTLY',
        visitsPerYear: 26,
        description: 'Visits every two weeks for smaller residential pools.',
        inclusions: [
          'Fortnightly maintenance visit',
          'Water testing and chemical balancing',
          'Cleaning and filter basket checks',
          'Pure Pool app access with photos and logs',
        ],
      },
      {
        code: 'PRO',
        name: 'Pro',
        annualPrice: 2640,
        visitFrequency: 'WEEKLY',
        visitsPerYear: 52,
        description: 'Weekly visits. What most of our customers choose.',
        inclusions: [
          'Weekly maintenance visit',
          'Everything in Essential',
          'Equipment inspection and warranty tracking',
          'Same qualified technician every week',
        ],
      },
      {
        code: 'ELITE',
        name: 'Elite',
        annualPrice: 4400,
        visitFrequency: 'WEEKLY',
        visitsPerYear: 52,
        priorityResponse: true,
        description: 'Weekly visits with priority response.',
        inclusions: [
          'Weekly cleaning visit',
          'Water testing every visit',
          'Chemical top-ups',
          'Full equipment maintenance',
          'Dedicated technician',
          'Priority support',
          'Annual equipment audit',
        ],
      },
    ];
    for (const plan of plans)
      await Plan.updateOne(
        { code: plan.code },
        { $setOnInsert: { ...plan, active: true } },
        { upsert: true },
      );
    console.log('Default catalog and plans ready; existing values preserved.');
  }
  console.log('Database and core environment ready. Run npm run doctor for integration status.');
} catch (error) {
  // Provider/driver errors can contain connection details, so print only controlled messages.
  console.error(
    error.name === 'Error'
      ? error.message
      : `Setup failed (${error.name}). Check configuration with npm run doctor.`,
  );
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
