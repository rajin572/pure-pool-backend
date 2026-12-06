import { startAutoAssignment } from './services/auto-assignment.service.js';
import mongoose from 'mongoose';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import jwt from 'jsonwebtoken';
import { app } from './app.js';
import { env, validateEnv } from './config/env.js';
import { Conversation, User } from './models/index.js';
import { setRealtime } from './services/shared/activity.js';
validateEnv();
await mongoose.connect(env.mongo, { serverSelectionTimeoutMS: 10000 });
const server = createServer(app);
const io = new Server(server, { cors: { origin: env.origins, methods: ['GET', 'POST'] } });
io.use(async (socket, next) => {
  try {
    const t = socket.handshake.auth?.token;
    const d = jwt.verify(t, env.jwtAccess, {
      algorithms: ['HS256'],
      issuer: 'pure-pool',
      audience: 'pure-pool-api',
    });
    if (d.type !== 'access') throw Error('Invalid token');
    const user = await User.findById(d.sub).select('+tokenVersion');
    if (
      !user ||
      (d.ver || 0) !== (user.tokenVersion || 0) ||
      ['SUSPENDED', 'REJECTED'].includes(user.accountStatus)
    )
      throw Error('Unavailable');
    socket.user = user;
    socket.tokenClaims = d;
    next();
  } catch {
    next(new Error('Unauthorized'));
  }
});
io.on('connection', (socket) => {
  socket.use(async (packet, next) => {
    try {
      const user = await User.findById(socket.user.id).select('+tokenVersion');
      if (
        !user ||
        ['SUSPENDED', 'REJECTED'].includes(user.accountStatus) ||
        (socket.tokenClaims.ver || 0) !== (user.tokenVersion || 0) ||
        socket.tokenClaims.exp * 1000 <= Date.now()
      )
        throw Error('Unauthorized');
      socket.user = user;
      next();
    } catch {
      socket.disconnect(true);
      next(new Error('Unauthorized'));
    }
  });
  socket.join(`user:${socket.user.id}`);
  if (['ADMIN', 'MANAGER', 'BACK_OFFICE'].includes(socket.user.role)) socket.join('office');
  socket.on('conversation:join', async (id, ack) => {
    try {
      const c = await Conversation.findById(id);
      if (
        !c ||
        !(
          c.participants.some((x) => String(x) === String(socket.user.id)) ||
          ['ADMIN', 'MANAGER', 'BACK_OFFICE'].includes(socket.user.role)
        )
      )
        throw Error('Forbidden');
      socket.join(`conversation:${id}`);
      ack?.({ success: true });
    } catch {
      ack?.({ success: false });
    }
  });
  socket.on('conversation:leave', (id) => socket.leave(`conversation:${id}`));
});
app.set('io', io);
setRealtime(io);
let assignmentWorker;
server.listen(env.port, () => {
  console.log(`Pure Pool API listening at http://localhost:${server.address().port}`);
  assignmentWorker = startAutoAssignment({
    generationEnabled: env.autoVisitGenerationEnabled,
    housekeepingEnabled: env.housekeepingEnabled,
  });
});
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close();
  io.close();
  await assignmentWorker?.stop();
  await mongoose.disconnect();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
