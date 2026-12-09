import assert from 'node:assert/strict';
import test from 'node:test';
import { QueueClearedError } from '../src/queue.js';

test('QueueClearedError is an Error with its own name', () => {
  const error = new QueueClearedError();
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'QueueClearedError');
});
