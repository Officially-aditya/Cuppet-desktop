import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './load.mjs';

const { main } = await load('src/cli.js');

const orders = [
  { id: 'X', items: [{ sku: 'a', priceCents: 1000, qty: 1 }] },
  { id: 'Y', items: [{ sku: 'b', priceCents: 250, qty: 2 }] },
];

function runCli(args) {
  const out = [];
  const code = main(['report', 'orders.json', ...args], { out: (text) => out.push(String(text)), read: () => JSON.stringify(orders) });
  return { code, out };
}

test('text output is unchanged', () => {
  assert.deepEqual(runCli([]), { code: 0, out: ['X: $10.00\nY: $5.00\nTOTAL (2 orders): $15.00'] });
});

test('--json prints one JSON line', () => {
  const { code, out } = runCli(['--json']);
  assert.equal(code, 0);
  assert.equal(out.length, 1);
  assert.equal(out[0].includes('\n'), false);
  assert.deepEqual(JSON.parse(out[0]), { orderCount: 2, totalCents: 1500, total: '$15.00' });
});

test('--json works with --tax in either order', () => {
  for (const args of [['--json', '--tax', '0.1'], ['--tax', '0.1', '--json']]) {
    const { code, out } = runCli(args);
    assert.equal(code, 0);
    assert.equal(out.length, 1);
    assert.deepEqual(JSON.parse(out[0]), { orderCount: 2, totalCents: 1650, total: '$16.50' });
  }
});

test('unknown options are still rejected', () => {
  assert.equal(runCli(['--nope']).code, 2);
});
