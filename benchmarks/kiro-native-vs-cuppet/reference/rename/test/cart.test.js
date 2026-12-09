import assert from 'node:assert/strict';
import test from 'node:test';
import { computeCartTotal, itemCount } from '../src/cart.js';

const items = [{ sku: 'a', priceCents: 1000, qty: 2 }, { sku: 'b', priceCents: 250, qty: 4 }];

test('computeCartTotal sums items', () => {
  assert.equal(computeCartTotal(items), 3000);
});

test('itemCount counts quantities', () => {
  assert.equal(itemCount(items), 6);
});
