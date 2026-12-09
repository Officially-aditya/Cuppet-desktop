import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './load.mjs';

const ledger = await load('src/ledger/index.js');
const d = (iso) => new Date(iso);

test('daysInclusive uses UTC calendar days', () => {
  assert.equal(ledger.daysInclusive(d('2024-01-01T23:00:00Z'), d('2024-01-02T01:00:00Z')), 2);
  assert.equal(ledger.daysInclusive(d('2024-01-01T00:00:00Z'), d('2024-01-01T23:59:59Z')), 1);
  assert.equal(ledger.daysInclusive(d('2024-01-01T00:00:00Z'), d('2024-01-10T00:00:00Z')), 10);
  assert.equal(ledger.daysInclusive(d('2024-01-02T01:00:00Z'), d('2024-01-01T23:00:00Z')), 0);
  assert.equal(ledger.daysInclusive(d('2024-02-28T12:00:00Z'), d('2024-03-01T06:00:00Z')), 3);
});

test('addMonths clamps to the last day and keeps the time', () => {
  const cases = [
    ['2024-01-31T10:20:30.000Z', 1, '2024-02-29T10:20:30.000Z'],
    ['2023-01-31T00:00:00.000Z', 1, '2023-02-28T00:00:00.000Z'],
    ['2024-03-31T05:00:00.000Z', -1, '2024-02-29T05:00:00.000Z'],
    ['2024-05-31T00:00:00.000Z', 1, '2024-06-30T00:00:00.000Z'],
    ['2024-01-15T08:00:00.000Z', 13, '2025-02-15T08:00:00.000Z'],
    ['2024-01-31T00:00:00.000Z', -2, '2023-11-30T00:00:00.000Z'],
  ];
  for (const [from, months, want] of cases) {
    const input = d(from);
    assert.equal(ledger.addMonths(input, months).toISOString(), want, `${from} + ${months}`);
    assert.equal(input.toISOString(), from, 'input not modified');
  }
});

test('allocate handles negatives and remainders', () => {
  assert.deepEqual(ledger.allocate(-5, [1, 1]), [-3, -2]);
  assert.deepEqual(ledger.allocate(-10, [1, 1, 1]), [-4, -3, -3]);
  assert.deepEqual(ledger.allocate(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(ledger.allocate(7, [1, 1, 1, 1]), [2, 2, 2, 1]);
  assert.deepEqual(ledger.allocate(10, [1, 2, 3, 4]), [1, 2, 3, 4]);
});

test('toCents parses exactly the documented format', () => {
  assert.equal(ledger.toCents('12.34'), 1234);
  assert.equal(ledger.toCents('-0.5'), -50);
  assert.equal(ledger.toCents('0.29'), 29);
  assert.equal(ledger.toCents('-12.05'), -1205);
  assert.equal(ledger.toCents('7'), 700);
  for (const bad of ['1.234', '12abc', ' 1', '1 ', '+1', '1.', '.5', '', '-', '1,00', '1e2', 12]) {
    assert.throws(() => ledger.toCents(bad), TypeError, JSON.stringify(bad));
  }
});

test('sortBy is stable in both directions with null keys last', () => {
  const items = [{ k: 1, id: 'a' }, { k: null, id: 'n1' }, { k: 2, id: 'b' }, { k: 1, id: 'c' }, { k: undefined, id: 'n2' }, { k: 2, id: 'd' }];
  const snapshot = JSON.stringify(items);
  const ids = (list) => list.map((item) => item.id);
  assert.deepEqual(ids(ledger.sortBy(items, (item) => item.k)), ['a', 'c', 'b', 'd', 'n1', 'n2']);
  assert.deepEqual(ids(ledger.sortBy(items, (item) => item.k, { descending: true })), ['b', 'd', 'a', 'c', 'n1', 'n2']);
  assert.deepEqual(ids(ledger.sortBy([{ k: null, id: 'x' }, { k: null, id: 'y' }, { k: 'q', id: 'z' }], (item) => item.k)), ['z', 'x', 'y']);
  assert.equal(JSON.stringify(items), snapshot);
});

test('groupBy and countBy use Map key semantics', () => {
  const items = [{ k: 1 }, { k: '1' }, { k: NaN }, { k: 1 }, { k: NaN }];
  const groups = ledger.groupBy(items, (item) => item.k);
  assert.deepEqual([...groups.keys()], [1, '1', NaN]);
  assert.equal(groups.get(1).length, 2);
  assert.equal(groups.get('1').length, 1);
  assert.equal(groups.get(NaN).length, 2);
  assert.equal(groups.get(1)[0], items[0]);
  assert.deepEqual([...ledger.countBy(items, (item) => item.k)], [[1, 2], ['1', 1], [NaN, 2]]);
});

test('formatPercent never shows negative zero', () => {
  assert.equal(ledger.formatPercent(0.1234), '12.3%');
  assert.equal(ledger.formatPercent(1), '100.0%');
  assert.equal(ledger.formatPercent(-0.05), '-5.0%');
  assert.equal(ledger.formatPercent(-0.0001), '0.0%');
  assert.equal(ledger.formatPercent(-0.00001, 2), '0.00%');
  assert.equal(ledger.formatPercent(-0.5, 0), '-50%');
});

test('mergeConfig merges deeply without sharing or mutating', () => {
  const defaults = { a: { b: { c: 1, d: 1 }, list: [1, 2] }, keep: { x: 1 }, n: 5 };
  const overrides = { a: { b: { c: 2 }, list: [3] }, n: undefined, extra: { y: { z: 1 } } };
  const before = JSON.stringify([defaults, overrides]);
  const result = ledger.mergeConfig(defaults, overrides);
  assert.deepEqual(result, { a: { b: { c: 2, d: 1 }, list: [3] }, keep: { x: 1 }, n: 5, extra: { y: { z: 1 } } });
  assert.equal(JSON.stringify([defaults, overrides]), before, 'arguments not modified');
  result.keep.x = 99;
  result.a.b.d = 99;
  result.extra.y.z = 99;
  assert.equal(JSON.stringify([defaults, overrides]), before, 'result shares no plain objects');
});
