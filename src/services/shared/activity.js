import { AuditLog, Notification, User } from '../../models/index.js';

// Socket.IO server registered by server.js; services stay free of HTTP/Express objects.
let realtime = null;
export const setRealtime = (io) => {
  realtime = io;
};
export const emitTo = (room, event, payload) => {
  try {
    realtime?.to(room).emit(event, payload);
  } catch {
    // Real-time delivery is best effort; the stored notification remains the source of truth.
  }
};

export const audit = async (
  actor,
  action,
  entity,
  entityId,
  before = {},
  after = {},
  metadata = {},
  session,
) =>
  new AuditLog({
    actorId: actor?._id || actor,
    action,
    entity,
    entityId,
    before,
    after,
    metadata,
  }).save({ session });

export const notify = async (
  userId,
  kind,
  title,
  body = '',
  resourceType = '',
  resourceId,
  session,
) => {
  if (!userId) return undefined;
  const saved = await new Notification({
    userId,
    kind,
    title,
    body,
    resourceType,
    resourceId,
  }).save({ session });
  emitTo(`user:${userId}`, 'notification:new', saved);
  return saved;
};

export const officeUserIds = async (session) =>
  (
    await User.find({
      role: { $in: ['ADMIN', 'MANAGER', 'BACK_OFFICE'] },
      accountStatus: 'APPROVED',
    })
      .select('_id')
      .limit(50)
      .session(session || null)
  ).map((u) => u.id);

// Notifies every active office user (Back Office "Needs your attention" items).
export const notifyOffice = async (kind, title, body, resourceType, resourceId, session) => {
  const ids = await officeUserIds(session);
  for (const id of ids) await notify(id, kind, title, body, resourceType, resourceId, session);
  emitTo('office', 'office:alert', { kind, title, body, resourceType, resourceId });
  return ids.length;
};
