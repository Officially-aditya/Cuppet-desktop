import assert from 'node:assert/strict';
import test from 'node:test';
import { Sheet } from '../src/sheet/index.js';

test('arithmetic on numbers and references', () => {
  const sheet = new Sheet();
  sheet.set('A1', '2');
  sheet.set('A2', '=A1*3+1');
  assert.equal(sheet.get('A2'), 7);
});

test('plain text is kept', () => {
  const sheet = new Sheet();
  sheet.set('B1', 'hello');
  assert.equal(sheet.get('B1'), 'hello');
});
