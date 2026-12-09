import assert from 'node:assert/strict';
import test from 'node:test';
import {
  roundHalfAwayFromZero, toCents, allocate, parseISODate, truncate, slugify, containsIgnoringCase,
  sortBy, indexBy, resolveOptions, invoiceTotals, toCsvRow,
} from '../src/billing/index.js';

test('roundHalfAwayFromZero rounds positive numbers', () => {
  assert.equal(roundHalfAwayFromZero(2.4), 2);
  assert.equal(roundHalfAwayFromZero(2.6), 3);
});

test('toCents parses simple amounts', () => {
  assert.equal(toCents('12.34'), 1234);
  assert.equal(toCents('7'), 700);
});

test('allocate splits evenly when it can', () => {
  assert.deepEqual(allocate(90, [1, 1, 1]), [30, 30, 30]);
});

test('parseISODate rejects other formats', () => {
  assert.throws(() => parseISODate('10/03/2024'), RangeError);
});

test('truncate keeps short text', () => {
  assert.equal(truncate('hello', 10), 'hello');
  assert.equal(truncate('hello world', 6), 'hello…');
});

test('slugify handles lower-case text', () => {
  assert.equal(slugify('hello world'), 'hello-world');
});

test('containsIgnoringCase finds a word', () => {
  assert.equal(containsIgnoringCase('fee')('Late FEE applied'), true);
});

test('sortBy sorts numbers', () => {
  assert.deepEqual(sortBy([{ n: 2 }, { n: 1 }, { n: 3 }], 'n').map((item) => item.n), [1, 2, 3]);
});

test('indexBy indexes by key', () => {
  const map = indexBy([{ id: 'a' }, { id: 'b' }], (item) => item.id);
  assert.equal(map.get('b').id, 'b');
});

test('resolveOptions uses defaults', () => {
  assert.equal(resolveOptions().currency, 'USD');
});

test('invoiceTotals adds lines', () => {
  assert.deepEqual(invoiceTotals([{ qty: 2, unitCents: 500 }], { tax: { rate: 0.1 } }), { subtotal: 1000, tax: 100, total: 1100 });
});

test('toCsvRow joins plain fields', () => {
  assert.equal(toCsvRow(['a', 1, null]), 'a,1,');
});
