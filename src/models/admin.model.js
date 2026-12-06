import { create, ref, str, O, snap } from './schema.js';

export const AuditLog = create(
  'AuditLog',
  {
    actorId: ref('User'),
    action: str(true),
    entity: str(true),
    entityId: O,
    before: snap,
    after: snap,
    metadata: snap,
  },
  [[{ entity: 1, entityId: 1, createdAt: -1 }, {}]],
);

export const Setting = create('Setting', {
  key: { ...str(true), unique: true },
  value: snap,
  updatedBy: ref('User'),
});

// Atomic yearly sequences for human-readable numbers (INV-2026-0001, QT-2026-0001 ...).
export const Counter = create('Counter', {
  _id: { type: String, required: true },
  seq: { type: Number, default: 0 },
});
