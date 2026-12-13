import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { BROWSERCONTROL_SOURCE_REVISION } from '../scripts/browsercontrol-source-pin.mjs';
import { credentialStorageStatus } from '../src/main/credential-storage.mjs';
import { RuntimeClient } from '../src/main/runtime-client.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('Linux basic_text credential backend is rejected even when Electron reports encryption available', () => {
  const unsafe = credentialStorageStatus({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'basic_text' }, 'linux');
  assert.equal(unsafe.available, false);
  assert.equal(unsafe.backend, 'basic_text');
  assert.match(unsafe.reason, /unprotected basic_text/);

  const secure = credentialStorageStatus({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret' }, 'linux');
  assert.equal(secure.available, true);
  assert.equal(secure.backend, 'gnome_libsecret');

  assert.equal(credentialStorageStatus({ isEncryptionAvailable: () => true }, 'darwin').available, true);
  assert.equal(credentialStorageStatus({ isEncryptionAvailable: () => false }, 'win32').available, false);
});

test('RuntimeClient creates its data directory, speaks stdio RPC, and shuts down gracefully', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cuppet-e1-runtime-client-'));
  await rm(dataDir, { recursive: true, force: true });
  const fixture = fileURLToPath(new URL('../test-support/runtime-client-child.mjs', import.meta.url));
  const client = new RuntimeClient({ entry: fixture, dataDir, execPath: process.execPath, startupTimeoutMs: 3_000 });
  try {
    const ready = await client.start().then(() => client.waitForReady());
    assert.equal(ready.type, 'runtime.ready');
    const health = await client.request('health');
    assert.deepEqual(health, { ok: true, runtime: 'fixture' });
  } finally {
    await client.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('package metadata makes bootstrap security, audit, and ASAR packaging authoritative', async () => {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.main, 'src/main/bootstrap.mjs');
  assert.equal(pkg.build.appId, 'com.cuppet.desktop');
  assert.equal(pkg.build.productName, 'Cuppet');
  assert.equal(pkg.build.asar, true);
  assert.equal(pkg.build.allowMissingDependencies, undefined);
  const packagedFiles = new Set(pkg.build.files ?? []);
  for (const required of [
    'src/main/**/*',
    'src/preload/**/*',
    'src/runtime/**/*',
    'src/cli/**/*',
    'src/remote-app/**/*',
    'dist-renderer/**/*',
    'build/icon.png',
    'package.json',
  ]) assert.ok(packagedFiles.has(required), `missing packaged surface: ${required}`);
  assert.equal(packagedFiles.has('src/**/*'), false, 'packaging should stay explicit instead of bundling every source file');
  assert.deepEqual(pkg.dependencies, { json5: '2.2.3', 'node-pty': '^1.1.0', 'vscode-jsonrpc': '8.2.1' });
  assert.equal(pkg.devDependencies['vscode-jsonrpc'], undefined, 'Copilot account usage transport must ship in production builds');
  assert.equal(pkg.devDependencies['node-pty'], undefined, 'the interactive terminal must ship in production builds');
  assert.deepEqual(
    pkg.build.asarUnpack,
    ['src/runtime/providers/transports/acp/cuppet-mcp-stdio.mjs', 'src/runtime/codex-mask-hook.mjs', 'src/runtime/providers/opencode-steering/**/*', 'node_modules/node-pty/**/*'],
    'external ACP, Codex masking hook, OpenCode steering, and native terminal helpers must be available outside ASAR',
  );
  assert.equal(pkg.devDependencies.electron, '44.9.3');
  assert.equal(pkg.devDependencies['electron-builder'], '26.15.3');
  assert.match(pkg.scripts['pack:dir'], /electron-builder --dir --publish never$/);
  assert.equal(pkg.scripts['e1:audit-runtime'], 'npm audit --audit-level=high');
  assert.equal(pkg.scripts['e1:package-smoke'], 'node scripts/smoke-packaged-runtime.mjs');

  const bootstrap = await readFile(join(root, 'src/main/bootstrap.mjs'), 'utf8');
  assert.match(bootstrap, /requestSingleInstanceLock/);
  assert.match(bootstrap, /setWindowOpenHandler/);
  assert.match(bootstrap, /setPermissionRequestHandler/);
  assert.match(bootstrap, /setPermissionCheckHandler/);
  assert.match(bootstrap, /will-navigate/);
});

test('desktop workflows check out the BrowserControl revision accepted by staging', async () => {
  for (const name of ['apple-silicon-test', 'build-desktop', 'ci', 'release-windows', 'release']) {
    const workflow = await readFile(join(root, '.github/workflows', name + '.yml'), 'utf8');
    const checkout = workflow.match(/repository:\s*Officially-aditya\/browserControl\s+ref:\s*(\S+)/);
    assert.equal(checkout?.[1], BROWSERCONTROL_SOURCE_REVISION, name + ' must match scripts/browsercontrol-source-pin.mjs');
  }
});

test('Windows release packages native terminal helpers and smoke tests the installed terminal', async () => {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
  const config = JSON.parse(await readFile(join(root, 'build/electron-builder.win.json'), 'utf8'));
  assert.deepEqual(config.asarUnpack, pkg.build.asarUnpack);
  assert.equal(lock.packages[''].dependencies['node-pty'], pkg.dependencies['node-pty']);
  assert.equal(lock.packages['node_modules/node-pty'].dev, undefined);
  assert.equal(lock.packages['node_modules/node-addon-api'].dev, undefined);

  const workflow = await readFile(join(root, '.github/workflows/release-windows.yml'), 'utf8');
  const build = workflow.indexOf('run: npm run release:win');
  const smoke = workflow.indexOf('run: node scripts/smoke-packaged-terminal.mjs');
  const publish = workflow.indexOf('- name: Publish or update GitHub release assets');
  assert.ok(build >= 0 && smoke > build && publish > smoke, 'packaged terminal verification must pass before publishing Windows assets');
});

test('every build config uses the same runtime-compatible Electron fuses', async () => {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const configs = [pkg.build, ...await Promise.all(['release', 'win'].map(async name =>
    JSON.parse(await readFile(join(root, `build/electron-builder.${name}.json`), 'utf8'))))];
  const expected = {
    runAsNode: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    onlyLoadAppFromAsar: true,
    resetAdHocDarwinSignature: true,
  };
  for (const config of configs) {
    assert.equal(config.asar, true);
    assert.deepEqual(config.electronFuses, expected);
    assert.notEqual(config.electronFuses.runAsNode, false, 'runtime and MCP children need ELECTRON_RUN_AS_NODE');
  }
  for (const name of ['build-desktop', 'release-windows', 'release']) {
    const workflow = await readFile(join(root, `.github/workflows/${name}.yml`), 'utf8');
    for (const script of ['runtime', 'codex', 'browsercontrol']) assert.ok(workflow.includes(`scripts/smoke-packaged-${script}.mjs`));
  }
});
