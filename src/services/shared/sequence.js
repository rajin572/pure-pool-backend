import { Counter } from '../../models/index.js';

// Human-readable yearly numbers, e.g. INV-2026-0131, QT-2026-0089, SR-2026-0163.
// The counter increment is atomic, so concurrent requests never receive the same number.
export async function nextNumber(prefix, { session, pad = 4, date = new Date() } = {}) {
  const year = date.getUTCFullYear();
  const key = `${prefix}-${year}`;
  const counter = await Counter.findOneAndUpdate(
    { _id: key },
    { $inc: { seq: 1 } },
    { upsert: true, new: true, session },
  );
  return `${prefix}-${year}-${String(counter.seq).padStart(pad, '0')}`;
}

// Employee codes are not yearly (PT-001, PT-002 ...).
export async function nextEmployeeCode({ session } = {}) {
  const counter = await Counter.findOneAndUpdate(
    { _id: 'PT' },
    { $inc: { seq: 1 } },
    { upsert: true, new: true, session },
  );
  return `PT-${String(counter.seq).padStart(3, '0')}`;
}
