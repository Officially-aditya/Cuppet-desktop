import assert from 'node:assert/strict';
import test from 'node:test';
import { formatMoney } from '../src/money.js';

test('formatMoney renders dollars with grouping', () => {
  assert.equal(formatMoney(0), '$0.00');
  assert.equal(formatMoney(5), '$0.05');
  assert.equal(formatMoney(123456), '$1,234.56');
  assert.equal(formatMoney(-100), '-$1.00');
});
