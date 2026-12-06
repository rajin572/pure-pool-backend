import test from 'node:test';
import assert from 'node:assert/strict';
import { localToUtc, localDayBounds, addCalendarDays } from '../src/utils/time.js';
test('Madrid winter and summer offsets', () => {
  assert.equal(localToUtc('2027-01-15', '09:00').toISOString(), '2027-01-15T08:00:00.000Z');
  assert.equal(localToUtc('2027-07-15', '09:00').toISOString(), '2027-07-15T07:00:00.000Z');
});
test('DST gap rejected instead of silently shifting', () =>
  assert.throws(() => localToUtc('2027-03-28', '02:30'), /Nonexistent/));
test('DST fall-back daytime conversion', () =>
  assert.equal(localToUtc('2027-10-31', '09:00').toISOString(), '2027-10-31T08:00:00.000Z'));
test('local day bounds across DST transition', () => {
  const b = localDayBounds('2027-03-28T12:00:00Z');
  assert.equal((b.end - b.start) / 3600000, 23);
});
test('calendar day addition', () => assert.equal(addCalendarDays('2027-12-31', 1), '2028-01-01'));
