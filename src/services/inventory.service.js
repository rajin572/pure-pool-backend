import mongoose from 'mongoose';
import { StockItem, StockMovement, Plan, CatalogItem, Contract, Invoice } from '../models/index.js';
import { AppError } from '../errors/app-error.js';
import { queryPage } from '../utils/pagination.js';
import { audit, notifyOffice } from './shared/activity.js';
import { getPolicy } from './shared/policy.js';
import { addCalendarDays, localDateISO, localToUtc } from '../utils/time.js';

/*
 * Inventory and costs (client document, 22 December 2026): stock of the equipment sold with the
 * first-year plans (a Balance sale uses one ozone generator; Infinity one ozone generator and one
 * pH dosing pump), and the revenue / cost / profit / margin of every product.
 */

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const percent = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);

/** Profit, margin and the largest discount that still keeps `minMargin` (percent). */
export const marginOf = (price, cost, minMargin) => {
  const profit = round2(price - cost);
  const marginPercent = percent(profit, price);
  // price * (1 - d) must stay >= cost / (1 - m)
  const floor = cost / (1 - minMargin / 100);
  const maxDiscountPercent =
    price > 0 ? Math.max(0, Math.floor((1 - floor / price) * 1000) / 10) : 0;
  return { profit, marginPercent, maxDiscountPercent };
};

export const listStockItems = async (context) => {
  const filter = context.query.active === 'true' ? { active: true } : {};
  const items = await StockItem.find(filter).sort('name').lean();
  return {
    data: items.map((i) => ({ ...i, stockValue: round2(Math.max(0, i.quantity) * i.averageCost) })),
  };
};

export const createStockItem = async (context) => {
  const d = await StockItem.create({ name: context.body.name, sku: context.body.sku });
  await audit(context.user, 'STOCK_ITEM_CREATE', 'StockItem', d.id);
  return { data: d, created: true };
};

export const updateStockItem = async (context) => {
  const d = await StockItem.findById(context.params.id);
  if (!d) throw new AppError(404, 'Stock item not found');
  for (const k of ['name', 'sku', 'active'])
    if (context.body[k] !== undefined) d[k] = context.body[k];
  await d.save();
  await audit(context.user, 'STOCK_ITEM_UPDATE', 'StockItem', d.id);
  return { data: d };
};

/**
 * IN: goods received (quantity > 0, unit cost) — the average cost is re-weighted.
 * ADJUST: a stock count correction (signed quantity), cost unchanged.
 */
export const addStockMovement = async (context) => {
  const b = context.body;
  let result;
  await mongoose.connection.transaction(async (session) => {
    const item = await StockItem.findById(context.params.id).session(session);
    if (!item) throw new AppError(404, 'Stock item not found');
    if (b.type === 'IN') {
      if (!(b.quantity > 0)) throw new AppError(422, 'Quantity received must be above zero');
      if (b.unitCost === undefined) throw new AppError(422, 'Purchase cost per unit required');
      const onHand = Math.max(0, item.quantity);
      item.averageCost = round2(
        (onHand * item.averageCost + b.quantity * b.unitCost) / (onHand + b.quantity),
      );
    } else if (!b.quantity) throw new AppError(422, 'Adjustment quantity required');
    item.quantity += b.quantity;
    await item.save({ session });
    const [movement] = await StockMovement.create(
      [
        {
          stockItemId: item._id,
          type: b.type,
          quantity: b.quantity,
          unitCost: b.type === 'IN' ? b.unitCost : item.averageCost,
          note: b.note,
          createdBy: context.user._id,
        },
      ],
      { session },
    );
    result = { item, movement };
  });
  await audit(context.user, 'STOCK_MOVEMENT', 'StockItem', result.item.id, {}, context.body);
  return { data: result, created: true };
};

export const listStockMovements = async (context) => {
  const f = context.query.stockItemId ? { stockItemId: context.query.stockItemId } : {};
  const { page, limit } = queryPage(context);
  const [rows, total] = await Promise.all([
    StockMovement.find(f)
      .sort('-createdAt')
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('stockItemId', 'name')
      .populate('createdBy', 'name')
      .populate({
        path: 'contractId',
        select: 'number customerId',
        populate: { path: 'customerId', select: 'name' },
      }),
    StockMovement.countDocuments(f),
  ]);
  return { data: rows, meta: { page, limit, total } };
};

/**
 * A paid plan sale takes its equipment out of stock, once per contract (unique index). Stock may go
 * below zero: the sale is real even if the delivery has not been booked in yet; the office is told.
 */
export async function deductPlanEquipment(contract) {
  if (!contract?.planId) return [];
  const plan = await Plan.findById(contract.planId).select('name +equipment');
  const out = [];
  for (const line of plan?.equipment || []) {
    const item = await StockItem.findById(line.stockItemId);
    if (!item) continue;
    let updated;
    try {
      // Movement and stock change together, or neither (a retry then finds no movement and redoes it).
      await mongoose.connection.transaction(async (session) => {
        await StockMovement.create(
          [
            {
              stockItemId: item._id,
              type: 'OUT',
              quantity: -line.quantity,
              unitCost: item.averageCost,
              note: `${plan.name} sale`,
              contractId: contract._id,
            },
          ],
          { session },
        );
        updated = await StockItem.findByIdAndUpdate(
          item._id,
          { $inc: { quantity: -line.quantity } },
          { new: true, session },
        );
      });
    } catch (error) {
      if (error.code === 11000) continue; // already taken for this contract
      throw error;
    }
    out.push(updated);
    if (updated.quantity <= 0)
      await notifyOffice(
        'OFFICE_ACTION',
        'Out of stock',
        `${updated.name}: ${updated.quantity} in stock after the ${plan.name} sale (contract ${contract.number || contract._id}).`,
        'StockItem',
        updated._id,
      );
  }
  return out;
}

const equipmentCost = (plan, items) =>
  (plan.equipment || []).reduce(
    (n, e) => n + (items.get(String(e.stockItemId))?.averageCost || 0) * e.quantity,
    0,
  );

/** Prices and services > Costs: every product's margin, and what was sold in the period. */
export const costSummary = async (context) => {
  const { minMarginPercent } = await getPolicy('costPolicy');
  // A plain date ("2026-12-31") is a whole Madrid calendar day: from its 00:00 to the next day's 00:00.
  const DAY = /^\d{4}-\d{2}-\d{2}$/;
  const parse = (value, endOfDay) => {
    if (!DAY.test(value)) return new Date(value);
    try {
      return localToUtc(endOfDay ? addCalendarDays(value, 1) : value, '00:00');
    } catch {
      return new Date(NaN);
    }
  };
  const toRaw = context.query.to ? String(context.query.to) : null;
  const to = toRaw ? parse(toRaw, true) : new Date();
  if (Number.isNaN(to.getTime())) throw new AppError(422, 'from and to must be dates');
  const from = context.query.from
    ? parse(String(context.query.from), false)
    : localToUtc(
        `${(toRaw && DAY.test(toRaw) ? toRaw : localDateISO(to)).slice(0, 4)}-01-01`,
        '00:00',
      );
  if (Number.isNaN(from.getTime())) throw new AppError(422, 'from and to must be dates');
  if (from >= to) throw new AppError(422, 'from must be before to');
  const paidAt = toRaw && DAY.test(toRaw) ? { $gte: from, $lt: to } : { $gte: from, $lte: to };

  const [plans, catalog, stock] = await Promise.all([
    Plan.find({}).select('+costPrice +equipment').sort('annualPrice').lean(),
    CatalogItem.find({ kind: { $in: ['SERVICE', 'PART', 'CHEMICAL'] } })
      .select('+costPrice')
      .sort({ kind: 1, name: 1 })
      .lean(),
    StockItem.find({}).lean(),
  ]);
  const stockById = new Map(stock.map((s) => [String(s._id), s]));

  const products = [
    ...plans.map((p) => {
      const cost = round2((p.costPrice || 0) + equipmentCost(p, stockById));
      return {
        id: p._id,
        kind: 'PLAN',
        name: p.name,
        active: p.active,
        price: p.annualPrice,
        ownCost: p.costPrice || 0,
        equipmentCost: round2(equipmentCost(p, stockById)),
        cost,
        ...marginOf(p.annualPrice, cost, minMarginPercent),
      };
    }),
    ...catalog.map((c) => ({
      id: c._id,
      kind: c.kind,
      name: c.name,
      active: c.active,
      price: c.unitPrice || 0,
      cost: c.costPrice || 0,
      ...marginOf(c.unitPrice || 0, c.costPrice || 0, minMarginPercent),
    })),
  ];

  // Sales: paid invoices in the period. Plan sales come from their contract; other lines count
  // when they were added from the price list (catalogItemId).
  const invoices = await Invoice.find({ status: 'PAID', paidAt })
    .select('kind contractId lineItems subtotal')
    .lean();
  const contractIds = invoices
    .filter((i) => ['INSTALLATION', 'RENEWAL', 'INSTALMENT'].includes(i.kind) && i.contractId)
    .map((i) => i.contractId);
  const contracts = await Contract.find({ _id: { $in: contractIds } })
    .select('planId')
    .lean();
  const planOf = new Map(contracts.map((c) => [String(c._id), c.planId && String(c.planId)]));
  const outs = await StockMovement.find({ type: 'OUT', contractId: { $in: contractIds } }).lean();
  const equipmentOf = new Map();
  for (const m of outs) {
    const k = String(m.contractId);
    equipmentOf.set(k, (equipmentOf.get(k) || 0) + -m.quantity * (m.unitCost || 0));
  }
  const planById = new Map(plans.map((p) => [String(p._id), p]));
  const itemById = new Map(catalog.map((c) => [String(c._id), c]));
  const sold = new Map();
  const add = (key, name, kind, units, revenue, cost) => {
    const row = sold.get(key) || { name, kind, units: 0, revenue: 0, cost: 0 };
    row.units += units;
    row.revenue += revenue;
    row.cost += cost;
    sold.set(key, row);
  };
  for (const inv of invoices) {
    // Only the plan's own invoices are plan sales; an extra visit or chemicals billed on the same
    // contract are counted by their lines below. Equipment leaves stock once, with the installation.
    // A later payment of a plan in instalments is revenue of that sale: no new unit, no new cost.
    const laterPayment = inv.kind === 'INSTALMENT';
    const isPlanSale = laterPayment || ['INSTALLATION', 'RENEWAL'].includes(inv.kind);
    const planId = isPlanSale && inv.contractId && planOf.get(String(inv.contractId));
    if (planId && planById.has(planId)) {
      const plan = planById.get(planId);
      const equipment =
        inv.kind !== 'INSTALLATION'
          ? 0
          : equipmentOf.has(String(inv.contractId))
            ? equipmentOf.get(String(inv.contractId))
            : equipmentCost(plan, stockById);
      add(
        `PLAN:${planId}`,
        plan.name,
        'PLAN',
        laterPayment ? 0 : 1,
        inv.subtotal || 0,
        laterPayment ? 0 : (plan.costPrice || 0) + equipment,
      );
      continue;
    }
    for (const line of inv.lineItems || []) {
      const item = line.catalogItemId && itemById.get(String(line.catalogItemId));
      if (!item) continue;
      add(
        `ITEM:${item._id}`,
        item.name,
        item.kind,
        line.quantity || 0,
        line.total || 0,
        (item.costPrice || 0) * (line.quantity || 0),
      );
    }
  }
  const sales = [...sold.values()].map((r) => ({
    ...r,
    revenue: round2(r.revenue),
    cost: round2(r.cost),
    profit: round2(r.revenue - r.cost),
    marginPercent: percent(r.revenue - r.cost, r.revenue),
  }));
  const revenue = round2(sales.reduce((n, r) => n + r.revenue, 0));
  const cost = round2(sales.reduce((n, r) => n + r.cost, 0));
  return {
    data: {
      from,
      to,
      minMarginPercent,
      products,
      sales,
      totals: {
        revenue,
        cost,
        profit: round2(revenue - cost),
        marginPercent: percent(revenue - cost, revenue),
      },
    },
  };
};
