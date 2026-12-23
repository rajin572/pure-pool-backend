import { getPolicy } from './policy.js';
import { env } from '../../config/env.js';
import { localDateISO, localToUtc } from '../../utils/time.js';

const round2 = (n) => Math.round(n * 100) / 100;

/*
 * A plan paid in instalments (client 23 Dec 2026): the first payment (50 %) when the contract is
 * signed, then equal monthly payments for the rest (6 payments in all). Amounts are rounded to the
 * cent; the last payment takes the rounding difference, so the payments always add up to the total.
 */
export async function instalmentSplit(total, subtotal) {
  const { count, firstPercent } = await getPolicy('instalmentPolicy');
  const n = Math.max(2, Math.floor(count));
  const restPercent = round2((100 - firstPercent) / (n - 1));
  const out = [];
  let paid = 0;
  let paidNet = 0;
  for (let number = 1; number <= n; number++) {
    const percent = number === 1 ? firstPercent : restPercent;
    const last = number === n;
    const amount = last ? round2(total - paid) : round2((total * percent) / 100);
    const net = last ? round2(subtotal - paidNet) : round2((subtotal * percent) / 100);
    paid = round2(paid + amount);
    paidNet = round2(paidNet + net);
    out.push({ number, percent, amount, net });
  }
  return out;
}

/**
 * Due date of a later instalment: one interval per payment after the first payment, on the same
 * company-local day of the month (or the month's last day: 31 January -> 28 February), at noon.
 */
export async function instalmentDueDates(instalments, firstPaidAt) {
  const { intervalMonths } = await getPolicy('instalmentPolicy');
  const [y, m, d] = localDateISO(new Date(firstPaidAt), env.timezone).split('-').map(Number);
  return instalments.map((i) => {
    if (i.number === 1 || i.dueAt) return i;
    const months = m - 1 + (i.number - 1) * intervalMonths;
    const year = y + Math.floor(months / 12);
    const month = (months % 12) + 1;
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const day = `${year}-${String(month).padStart(2, '0')}-${String(Math.min(d, lastDay)).padStart(2, '0')}`;
    return { ...i, dueAt: localToUtc(day, '12:00', env.timezone) };
  });
}
