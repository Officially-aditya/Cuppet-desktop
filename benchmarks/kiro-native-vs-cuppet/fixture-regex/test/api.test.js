import assert from 'node:assert/strict';
import test from 'node:test';
import * as regex from '../src/regex/index.js';

test('exports compile', () => {
  assert.equal(typeof regex.compile, 'function');
});
