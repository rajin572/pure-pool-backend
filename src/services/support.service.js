import { isOffice } from '../config/roles.js';
import {
  Conversation,
  User,
  Message,
  Visit,
  Invoice,
  Contract,
  Pool,
  Equipment,
  Notification,
} from '../models/index.js';
import { AppError } from '../errors/app-error.js';
import { notify, emitTo } from './shared/activity.js';
import { env } from '../config/env.js';
import OpenAI from 'openai';
import { matchesFileType } from '../utils/files.js';
import { v2 as cloudinary } from 'cloudinary';
import { mkdirSync, createWriteStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { list } from './shared/list.js';

export const conversations = async (context) => {
  const filter = isOffice(context.user)
    ? context.query.mine === 'true'
      ? { participants: context.user._id }
      : {}
    : { participants: context.user._id };
  if (context.query.kind) filter.kind = { $in: context.query.kind.split(',') };
  const rows = await Conversation.find(filter)
    .sort({ lastMessageAt: -1, updatedAt: -1 })
    .limit(100)
    .populate('participants', 'name role avatarUrl');
  const ids = rows.map((c) => c._id);
  const [lastMessages, unread] = await Promise.all([
    Message.aggregate([
      { $match: { conversationId: { $in: ids } } },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: '$conversationId',
          text: { $first: '$text' },
          at: { $first: '$createdAt' },
          senderId: { $first: '$senderId' },
        },
      },
    ]),
    Message.aggregate([
      { $match: { conversationId: { $in: ids }, readBy: { $ne: context.user._id } } },
      { $group: { _id: '$conversationId', n: { $sum: 1 } } },
    ]),
  ]);
  const last = new Map(lastMessages.map((m) => [String(m._id), m]));
  const counts = new Map(unread.map((u) => [String(u._id), u.n]));
  // Messages page sections: technicians, groups and customer chats.
  const section = (c) => {
    if (c.kind === 'GROUP') return 'GROUPS';
    if (['CUSTOMER_SUPPORT', 'AI_SUPPORT'].includes(c.kind)) return 'CUSTOMER_CHATS';
    return c.participants.some((p) => p.role === 'CUSTOMER') ? 'CUSTOMER_CHATS' : 'TECHNICIANS';
  };
  const data = rows.map((c) => {
    const others = c.participants.filter((p) => String(p._id) !== String(context.user._id));
    return {
      ...c.toObject(),
      section: section(c),
      title: c.name || others.map((p) => p.name).join(', ') || 'Conversation',
      lastMessage: last.get(String(c._id)) || null,
      unreadCount: counts.get(String(c._id)) || 0,
    };
  });
  return { data, meta: { unreadTotal: data.reduce((n, c) => n + c.unreadCount, 0) } };
};

// Tells every participant's apps that a chat's last message or unread state changed.
const emitConversationUpdated = async (c) => {
  const lastMessage = await Message.findOne({ conversationId: c._id })
    .sort('-createdAt')
    .select('text createdAt senderId source');
  for (const userId of c.participants.map((p) => String(p._id || p))) {
    const unreadCount = await Message.countDocuments({
      conversationId: c._id,
      readBy: { $ne: userId },
    });
    emitTo(`user:${userId}`, 'conversation:updated', {
      conversationId: c.id,
      kind: c.kind,
      status: c.status,
      handledBy: c.handledBy,
      lastMessageAt: c.lastMessageAt,
      lastMessage: lastMessage
        ? {
            text: lastMessage.text,
            at: lastMessage.createdAt,
            senderId: lastMessage.senderId,
            source: lastMessage.source,
          }
        : null,
      unreadCount,
    });
  }
};

const officeAgent = () =>
  User.findOne({
    role: { $in: ['ADMIN', 'MANAGER', 'BACK_OFFICE'] },
    accountStatus: 'APPROVED',
  }).select('_id');

export const createConversation = async (context) => {
  context.body.kind ??= 'DIRECT';
  if (!['DIRECT', 'GROUP', 'CUSTOMER_SUPPORT', 'AI_SUPPORT'].includes(context.body.kind))
    throw new AppError(422, 'Invalid conversation kind');
  let participants = [...new Set([String(context.user.id), ...(context.body.participants || [])])];
  if (!isOffice(context.user) && ['AI_SUPPORT', 'CUSTOMER_SUPPORT'].includes(context.body.kind))
    participants = [String(context.user.id)];
  // A technician with no participants opens (or reopens) one chat with the office team.
  if (
    context.user.role === 'TECHNICIAN' &&
    context.body.kind === 'DIRECT' &&
    participants.length === 1
  ) {
    const staff = await User.find({
      role: { $in: ['ADMIN', 'MANAGER', 'BACK_OFFICE'] },
      accountStatus: 'APPROVED',
    })
      .select('_id')
      .limit(50);
    const open = await Conversation.findOne({
      kind: 'DIRECT',
      status: 'OPEN',
      $and: [
        { participants: context.user._id },
        { participants: { $in: staff.map((x) => x._id) } },
      ],
    }).sort('-lastMessageAt');
    if (open) return { data: open };
    if (!staff.length) throw new AppError(503, 'No office staff available');
    participants.push(String((await officeAgent()).id));
  }
  if (context.body.kind === 'GROUP' && !isOffice(context.user))
    throw new AppError(403, 'Group creation is restricted');
  if (context.body.kind === 'GROUP' && !context.body.name?.trim())
    throw new AppError(422, 'Group name required');
  if (context.body.kind === 'AI_SUPPORT' && context.user.role !== 'CUSTOMER')
    throw new AppError(403, 'AI customer chat only');
  if (context.body.kind === 'CUSTOMER_SUPPORT' && context.user.role === 'CUSTOMER') {
    const open = await Conversation.findOne({
      kind: 'CUSTOMER_SUPPORT',
      participants: context.user._id,
      status: 'OPEN',
    });
    if (open) return { data: open };
    participants.push(
      ...(
        await User.find({
          role: { $in: ['ADMIN', 'MANAGER', 'BACK_OFFICE'] },
          accountStatus: 'APPROVED',
        }).limit(1)
      ).map((x) => String(x.id)),
    );
  }
  if (context.body.kind === 'DIRECT' && participants.length !== 2)
    throw new AppError(422, 'Direct messages require two participants');
  if (
    participants.length > 1 &&
    (await User.countDocuments({ _id: { $in: participants } })) !== participants.length
  )
    throw new AppError(422, 'Unknown participant');
  if (['CUSTOMER', 'TECHNICIAN'].includes(context.user.role) && context.body.kind === 'DIRECT') {
    const other = await User.findById(participants.find((x) => x !== String(context.user.id)));
    const officeUser = other && ['ADMIN', 'MANAGER', 'BACK_OFFICE'].includes(other.role);
    // A customer may message the technician who services their pool (and vice versa).
    const linked =
      other &&
      ((context.user.role === 'CUSTOMER' &&
        other.role === 'TECHNICIAN' &&
        (await Visit.exists({ customerId: context.user._id, technicianId: other._id }))) ||
        (context.user.role === 'TECHNICIAN' &&
          other.role === 'CUSTOMER' &&
          (await Visit.exists({ customerId: other._id, technicianId: context.user._id }))));
    if (!officeUser && !linked)
      throw new AppError(403, 'You can message the office or the technician assigned to your pool');
  }
  if (context.body.kind === 'DIRECT') {
    const existing = await Conversation.findOne({
      kind: 'DIRECT',
      participants: { $all: participants, $size: 2 },
    });
    if (existing) return { data: existing };
  }
  const c = await Conversation.create({
    kind: context.body.kind || 'DIRECT',
    name: context.body.name || '',
    participants,
    handledBy: context.body.kind === 'AI_SUPPORT' ? 'AI' : 'HUMAN',
  });
  await emitConversationUpdated(c);
  return { data: c, created: true };
};

// Group details: rename and manage members (office only).
export const updateConversation = async (context) => {
  const c = await Conversation.findById(context.params.id);
  if (!c) throw new AppError(404, 'Conversation not found');
  if (!isOffice(context.user)) throw new AppError(403, 'Office only');
  if (c.kind !== 'GROUP' && (context.body.addParticipants || context.body.removeParticipants))
    throw new AppError(409, 'Only group members can be changed');
  if (context.body.name !== undefined) c.name = context.body.name;
  if (context.body.status) c.status = context.body.status;
  for (const id of context.body.addParticipants || []) {
    if (!(await User.exists({ _id: id }))) throw new AppError(422, 'Unknown participant');
    c.participants.addToSet(id);
  }
  for (const id of context.body.removeParticipants || []) c.participants.pull(id);
  await c.save();
  await emitConversationUpdated(c);
  return { data: await c.populate('participants', 'name role avatarUrl') };
};

export const markConversationRead = async (context) => {
  const c = await Conversation.findById(context.params.id);
  if (!c) throw new AppError(404, 'Conversation not found');
  if (!canAccess(context.user, c)) throw new AppError(403, 'Forbidden');
  const result = await Message.updateMany(
    { conversationId: c._id, readBy: { $ne: context.user._id } },
    { $addToSet: { readBy: context.user._id } },
  );
  emitTo(`conversation:${c.id}`, 'conversation:read', {
    conversationId: c.id,
    userId: context.user.id,
  });
  if (result.modifiedCount) await emitConversationUpdated(c);
  return { data: { marked: result.modifiedCount } };
};

export const conversationMessages = async (context) => {
  const c = await Conversation.findById(context.params.id);
  if (!c) throw new AppError(404, 'Conversation not found');
  if (!canAccess(context.user, c)) throw new AppError(403, 'Forbidden');
  const filter = { conversationId: c.id };
  if (context.query.before) {
    const before = new Date(context.query.before);
    if (Number.isNaN(before.getTime())) throw new AppError(422, 'Invalid before');
    filter.createdAt = { $lt: before };
  }
  const limit = Math.min(100, Math.max(1, Number(context.query.limit) || 50));
  const rows = await Message.find(filter)
    .sort('-createdAt')
    .limit(limit)
    .populate('senderId', 'name role avatarUrl');
  return {
    data: rows,
    meta: {
      conversation: await c.populate('participants', 'name role avatarUrl'),
      hasMore: rows.length === limit,
    },
  };
};

const canAccess = (u, c) => isOffice(u) || c.participants.some((x) => String(x) === String(u.id));

export const sendMessage = async (context) => {
  const c = await Conversation.findById(context.params.id);
  if (!c || c.status === 'CLOSED') throw new AppError(404, 'Conversation unavailable');
  if (!canAccess(context.user, c)) throw new AppError(403, 'Forbidden');
  const m = await Message.create({
    conversationId: c.id,
    senderId: context.user.id,
    text: context.body.text,
    attachments: context.body.attachments || [],
    source: 'HUMAN',
    readBy: [context.user.id],
  });
  c.lastMessageAt = m.createdAt;
  await c.save();
  context.io?.to(`conversation:${c.id}`).emit('message:new', { conversationId: c.id, message: m });
  await emitConversationUpdated(c);
  for (const id of c.participants.filter((x) => String(x) !== String(context.user.id)))
    await notify(
      id,
      'MESSAGE',
      'New message',
      context.body.text.slice(0, 100),
      'Conversation',
      c.id,
    );
  return { data: m, created: true };
};

export const handoff = async (context) => {
  const c = await Conversation.findById(context.params.id);
  if (!c) throw new AppError(404, 'Not found');
  if (!canAccess(context.user, c)) throw new AppError(403, 'Forbidden');
  if (c.kind !== 'AI_SUPPORT') throw new AppError(409, 'Not an AI thread');
  const agent = await User.findOne({
    role: { $in: ['BACK_OFFICE', 'MANAGER', 'ADMIN'] },
    accountStatus: 'APPROVED',
  });
  if (!agent) throw new AppError(503, 'No support agent available');
  if (c.handledBy === 'HUMAN') return { data: c };
  c.handledBy = 'HUMAN';
  c.assignedStaffId = agent.id;
  c.participants.addToSet(agent.id);
  c.lastMessageAt = new Date();
  await c.save();
  // Messages page banner: the chat was started by the app's assistant and handed over.
  const lastQuestion = await Message.findOne({ conversationId: c.id, source: 'HUMAN' }).sort(
    '-createdAt',
  );
  await Message.create({
    conversationId: c.id,
    source: 'SYSTEM',
    text:
      "This conversation was started with the app's support assistant, which handed it over to the office." +
      (lastQuestion ? ` Last customer message: "${lastQuestion.text.slice(0, 300)}"` : ''),
  });
  await notify(
    agent.id,
    'AI_HANDOFF',
    'Customer needs assistance',
    'Open support conversation',
    'Conversation',
    c.id,
  );
  await emitConversationUpdated(c);
  return { data: c };
};

export const aiReply = async (context) => {
  const c = await Conversation.findById(context.params.id);
  if (!c || c.kind !== 'AI_SUPPORT' || c.handledBy !== 'AI')
    throw new AppError(409, 'AI chat not active');
  if (!canAccess(context.user, c)) throw new AppError(403, 'Forbidden');
  if (!env.openaiKey) throw new AppError(503, 'AI provider not configured');
  const prompt = context.body.text.trim();
  if (!prompt) throw new AppError(422, 'Message required');
  const entry = await Message.create({
    conversationId: c.id,
    senderId: context.user.id,
    text: prompt,
    source: 'HUMAN',
  });
  const toolData = {
    nextVisits: await Visit.find({
      customerId: context.user.id,
      scheduledAt: { $gte: new Date() },
      status: { $in: ['SCHEDULED', 'ASSIGNED'] },
    })
      .sort('scheduledAt')
      .limit(5)
      .select('scheduledAt status type poolId')
      .lean(),
    invoices: await Invoice.find({ customerId: context.user.id })
      .sort('-createdAt')
      .limit(8)
      .select('number status total currency dueAt')
      .lean(),
    contracts: await Contract.find({ customerId: context.user.id })
      .sort('-createdAt')
      .limit(5)
      .select('status startsAt endsAt kind')
      .lean(),
    pools: await Pool.find({ customerId: context.user.id })
      .select('name status maintenanceActive maintenanceEndAt')
      .lean(),
    warranties: await Equipment.find({
      poolId: { $in: await Pool.distinct('_id', { customerId: context.user.id }) },
    })
      .select('type brand model warrantyEndsAt')
      .limit(20)
      .lean(),
  };
  const history = await Message.find({ conversationId: c.id }).sort('-createdAt').limit(12).lean();
  const messages = [
    {
      role: 'system',
      content:
        'You are Pure Pool customer support. Use only the JSON records supplied as customer-specific facts. Never fabricate visits, payments, warranty, contract status or emergency dispatch. Never promise or perform changes. For urgent leaks/electrical hazards, tell customer to use emergency support and seek appropriate immediate safety assistance. If data is absent, say you cannot verify and suggest human handoff. Avoid medical/chemical dosing instructions beyond general safety. Reply in user language.',
    },
    { role: 'system', content: JSON.stringify(toolData).slice(0, 18000) },
    ...history.reverse().map((m) => ({
      role: m.source === 'AI' ? 'assistant' : 'user',
      content: m.text,
    })),
  ];
  const client = new OpenAI({ apiKey: env.openaiKey });
  const ans = await client.chat.completions.create({
    model: env.openaiModel,
    messages,
    temperature: 0.2,
    max_tokens: 400,
  });
  const text =
    ans.choices[0]?.message?.content || 'I cannot answer right now. Please contact support.';
  const m = await Message.create({ conversationId: c.id, text, source: 'AI' });
  c.lastMessageAt = new Date();
  await c.save();
  await emitConversationUpdated(c);
  return { data: { userMessage: entry, reply: m } };
};

export const storeUploads = async (context) => {
  if (!context.files?.length) throw new AppError(422, 'No files uploaded');
  if (context.body.poolId) {
    const p = await Pool.findById(context.body.poolId);
    if (!p) throw new AppError(404, 'Pool not found');
    if (
      !isOffice(context.user) &&
      String(p.customerId) !== String(context.user.id) &&
      !(await Visit.exists({ poolId: p.id, technicianId: context.user.id }))
    )
      throw new AppError(403, 'Pool access denied');
  }
  if (process.env.STORAGE_DRIVER !== 'cloudinary' && env.nodeEnv !== 'development')
    throw new AppError(503, 'Configure Cloudinary storage outside development');
  for (const f of context.files)
    if (!matchesFileType(f.buffer, f.mimetype))
      throw new AppError(415, 'File content does not match declared type');
  const results = [];
  for (const f of context.files) {
    if (process.env.STORAGE_DRIVER === 'cloudinary') {
      if (!process.env.CLOUDINARY_CLOUD_NAME) throw new AppError(503, 'Cloudinary not configured');
      cloudinary.config({
        cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
        api_key: process.env.CLOUDINARY_API_KEY,
        api_secret: process.env.CLOUDINARY_API_SECRET,
        secure: true,
      });
      const resource_type = f.mimetype === 'application/pdf' ? 'raw' : 'image';
      const result = await new Promise((resolve, reject) => {
        const s = cloudinary.uploader.upload_stream(
          { folder: 'pure-pool', resource_type },
          (err, data) => (err ? reject(err) : resolve(data)),
        );
        s.end(f.buffer);
      });
      results.push({
        url: result.secure_url,
        publicId: result.public_id,
        mimeType: f.mimetype,
        size: f.size,
      });
    } else {
      mkdirSync(env.uploadDir, { recursive: true });
      const ext =
        f.mimetype === 'application/pdf'
          ? '.pdf'
          : f.mimetype === 'image/png'
            ? '.png'
            : f.mimetype === 'image/webp'
              ? '.webp'
              : '.jpg';
      const name = `${randomUUID()}${ext}`;
      const loc = path.join(env.uploadDir, name);
      await new Promise((resolve, reject) => {
        const s = createWriteStream(loc, { flags: 'wx' });
        s.on('error', reject);
        s.on('finish', resolve);
        s.end(f.buffer);
      });
      results.push({
        url: `/uploads/${name}`,
        mimeType: f.mimetype,
        size: f.size,
      });
    }
  }
  return { data: results, created: true };
};

export const notifications = async (context) => {
  const filter = { userId: context.user.id };
  if (context.query.unread === 'true') filter.readAt = null;
  const result = await list(Notification, filter, context);
  result.meta.unread = await Notification.countDocuments({ userId: context.user.id, readAt: null });
  return result;
};

export const unreadNotificationCount = async (context) => ({
  data: { unread: await Notification.countDocuments({ userId: context.user.id, readAt: null }) },
});

export const readAllNotifications = async (context) => {
  const result = await Notification.updateMany(
    { userId: context.user.id, readAt: null },
    { $set: { readAt: new Date() } },
  );
  return { data: { marked: result.modifiedCount } };
};

export const readNotification = async (context) => {
  const n = await Notification.findOneAndUpdate(
    { _id: context.params.id, userId: context.user.id },
    { readAt: new Date() },
    { new: true },
  );
  if (!n) throw new AppError(404, 'Notification not found');
  return { data: n };
};
