import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexAppServerClient, resolveCodexAppServerCommand } from '../src/runtime/codex-app-server.mjs';
import { parseCodexAccount } from '../src/runtime/codex-account.mjs';

const fixture = fileURLToPath(new URL('./fixtures/fake-codex-app-server.mjs', import.meta.url));

test('pre-run benchmark audit captures the actual initial model input and excludes account requests', async () => {
  const keys = ['CUPPET_PROVIDER_BENCHMARK', 'CUPPET_PRERUN_ENRICHMENT', 'CUPPET_DATA_DIR'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const dir = await mkdtemp(join(tmpdir(), 'cuppet-input-audit-'));
  Object.assign(process.env, { CUPPET_PROVIDER_BENCHMARK: '1', CUPPET_PRERUN_ENRICHMENT: '1', CUPPET_DATA_DIR: dir });
  const client = new CodexAppServerClient({ command: process.execPath, args: [fixture] });
  client.on('request', (message) => client.respond(message.id, { contentItems: [], success: true }));
  try {
    await client.start();
    await client.request('account/read', {});
    const thread = { developerInstructions: 'Complete the assigned task.' };
    await client.request('thread/start', thread);
    const params = { threadId: 'primary', input: [{ type: 'text', text: '<CUPPET_CONTEXT>initial memory</CUPPET_CONTEXT>' }] };
    await client.request('turn/start', params);
    const records = (await readFile(join(dir, 'benchmark-provider-inputs.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(records.length, 2);
    assert.equal(records[0].message.method, 'thread/start');
    assert.deepEqual(records[0].message.params, thread);
    assert.equal(records[1].message.method, 'turn/start');
    assert.deepEqual(records[1].message.params, params);
  } finally {
    await client.close(); await rm(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});

test('Codex app-server transport initializes and reads official ChatGPT account union', async () => {
  const client = new CodexAppServerClient({ command: process.execPath, args: [fixture] });
  try {
    const requestPromise = once(client, 'request');
    await client.start();
    const account = parseCodexAccount(await client.request('account/read', {}));
    assert.equal(account.loggedIn, true);
    assert.equal(account.type, 'chatgpt');
    assert.equal(account.email, 'fake@example.com');
    assert.equal(account.planType, 'plus');

    const [request] = await requestPromise;
    assert.equal(request.method, 'item/tool/call');
    assert.equal(request.params.tool, 'echo');
    const toolResponse = once(client, 'notification');
    client.respond(request.id, { contentItems: [{ type: 'inputText', text: 'ok' }], success: true });
    const [notification] = await toolResponse;
    assert.equal(notification.method, 'test/tool-response');
    assert.equal(notification.params.success, true);
  } finally {
    await client.close();
  }
});

test('Codex app-server transport exposes ChatGPT login start and completion', async () => {
  const client = new CodexAppServerClient({ command: process.execPath, args: [fixture] });
  try {
    await client.start();
    const completed = once(client, 'notification');
    const result = await client.request('account/login/start', { type: 'chatgpt', useHostedLoginSuccessPage: true, appBrand: 'chatgpt' });
    assert.equal(result.type, 'chatgpt');
    assert.equal(result.loginId, 'fake-login');
    assert.match(result.authUrl, /^https:\/\//);
    let notification;
    for (;;) {
      [notification] = await completed;
      if (notification.method === 'account/login/completed') break;
    }
    assert.equal(notification.params.loginId, 'fake-login');
    assert.equal(notification.params.success, true);
  } finally {
    await client.close();
  }
});

test('packaged Codex resolver requires and uses the canonical code-mode host package', async () => {
  const resources = await mkdtemp(join(tmpdir(), 'cuppet-codex-package-'));
  const bin = join(resources, 'codex', 'darwin-arm64', 'bin');
  const appServer = join(bin, 'codex-app-server');
  const codeModeHost = join(bin, 'codex-code-mode-host');
  try {
    await mkdir(bin, { recursive: true });
    await writeFile(appServer, '#!/bin/sh\nexit 0\n');
    await writeFile(codeModeHost, '#!/bin/sh\nexit 0\n');
    await chmod(appServer, 0o755);
    await chmod(codeModeHost, 0o755);

    const resolved = await resolveCodexAppServerCommand({ resourcesPath: resources, env: {}, platform: 'darwin', arch: 'arm64' });
    assert.deepEqual(resolved, { command: appServer, args: [], source: 'packaged' });
  } finally {
    await rm(resources, { recursive: true, force: true });
  }
});

test('account parser rejects API-key auth as subscription login', () => {
  const account = parseCodexAccount({ account: { type: 'apiKey' } });
  assert.equal(account.loggedIn, false);
  assert.equal(account.method, 'apiKey');
});

test('closing Codex forcefully retires a process that ignores graceful shutdown', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cuppet-codex-stubborn-'));
  const path = join(dir, 'server.mjs');
  await writeFile(path, `
    import { createInterface } from 'node:readline';
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 1000);
    createInterface({ input: process.stdin }).on('line', (line) => {
      const message = JSON.parse(line);
      if (message.id != null) process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\\n');
    });
  `);
  const client = new CodexAppServerClient({ command: process.execPath, args: [path] });
  try {
    await client.start();
    const exited = once(client, 'exit');
    await client.close();
    const [event] = await exited;
    assert.equal(event.signal, 'SIGKILL');
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Cuppet disables inherited desktop transports before initializing the Codex server', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cuppet-codex-args-'));
  const path = join(dir, 'args.mjs');
  await writeFile(path, `
    import { createInterface } from 'node:readline';
    createInterface({ input: process.stdin }).on('line', line => {
      const { id } = JSON.parse(line);
      if (id) console.log(JSON.stringify({ id, result: process.argv.slice(2) }));
    });
  `);
  const args = [path, 'app-server'];
  const client = new CodexAppServerClient({ command: process.execPath, args });
  try {
    await client.start();
    const [subcommand, ...flags] = await client.request('args');
    assert.equal(subcommand, 'app-server');
    assert.deepEqual(args, [path, 'app-server']);
    const config = new Map();
    for (let i = 0; i < flags.length; i += 2) {
      assert.equal(flags[i], '-c');
      const [key, ...value] = flags[i + 1].split('=');
      config.set(key, value.join('='));
    }
    for (const name of ['computer-use', 'unified-computer-use', 'browser']) {
      assert.equal(config.get('plugins.' + name + '@openai-bundled.enabled'), 'false');
    }
    for (const name of ['cua_repl', 'computer-use', 'node_repl']) {
      assert.match(config.get('mcp_servers.' + name), /enabled\s*=\s*false/);
    }
    assert.equal(config.get('notify'), '[]');
    assert.equal(config.has('plugins'), false);
    assert.equal(config.has('mcp_servers'), false);
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});
