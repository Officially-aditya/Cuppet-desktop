import test from 'node:test';
import assert from 'node:assert/strict';
import { desktopActionError } from '../src/shared/desktop-use.mjs';

const frame = { snapshotId: 3, width: 320, height: 200 };
const actions = [
  { action: 'press', ref: 1 },
  { action: 'set_value', ref: 256, text: '' },
  { action: 'scroll', ref: 7, direction: 'up' },
  { action: 'scroll', ref: 7, direction: 'down' },
  { action: 'focus' },
  ...['left', 'right', 'up', 'down', 'tab', 'escape', 'home', 'end', 'enter'].map(key => ({ action: 'key', key })),
  { action: 'click', x: 0, y: 0 },
  { action: 'double_click', x: 319, y: 199 },
  { action: 'drag', x: 0, y: 199, endX: 319, endY: 0 },
];

test('each desktop action accepts exactly its fields and rejects missing and unrelated ones', () => {
  for (const action of actions) {
    const valid = { snapshotId: 3, ...action };
    assert.equal(desktopActionError(valid, frame), '', action.action);
    for (const field of Object.keys(valid)) {
      const incomplete = { ...valid };
      delete incomplete[field];
      assert.ok(desktopActionError(incomplete, frame), action.action + ' missing ' + field);
    }
    for (const field of ['ref', 'text', 'direction', 'key', 'x', 'y', 'endX', 'endY', 'windowId']) {
      if (!Object.hasOwn(valid, field)) {
        assert.ok(desktopActionError({ ...valid, [field]: 1 }, frame), action.action + ' with ' + field);
      }
    }
  }
});

test('malformed arguments, IDs, references and unsupported commands are rejected without echoing input', () => {
  const secret = 'private input';
  const press = { snapshotId: 3, action: 'press', ref: 1 };
  const invalidNumbers = [0, -1, 1.5, '1', null, true, Number.MAX_SAFE_INTEGER + 1];
  for (const args of [
    null, [], false, secret,
    ...invalidNumbers.map(snapshotId => ({ ...press, snapshotId })),
    ...[...invalidNumbers, 257].map(ref => ({ ...press, ref })),
    ...[secret, ['press'], 'constructor', '__proto__'].map(action => ({ ...press, action })),
    { ...press, [secret]: 1 },
    { ...press, action: 'scroll', direction: 'left' },
    { snapshotId: 3, action: 'key', key: 'return' },
    { snapshotId: 3, action: 'key', key: ['tab'] },
    { ...press, action: 'set_value', text: 42 },
    { ...press, action: 'set_value', text: secret + '\n' },
  ]) {
    const error = desktopActionError(args);
    assert.equal(typeof error, 'string');
    assert.ok(error.length > 0);
    assert.ok(!error.includes(secret));
  }
});

test('set_value uses the native UTF-8 byte limit and disallows control characters and unpaired surrogates', () => {
  const check = text => desktopActionError({ snapshotId: 1, action: 'set_value', ref: 1, text });
  for (const text of ['a'.repeat(2048), 'é'.repeat(1024), '😀'.repeat(512)]) {
    assert.equal(check(text), '');
    assert.ok(check(text + 'a'));
  }
  for (const text of ['\n', '\r', '\t', '\0', '\u007f', '\u009f', '\ud800', '\udfff']) assert.ok(check(text));
});

test('pointer bounds use only the matching screenshot and never bypass native stale checks', () => {
  const drag = { snapshotId: 3, action: 'drag', x: 0, y: 0, endX: 1, endY: 1 };
  for (const field of ['x', 'y', 'endX', 'endY']) {
    const limit = field.toLowerCase().endsWith('x') ? frame.width : frame.height;
    const outside = { ...drag, [field]: limit };
    assert.ok(desktopActionError(outside, frame));
    assert.equal(desktopActionError(outside), '');
    assert.equal(desktopActionError(outside, { ...frame, snapshotId: 2 }), '');
    assert.equal(desktopActionError({ ...outside, snapshotId: 2 }, frame), '');
    for (const value of [-1, 0.5, '1', false, null, 2 ** 32]) {
      assert.ok(desktopActionError({ ...drag, [field]: value }));
    }
  }
});
