import { addCalendarDays } from './time.js';

/*
 * A plan's visit calendar (client 22-23 Dec 2026): a number of visits per period of the year, e.g.
 * 21 from January to June, 16 in July and August, 17 from September to December. The visits of a
 * period are spread evenly over that period's days inside the term, on the customer's weekday; a
 * period with more than one visit a week (summer) adds a second weekday.
 */

// Full names only: short forms ("mar" = sea, "ene") would read ordinary words as months.
const MONTH_NAMES = [
  ['enero', 'january'],
  ['febrero', 'february'],
  ['marzo', 'march'],
  ['abril', 'april'],
  ['mayo', 'may'],
  ['junio', 'june'],
  ['julio', 'july'],
  ['agosto', 'august'],
  ['septiembre', 'setiembre', 'september'],
  ['octubre', 'october'],
  ['noviembre', 'november'],
  ['diciembre', 'december'],
];

const isMonth = (m) => Number.isInteger(m) && m >= 1 && m <= 12;

// Months named in a label such as "Enero a junio" or "July and August", in the order written.
function monthsInLabel(label) {
  const words = String(label || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z]+/)
    .filter(Boolean);
  const found = [];
  for (const w of words) {
    const i = MONTH_NAMES.findIndex((names) => names.includes(w));
    if (i >= 0) found.push(i + 1);
  }
  return found;
}

/** `{ fromMonth, toMonth }` of a calendar row: its own months, otherwise read from its label. */
export function periodMonths(row) {
  if (isMonth(row?.fromMonth) && isMonth(row?.toMonth))
    return { fromMonth: row.fromMonth, toMonth: row.toMonth };
  const found = monthsInLabel(row?.period);
  if (!found.length) return null;
  return { fromMonth: found[0], toMonth: found[found.length - 1] };
}

export function monthsOf({ fromMonth, toMonth }) {
  const out = [];
  for (let m = fromMonth; ; m = (m % 12) + 1) {
    out.push(m);
    if (m === toMonth || out.length === 12) break;
  }
  return out;
}

/**
 * The plan calendar as the schedule stores it, or null when it cannot drive visits (no visits,
 * or one of several periods without months, or two periods sharing a month).
 */
export function scheduleCalendar(visitCalendar) {
  const rows = (visitCalendar || []).filter((r) => Number(r?.visits) > 0);
  if (!rows.length) return null;
  const used = new Set();
  const out = [];
  for (const row of rows) {
    // A single period with no months ("Todo el año") is the whole year.
    const months = periodMonths(row) || (rows.length === 1 ? { fromMonth: 1, toMonth: 12 } : null);
    if (!months) return null;
    for (const m of monthsOf(months)) {
      if (used.has(m)) return null;
      used.add(m);
    }
    out.push({ ...months, visits: Math.min(366, Math.floor(Number(row.visits))) });
  }
  return out;
}

const weekdayOf = (iso) => new Date(`${iso}T12:00:00Z`).getUTCDay();
const monthOf = (iso) => Number(iso.slice(5, 7));
// Second visit day of a week with two visits: about half a week after the customer's day.
const PAIR = { 1: 4, 2: 5, 3: 1, 4: 1, 5: 2, 6: 3, 0: 4 };
const WORKDAYS = [1, 2, 3, 4, 5];

function evenly(candidates, n) {
  const picked = [];
  for (let i = 0; i < n; i++)
    picked.push(candidates[Math.floor(((i + 0.5) * candidates.length) / n)]);
  return picked;
}

/**
 * Visit days ('YYYY-MM-DD', sorted) for the term [fromISO, toISO) — `toISO` excluded.
 * Deterministic: the same inputs always give the same days, so generation can run again safely.
 */
export function calendarDays({ calendar, fromISO, toISO, weekDay }) {
  if (!calendar?.length || !fromISO || !toISO || fromISO >= toISO) return [];
  const all = [];
  for (let day = fromISO; day < toISO; day = addCalendarDays(day, 1)) all.push(day);
  const days = [];
  for (const period of calendar) {
    const months = new Set(monthsOf(period));
    const inPeriod = all.filter((d) => months.has(monthOf(d)));
    const n = period.visits;
    if (!n || !inPeriod.length) continue;
    // The customer's weekday first; when the period needs more visits than it has such days
    // (summer), the extra ones go evenly on a second weekday, then on the other working days.
    const onDay = (wds) => inPeriod.filter((d) => wds.includes(weekdayOf(d)));
    const primary = onDay([weekDay]);
    if (n <= primary.length) {
      days.push(...evenly(primary, n));
      continue;
    }
    days.push(...primary);
    let extra = n - primary.length;
    const second = onDay([PAIR[weekDay]]);
    if (extra <= second.length) {
      days.push(...evenly(second, extra));
      continue;
    }
    days.push(...second);
    extra -= second.length;
    const rest = onDay(WORKDAYS.filter((w) => w !== weekDay && w !== PAIR[weekDay]));
    if (rest.length) days.push(...evenly(rest, Math.min(extra, rest.length)));
  }
  return [...new Set(days)].sort();
}
