import assert from 'node:assert/strict';
import test from 'node:test';
import { loadModule } from './helpers/load-tsx.mjs';

const { terminalKeyAction, isTerminalToggle, terminalToggleLabel } = loadModule(
  new URL('../src/renderer/react/terminal-keys.ts', import.meta.url).pathname,
);

const press = (extra) => ({ key: '', code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, ...extra });

test('macOS leaves every Ctrl combination to the shell', () => {
  assert.equal(terminalKeyAction(press({ key: 'c', code: 'KeyC', ctrlKey: true }), true, true), null, 'Ctrl+C interrupts even with a selection');
  assert.equal(terminalKeyAction(press({ key: 'k', code: 'KeyK', ctrlKey: true }), true, false), null, 'Ctrl+K kills to end of line');
  assert.equal(terminalKeyAction(press({ key: 'j', code: 'KeyJ', ctrlKey: true }), true, false), null, 'Ctrl+J types a newline');
  assert.equal(isTerminalToggle(press({ key: 'j', code: 'KeyJ', ctrlKey: true }), true), false);
});

test('macOS terminal shortcuts use Cmd', () => {
  assert.equal(terminalKeyAction(press({ key: 'j', code: 'KeyJ', metaKey: true }), true, false), 'toggle');
  assert.equal(terminalKeyAction(press({ key: 'k', code: 'KeyK', metaKey: true }), true, false), 'clear');
  assert.equal(terminalKeyAction(press({ key: 'c', code: 'KeyC', metaKey: true }), true, true), 'copy');
  assert.equal(terminalKeyAction(press({ key: 'c', code: 'KeyC', metaKey: true }), true, false), null);
  assert.equal(terminalKeyAction(press({ key: 'v', code: 'KeyV', metaKey: true }), true, false), null, 'Cmd+V pastes natively');
  assert.equal(terminalToggleLabel(true), '⌘J');
});

test('Windows and Linux copy with Ctrl+C only while text is selected, and paste with Ctrl+V', () => {
  assert.equal(terminalKeyAction(press({ key: 'c', code: 'KeyC', ctrlKey: true }), false, true), 'copy');
  assert.equal(terminalKeyAction(press({ key: 'c', code: 'KeyC', ctrlKey: true }), false, false), null, 'Ctrl+C without a selection interrupts');
  assert.equal(terminalKeyAction(press({ key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true }), false, false), 'copy');
  assert.equal(terminalKeyAction(press({ key: 'v', code: 'KeyV', ctrlKey: true }), false, false), 'paste');
  assert.equal(terminalKeyAction(press({ key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true }), false, false), 'paste');
  assert.equal(terminalKeyAction(press({ key: 'k', code: 'KeyK', ctrlKey: true }), false, false), null, 'Ctrl+K stays with the shell');
  assert.equal(terminalKeyAction(press({ key: 'j', code: 'KeyJ', ctrlKey: true }), false, false), 'toggle');
  assert.equal(terminalKeyAction(press({ key: 'j', code: 'KeyJ', metaKey: true }), false, false), null, 'the Windows key is not Ctrl');
  assert.equal(terminalToggleLabel(false), 'Ctrl+J');
});

test('AltGr, held keys and other layouts are handled', () => {
  assert.equal(terminalKeyAction(press({ key: 'v', code: 'KeyV', ctrlKey: true, altKey: true }), false, false), null, 'AltGr reports Ctrl+Alt');
  assert.equal(isTerminalToggle(press({ key: 'j', code: 'KeyJ', ctrlKey: true, repeat: true }), false), false, 'a held key does not flicker the panel');
  assert.equal(isTerminalToggle(press({ key: 'J', code: 'KeyJ', metaKey: true, shiftKey: true }), true), false);
  assert.equal(isTerminalToggle(press({ key: 'о', code: 'KeyJ', metaKey: true }), true), true, 'a Russian layout still toggles by physical key');
});
