import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './load.mjs';

const cart = await load('src/cart.js');
const index = await load('src/index.js');
const { buildReport } = await load('src/report.js');

const items = [{ sku: 'a', priceCents: 1000, qty: 2 }, { sku: 'b', priceCents: 250, qty: 4 }];

test('computeCartTotal replaces calcTotal', () => {
  assert.equal(typeof cart.computeCartTotal, 'function');
  assert.equal(cart.calcTotal, undefined);
  assert.equal(index.computeCartTotal, cart.computeCartTotal);
  assert.equal(index.calcTotal, undefined);
});

test('behaviour is unchanged', () => {
  assert.equal(cart.computeCartTotal(items), 3000);
  assert.equal(cart.computeCartTotal(items, { discountCode: 'SAVE10', taxRate: 0.1 }), 2970);
  assert.equal(cart.computeCartTotal(items, { discountCode: 'FLAT500' }), 2500);
  assert.equal(buildReport([{ id: 'X', items }]).totalCents, 3000);
});
