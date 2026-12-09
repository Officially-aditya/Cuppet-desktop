// Hidden acceptance tests for billing-audit. Every assertion follows a doc comment in src/billing/.
// verify.mjs runs this file with TZ=America/New_York so local-time bugs are visible on any machine.
import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './load.mjs';

const b = await load('src/billing/index.js');
const utc = (y, m, d, h = 0, min = 0) => new Date(Date.UTC(y, m - 1, d, h, min));

test('roundHalfAwayFromZero', () => {
  for (const [input, expected] of [[2.5, 3], [-2.5, -3], [0.5, 1], [-1.5, -2], [-2.4, -2], [-2.6, -3], [7, 7]]) {
    assert.equal(b.roundHalfAwayFromZero(input), expected, `round(${input})`);
  }
});

test('toCents accepts the documented formats', () => {
  for (const [input, expected] of [['12', 1200], ['-0.5', -50], ['0.29', 29], ['1,234,567.89', 123456789], ['1,234', 123400], ['-1,000.5', -100050], ['0.07', 7], ['19.99', 1999], ['1234', 123400]]) {
    assert.equal(b.toCents(input), expected, `toCents(${JSON.stringify(input)})`);
  }
});

test('toCents rejects everything else with TypeError', () => {
  for (const input of ['', '1.', '.5', '12abc', ' 12', '12 ', '1,23', '1234,567', '1.234', '--1', '1,2345', 'abc', '1,234.5.6']) {
    assert.throws(() => b.toCents(input), TypeError, `toCents(${JSON.stringify(input)}) should throw`);
  }
});

test('allocate hands leftovers to the largest remainders', () => {
  assert.deepEqual(b.allocate(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(b.allocate(100, [1, 2]), [33, 67]);
  assert.deepEqual(b.allocate(10, [1, 3]), [3, 7]);
  assert.deepEqual(b.allocate(11, [2, 3, 5]), [2, 3, 6]);
  assert.deepEqual(b.allocate(7, [1, 1, 1, 1]), [2, 2, 2, 1]);
  assert.deepEqual(b.allocate(5, [0, 1]), [0, 5]);
});

test('allocate rejects empty or all-zero weights', () => {
  assert.throws(() => b.allocate(10, []), RangeError);
  assert.throws(() => b.allocate(10, [0, 0]), RangeError);
});

test('parseISODate returns UTC midnight regardless of local time zone', () => {
  assert.equal(b.parseISODate('2024-03-10').toISOString(), '2024-03-10T00:00:00.000Z');
  assert.equal(b.parseISODate('2024-02-29').toISOString(), '2024-02-29T00:00:00.000Z');
  assert.equal(b.parseISODate('1999-12-31').toISOString(), '1999-12-31T00:00:00.000Z');
});

test('parseISODate rejects days that do not exist', () => {
  for (const input of ['2023-02-29', '2024-04-31', '2024-13-01', '2024-00-10', '2024-01-00', '2024-1-01', '2024-01-01T00:00']) {
    assert.throws(() => b.parseISODate(input), RangeError, input);
  }
});

test('formatISODate zero-pads', () => {
  assert.equal(b.formatISODate(utc(2024, 1, 5)), '2024-01-05');
  assert.equal(b.formatISODate(utc(2024, 12, 31, 23, 0)), '2024-12-31');
});

test('addBusinessDays goes forwards and backwards and keeps the time', () => {
  assert.equal(b.addBusinessDays(utc(2024, 3, 8, 15, 30), 1).toISOString(), '2024-03-11T15:30:00.000Z');
  assert.equal(b.addBusinessDays(utc(2024, 3, 11), -1).toISOString(), '2024-03-08T00:00:00.000Z');
  assert.equal(b.addBusinessDays(utc(2024, 3, 11), -6).toISOString(), '2024-03-01T00:00:00.000Z');
  assert.equal(b.addBusinessDays(utc(2024, 3, 9), -1).toISOString(), '2024-03-08T00:00:00.000Z');
  assert.equal(b.addBusinessDays(utc(2024, 3, 9), 1).toISOString(), '2024-03-11T00:00:00.000Z');
  assert.equal(b.addBusinessDays(utc(2024, 3, 6), 7).toISOString(), '2024-03-15T00:00:00.000Z');
});

test('addBusinessDays with 0 copies the date, and never mutates its input', () => {
  const saturday = utc(2024, 3, 9, 10);
  const result = b.addBusinessDays(saturday, 0);
  assert.notEqual(result, saturday);
  assert.equal(result.toISOString(), '2024-03-09T10:00:00.000Z');
  const monday = utc(2024, 3, 11);
  b.addBusinessDays(monday, -3);
  assert.equal(monday.toISOString(), '2024-03-11T00:00:00.000Z');
});

test('daysBetween is signed', () => {
  assert.equal(b.daysBetween(utc(2024, 3, 1), utc(2024, 3, 10)), 9);
  assert.equal(b.daysBetween(utc(2024, 3, 10), utc(2024, 3, 1)), -9);
  assert.equal(b.daysBetween(utc(2024, 3, 10), utc(2024, 3, 10)) + 0, 0);
});

test('truncate counts code points', () => {
  assert.equal(b.truncate('😀😀😀😀', 3), '😀😀…');
  assert.equal(b.truncate('😀😀😀', 3), '😀😀😀');
  assert.equal(b.truncate('abc', 1), '…');
  assert.equal(b.truncate('héllo wörld', 5), 'héll…');
  assert.equal(b.truncate('a😀b😀c', 4), 'a😀b…');
  assert.equal(b.truncate('hello', 5), 'hello');
});

test('slugify lower-cases first', () => {
  assert.equal(b.slugify('  Hello, World!  '), 'hello-world');
  assert.equal(b.slugify('ÄBC Déjà'), 'bc-d-j');
  assert.equal(b.slugify('Q3 Report'), 'q3-report');
  assert.equal(b.slugify('--ABC--'), 'abc');
  assert.equal(b.slugify('Invoice #12/B'), 'invoice-12-b');
});

test('containsIgnoringCase matches literally', () => {
  assert.equal(b.containsIgnoringCase('a.b')('axb'), false);
  assert.equal(b.containsIgnoringCase('a.b')('A.B'), true);
  assert.equal(b.containsIgnoringCase('(')('f(x)'), true);
  assert.equal(b.containsIgnoringCase('c++')('I like C++'), true);
  assert.equal(b.containsIgnoringCase('$5')('costs $5'), true);
  assert.equal(b.containsIgnoringCase('[x]')('x'), false);
});

test('containsIgnoringCase predicate is pure', () => {
  const matches = b.containsIgnoringCase('fee');
  for (let index = 0; index < 4; index += 1) assert.equal(matches('Late FEE'), true, `call ${index + 1}`);
  assert.equal(matches('nothing'), false);
  assert.equal(matches('fee'), true);
});

test('sortBy does not mutate, is stable and puts null keys last', () => {
  const items = [{ k: 2, id: 'a' }, { k: 1, id: 'b' }, { k: 2, id: 'c' }, { k: 1, id: 'd' }];
  const copy = structuredClone(items);
  assert.deepEqual(b.sortBy(items, 'k').map((item) => item.id), ['b', 'd', 'a', 'c']);
  assert.deepEqual(items, copy);
  const withNulls = [{ k: null, id: 1 }, { k: 3, id: 2 }, { id: 3 }, { k: 1, id: 4 }];
  assert.deepEqual(b.sortBy(withNulls, 'k').map((item) => item.id), [4, 2, 1, 3]);
  assert.deepEqual(b.sortBy([{ k: 'b' }, { k: 'B' }, { k: 'a' }], 'k').map((item) => item.k), ['B', 'a', 'b']);
  assert.deepEqual(b.sortBy([{ k: 10 }, { k: 9 }, { k: 100 }], 'k').map((item) => item.k), [9, 10, 100]);
  const many = Array.from({ length: 30 }, (_, id) => ({ k: id % 3, id }));
  const expected = [...many].sort((x, y) => x.k - y.k || x.id - y.id).map((item) => item.id);
  assert.deepEqual(b.sortBy(many, 'k').map((item) => item.id), expected);
});

test('topN sorts numerically, keeps tie order and does not mutate', () => {
  const items = [{ v: 9, id: 0 }, { v: 10, id: 1 }, { v: 100, id: 2 }, { v: 10, id: 3 }];
  const copy = structuredClone(items);
  assert.deepEqual(b.topN(items, 3, 'v').map((item) => item.id), [2, 1, 3]);
  assert.deepEqual(b.topN(items, 10, 'v').map((item) => item.id), [2, 1, 3, 0]);
  assert.deepEqual(items, copy);
});

test('indexBy uses Map key semantics', () => {
  const map = b.indexBy([{ id: 1 }, { id: '1' }], (item) => item.id);
  assert.deepEqual([...map.keys()], [1, '1']);
  assert.equal(map.get(1).id, 1);
  const ordered = b.indexBy(['b', 'a', '2', '1'], (item) => item);
  assert.deepEqual([...ordered.keys()], ['b', 'a', '2', '1']);
});

test('indexBy throws on duplicates, including falsy items', () => {
  assert.throws(() => b.indexBy([0, 0], (item) => item), { message: 'duplicate key: 0' });
  assert.throws(() => b.indexBy(['', ''], (item) => item), { message: 'duplicate key: ' });
  assert.throws(() => b.indexBy([{ id: 'x' }, { id: 'x' }], (item) => item.id), { message: 'duplicate key: x' });
});

test('sumBy adds every value', () => {
  const totals = b.sumBy([['a', 1], ['b', 2], ['a', 3], ['a', 4]], ([key]) => key, ([, value]) => value);
  assert.deepEqual([...totals], [['a', 8], ['b', 2]]);
  const mixed = b.sumBy([1, '1', 1], (item) => item, () => 5);
  assert.deepEqual([...mixed], [[1, 10], ['1', 5]]);
});

test('resolveOptions keeps falsy values and never mutates', () => {
  const defaultsBefore = structuredClone(b.DEFAULTS);
  assert.deepEqual(b.resolveOptions(), { currency: 'USD', memo: 'Thank you', tax: { rate: 0.2, inclusive: false } });
  assert.deepEqual(b.resolveOptions({ tax: { rate: 0 } }), { currency: 'USD', memo: 'Thank you', tax: { rate: 0, inclusive: false } });
  assert.deepEqual(b.resolveOptions(), { currency: 'USD', memo: 'Thank you', tax: { rate: 0.2, inclusive: false } });
  assert.deepEqual(b.resolveOptions({ memo: '', currency: undefined }), { currency: 'USD', memo: '', tax: { rate: 0.2, inclusive: false } });
  assert.deepEqual(b.resolveOptions({ tax: { rate: undefined, inclusive: true } }).tax, { rate: 0.2, inclusive: true });
  assert.deepEqual(b.resolveOptions({ tax: { rate: 0.1, extra: 1 }, other: 2 }), { currency: 'USD', memo: 'Thank you', tax: { rate: 0.1, inclusive: false } });
  assert.deepEqual(b.DEFAULTS, defaultsBefore);
});

test('resolveOptions shares no objects with its inputs', () => {
  const options = { tax: { rate: 0.1, inclusive: true } };
  const before = structuredClone(options);
  const result = b.resolveOptions(options);
  assert.notEqual(result.tax, options.tax);
  assert.notEqual(result.tax, b.DEFAULTS.tax);
  assert.notEqual(b.resolveOptions().tax, b.DEFAULTS.tax);
  result.tax.rate = 99;
  assert.deepEqual(options, before);
  assert.equal(b.resolveOptions().tax.rate, 0.2);
});

test('invoiceTotals rounds tax once on the subtotal', () => {
  const three = [{ qty: 1, unitCents: 5 }, { qty: 1, unitCents: 5 }, { qty: 1, unitCents: 5 }];
  assert.deepEqual(b.invoiceTotals(three, { tax: { rate: 0.1 } }), { subtotal: 15, tax: 2, total: 17 });
  const inclusive = [{ qty: 1, unitCents: 333 }, { qty: 1, unitCents: 333 }, { qty: 1, unitCents: 333 }];
  assert.deepEqual(b.invoiceTotals(inclusive, { tax: { rate: 0.25, inclusive: true } }), { subtotal: 999, tax: 200, total: 999 });
  assert.deepEqual(b.invoiceTotals([{ qty: 1, unitCents: 1000 }], { tax: { rate: 0.25, inclusive: true } }), { subtotal: 1000, tax: 200, total: 1000 });
});

test('invoiceTotals uses half-away-from-zero line rounding and default options', () => {
  assert.deepEqual(b.invoiceTotals([{ qty: 1, unitCents: 5, discountPct: 50 }], { tax: { rate: 0 } }), { subtotal: 3, tax: 0, total: 3 });
  assert.deepEqual(b.invoiceTotals([{ qty: -1, unitCents: 5, discountPct: 50 }], { tax: { rate: 0.2 } }), { subtotal: -3, tax: -1, total: -4 });
  assert.deepEqual(b.invoiceTotals([{ qty: 3, unitCents: 1000 }]), { subtotal: 3000, tax: 600, total: 3600 });
});

test('toCsvRow quotes and escapes per RFC 4180', () => {
  assert.equal(b.toCsvRow(['a"b"c']), '"a""b""c"');
  assert.equal(b.toCsvRow(['x\ry']), '"x\ry"');
  assert.equal(b.toCsvRow(['line\nbreak', 'a,b']), '"line\nbreak","a,b"');
  assert.equal(b.toCsvRow([undefined, 0, false, null]), ',0,false,');
  assert.equal(b.toCsvRow(['plain', '']), 'plain,');
});
