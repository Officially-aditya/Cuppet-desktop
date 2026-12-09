import assert from 'node:assert/strict';
import test from 'node:test';
import { paginate } from '../src/pagination.js';

const items = Array.from({ length: 25 }, (_, index) => index + 1);

test('first page starts at the first item', () => {
  const result = paginate(items, 1, 10);
  assert.deepEqual(result.items, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(result.totalPages, 3);
  assert.equal(result.hasNext, true);
});

test('last page is partial and has no next page', () => {
  const result = paginate(items, 3, 10);
  assert.deepEqual(result.items, [21, 22, 23, 24, 25]);
  assert.equal(result.hasNext, false);
});
