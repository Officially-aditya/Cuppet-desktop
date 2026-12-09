import assert from 'node:assert/strict';
import test from 'node:test';
import { buildReport } from '../src/report.js';

test('buildReport lists orders and a total', () => {
  const report = buildReport([
    { id: 'X', items: [{ sku: 'a', priceCents: 1000, qty: 1 }] },
    { id: 'Y', items: [{ sku: 'b', priceCents: 250, qty: 2 }] },
  ]);
  assert.equal(report.text, 'X: $10.00\nY: $5.00\nTOTAL (2 orders): $15.00');
  assert.equal(report.totalCents, 1500);
});
