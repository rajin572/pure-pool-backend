import { CatalogItem, Plan, VisitReport, Equipment, StockItem } from '../models/index.js';
import { pick } from '../utils/object.js';
import { scheduleCalendar } from '../utils/visit-calendar.js';
import { AppError } from '../errors/app-error.js';
import { isOffice } from '../config/roles.js';
import { queryPage } from '../utils/pagination.js';
import { audit } from './shared/activity.js';
import { waterRanges } from './shared/water.js';
import { getPolicy } from './shared/policy.js';

const ITEM_FIELDS = [
  'name',
  'category',
  'sku',
  'unit',
  'unitPrice',
  'defaultQuantity',
  'minValue',
  'goodFrom',
  'goodTo',
  'maxValue',
  'sortOrder',
  'active',
  'metadata',
  'costPrice',
];

// Chemicals use a fixed unit list so the technician app never receives free-text units.
export const CHEMICAL_UNITS = ['kg', 'g', 'L', 'ml', 'tablets', 'units'];

function validateItem(kind, item) {
  if (kind === 'CHEMICAL' && item.unit !== undefined && !CHEMICAL_UNITS.includes(item.unit))
    throw new AppError(422, `Chemical unit must be one of ${CHEMICAL_UNITS.join(', ')}`);
  if (kind === 'WATER_RANGE') {
    const v = [item.minValue, item.goodFrom, item.goodTo, item.maxValue];
    if (v.some((x) => x !== undefined && !Number.isFinite(x)))
      throw new AppError(422, 'Water range values must be numbers');
    if (v.every(Number.isFinite) && !(v[0] <= v[1] && v[1] <= v[2] && v[2] <= v[3]))
      throw new AppError(422, 'Water range must satisfy lowest <= good from <= good to <= highest');
  }
}

export const catalog = (kind) => async (context) => {
  const filter = kind
    ? { kind, active: true }
    : context.query.kind
      ? { kind: context.query.kind }
      : {};
  if (!isOffice(context.user) || context.query.active === 'true') filter.active = true;
  if (context.query.category) filter.category = context.query.category;
  if (context.query.search)
    filter.name = new RegExp(context.query.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const { page, limit } = queryPage({ query: { limit: 100, ...context.query } });
  const [data, total] = await Promise.all([
    CatalogItem.find(filter)
      .select(isOffice(context.user) ? '+costPrice' : '')
      .sort({ kind: 1, sortOrder: 1, name: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    CatalogItem.countDocuments(filter),
  ]);
  return { data, meta: { page, limit, total } };
};

export const createCatalog = async (context) => {
  validateItem(context.body.kind, context.body);
  if (context.body.kind === 'CHECKLIST_TASK' && context.body.sortOrder === undefined)
    context.body.sortOrder =
      ((await CatalogItem.findOne({ kind: 'CHECKLIST_TASK' }).sort('-sortOrder'))?.sortOrder || 0) +
      1;
  const d = await CatalogItem.create({
    kind: context.body.kind,
    ...pick(context.body, ITEM_FIELDS),
  });
  await audit(context.user, 'CATALOG_CREATE', 'CatalogItem', d.id);
  return { data: d, created: true };
};

export const updateCatalog = async (context) => {
  const d = await CatalogItem.findById(context.params.id).select('+costPrice');
  if (!d) throw new AppError(404, 'Not found');
  validateItem(d.kind, { ...d.toObject(), ...context.body });
  const before = d.toObject();
  for (const k of ITEM_FIELDS) if (context.body[k] !== undefined) d[k] = context.body[k];
  d.version += 1;
  await d.save();
  await audit(context.user, 'CATALOG_UPDATE', 'CatalogItem', d.id, before, d.toObject());
  return { data: d };
};

// "Items already in use can be turned off but not deleted."
export const deleteCatalog = async (context) => {
  const d = await CatalogItem.findById(context.params.id);
  if (!d) throw new AppError(404, 'Not found');
  const inUse =
    (d.kind === 'CHECKLIST_TASK' && (await VisitReport.exists({ 'checklist.task': d.name }))) ||
    (d.kind === 'CHEMICAL' && (await VisitReport.exists({ 'chemicals.name': d.name }))) ||
    (d.kind === 'PART' && (await VisitReport.exists({ 'parts.name': d.name }))) ||
    (d.kind === 'EQUIPMENT_TYPE' && (await Equipment.exists({ type: d.name }))) ||
    (d.kind === 'EQUIPMENT_BRAND' && (await Equipment.exists({ brand: d.name })));
  if (inUse) throw new AppError(409, 'Item already used; turn it off instead of deleting');
  await d.deleteOne();
  await audit(context.user, 'CATALOG_DELETE', 'CatalogItem', d.id, d.toObject());
  return { data: { deleted: true } };
};

// Visit checklist arrows: saves the new order in one request.
export const reorderCatalog = async (context) => {
  const ids = context.body.ids;
  const items = await CatalogItem.find({ _id: { $in: ids } });
  if (items.length !== ids.length || new Set(items.map((i) => i.kind)).size !== 1)
    throw new AppError(422, 'ids must reference existing items of one kind');
  await CatalogItem.bulkWrite(
    ids.map((id, index) => ({
      updateOne: { filter: { _id: id }, update: { $set: { sortOrder: index + 1 } } },
    })),
  );
  return { data: await CatalogItem.find({ _id: { $in: ids } }).sort('sortOrder') };
};

// Everything the technician app needs to render the visit flow in one call.
export const fieldCatalog = async () => {
  const [items, ranges, labour] = await Promise.all([
    CatalogItem.find({ active: true }).sort({ kind: 1, sortOrder: 1, name: 1 }).lean(),
    waterRanges(),
    getPolicy('labourRate'),
  ]);
  const of = (kind) => items.filter((i) => i.kind === kind);
  return {
    data: {
      checklist: of('CHECKLIST_TASK'),
      chemicals: of('CHEMICAL'),
      parts: of('PART'),
      equipmentTypes: of('EQUIPMENT_TYPE'),
      equipmentBrands: of('EQUIPMENT_BRAND'),
      services: of('SERVICE'),
      waterRanges: ranges,
      chemicalUnits: CHEMICAL_UNITS,
      labourRate: labour.hourlyRateEUR,
    },
  };
};

export const listWaterRanges = async () => ({ data: await waterRanges() });

export const listPlans = async (context) => ({
  data: isOffice(context.user)
    ? await Plan.find({}).select('+costPrice +equipment').sort('annualPrice')
    : await Plan.find({ active: true }).sort('annualPrice'),
});

const PLAN_FIELDS = [
  'name',
  'description',
  'annualPrice',
  'instalmentPrice',
  'visitFrequency',
  'visitsPerYear',
  'priorityResponse',
  'inclusions',
  'taxRate',
  'active',
  'tagline',
  'visitCalendar',
  'extraClauses',
  'costPrice',
  'equipment',
];

// Each period with visits needs its months (or month names in its label), and no month may be in
// two periods: the visits are booked from this calendar when the plan is paid.
function checkCalendar(visitCalendar) {
  if (!visitCalendar?.some((r) => r.visits > 0)) return;
  if (!scheduleCalendar(visitCalendar))
    throw new AppError(
      422,
      'Visit calendar: give every period its months, and do not put a month in two periods',
    );
}

async function checkEquipment(equipment) {
  const ids = (equipment || []).map((e) => e.stockItemId);
  // One line per item (use the quantity for two of them): a sale takes each item out of stock once.
  if (new Set(ids.map(String)).size !== ids.length)
    throw new AppError(422, 'Each inventory item can be listed once; set its quantity instead');
  if (
    ids.length &&
    (await StockItem.countDocuments({ _id: { $in: ids } })) !== new Set(ids.map(String)).size
  )
    throw new AppError(422, 'Equipment must be items of the inventory');
}

export const createPlan = async (context) => {
  checkCalendar(context.body.visitCalendar);
  await checkEquipment(context.body.equipment);
  const plan = await Plan.create({
    code:
      context.body.code ||
      context.body.name
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '-')
        .replace(/^-|-$/g, ''),
    ...pick(context.body, PLAN_FIELDS),
  });
  await audit(context.user, 'PLAN_CREATE', 'Plan', plan.id);
  return { data: plan, created: true };
};

export const updatePlan = async (context) => {
  const p = await Plan.findById(context.params.id).select('+costPrice +equipment');
  if (!p) throw new AppError(404, 'Plan not found');
  checkCalendar(context.body.visitCalendar);
  await checkEquipment(context.body.equipment);
  const before = p.toObject();
  Object.assign(p, pick(context.body, PLAN_FIELDS));
  p.version += 1;
  await p.save();
  await audit(context.user, 'PLAN_UPDATE', 'Plan', p.id, before, p.toObject());
  return { data: p };
};
