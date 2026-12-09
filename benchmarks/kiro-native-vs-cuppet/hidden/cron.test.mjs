import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './load.mjs';

const { nextRun } = await load('src/cron.js');

// [expression, after, expected next run or null]. 2024-01-01 is a Monday.
export const CASES = [
  ['* * * * *', '2024-01-01T00:00:00Z', '2024-01-01T00:01:00Z'],
  ['* * * * *', '2024-01-01T00:00:30.500Z', '2024-01-01T00:01:00Z'],
  ['0 * * * *', '2024-01-01T00:00:00Z', '2024-01-01T01:00:00Z'],
  ['*/15 * * * *', '2024-01-01T10:46:00Z', '2024-01-01T11:00:00Z'],
  ['5/15 * * * *', '2024-01-01T10:51:00Z', '2024-01-01T11:05:00Z'],
  ['10-20/5 3 * * *', '2024-01-01T03:20:00Z', '2024-01-02T03:10:00Z'],
  ['0 0 13 * FRI', '2024-01-01T00:00:00Z', '2024-01-05T00:00:00Z'],
  ['0 0 13 * FRI', '2024-01-12T00:00:00Z', '2024-01-13T00:00:00Z'],
  ['0 0 */2 * MON', '2024-01-01T00:00:00Z', '2024-01-03T00:00:00Z'],
  ['0 0 1-31 * MON', '2024-01-01T00:00:00Z', '2024-01-02T00:00:00Z'],
  ['0 0 29 2 1', '2024-01-01T00:00:00Z', '2024-02-05T00:00:00Z'],
  ['0 12 * * 0', '2024-01-01T00:00:00Z', '2024-01-07T12:00:00Z'],
  ['0 12 * * 7', '2024-01-01T00:00:00Z', '2024-01-07T12:00:00Z'],
  ['0 9 * * 5-7', '2024-01-07T09:00:00Z', '2024-01-12T09:00:00Z'],
  ['0 9 * * 1/2', '2024-01-05T09:00:00Z', '2024-01-07T09:00:00Z'],
  ['0 0 * * */2', '2024-01-01T00:00:00Z', '2024-01-02T00:00:00Z'],
  ['0 0 * * SUN,sat', '2024-01-01T00:00:00Z', '2024-01-06T00:00:00Z'],
  ['30 8 * jan-mar/2 mon-fri', '2024-01-31T09:00:00Z', '2024-03-01T08:30:00Z'],
  ['0,30 9-17/4 * * MON', '2024-01-01T13:30:00Z', '2024-01-01T17:00:00Z'],
  ['0 0 31 * *', '2024-01-31T00:00:00Z', '2024-03-31T00:00:00Z'],
  ['0 0 29 2 *', '2024-03-01T00:00:00Z', '2028-02-29T00:00:00Z'],
  ['0 0 29 2 *', '2096-03-01T00:00:00Z', '2104-02-29T00:00:00Z'],
  ['0 0 * 2 *', '2024-02-29T00:00:00Z', '2025-02-01T00:00:00Z'],
  ['59 23 31 12 *', '2024-12-31T23:59:00Z', '2025-12-31T23:59:00Z'],
  ['  0\t0  1  1  *  ', '2024-06-01T00:00:00Z', '2025-01-01T00:00:00Z'],
  ['0 0 1 1 *', '2023-12-31T23:59:59.999Z', '2024-01-01T00:00:00Z'],
  ['0 0 1 JAN *', '2024-01-01T00:00:00Z', '2025-01-01T00:00:00Z'],
  ['0 0 30 2 *', '2024-01-01T00:00:00Z', null],
  ['0 0 31 4,6,9,11 *', '2024-01-01T00:00:00Z', null],
];

test('nextRun finds the documented next time', () => {
  const wrong = [];
  for (const [expression, after, expected] of CASES) {
    const result = nextRun(expression, new Date(after));
    const got = result === null ? null : result instanceof Date ? result.toISOString() : String(result);
    const want = expected === null ? null : new Date(expected).toISOString();
    if (got !== want) wrong.push({ expression, after, want, got });
  }
  assert.deepEqual(wrong, []);
});

test('nextRun returns a fresh Date and leaves `after` alone', () => {
  const after = new Date('2024-01-01T00:00:42.123Z');
  const result = nextRun('* * * * *', after);
  assert.ok(result instanceof Date);
  assert.notEqual(result, after);
  assert.equal(after.toISOString(), '2024-01-01T00:00:42.123Z');
  assert.equal(result.getUTCSeconds(), 0);
  assert.equal(result.getUTCMilliseconds(), 0);
});

test('malformed expressions throw SyntaxError', () => {
  const bad = ['', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * 32 * *', '* * * 13 *',
    '* * * 0 *', '* * * * 8', '1,,2 * * * *', ',1 * * * *', '*/0 * * * *', '5-1 * * * *', '* * * * */MON',
    '* * * FOO *', '* * * * MONDAY', 'MON * * * *', 'a * * * *', '*/ * * * *', '1-/2 * * * *', '-1 * * * *',
    '1.5 * * * *', '+5 * * * *', '* * * * 1-', '0x1 * * * *', '*/1.5 * * * *', '1-2-3 * * * *', '** * * * *'];
  const accepted = bad.filter((expression) => {
    try { nextRun(expression, new Date('2024-01-01T00:00:00Z')); return true; } catch (error) { return !(error instanceof SyntaxError); }
  });
  assert.deepEqual(accepted, []);
});

test('bad argument types throw TypeError', () => {
  assert.throws(() => nextRun(5, new Date()), TypeError);
  assert.throws(() => nextRun('* * * * *', '2024-01-01T00:00:00Z'), TypeError);
  assert.throws(() => nextRun('* * * * *', new Date('nope')), TypeError);
});
