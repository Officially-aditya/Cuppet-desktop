// Opt-in, local only. Use the production picker, controller, IPC and Rust binary.
// Simulate the UI and provider. Never approve a window outside the test fixture.
import { app, nativeImage } from 'electron';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DesktopController, DesktopPipe } from '../src/main/desktop-use-controller.mjs';
import { DesktopHost } from '../src/runtime/desktop-use.mjs';

assert.equal(process.platform, 'darwin', 'Requires a graphical macOS session');
const pickerOnly = process.argv.includes('--picker-only');
const focusOnly = process.argv.includes('--focus-only');
const inboxOnly = process.argv.includes('--inbox-only');
const root = process.argv.slice(2).find(arg => !arg.startsWith('--')) || fileURLToPath(new URL('../vendor/', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'desktop-stress-'));
const title = (inboxOnly ? 'Keychain help · System Settings ' : 'Fixture ') + randomUUID();
const bundleId = 'test.framecheck.' + randomUUID();
const bundle = join(dir, 'FrameCheck.app');
const signal = (name) => writeFileSync(join(dir, name), '');
const sessionId = randomUUID();
const provider = { providerID: 'codex' };
let fixture, token, reply, selected, child, exit;
let sessions = 0;
const timings = [];

async function waitForFixture(name) {
  for (let i = 0; i < 100; i++) {
    if (existsSync(join(dir, 'error'))) throw new Error(readFileSync(join(dir, 'error'), 'utf8'));
    assert.equal(fixture.exitCode ?? fixture.signalCode, null, 'Temporary app exited before ' + name);
    if (existsSync(join(dir, name))) return;
    await sleep(100);
  }
  throw new Error('Temporary app did not signal ' + name);
}

async function helperExit() {
  const timeout = AbortSignal.timeout(3000);
  return Promise.race([
    exit,
    once(timeout, 'abort').then(() => assert.fail('Helper ' + child.pid + ' did not exit within 3 seconds')),
  ]);
}

const controller = new DesktopController({
  root,
  provider: () => provider,
  notify() {},
  confirm: async ({ detail }) => detail.startsWith(selected + '\n'),
  shortcut: { register: () => true, unregister() {} },
  request: async (method, params) => {
    if (method === 'session.mode.get') return { mode: 'build' };
    if (method === 'desktop.send') token = params.grant.token;
    else if (method === 'desktop.respond') reply = params.reply;
    else assert.equal(method, 'desktop.stop');
    return true;
  },
});

async function start(screenshots = true) {
  // Track only the real helper started by this picker and await its OS exit.
  const children = channel('child_process');
  child = undefined;
  const track = ({ process: p }) => {
    p.once('spawn', () => {
      if (p.spawnfile !== controller.binary) return;
      child = p;
      exit = once(child, 'exit');
    });
  };
  children.subscribe(track);
  const { selection, windows } = await controller.list().finally(() => children.unsubscribe(track));
  assert.ok(child?.pid);
  const matches = windows.filter((w) => w.startsWith('FrameCheck · ' + bundleId + ' · ') && w.endsWith(' · ' + title));
  assert.equal(matches.length, 2, 'Expected exactly two temporary windows');
  const x = (w) => Number(w.match(/ · \((-?\d+), /)?.[1]);
  matches.sort((a, b) => x(a) - x(b));
  assert.ok(x(matches[0]) < x(matches[1]), 'Unexpected test geometry ' + matches);
  selected = matches[0];
  await controller.send(
    { provider, sessionId },
    { selection, index: windows.indexOf(selected), mode: 'observe', screenshots },
  );
  sessions++;
  console.log('Session', sessions, 'pid', child.pid, new Date().toISOString());
}

function observe(screenshot = true) {
  reply = undefined;
  return controller.handle({
    type: 'desktop.request',
    sessionId,
    token,
    providerID: provider.providerID,
    requestId: randomUUID(),
    request: { op: 'observe', screenshot },
  });
}

async function capture(snapshotId, resized = false) {
  const startTime = performance.now();
  await observe();
  if (!reply) {
    const [code, signal] = await helperExit();
    throw new Error('Helper exited during capture: ' + (signal || code));
  }
  assert.ok(reply.ok, reply.error);
  assert.equal(reply.result.snapshotId, snapshotId);
  assertFrame(reply.result, resized);
  timings.push(performance.now() - startTime);
}

function assertFrame({ image, width, height, nodes, screenshotError }, resized = false) {
  assert.ok(image, screenshotError);
  assert.ok(nodes.some((n) => n.label === title));
  assert.equal(width, resized ? 420 : 320);
  const png = nativeImage.createFromBuffer(Buffer.from(image, 'base64'));
  assert.deepEqual(png.getSize(), { width, height });
  const bitmap = png.toBitmap();
  // Sample the overlap with the red decoy. NativeImage uses BGRA on macOS.
  for (const x of [0.1, 0.5, 0.75]) {
    const i = (Math.floor(height / 2) * width + Math.floor(width * x)) * 4;
    const [blue, green, red] = bitmap.subarray(i, i + 3);
    assert.ok(
      red < 100 && (resized ? green > 180 && blue < 100 : blue > 180 && green < 100),
      'Wrong window or stale frame: RGB ' + [red, green, blue],
    );
  }
}

async function finished() {
  assert.equal(controller.state().sharing, '');
  const [code, signal] = await helperExit();
  assert.ok(signal === 'SIGKILL' || code === 0, 'Unexpected helper exit: ' + (signal || code));
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
}

// Exercise the same bundle-scoped native query as Safari, but only for
// this run's randomly named fixture. Never query another app as a fallback.
async function checkPicker(visible) {
  const pipe = new DesktopPipe(controller.binary, () => {});
  try {
    const list = await pipe.request({ op: 'list', bundleId });
    assert.ok(list.ok, list.error);
    const { windows, appNames } = list.result;
    assert.deepEqual(appNames, visible ? ['FrameCheck', 'FrameCheck'] : []);
    assert.equal(windows.length, appNames.length);
    if (!visible) return;
    assert.ok(windows.every(w => w.startsWith('FrameCheck · ' + bundleId + ' · ') && w.endsWith(' · ' + title)));
    const grant = await pipe.request({ op: 'grant', index: 1, mode: 'observe', screenshots: false });
    assert.ok(grant.ok, grant.error);
    const snapshot = await pipe.request({ op: 'observe', screenshot: false });
    assert.ok(snapshot.ok, snapshot.error);
    assert.ok(snapshot.result.nodes.some(node => node.label === title));
    assert.equal(snapshot.result.image, undefined);
    if (pickerOnly) {
      signal('minimize');
      await checkPicker(false);
      const paused = await pipe.request({ op: 'observe' });
      assert.equal(paused.fatal, false);
      assert.equal(paused.pause, 'window');
      assert.match(paused.error, /minimized.*Dock/);
      assert.equal(paused.result, undefined);
      signal('restore');
      const restored = await pipe.request({ op: 'observe' });
      assert.ok(restored.ok, restored.error);
      assert.equal(restored.result.snapshotId, 2);
      assert.ok(restored.result.nodes.some(node => node.label === title));
    }
  } finally {
    pipe.close();
  }
}

// Exercise the same agent -> runtime -> controller -> helper round trip as
// an ordinary chat. Simulate approval only for our randomly identified window.
async function checkAgentRecovery(original) {
  const host = new DesktopHost(event => void desktop.handle(event));
  const turn = host.offer({
    sessionId, providerID: provider.providerID, signal: new AbortController().signal, allowed: () => true,
  });
  let approvals = 0, prompts = 0, restores = 0;
  const desktop = new DesktopController({
    root, provider: () => provider, notify() {},
    shortcut: { register: () => true, unregister() {} },
    confirm: async ({ detail, buttons }) => {
      if (focusOnly && approvals === 1 && buttons[0] === 'Stop sharing' && buttons[1] === 'Check again') {
        if (++restores !== 1 || !detail.startsWith('FrameCheck\n')) return false;
        signal('restore');
        return true;
      }
      if (++prompts > 2 || !detail.startsWith('FrameCheck · ' + bundleId + ' · ') || !detail.includes(' · ' + title + '\n')) return false;
      if (!detail.startsWith(original + '\n')) return 'next';
      approvals++;
      return true;
    },
    request: async (method, params) => {
      if (method === 'session.mode.get') return { mode: 'build' };
      if (method === 'desktop.respond') return host.respond(params);
      if (method === 'desktop.stop') return host.stop(params.token);
      assert.fail(method);
    },
  });
  desktop.enable(true);
  const call = async (op, args) => {
    const result = await turn.execute({ name: 'cuppet_desktop_' + op, arguments: JSON.stringify(args) });
    assert.ok(result.success, result.output);
    return op === 'request_access' ? null : JSON.parse(result.output);
  };
  try {
    await call('request_access', { app: 'FrameCheck', mode: 'foreground', screenshots: !focusOnly });
    const before = await call('observe', { screenshot: !focusOnly });
    assert.equal(before.focused, true);
    signal('agent-switch');
    await waitForFixture('agent-switched');
    const paused = await call('act', {
      snapshotId: before.snapshotId, action: 'press', ref: before.nodes.find(n => n.label === 'Test toggle').ref,
    });
    assert.equal(paused.status, 'paused');
    assert.equal(paused.actionSent, false);
    assert.equal(paused.focused, false);
    assert.equal(paused.nodes.find(n => n.label === 'Test toggle').value, '0');
    const focused = await call('act', { snapshotId: paused.snapshotId, action: 'focus' });
    assert.equal(focused.focused, true);
    assert.equal(focused.nodes.find(n => n.label === 'Test toggle').value, '0');
    if (focusOnly) {
      signal('minimize');
      const view = await call('observe', {});
      assert.equal(restores, 1);
      assert.equal(view.snapshotId, focused.snapshotId + 1);
      assert.ok(view.nodes.some(n => n.label === 'Page loaded'), 'Resumed on the wrong window');
      const timeout = await call('wait', { contains: 'Missing text', timeoutMs: 200 });
      assert.equal(timeout.matched, false);
      assert.equal(timeout.status, 'timed_out');
      assert.ok(timeout.nodes.some(n => n.label === 'Page loaded'));
      const next = await call('wait', {});
      assert.ok(next.snapshotId > timeout.snapshotId);
      assert.equal(next.nodes.find(n => n.label === 'Test toggle').value, '0');
      console.log('Verified in-turn recovery of a minimized window and continued use after a text timeout.');
    }
    assert.equal(approvals, 1);
    assert.equal(desktop.state().activity.appName, 'FrameCheck');
  } finally {
    turn.close();
    desktop.stop();
  }
  console.log('Verified agent recovery with fresh controls, no repeated action and one approval.');
}

// The fixture switches between two own, identically titled windows. Never
// activate, capture or operate a user window to manufacture a focus change.
async function checkFocusRecovery(mode) {
  const pipe = new DesktopPipe(controller.binary, () => {});
  try {
    const list = await pipe.request({ op: 'list', bundleId });
    assert.ok(list.ok, list.error);
    const { windows } = list.result;
    assert.equal(windows.length, 2);
    assert.ok(windows.every(w => w.startsWith('FrameCheck · ' + bundleId + ' · ') && w.endsWith(' · ' + title)));
    const x = windows.map(w => Number(w.match(/ · \((-?\d+), /)?.[1]));
    assert.ok(x.every(Number.isFinite) && x[0] !== x[1]);
    const index = x.indexOf(Math.min(...x));
    const grant = await pipe.request({ op: 'grant', index, mode, screenshots: !focusOnly });
    assert.ok(grant.ok, grant.error);
    const read = async () => {
      const view = await pipe.request({ op: 'observe', screenshot: !focusOnly });
      assert.ok(view.ok, view.error);
      if (!focusOnly) assert.ok(view.result.image, view.result.screenshotError);
      return view.result;
    };
    const toggle = view => {
      const button = view.nodes.find(n => n.label === 'Test toggle' && n.actions.includes('press'));
      assert.ok(button, 'Fixture toggle missing');
      return { op: 'act', snapshotId: view.snapshotId, ref: button.ref, input: { action: 'press' } };
    };
    const initial = await read();
    if (mode === 'background') {
      // The fixture returned focus to the decoy after checking the first press.
      assert.equal(initial.focused, false);
      assert.equal(initial.nodes.find(n => n.label === 'Test toggle')?.value, '1');
      // Changing the key window within a single app leaves both on screen.
      // Also take the entire fixture off screen while retaining the same grant.
      signal('hide');
      await waitForFixture('hidden');
      await sleep(500);
      const hidden = await read();
      assert.equal(hidden.focused, false);
      if (!focusOnly) assertFrame(hidden);
      const load = hidden.nodes.find(node => node.label === 'Load page' && node.actions.includes('press'));
      assert.ok(load, 'Missing asynchronous fixture control');
      const loaded = await pipe.request({ op: 'act', snapshotId: hidden.snapshotId, ref: load.ref, input: { action: 'press' } });
      assert.ok(loaded.ok, loaded.error);
      assert.match(loaded.result.outcome, /Observed UI change/);
      assert.ok(loaded.result.nodes.some(node => node.label === 'Page loaded'));
      assert.equal(loaded.result.snapshotId, hidden.snapshotId + 1);
      assert.equal(loaded.result.focused, false);
      if (!focusOnly) assertFrame(loaded.result);
      const reset = await pipe.request(toggle(loaded.result));
      assert.ok(reset.ok, reset.error);
      assert.match(reset.result.outcome, /Observed UI change/);
      assert.equal(reset.result.focused, false);
      signal('check-page');
      await waitForFixture('checked-page');
      assert.ok(existsSync(join(dir, 'page-presses-1')), 'Delayed control must be pressed exactly once');
      console.log('Verified delayed background update and next action without replay.');
      signal('unhide');
      await waitForFixture('unhidden');
      await sleep(500);
      const restored = await read();
      if (!focusOnly) assertFrame(restored);
      assert.equal(restored.nodes.find(n => n.label === 'Test toggle')?.value, '0');
      signal('check-background');
      await waitForFixture('checked-background');
      assert.ok(existsSync(join(dir, 'background-values-0-0')), 'Background press must only reset the selected checkbox');
      console.log('Verified background observation and isolated control across hiding and restoring the entire app.');
      return windows[index];
    }
    assert.equal(initial.focused, true);
    signal('switch');
    await waitForFixture('switched');
    const blocked = await pipe.request(toggle(initial));
    assert.equal(blocked.ok, false);
    assert.equal(blocked.fatal, false);
    assert.match(blocked.error, /Window still shared/);
    const inactive = await read();
    assert.equal(inactive.focused, false);
    const raised = await pipe.request({ op: 'act', snapshotId: inactive.snapshotId, input: { action: 'focus' } });
    assert.ok(raised.ok, raised.error);
    assert.equal(raised.result.focused, true);
    const stale = await pipe.request(toggle(initial));
    assert.equal(stale.fatal, false);
    assert.match(stale.error, /Stale snapshot/);
    const result = await pipe.request(toggle(raised.result));
    assert.ok(result.ok, result.error);
    assert.equal(result.result.nodes.find(n => n.label === 'Test toggle')?.value, '1');
    assert.match(result.result.outcome, /Observed UI change/);
    signal('check-toggle');
    await waitForFixture('checked');
    assert.ok(existsSync(join(dir, 'values-1-0')), 'Selected checkbox should be on and the other off');
    console.log('Verified focus loss, continued observation, explicit refocus and one isolated action on the original window.');
  } finally {
    pipe.close();
  }
}

// npm run desktop:stress:mac -- --inbox-only
// Use only the temporary AppKit inbox. Never inspect a browser or real mail.
async function checkInbox(screenshots) {
  const pipe = new DesktopPipe(controller.binary, () => {});
  const request = async payload => {
    const response = await pipe.request(payload);
    assert.ok(response.ok, response.error);
    return response.result;
  };
  const act = (view, node, input) => ({ op: 'act', snapshotId: view.snapshotId, ref: node.ref, input });
  try {
    const { windows } = await request({ op: 'list', bundleId });
    assert.equal(windows.length, 1);
    assert.ok(windows[0].startsWith('FrameCheck · ' + bundleId + ' · ') && windows[0].endsWith(' · ' + title));
    await request({ op: 'grant', index: 0, mode: 'foreground', screenshots });
    const observeInbox = { op: 'observe', screenshot: screenshots };
    // WebKit may publish its remote children after the AppKit window.
    // Wait for the complete fixture before issuing the first action.
    let inbox = await request(observeInbox);
    const loaded = view => view.nodes.some(n => n.label.includes('Delete permanently'));
    for (let i = 0; i < 20 && !loaded(inbox); i++) {
      await sleep(100);
      inbox = await request(observeInbox);
    }
    assert.ok(loaded(inbox), 'WebKit dialog did not load');
    assert.ok(!inbox.restricted);
    assert.ok(inbox.nodes.some(n => n.label === 'Application confirmation' || n.value === 'Application confirmation'));
    const searchField = view => view.nodes.find(n => n.label === 'Search mail' && n.actions.includes('set_value'));
    const field = searchField(inbox);
    assert.ok(field, 'Missing editable search field');
    assert.equal(inbox.focusedRef, field.ref);
    // The emoji occupies two UTF-16 units in the field editor's selection.
    const suggested = await request(act(inbox, field, { action: 'set_value', text: '📬 pay' }));
    const completed = searchField(suggested);
    assert.equal(completed?.value, '📬 payment details');
    assert.equal(suggested.focusedRef, completed.ref);
    assert.notEqual(suggested.status, 'unconfirmed');
    assert.equal(suggested.edit, 'autocomplete');
    assert.ok(!existsSync(join(dir, 'search-submitted')), 'Autocomplete must not submit a search');
    const edited = await request(act(suggested, completed, { action: 'set_value', text: 'payment confirmation' }));
    assert.notEqual(edited.status, 'unconfirmed');
    assert.notEqual(edited.edit, 'autocomplete');
    assert.ok(edited.nodes.some(n => n.label === 'Search mail' && n.value === 'payment confirmation'));
    assert.ok(!existsSync(join(dir, 'search-submitted')), 'Replacing the suggestion must not submit a search');
    const searched = await request({ op: 'act', snapshotId: edited.snapshotId, input: { action: 'key', key: 'enter' } });
    assert.ok(searched.nodes.some(n => n.label === 'Results for payment confirmation'), 'Enter must submit the search');
    assert.ok(existsSync(join(dir, 'search-submitted')));
    const subject = searched.nodes.find(n => n.label === 'Open application confirmation' && n.actions.includes('press'));
    assert.ok(subject, 'Missing WebKit message button');
    const opened = await request(act(searched, subject, { action: 'press' }));
    assert.ok(opened.nodes.some(n => n.label === 'Application received'));
    assert.ok(!existsSync(join(dir, 'delete-pressed')), 'Searching must not activate another control');

    // AXPress doesn't exercise mouse routing. Check actual WebKit events,
    // including both button transitions and the entire drag, in this window.
    let current = opened;
    if (screenshots) {
      for (const [action, label] of [['click', 'Delayed 1/1'], ['double_click', 'Double 3/3'], ['drag', 'Dragged 4/4']]) {
        await sleep(250);
        const view = await request(observeInbox);
        assert.ok(view.image, view.screenshotError);
        assert.equal(view.width, 480);
        const y = view.height - 246; // Web view bottom + 48 points
        const input = { action, x: 350, y, ...(action === 'drag' && { endX: 430, endY: y }) };
        current = await request({ op: 'act', snapshotId: view.snapshotId, input });
        assert.notEqual(current.status, 'unconfirmed', action);
        assert.ok(current.nodes.some(n => n.label === label || n.value === label), 'Missing pointer result ' + label);
      }
      console.log('Verified single, double and drag event counts on a real WebKit control.');
    }

    // These buttons only change labels inside the disposable local fixture.
    const webDelete = current.nodes.find(n => n.label.includes('Delete permanently'));
    assert.ok(webDelete?.actions.includes('press'), 'Missing WebKit dialog action');
    const removed = await request(act(current, webDelete, { action: 'press' }));
    assert.ok(removed.nodes.some(n => n.label.includes('Removed draft')));
    const remove = removed.nodes.find(n => n.label === 'Delete' && n.actions.includes('press'));
    assert.ok(remove, 'Missing AppKit Delete button');
    const deleted = await request(act(removed, remove, { action: 'press' }));
    assert.ok(deleted.nodes.some(n => n.label === 'Draft deleted'));
    assert.ok(existsSync(join(dir, 'delete-pressed')));
    const signIn = deleted.nodes.find(n => n.label === 'Sign in' && n.actions.includes('press'));
    assert.ok(signIn, 'Missing Sign in button');

    const checkProtected = async payload => {
      const response = await pipe.request(payload);
      assert.equal(response.ok, false);
      assert.equal(response.fatal, payload.op === 'resume');
      if (payload.op !== 'resume') assert.equal(response.pause, 'sensitive');
      if (payload.op === 'act') assert.equal(response.actionSent, true);
      else assert.match(response.error, /sensitive|protected|secure/i);
      assert.ok(!('result' in response || 'nodes' in response || 'image' in response), 'Secure view leaked a snapshot');
      assert.ok(!JSON.stringify(response).includes('fixture-secret-value'), 'Secure field value leaked');
    };
    await checkProtected(act(deleted, signIn, { action: 'press' }));
    await waitForFixture('secure-ready');
    signal('clear-secure');
    await waitForFixture('cleared');
    const resumed = await request({ op: 'resume' });
    assert.equal(resumed.snapshotId, deleted.snapshotId + 1);
    assert.ok(!('image' in resumed));
    assert.ok(resumed.nodes.some(n => n.label === 'Results for payment confirmation'));
    assert.ok(!JSON.stringify(resumed).includes('fixture-secret-value'));

    // This time the secure field stays present across the one allowed recheck.
    signal('restore-secure');
    await waitForFixture('restored');
    await checkProtected(observeInbox);
    await checkProtected({ op: 'resume' });
    console.log('Verified inline autocomplete, replacement and Enter search, WebKit dialog and AppKit button actions, sign-in handoff and stop on a still-protected resume.');
  } finally {
    pipe.close();
  }
}

async function stress() {
  const status = await controller.status();
  assert.ok(status.ready && status.accessibility, 'Stage the helper and grant Accessibility to the launching app first');
  if (!pickerOnly && !focusOnly && !inboxOnly) assert.ok(status.screen, 'Screen Recording permission required for the capture stress test');
  controller.enable(true);
  await checkPicker(false);
  const source = fileURLToPath(new URL(inboxOnly ? './fixtures/desktop-inbox.js' : './fixtures/desktop-windows.js', import.meta.url));
  execFileSync('/usr/bin/osacompile', ['-l', 'JavaScript', '-o', bundle, source]);
  // The picker excludes applications without a bundle identifier.
  execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', bundleId, join(bundle, 'Contents/Info.plist')]);
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', bundle]);
  fixture = spawn(join(bundle, 'Contents/MacOS/applet'), [], {
    env: { ...process.env, FIXTURE_DIR: dir, FIXTURE_TITLE: title, FIXTURE_CONTROL_MINIMIZE: pickerOnly || focusOnly ? '1' : '0' },
    stdio: 'inherit',
  });
  await once(fixture, 'spawn');
  await waitForFixture('ready');
  if (inboxOnly) return checkInbox(status.screen);
  await checkPicker(true);
  console.log('Verified scoped lookup before launch, two matching windows and one read-only observation.');
  if (pickerOnly) {
    console.log('Verified picker exclusion, pause and recovery in the original session as the fixture toggled AXMinimized.');
    return;
  }
  await checkFocusRecovery('foreground');
  const original = await checkFocusRecovery('background');
  await checkAgentRecovery(original);
  if (focusOnly) return;
  for (let i = 0; i < 10; i++) {
    await start();
    for (let id = 1; id <= 5; id++) await capture(id);
    await controller.handle({ type: 'desktop.closed', token });
    await finished();
  }
  await start();
  for (let id = 1; id <= 500; id++) {
    await capture(id);
    if (id % 100 === 0) {
      const rss = execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' });
      console.log('Snapshots', id, 'RSS KiB', rss.trim());
    }
  }
  await observe();
  assert.ok(reply?.fatal && reply.error === 'Session limit reached');
  await finished();

  let interrupted = 0;
  // A cold request can spend its entire time initializing. Warm each process
  // first, then interrupt requests at different points in a typical frame.
  const median = [...timings].sort((a, b) => a - b)[Math.floor(timings.length / 2)];
  for (const fraction of [0, 0.25, 0.5, 0.65, 0.8]) {
    await start();
    await capture(1);
    const pending = observe();
    if (fraction) await sleep(median * fraction);
    const prior = reply;
    if (fraction === 0.5) controller.stopSession(sessionId);
    else controller.stop();
    await pending;
    await finished();
    assert.ok(reply === prior, 'A reply arrived after Stop');
    if (prior) assert.ok(prior.ok, prior.error);
    else interrupted++;
  }
  assert.ok(interrupted > 0, 'No in-flight capture requests were interrupted');
  await start(false);
  await observe(false);
  assert.ok(reply?.ok && !reply.result.image);
  await observe();
  assert.ok(reply?.fatal && reply.error === 'Screenshots were not approved');
  await finished();

  await start();
  await capture(1);
  signal('resize');
  await waitForFixture('resized');
  await capture(2, true);
  signal('close');
  await waitForFixture('closed');
  await observe();
  assert.ok(reply?.fatal && reply.error.startsWith('Window closed'));
  await finished();
  timings.sort((a, b) => a - b);
  const ms = (p) => Math.round(timings[Math.floor((timings.length - 1) * p)]);
  console.log({ sessions, frames: timings.length, interrupted, medianMs: ms(0.5), p95Ms: ms(0.95), maxMs: ms(1) });
}

app.setPath('userData', dir);
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  let code = 1;
  try {
    await stress();
    code = 0;
  } catch (error) {
    console.error(error.stack);
  } finally {
    controller.stop();
    if (fixture?.pid && fixture.exitCode === null && !fixture.signalCode) {
      signal('quit');
      await Promise.race([once(fixture, 'exit'), sleep(1500)]);
      if (fixture.exitCode === null && !fixture.signalCode) fixture.kill();
    }
    rmSync(dir, { recursive: true, force: true });
    app.exit(code);
  }
});
