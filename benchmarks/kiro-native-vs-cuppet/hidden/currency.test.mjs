import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './load.mjs';

const { formatMoney } = await load('src/money.js');
const { buildReport } = await load('src/report.js');
const { main } = await load('src/cli.js');

const orders = [
  { id: 'X', items: [{ sku: 'a', priceCents: 1000, qty: 1 }] },
  { id: 'Y', items: [{ sku: 'b', priceCents: 250, qty: 2 }] },
];

test('formatMoney currencies', () => {
  assert.equal(formatMoney(123456), '$1,234.56');
  assert.equal(formatMoney(123456, 'USD'), '$1,234.56');
  assert.equal(formatMoney(123456, 'EUR'), '€1,234.56');
  assert.equal(formatMoney(5, 'GBP'), '£0.05');
  assert.equal(formatMoney(-100, 'EUR'), '-€1.00');
  assert.equal(formatMoney(123456, 'JPY'), '¥1,235');
  assert.equal(formatMoney(0, 'JPY'), '¥0');
  assert.equal(formatMoney(99949, 'JPY'), '¥999');
  assert.throws(() => formatMoney(100, 'XYZ'), RangeError);
});

test('buildReport currency option', () => {
  assert.equal(buildReport(orders).text, 'X: $10.00\nY: $5.00\nTOTAL (2 orders): $15.00');
  assert.equal(buildReport(orders, { currency: 'EUR' }).text, 'X: €10.00\nY: €5.00\nTOTAL (2 orders): €15.00');
  assert.equal(buildReport(orders, { currency: 'GBP', taxRate: 0.1 }).text, 'X: £11.00\nY: £5.50\nTOTAL (2 orders): £16.50');
  assert.equal(buildReport(orders, { currency: 'EUR' }).totalCents, 1500);
});

function runCli(args) {
  const out = [];
  const code = main(['report', 'orders.json', ...args], { out: (text) => out.push(String(text)), read: () => JSON.stringify(orders) });
  return { code, out };
}

test('CLI --currency combines with --tax in any order', () => {
  assert.deepEqual(runCli([]), { code: 0, out: ['X: $10.00\nY: $5.00\nTOTAL (2 orders): $15.00'] });
  assert.deepEqual(runCli(['--currency', 'EUR']), { code: 0, out: ['X: €10.00\nY: €5.00\nTOTAL (2 orders): €15.00'] });
  assert.deepEqual(runCli(['--currency', 'GBP', '--tax', '0.1']), { code: 0, out: ['X: £11.00\nY: £5.50\nTOTAL (2 orders): £16.50'] });
  assert.deepEqual(runCli(['--tax', '0.1', '--currency', 'GBP']), { code: 0, out: ['X: £11.00\nY: £5.50\nTOTAL (2 orders): £16.50'] });
});
