// Dependency-free timezone helpers. Calendar-level recurrence is in the company zone, not UTC.
export const formatLocal = (value, timezone = 'Europe/Madrid') => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(value));
  return Object.fromEntries(
    parts.filter((x) => x.type !== 'literal').map((x) => [x.type, Number(x.value)]),
  );
};
export function localToUtc(dateISO, time = '09:00', timezone = 'Europe/Madrid') {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateISO);
  const t = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!m || !t) throw Error('Invalid local date/time');
  const [year, month, day] = m.slice(1).map(Number);
  const hour = Number(t[1]),
    minute = Number(t[2]);
  let target = Date.UTC(year, month - 1, day, hour, minute);
  let instant = target;
  for (let i = 0; i < 4; i++) {
    const p = formatLocal(instant, timezone);
    const actual = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    instant += target - actual;
    if (actual === target) break;
  }
  const p = formatLocal(instant, timezone);
  if (
    p.year !== year ||
    p.month !== month ||
    p.day !== day ||
    p.hour !== hour ||
    p.minute !== minute
  )
    throw Error('Nonexistent local time (DST gap)');
  return new Date(instant);
}
export function localDateISO(date, timezone = 'Europe/Madrid') {
  const x = formatLocal(date, timezone);
  return `${x.year}-${String(x.month).padStart(2, '0')}-${String(x.day).padStart(2, '0')}`;
}
export function localDayBounds(date, timezone = 'Europe/Madrid') {
  const today = localDateISO(date, timezone);
  const [y, m, d] = today.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  return { start: localToUtc(today, '00:00', timezone), end: localToUtc(next, '00:00', timezone) };
}
export const addCalendarDays = (dateISO, n) => {
  const [y, m, d] = dateISO.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

export const dateBounds = (date) => {
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) throw Error('Invalid date');
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const end = new Date(start.getTime() + 86400000);
  return { start, end };
};
