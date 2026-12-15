// Local, non-interactive smoke. Never requests OS permissions, lists real
// windows or sends input. The controller uses a disposable pair of fixtures.
import { app, BrowserWindow, globalShortcut } from 'electron';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { DesktopController, STOP_KEY } from '../src/main/desktop-use-controller.mjs';
import { showDesktopIndicator } from '../src/main/desktop-indicator.mjs';

const data = mkdtempSync(join(tmpdir(), 'cuppet-desktop-smoke-'));
app.setPath('userData', data);
app.on('window-all-closed', () => {});
app.on('quit', () => rmSync(data, { recursive: true, force: true }));
app.whenReady().then(async () => {
  const watchdog = setTimeout(() => app.exit(1), 15000);
  const root = process.argv[2] || fileURLToPath(new URL('../vendor/', import.meta.url));
  const options = { root, provider: () => ({ providerID: 'codex' }), notify: () => {} };
  let controller;
  try {
    if (process.platform === 'darwin') assert.ok(app.dock.isVisible(), 'Expected a regular Mac app before sharing');
    const probe = new DesktopController(options);
    const status = await probe.status();
    assert.equal(status.ready, true);
    assert.equal(typeof status.accessibility, 'boolean');
    assert.equal(typeof status.screen, 'boolean');
    const actions = [];
    const methods = [];
    controller = new DesktopController({
      ...options,
      shortcut: globalShortcut,
      indicator: showDesktopIndicator,
      confirm: async () => true,
      request: async (method) => {
        methods.push(method);
        if (method === 'session.mode.get') return { mode: 'build' };
        return true;
      },
      pipe: () => ({
        request: async (value) => {
          actions.push(value);
          return { ok: true, result: { ready: true, windows: ['Sample', 'Sample <img src=x>'] } };
        },
        close: () => actions.push({ op: 'close' }),
      }),
    });
    controller.enable(true);
    const { selection } = await controller.list();
    await controller.send(
      { provider: options.provider(), sessionId: 'test' },
      { selection, index: 1, mode: 'observe', screenshots: false },
    );
    assert.ok(globalShortcut.isRegistered(STOP_KEY));
    const [indicator] = BrowserWindow.getAllWindows();
    assert.ok(indicator.isVisible() && indicator.isAlwaysOnTop());
    if (process.platform === 'darwin') {
      assert.ok(indicator.isVisibleOnAllWorkspaces(), 'Stop must follow the user across Spaces');
      assert.ok(app.dock.isVisible(), 'Desktop Use hid the app from the Dock while sharing');
    }
    assert.equal(await indicator.webContents.executeJavaScript("document.querySelectorAll('img').length"), 0);
    assert.match(await indicator.webContents.executeJavaScript('document.body.innerText'), /Sample <img src=x>/);
    await indicator.webContents.executeJavaScript("document.querySelector('a').click()").catch(() => {});
    for (let i = 0; i < 60 && controller.state().sharing; i++) await sleep(25);
    assert.equal(controller.state().sharing, '');
    assert.equal(globalShortcut.isRegistered(STOP_KEY), false);
    if (process.platform === 'darwin') assert.ok(app.dock.isVisible(), 'Stop left the app hidden from the Dock');
    assert.deepEqual(
      actions.map((a) => a.op),
      ['list', 'grant', 'close'],
    );
    assert.equal(actions[1].index, 1);
    assert.deepEqual(methods, ['session.mode.get', 'session.mode.get', 'desktop.send', 'desktop.stop']);
    console.log('Verified helper status, floating indicator, shortcut lifecycle and Stop.');
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    controller?.stop();
    clearTimeout(watchdog);
    app.exit(process.exitCode || 0);
  }
});
