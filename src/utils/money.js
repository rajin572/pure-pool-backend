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
    if (!Number.isFinite(q) || !Number.isFinite(p) || q <= 0 || p < 0)
      throw new AppError(422, 'Invalid quantity or price');
    return {
      description: String(x.description || ''),
      quantity: q,
      unitPrice: p,
      total: Math.round(q * p * 100) / 100,
    };
  });
  const subtotal = Math.round(lines.reduce((n, x) => n + x.total, 0) * 100) / 100;
  const taxAmount = Math.round(subtotal * taxRate) / 100;
  const total = Math.round((subtotal + taxAmount) * 100) / 100;
  if (!Number.isSafeInteger(Math.round(total * 100)))
    throw new AppError(422, 'Amount exceeds supported precision');
  return { lineItems: lines, subtotal, taxAmount, total };
};
