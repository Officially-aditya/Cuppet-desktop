import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './load.mjs';

const { paginate } = await load('src/pagination.js');
const items = Array.from({ length: 25 }, (_, index) => index + 1);

test('pages are 1-based and contiguous', () => {
  assert.deepEqual(paginate(items, 1, 10).items, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(paginate(items, 2, 10).items, [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  assert.deepEqual(paginate(items, 3, 10).items, [21, 22, 23, 24, 25]);
  assert.deepEqual(paginate(items, 4, 7).items, [22, 23, 24, 25]);
});

test('hasNext and totalPages', () => {
  assert.equal(paginate(items, 1, 10).hasNext, true);
  assert.equal(paginate(items, 2, 10).hasNext, true);
  assert.equal(paginate(items, 3, 10).hasNext, false);
  assert.equal(paginate(items, 1, 25).hasNext, false);
  assert.equal(paginate(items, 1, 25).totalPages, 1);
  assert.equal(paginate(items, 9, 10).hasNext, false);
  assert.deepEqual(paginate(items, 9, 10).items, []);
});

test('empty input has one empty page', () => {
  assert.deepEqual(paginate([], 1, 10), { items: [], page: 1, pageSize: 10, totalPages: 1, hasNext: false });
});

test('argument validation is preserved', () => {
  assert.throws(() => paginate(items, 0, 10), RangeError);
  assert.throws(() => paginate(items, 1, 0), RangeError);
});
