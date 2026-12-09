import assert from 'node:assert/strict';
import test from 'node:test';
import { calcTotal, itemCount } from '../src/cart.js';

const items = [{ sku: 'a', priceCents: 1000, qty: 2 }, { sku: 'b', priceCents: 250, qty: 4 }];

test('calcTotal sums items', () => {
  assert.equal(calcTotal(items), 3000);
});

test('calcTotal applies discount before tax', () => {
  assert.equal(calcTotal(items, { discountCode: 'SAVE10', taxRate: 0.1 }), 2970);
});

test('itemCount counts quantities', () => {
  assert.equal(itemCount(items), 6);
});
