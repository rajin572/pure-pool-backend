import { CatalogItem } from '../../models/index.js';

// Prices and services > Water ranges. Used by Back Office, technician app and customer app.
export const DEFAULT_WATER_RANGES = {
  ph: { name: 'pH', unit: '', min: 6.8, goodFrom: 7.2, goodTo: 7.6, max: 8.2 },
  chlorine: { name: 'Chlorine', unit: 'ppm', min: 0, goodFrom: 1, goodTo: 2, max: 5 },
  alkalinity: { name: 'Alkalinity', unit: 'ppm', min: 40, goodFrom: 80, goodTo: 120, max: 200 },
  temperature: { name: 'Temperature', unit: '°C', min: 5, goodFrom: 22, goodTo: 28, max: 40 },
};

export const readingKey = (name) => {
  const n = String(name || '')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  if (n.startsWith('ph')) return 'ph';
  if (n.includes('chlor')) return 'chlorine';
  if (n.includes('alkal')) return 'alkalinity';
  if (n.startsWith('temp')) return 'temperature';
  return n;
};

export async function waterRanges(session) {
  const items = await CatalogItem.find({ kind: 'WATER_RANGE', active: true }).session(
    session || null,
  );
  const ranges = { ...DEFAULT_WATER_RANGES };
  for (const item of items) {
    const key = readingKey(item.name);
    const base = ranges[key] || { name: item.name, unit: item.unit || '' };
    ranges[key] = {
      ...base,
      name: item.name,
      unit: item.unit ?? base.unit,
      min: item.minValue ?? base.min,
      goodFrom: item.goodFrom ?? base.goodFrom,
      goodTo: item.goodTo ?? base.goodTo,
      max: item.maxValue ?? base.max,
      catalogItemId: item.id,
    };
  }
  return ranges;
}

// GOOD inside the good band, WARNING between the band and the lowest/highest, BAD outside.
export function evaluateReading(range, value) {
  if (!range || !Number.isFinite(value)) return { status: 'UNKNOWN' };
  if (value >= range.goodFrom && value <= range.goodTo) return { status: 'GOOD' };
  const direction = value < range.goodFrom ? 'LOW' : 'HIGH';
  const bad =
    (Number.isFinite(range.min) && value < range.min) ||
    (Number.isFinite(range.max) && value > range.max);
  return { status: bad ? 'BAD' : 'WARNING', direction };
}

export function evaluateReadings(readings = [], ranges = DEFAULT_WATER_RANGES) {
  return readings.map((r) => {
    const key = readingKey(r.name);
    const range = ranges[key];
    return {
      key,
      name: r.name,
      value: r.value,
      unit: r.unit || range?.unit || '',
      range: range
        ? { min: range.min, goodFrom: range.goodFrom, goodTo: range.goodTo, max: range.max }
        : null,
      ...evaluateReading(range, Number(r.value)),
    };
  });
}
