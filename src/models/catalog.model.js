import { create, str, money, state, snap } from './schema.js';

export const Plan = create('Plan', {
  name: str(true),
  code: { ...str(true), unique: true },
  annualPrice: money,
  currency: { type: String, default: 'EUR' },
  description: String,
  visitFrequency: state(['WEEKLY', 'FORTNIGHTLY', 'CUSTOM'], 'WEEKLY'),
  visitsPerYear: { type: Number, min: 0, default: 52 },
  priorityResponse: { type: Boolean, default: false },
  inclusions: [String],
  taxRate: { type: Number, min: 0, max: 100, default: 21 },
  active: { type: Boolean, default: true },
  version: { type: Number, default: 1 },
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
});
