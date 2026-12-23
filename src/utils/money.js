import { AppError } from '../errors/app-error.js';

export const sumLines = (items, taxRate = 0) => {
  if (
    !Array.isArray(items) ||
    !items.length ||
    !Number.isFinite(taxRate) ||
    taxRate < 0 ||
    taxRate > 100
  )
    throw new AppError(422, 'Items and a tax rate between 0 and 100 are required');
  const lines = (items || []).map((x) => {
    const q = Number(x.quantity),
      p = Number(x.unitPrice);
    const d = Number(x.discountPercent || 0);
    if (!Number.isFinite(q) || !Number.isFinite(p) || q <= 0 || p < 0)
      throw new AppError(422, 'Invalid quantity or price');
    if (!Number.isFinite(d) || d < 0 || d > 100) throw new AppError(422, 'Invalid discount');
    // Optional line discount (percent of quantity x price), printed in the "Descuento" column.
    // The base after the discount is rounded first and the discount is the difference, as on the
    // client's own quote PRE-2026-0002 (2725,22 € - 25 % = 2043,91 €; 413,22 € - 25 % = 309,92 €).
    const gross = Math.round(q * p * 100) / 100;
    const net = d ? Math.round(((gross * (100 - d)) / 100) * 100) / 100 : gross;
    const discount = Math.round((gross - net) * 100) / 100;
    return {
      description: String(x.description || ''),
      quantity: q,
      unitPrice: p,
      ...(d ? { discountPercent: d, discount } : {}),
      ...(x.catalogItemId ? { catalogItemId: x.catalogItemId } : {}),
      total: net,
    };
  });
  const subtotal = Math.round(lines.reduce((n, x) => n + x.total, 0) * 100) / 100;
  const taxAmount = Math.round(subtotal * taxRate) / 100;
  const total = Math.round((subtotal + taxAmount) * 100) / 100;
  if (!Number.isSafeInteger(Math.round(total * 100)))
    throw new AppError(422, 'Amount exceeds supported precision');
  return { lineItems: lines, subtotal, taxAmount, total };
};
