import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addMonths, allocate, countBy, daysInclusive, formatPercent, groupBy, isWeekend, mergeConfig, sortBy, toCents, truncate,
} from '../src/ledger/index.js';

test('daysInclusive counts both ends', () => {
  assert.equal(daysInclusive(new Date('2024-01-01T00:00:00Z'), new Date('2024-01-10T00:00:00Z')), 10);
  assert.equal(daysInclusive(new Date('2024-01-02T00:00:00Z'), new Date('2024-01-01T00:00:00Z')), 0);
});

test('addMonths', () => {
  assert.equal(addMonths(new Date('2024-01-15T08:00:00Z'), 1).toISOString(), '2024-02-15T08:00:00.000Z');
});

test('isWeekend', () => {
  assert.equal(isWeekend(new Date('2024-01-06T12:00:00Z')), true);
  assert.equal(isWeekend(new Date('2024-01-08T12:00:00Z')), false);
});

test('allocate', () => {
  assert.deepEqual(allocate(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(allocate(5, [1, 1]), [3, 2]);
});

test('toCents', () => {
  assert.equal(toCents('12.34'), 1234);
  assert.equal(toCents('7'), 700);
});

test('sortBy ascending', () => {
  assert.deepEqual(sortBy([{ n: 3 }, { n: 1 }, { n: 2 }], (item) => item.n).map((item) => item.n), [1, 2, 3]);
});

test('groupBy and countBy', () => {
  const items = [{ k: 'a' }, { k: 'b' }, { k: 'a' }];
  assert.deepEqual([...groupBy(items, (item) => item.k).keys()], ['a', 'b']);
  assert.deepEqual([...countBy(items, (item) => item.k)], [['a', 2], ['b', 1]]);
});

test('formatPercent and truncate', () => {
  assert.equal(formatPercent(0.1234), '12.3%');
  assert.equal(truncate('hello world', 5), 'hell…');
  assert.equal(truncate('hi', 5), 'hi');
});

test('mergeConfig', () => {
  assert.deepEqual(mergeConfig({ a: 1, b: { c: 1 } }, { b: { d: 2 } }), { a: 1, b: { c: 1, d: 2 } });
});
