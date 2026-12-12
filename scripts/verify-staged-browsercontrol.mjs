import assert from 'node:assert/strict';
import { access, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { BrowserControlManager } from '../src/runtime/browser-control-manager.mjs';
import { hasHardcodedLocalWrite } from './browsercontrol-path-guard.mjs';
import { BROWSERCONTROL_SOURCE_REVISION } from './browsercontrol-source-pin.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const staged = join(root, 'vendor', 'browsercontrol');
const runtime = join(staged, 'dist', 'local', 'runtime.js');

await access(runtime);
const runtimeSource = await readFile(runtime, 'utf8');
const pkg = JSON.parse(await readFile(join(staged, 'package.json'), 'utf8'));
const manifest = JSON.parse(await readFile(join(staged, 'browsercontrol-package.json'), 'utf8'));
assert.equal(pkg.name, 'chrome-computer-use');
assert.equal(manifest.vendor, 'Officially-aditya');
assert.equal(manifest.product, 'browserControl');
assert.equal(manifest.package, 'chrome-computer-use');
assert.equal(manifest.version, pkg.version);
assert.equal(manifest.sourceRevision, BROWSERCONTROL_SOURCE_REVISION);
assert.equal(manifest.entry, 'dist/local/runtime.js');
assert.equal(manifest.bundled, true);
assert.equal(manifest.localPort, 8765);
assert.doesNotMatch(runtimeSource, /^\s*import\s+.*?from\s+["']@modelcontextprotocol\//m, 'bundled browserControl still imports MCP packages externally');
assert.doesNotMatch(runtimeSource, /^\s*import\s+.*?from\s+["']ws["']/m, 'bundled browserControl still imports ws externally');
assert.doesNotMatch(runtimeSource, /current_view\.jpg|E:\/aditya\/Survey/i, 'bundled browserControl contains the old device-specific screenshot path');

// Never ship a fixed local path. browserControl previously saved screenshots
// to a developer-specific path such as E:/<name>/Survey/current_view.jpg.
assert.deepEqual((await readdir(staged)).filter((entry) => entry !== '.gitkeep').sort(), ['browsercontrol-package.json', 'dist', 'package.json']);
assert.deepEqual(await readdir(join(staged, 'dist')), ['local']);
assert.deepEqual(await readdir(join(staged, 'dist', 'local')), ['runtime.js']);
assert.equal(hasHardcodedLocalWrite(runtimeSource), false, 'staged browserControl writes to a hardcoded local path');

await new Promise((resolvePromise, reject) => {
  const child = spawn(process.execPath, ['--check', runtime], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.once('error', reject);
  child.once('exit', (code) => code === 0 ? resolvePromise() : reject(new Error(`browserControl runtime syntax check failed: ${stderr.trim()}`)));
});

const manager = new BrowserControlManager({ entry: runtime, port: 18765 });
try {
  const running = await manager.connect();
  assert.equal(running.available, true, running.message || 'staged browserControl runtime was not discovered');
  assert.equal(running.running, true, running.message || 'staged browserControl runtime did not start');
  assert.ok(running.toolCount > 0, 'staged browserControl MCP tool list is empty');
} finally {
  await manager.close().catch(() => undefined);
}

console.log(`browserControl bundled runtime verified and started: ${runtime}`);
