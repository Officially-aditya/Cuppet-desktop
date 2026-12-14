import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RuntimeClient } from '../src/main/runtime-client.mjs';
import { installRuntimeQuit } from '../src/main/runtime-quit.mjs';

function fakeApp() {
  const app = new EventEmitter();
  app.quit = () => {
    let prevented = false;
    app.emit('before-quit', { preventDefault() { prevented = true; } });
    if (!prevented) app.emit('quit');
  };
  return app;
}

test('repeated quit events wait for cleanup once and allow the final quit', async () => {
  const app = fakeApp();
  const calls = [];
  const { promise, resolve } = Promise.withResolvers();
  const quitting = installRuntimeQuit(app, {
    getRuntime: () => ({ stop() { calls.push('stop'); return promise; } }),
    dispose() { calls.push('dispose'); },
  });
  app.on('quit', () => calls.push('quit'));
  assert.equal(quitting(), false);
  app.quit();
  app.quit();
  await delay(5);
  assert.equal(quitting(), true);
  assert.deepEqual(calls, ['dispose', 'stop']);
  const done = once(app, 'quit');
  resolve();
  await done;
  assert.deepEqual(calls, ['dispose', 'stop', 'quit']);
});

test('the desktop deadline forces a stuck shutdown and ignores late completion', async () => {
  const app = fakeApp();
  const calls = [];
  const { promise, resolve } = Promise.withResolvers();
  installRuntimeQuit(app, {
    getRuntime: () => ({ stop: () => promise, forceStop() { calls.push('force'); } }),
    dispose() {},
    deadlineMs: 25,
  });
  app.on('quit', () => calls.push('quit'));
  const done = once(app, 'quit');
  app.quit();
  await done;
  resolve();
  await delay(5);
  assert.deepEqual(calls, ['force', 'quit']);
});

test('losing the desktop IPC channel stops the actual runtime even with stdin still open', async t => {
  await checkParentLoss(t, false);
});

test('parent loss enforces a deadline even when runtime service cleanup stalls', async t => {
  await checkParentLoss(t, true);
});

async function checkParentLoss(t, stall) {
  const dataDir = await mkdtemp(join(tmpdir(), 'cuppet-parent-loss-'));
  const entry = fileURLToPath(new URL('../src/runtime/main.mjs', import.meta.url));
  const args = [entry];
  if (stall) {
    const hook = join(dataDir, 'stall.mjs');
    const service = new URL('../src/runtime/service.mjs', import.meta.url);
    await writeFile(hook, `
      import { RuntimeService } from '${service.href}';
      RuntimeService.prototype.close = () => new Promise(() => {});
    `);
    args.unshift('--import', pathToFileURL(hook).href);
  }
  const child = spawn(process.execPath, args, {
    env: { ...process.env, CUPPET_DATA_DIR: dataDir },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  const exit = once(child, 'exit');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000);
  t.after(async () => {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
    await rm(dataDir, { recursive: true, force: true });
  });
  const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(5_000) });
  assert.match(String(ready), /runtime.ready/);
  assert.equal(child.stdin.writable, true);
  const start = Date.now();
  child.disconnect();
  await exit;
  const elapsed = Date.now() - start;
  if (stall) assert.ok(elapsed >= 3_800, 'cleanup did not get its grace period');
  assert.ok(elapsed < 5_000);
}

async function fixture(t, source, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'cuppet-shutdown-'));
  const entry = join(dataDir, 'child.mjs');
  await writeFile(entry, `
    process.stdin.resume();
    const ready = () => console.log(JSON.stringify({ kind: 'event', event: { type: 'runtime.ready', pid: process.pid } }));
    ${source}
  `);
  const client = new RuntimeClient({ entry, dataDir, ...options });
  t.after(async () => {
    await client.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  return client;
}

test('quit during startup closes the child without waiting for the ready timeout', async (t) => {
  const client = await fixture(t, "console.error('starting')", { startupTimeoutMs: 4_000 });
  const starting = once(client, 'stderr');
  const failed = assert.rejects(client.start(), /exited before ready|unavailable/i);
  await starting;
  const start = Date.now();
  await client.stop();
  assert.ok(Date.now() - start < 2_000, 'stop waited on startup');
  await failed;
});

test('stop before spawn cancels startup and permits a later explicit restart', async (t) => {
  const client = await fixture(t, 'ready()');
  const failed = assert.rejects(client.start(), /unavailable/i);
  await client.stop();
  await failed;
  await assert.rejects(client.request('health'), /unavailable/i);
  assert.equal((await client.start()).type, 'runtime.ready');
});

test('quitting during a recovery delay cancels the pending restart', async (t) => {
  const client = await fixture(t, `
    process.stdin.once('data', () => process.exit(1));
    ready();
  `, { restartDelaysMs: [5_000] });
  await client.start();
  const recovering = once(client, 'recovering');
  const interrupted = assert.rejects(client.request('health'), /unavailable/i);
  await recovering;
  const start = Date.now();
  await client.stop();
  await interrupted;
  assert.ok(Date.now() - start < 2_000);
  await assert.rejects(client.request('health'), /unavailable/i);
});

test('concurrent stops wait for the same exit, even during a recovery retirement', async (t) => {
  const client = await fixture(t, `
    process.stdin.on('end', () => { console.error('closing'); setTimeout(() => process.exit(0), 150); });
    ready();
  `, { idleProbeAfterMs: 1, healthProbeTimeoutMs: 50 });
  const exits = [];
  client.on('exit', event => exits.push(event));
  await client.start();
  await delay(10);
  const closing = once(client, 'stderr');
  const interrupted = assert.rejects(client.request('session.get'), /unavailable/i);
  await closing;
  await Promise.all([client.stop(), client.stop()]);
  assert.equal(exits.length, 1);
  assert.equal(exits[0].expected, true);
  await interrupted;
  await assert.rejects(client.request('health'), /unavailable/i);
});

test('a hung child is reaped before every stop resolves', { timeout: 10_000 }, async (t) => {
  const client = await fixture(t, `
    process.on('SIGTERM', () => console.error('term'));
    process.stdin.on('end', () => console.error('eof'));
    setInterval(() => {}, 1000);
    ready();
  `);
  const exits = [];
  let output = '';
  client.on('stderr', chunk => { output += chunk; });
  client.on('exit', event => exits.push(event));
  await client.start();
  const start = Date.now();
  const observed = await Promise.all([client.stop(), client.stop()].map(async stop => {
    await stop;
    return exits.length;
  }));
  assert.deepEqual(observed, [1, 1]);
  assert.ok(Date.now() - start < 6_000);
  assert.equal(exits[0].expected, true);
  if (process.platform !== 'win32') {
    assert.match(output, /eof\s+term/);
    assert.equal(exits[0].signal, 'SIGKILL');
  }
});
