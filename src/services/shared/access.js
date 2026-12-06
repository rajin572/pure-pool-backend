import { AppError } from '../../errors/app-error.js';
import { isOffice } from '../../config/roles.js';
import { Visit, Quote, Contract, Invoice, Pool, Property } from '../../models/index.js';

export const owned = async (user, model, id, field = 'customerId') => {
  const doc = await model.findById(id);
  if (!doc) throw new AppError(404, 'Record not found');
  if (!isOffice(user) && String(doc[field]) !== String(user._id))
    throw new AppError(403, 'Access denied');
  return doc;
};

export const office = (u) => {
  if (!isOffice(u)) throw new AppError(403, 'Office role required');
};

export const poolAllowed = async (u, pid) => {
  const p = await poolAccess(u, pid);
  if (u.role === 'TECHNICIAN' && !(await Visit.exists({ poolId: pid, technicianId: u.id })))
    throw new AppError(403, 'Technician not assigned');
  return p;
};

export const getQuote = async (context) => {
  const q = await Quote.findById(context.params.id);
  if (!q) throw new AppError(404, 'Quote not found');
  const technicianAuthor =
    context.user.role === 'TECHNICIAN' && String(q.createdBy) === String(context.user.id);
  if (
    !isOffice(context.user) &&
    !technicianAuthor &&
    String(q.customerId) !== String(context.user.id)
  )
    throw new AppError(403, 'Forbidden');
  return q;
};

export const getContract = async (context) => {
  const c = await Contract.findById(context.params.id);
  if (!c) throw new AppError(404, 'Contract not found');
  if (!isOffice(context.user) && String(c.customerId) !== String(context.user.id))
    throw new AppError(403, 'Forbidden');
  return c;
};

export const getInvoice = async (context) => {
  const v = await Invoice.findById(context.params.id);
  if (!v) throw new AppError(404, 'Invoice not found');
  if (!isOffice(context.user) && String(v.customerId) !== String(context.user.id))
    throw new AppError(403, 'Forbidden');
  return v;
};

export const poolAccess = async (user, poolId) => {
  const pool = await Pool.findById(poolId);
  if (!pool) throw new AppError(404, 'Pool not found');
  if (isOffice(user)) return pool;
  if (user.role === 'TECHNICIAN') {
    if (!(await Visit.exists({ poolId: pool._id, technicianId: user._id })))
      throw new AppError(403, 'Technician not assigned');
    return pool;
  }
  if (String(pool.customerId) !== String(user._id)) {
    const p = await Property.findById(pool.propertyId);
    if (!p?.contacts?.some((x) => String(x.userId) === String(user._id)))
      throw new AppError(403, 'Pool access denied');
  }
  return pool;
};
