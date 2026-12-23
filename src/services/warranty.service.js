import mongoose from 'mongoose';
import { poolAccess, office } from './shared/access.js';
import { WarrantyClaim, Equipment, Visit, Pool } from '../models/index.js';
import { AppError } from '../errors/app-error.js';
import { audit, notify, notifyOffice } from './shared/activity.js';
import { isOffice } from '../config/roles.js';
import { nextNumber } from './shared/sequence.js';
import { queryPage } from '../utils/pagination.js';

/*
 * Warranty tab (client 23 Dec 2026): when a machine fails, anyone (customer, technician, installer
 * or office) opens a claim with what happened and photos; the office reviews it and decides. The
 * machine's model, serial number and warranty end (3 years from installation) are copied onto the
 * claim, so the decision stays readable even if the machine record changes later.
 */

const OPEN = ['OPEN', 'IN_REVIEW', 'APPROVED'];
// Office decisions: which status may follow which.
const NEXT = {
  OPEN: ['IN_REVIEW', 'APPROVED', 'REJECTED'],
  IN_REVIEW: ['APPROVED', 'REJECTED'],
  APPROVED: ['RESOLVED', 'REJECTED'],
  REJECTED: ['IN_REVIEW'],
  RESOLVED: [],
};
const STATUS_TEXT = {
  OPEN: 'received',
  IN_REVIEW: 'being reviewed',
  APPROVED: 'approved: covered by the warranty',
  REJECTED: 'not covered by the warranty',
  RESOLVED: 'resolved',
};

// Pools a technician or installer works on: those of their visits.
async function technicianPools(user) {
  return Visit.distinct('poolId', { technicianId: user._id });
}

async function claimAccess(user, claim) {
  if (isOffice(user)) return;
  const opener = String(claim.openedBy?._id || claim.openedBy);
  if (user.role === 'CUSTOMER') {
    // The pool's owner, or a contact of the property who opened it.
    if (String(claim.customerId?._id || claim.customerId) === String(user._id)) return;
    if (opener === String(user._id)) return;
    throw new AppError(403, 'Forbidden');
  }
  if (user.role === 'TECHNICIAN') {
    if (opener === String(user._id)) return;
    const pools = (await technicianPools(user)).map(String);
    if (pools.includes(String(claim.poolId?._id || claim.poolId))) return;
  }
  throw new AppError(403, 'Forbidden');
}

export const createClaim = async (context) => {
  const b = context.body;
  const pool = await poolAccess(context.user, b.poolId);
  let machine = null;
  if (b.equipmentId) {
    machine = await Equipment.findOne({ _id: b.equipmentId, poolId: pool._id });
    if (!machine) throw new AppError(422, 'This machine is not on this pool');
    const open = await WarrantyClaim.findOne({
      equipmentId: machine._id,
      status: { $in: OPEN },
    }).select('number');
    if (open)
      throw new AppError(
        409,
        `This machine already has an open warranty claim (${open.number})`,
        'CLAIM_OPEN',
      );
  } else if (!b.machine?.trim()) throw new AppError(422, 'Choose the machine or write which one');
  const now = new Date();
  const warrantyEndsAt = machine?.warrantyEndsAt;
  const claim = await WarrantyClaim.create({
    number: await nextNumber('WAR'),
    poolId: pool._id,
    customerId: pool.customerId,
    equipmentId: machine?._id,
    machine: machine ? [machine.type, machine.brand].filter(Boolean).join(' · ') : b.machine.trim(),
    model: machine?.model || b.model?.trim() || undefined,
    serialNumber: machine?.serialNumber || b.serialNumber?.trim() || undefined,
    installedAt: machine?.installedAt,
    warrantyEndsAt,
    withinWarranty: warrantyEndsAt ? new Date(warrantyEndsAt) >= now : null,
    description: b.description.trim(),
    photos: b.photos || [],
    status: 'OPEN',
    openedBy: context.user._id,
    openedByRole: context.user.role,
    events: [{ type: 'OPENED', status: 'OPEN', at: now, by: context.user._id }],
  });
  if (machine && machine.status === 'ACTIVE')
    await Equipment.updateOne(
      { _id: machine._id, status: 'ACTIVE' },
      { $set: { status: 'REPAIR_NEEDED' } },
    );
  await notifyOffice(
    'WARRANTY_CLAIM',
    'New warranty claim',
    `${claim.number}: ${claim.machine} at ${pool.name}`,
    'WarrantyClaim',
    claim._id,
  );
  if (context.user.role !== 'CUSTOMER')
    await notify(
      pool.customerId,
      'WARRANTY_CLAIM',
      'Warranty claim opened',
      `${claim.number}: ${claim.machine}. We will keep you informed.`,
      'WarrantyClaim',
      claim._id,
    );
  await audit(context.user, 'WARRANTY_CLAIM_CREATE', 'WarrantyClaim', claim.id);
  return { data: claim, created: true };
};

export const claims = async (context) => {
  const q = context.query;
  // Ids are cast here: `aggregate` (the counts) does not cast strings to ObjectIds.
  const oid = (v, name) => {
    if (!mongoose.isValidObjectId(String(v))) throw new AppError(422, `Invalid ${name}`);
    return new mongoose.Types.ObjectId(String(v));
  };
  const f = {};
  if (context.user.role === 'CUSTOMER')
    f.$or = [{ customerId: context.user._id }, { openedBy: context.user._id }];
  else if (context.user.role === 'TECHNICIAN')
    f.$or = [
      { openedBy: context.user._id },
      { poolId: { $in: await technicianPools(context.user) } },
    ];
  if (q.poolId) f.poolId = oid(q.poolId, 'poolId');
  if (q.customerId && isOffice(context.user)) f.customerId = oid(q.customerId, 'customerId');
  if (q.equipmentId) f.equipmentId = oid(q.equipmentId, 'equipmentId');
  const scope = { ...f };
  if (q.status) f.status = { $in: String(q.status).split(',') };
  if (q.tab === 'open') f.status = { $in: OPEN };
  if (q.tab === 'closed') f.status = { $in: ['REJECTED', 'RESOLVED'] };
  const term = String(q.searchTerm || q.search || '').trim();
  if (term) {
    const rx = new RegExp(term.slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const pools = isOffice(context.user)
      ? await Pool.find({ name: rx }).select('_id').limit(50)
      : [];
    f.$and = [
      {
        $or: [
          { number: rx },
          { machine: rx },
          { model: rx },
          { serialNumber: rx },
          { poolId: { $in: pools.map((p) => p._id) } },
        ],
      },
    ];
  }
  const { page, limit } = queryPage(context);
  const [rows, total, counts] = await Promise.all([
    WarrantyClaim.find(f)
      .sort('-createdAt')
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('poolId', 'name')
      .populate('customerId', 'name phone')
      .populate('openedBy', 'name role'),
    WarrantyClaim.countDocuments(f),
    WarrantyClaim.aggregate([{ $match: scope }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  return {
    data: rows,
    meta: { page, limit, total, counts: Object.fromEntries(counts.map((c) => [c._id, c.n])) },
  };
};

export const claimDetails = async (context) => {
  const claim = await WarrantyClaim.findById(context.params.id)
    .populate({
      path: 'poolId',
      select: 'name propertyId',
      populate: { path: 'propertyId', select: 'address city' },
    })
    .populate('customerId', 'name phone email')
    .populate('openedBy', 'name role')
    .populate('equipmentId')
    .populate('visitId', 'scheduledAt status type technicianId')
    .populate('events.by', 'name role');
  if (!claim) throw new AppError(404, 'Warranty claim not found');
  await claimAccess(context.user, claim);
  return { data: claim };
};

export const updateClaim = async (context) => {
  office(context.user);
  const b = context.body;
  const claim = await WarrantyClaim.findById(context.params.id);
  if (!claim) throw new AppError(404, 'Warranty claim not found');
  const before = claim.toObject();
  const now = new Date();
  if (b.status && b.status !== claim.status) {
    if (!NEXT[claim.status].includes(b.status))
      throw new AppError(
        409,
        `A ${claim.status.toLowerCase()} claim cannot become ${b.status.toLowerCase()}`,
      );
    if (b.status === 'REJECTED' && !b.note?.trim())
      throw new AppError(422, 'Say why the claim is not covered');
    if (b.status === 'RESOLVED' && !(b.resolution?.trim() || claim.resolution))
      throw new AppError(422, 'Say how the claim was resolved');
  }
  if (b.visitId) {
    const visit = await Visit.findOne({ _id: b.visitId, poolId: claim.poolId }).select('_id');
    if (!visit) throw new AppError(422, 'The visit must be on the same pool');
    claim.visitId = visit._id;
  } else if (b.visitId === null) claim.visitId = undefined;
  if (b.resolution !== undefined) claim.resolution = b.resolution.trim() || undefined;
  const statusChanged = b.status && b.status !== claim.status;
  if (statusChanged) {
    // Atomic: of two office users deciding at the same moment, only one decision is kept.
    const changed = await WarrantyClaim.updateOne(
      { _id: claim._id, status: claim.status },
      { $set: { status: b.status } },
    );
    if (!changed.modifiedCount) throw new AppError(409, 'The claim was just changed; reload it');
    claim.status = b.status;
    if (b.status === 'RESOLVED') claim.resolvedAt = now;
    if (b.status === 'IN_REVIEW') claim.resolvedAt = undefined;
  }
  if (statusChanged || b.note?.trim())
    claim.events.push({
      type: statusChanged ? 'STATUS' : 'NOTE',
      status: claim.status,
      at: now,
      by: context.user._id,
      note: b.note?.trim() || undefined,
    });
  await claim.save();
  if (statusChanged && claim.equipmentId && claim.status === 'RESOLVED')
    await Equipment.updateOne(
      { _id: claim.equipmentId, status: 'REPAIR_NEEDED' },
      { $set: { status: 'ACTIVE' } },
    );
  if (statusChanged) {
    const text = `${claim.number}: ${STATUS_TEXT[claim.status]}${b.note?.trim() ? `. ${b.note.trim()}` : ''}`;
    await notify(
      claim.customerId,
      'WARRANTY_CLAIM',
      'Warranty claim update',
      text,
      'WarrantyClaim',
      claim._id,
    );
    if (claim.openedByRole === 'TECHNICIAN')
      await notify(
        claim.openedBy,
        'WARRANTY_CLAIM',
        'Warranty claim update',
        text,
        'WarrantyClaim',
        claim._id,
      );
  }
  await audit(
    context.user,
    'WARRANTY_CLAIM_UPDATE',
    'WarrantyClaim',
    claim.id,
    before,
    claim.toObject(),
  );
  return { data: claim };
};
