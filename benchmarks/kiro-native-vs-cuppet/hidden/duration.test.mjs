import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './load.mjs';

const { parseDuration } = await load('src/duration.js');

test('valid durations', () => {
  assert.equal(parseDuration('1h30m'), 5_400_000);
  assert.equal(parseDuration('45s'), 45_000);
  assert.equal(parseDuration('2d4h'), 187_200_000);
  assert.equal(parseDuration('1m500ms'), 60_500);
  assert.equal(parseDuration('250ms'), 250);
  assert.equal(parseDuration('1h 30m'), 5_400_000);
  assert.equal(parseDuration('1.5h'), 5_400_000);
  assert.equal(parseDuration('1h0.5m'), 3_630_000);
  assert.equal(parseDuration('0s'), 0);
  assert.equal(parseDuration('1d2h3m4s5ms'), 93_784_005);
});

test('non-string input throws TypeError', () => {
  assert.throws(() => parseDuration(10), TypeError);
  assert.throws(() => parseDuration(null), TypeError);
});

test('invalid strings throw SyntaxError', () => {
  for (const bad of ['', '10', '1x', '30m1h', '1h1h', '-1h', '1.5h30m', 'h', '1hh', '1ms1s', 'abc', '1h30']) {
    assert.throws(() => parseDuration(bad), SyntaxError, JSON.stringify(bad));
  }
});
