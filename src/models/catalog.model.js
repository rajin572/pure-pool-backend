import { create, str, money, state, snap, ref } from './schema.js';

export const Plan = create('Plan', {
  name: str(true),
  code: { ...str(true), unique: true },
  annualPrice: money,
  // Net yearly price when paid in instalments ("Pagos fraccionados", client 23 Dec 2026); 0 = the
  // plan is not offered in instalments.
  instalmentPrice: money,
  currency: { type: String, default: 'EUR' },
  description: String,
  visitFrequency: state(['WEEKLY', 'FORTNIGHTLY', 'CUSTOM'], 'WEEKLY'),
  visitsPerYear: { type: Number, min: 0, default: 52 },
  priorityResponse: { type: Boolean, default: false },
  inclusions: [String],
  taxRate: { type: Number, min: 0, max: 100, default: 21 },
  active: { type: Boolean, default: true },
  version: { type: Number, default: 1 },
  // Terms page of the quote PDF (client document, 22 December 2026).
  tagline: String,
  // Months are 1-12; a period may wrap the year end (e.g. 11 -> 2). Visits are spread evenly inside
  // each period when the plan is paid (client 23 Dec 2026).
  visitCalendar: [
    { _id: false, period: String, visits: Number, fromMonth: Number, toMonth: Number },
  ],
  extraClauses: [{ _id: false, title: String, text: String }],
  // Cost side (Prices and services > Costs): own cost per sale, net of VAT, besides the
  // stock equipment below, which is costed at its average purchase price. Office only: never
  // selected unless asked for ('+costPrice +equipment').
  costPrice: { ...money, select: false },
  equipment: {
    type: [{ _id: false, stockItemId: ref('StockItem'), quantity: Number }],
    select: false,
  },
});

export const CatalogItem = create('CatalogItem', {
  kind: state(
    [
      'SERVICE',
      'PART',
      'CHEMICAL',
      'EQUIPMENT_TYPE',
      'EQUIPMENT_BRAND',
      'CHECKLIST_TASK',
      'WATER_RANGE',
    ],
    'SERVICE',
  ),
  name: str(true),
  category: String,
  sku: String,
  unit: String,
  unitPrice: money,
  defaultQuantity: Number,
  minValue: Number,
  goodFrom: Number,
  goodTo: Number,
  maxValue: Number,
  sortOrder: { type: Number, default: 0 },
  active: { type: Boolean, default: true },
  version: { type: Number, default: 1 },
  metadata: snap,
  costPrice: { ...money, select: false },
});

// Inventory (ozone generators, pH dosing pumps...). `quantity` may go below zero when a sale is
// recorded before the stock arrives; `averageCost` is the weighted purchase price.
export const StockItem = create('StockItem', {
  name: str(true),
  sku: String,
  quantity: { type: Number, default: 0 },
  averageCost: money,
  active: { type: Boolean, default: true },
});

export const StockMovement = create(
  'StockMovement',
  {
    stockItemId: ref('StockItem', true),
    type: state(['IN', 'OUT', 'ADJUST'], 'IN'),
    quantity: { type: Number, required: true },
    unitCost: money,
    note: String,
    contractId: ref('Contract'),
    createdBy: ref('User'),
  },
  [
    [{ stockItemId: 1, createdAt: -1 }, {}],
    // One automatic deduction per contract and item.
    [
      { contractId: 1, stockItemId: 1 },
      { unique: true, partialFilterExpression: { contractId: { $type: 'objectId' } } },
    ],
  ],
);
