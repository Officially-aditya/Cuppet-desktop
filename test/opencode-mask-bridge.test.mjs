import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { nativeMaskingFor } from '../src/runtime/execution/search-masking.mjs';
import { openCodeMcpEnvironment } from '../src/runtime/providers/opencode-mcp.mjs';
import plugin from '../src/runtime/providers/opencode-steering/index.js';
import { CuppetMcpToolSession } from '../src/runtime/providers/transports/acp/cuppet-mcp-tool-session.mjs';

const native = ['read', 'grep', 'glob', 'edit', 'write', 'patch', 'shell'];
const hidden = ['tst_read', 'tst_explore', 'tst_edit_batch', 'tst_validate', 'cuppet_execute'];
const retained = ['cuppet_plan', 'cuppet_memory_search', 'question', 'git_push', 'background_process'];
const tools = [...hidden, ...retained].map(name => ({ function: { name } }));

async function fixture(t, overrides = {}, supportsTransform = true) {
  const projectRoot = await mkdtemp(join(tmpdir(), 'cuppet-opencode-'));
  await writeFile(join(projectRoot, 'fixture.txt'), 'private text\n');
  const bridge = await new CuppetMcpToolSession({ sessionId: 'conversation', backendId: 'opencode', projectRoot }).start();
  t.after(async () => { await bridge.close(); await rm(projectRoot, { force: true, recursive: true }); });
  const calls = [];
  const turn = {
    tools, nativeMasking: true,
    executeTool: async call => {
      calls.push(call);
      return { success: false, denied: true, output: 'Permission denied by Cuppet.' };
    },
    ...overrides,
  };
  bridge.setTurn(turn);
  const descriptor = bridge.descriptor();
  const options = JSON.parse(openCodeMcpEnvironment({}, '2.0.27', [descriptor]).OPENCODE_CONFIG_CONTENT).plugins[0].options;
  const registry = new Map([...native, ...hidden.map(name => 'cuppet-runtime_' + name)].map(id => [id, { id, input: { type: 'object', title: id } }]));
  const prompts = [];
  const ctx = {
    location: { directory: projectRoot }, options,
    tool: {
      transform(callback) {
        callback({ remove: id => registry.delete(id), update: (id, update) => update(registry.get(id)) });
      },
      async list() { return retained.map(name => ({ id: 'cuppet-runtime_' + name })); },
    },
    agent: { get: async () => ({ data: { permissions: [{ action: '*', resource: '*', effect: 'allow' }] } }) },
    session: { get: async () => ({}), prompt: async input => { prompts.push(input); } },
  };
  if (!supportsTransform) delete ctx.tool.transform;
  const cleanup = await plugin.setup(ctx);
  t.after(cleanup);
  const read = (sessionID = 'first', signal = new AbortController().signal) =>
    registry.get('read').execute({ path: 'fixture.txt' }, { sessionID, signal, agent: 'build', messageID: 'm', id: 'c' });
  return { ctx, registry, calls, bridge, descriptor, read, prompts, turn, cleanup };
}

test('OpenCode masking defaults on, respects opt-out and honors an explicit benchmark policy', () => {
  assert.equal(nativeMaskingFor('opencode', {}), true);
  assert.equal(nativeMaskingFor('opencode', { CUPPET_NATIVE_MASKING: '0' }), false);
  const benchmark = { CUPPET_PROVIDER_BENCHMARK: '1' };
  assert.equal(nativeMaskingFor('opencode', benchmark), false);
  assert.equal(nativeMaskingFor('opencode', { ...benchmark, CUPPET_EXECUTION_BENCHMARK_POLICY: 'masked' }), true);
});

test('an older plugin API or disabled masking preserves the entire MCP catalog and steering', async t => {
  for (const enabled of [true, false]) {
    const { bridge, registry } = await fixture(t, { nativeMasking: enabled }, !enabled);
    assert.equal(await bridge.bindNativeSession('first'), false);
    assert.equal(bridge.canSteer(), true);
    assert.deepEqual(bridge.toolCatalog().toolNames, [...hidden, ...retained]);
    assert.equal(registry.get('read').execute, undefined);
  }
});

test('OpenCode negotiates masking only for the v2 plugin, preserving steering and native schemas', async t => {
  const { bridge, descriptor, registry, prompts } = await fixture(t);
  assert.deepEqual(openCodeMcpEnvironment({}, '1.18.30', [descriptor]), {});
  assert.deepEqual(Object.keys(JSON.parse(openCodeMcpEnvironment({}, '3.0.0', [descriptor]).OPENCODE_CONFIG_CONTENT).plugins[0].options), ['endpoint', 'token']);
  assert.deepEqual([...registry.keys()], native);
  for (const [id, tool] of registry) {
    assert.equal(typeof tool.execute, 'function');
    assert.deepEqual(tool.input, { type: 'object', title: id });
  }
  assert.deepEqual(bridge.toolCatalog().toolNames, retained);
  assert.equal(await bridge.bindNativeSession('first'), true);
  await bridge.steer({ sessionId: 'first', text: 'keep going' });
  assert.deepEqual(prompts, [{ sessionID: 'first', text: 'keep going', files: [], delivery: 'steer' }]);
});

test('native tool requests are restricted to the bound ACP session and never retry permission denials', async t => {
  const { bridge, calls, read, turn, ctx } = await fixture(t);
  await assert.rejects(read(), /unavailable/);
  await bridge.bindNativeSession('first');
  await assert.rejects(read(), /denied by Cuppet/);
  assert.equal(calls.length, 1);
  bridge.setTurn();
  await assert.rejects(read(), /unavailable/);
  bridge.setTurn(turn);
  await bridge.bindNativeSession('second');
  await assert.rejects(read('first'), /unavailable/);
  ctx.session.get = async () => ({ permissions: [{ action: 'read', resource: '*', effect: 'deny' }] });
  await assert.rejects(read('second'), /den/i);
  ctx.session.get = async () => ({ permissions: [{ action: 'read', resource: '*', effect: 'ask' }] });
  await assert.rejects(read('second'), /den/i);
  assert.equal(calls.length, 1);
  ctx.session.get = async () => ({});
  await assert.rejects(read('second'), /denied by Cuppet/);
  assert.equal(calls.length, 2);
});

test('ordinary MCP clients cannot forge native calls or invoke hidden definitions', async t => {
  const { bridge, descriptor, calls } = await fixture(t);
  await bridge.bindNativeSession('first');
  const socket = connect(descriptor.steering.endpoint);
  t.after(() => socket.destroy());
  const replies = createInterface({ input: socket })[Symbol.asyncIterator]();
  const request = async message => {
    socket.write(JSON.stringify(message) + '\n');
    return JSON.parse((await replies.next()).value);
  };
  const token = descriptor.env.find(item => item.name === 'CUPPET_MCP_BRIDGE_TOKEN').value;
  assert.ok((await request({ id: 1, method: 'hello', token })).result.ok);
  assert.match((await request({ id: 2, method: 'native/call', params: { tool: 'read', args: { path: 'fixture.txt' }, sessionId: 'first' } })).error.message, /Unsupported/);
  assert.deepEqual((await request({ id: 3, method: 'tools/list' })).result.tools.map(tool => tool.name), retained);
  assert.ok((await request({ id: 4, method: 'tools/call', params: { name: 'tst_read' } })).result.isError);
  assert.equal(calls.length, 0);
});

test('aborting an OpenCode permission prompt releases the native queue without executing the request', { timeout: 5_000 }, async t => {
  const started = Promise.withResolvers();
  const { ctx, bridge, calls, read } = await fixture(t, {
    requestAgentPermission: async ({ signal, forcePrompt }) => {
      started.resolve();
      assert.equal(forcePrompt, true);
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return 'once';
    },
  });
  await bridge.bindNativeSession('first');
  ctx.session.get = async () => ({ permissions: [{ action: 'read', resource: '*', effect: 'ask' }] });
  const controller = new AbortController();
  const pending = assert.rejects(read('first', controller.signal), { name: 'AbortError' });
  await started.promise;
  controller.abort();
  await pending;
  ctx.session.get = async () => ({});
  await assert.rejects(read(), /denied by Cuppet/);
  assert.equal(calls.length, 1);
});

test('a cancelled queued request cannot execute in the next turn and socket loss rejects pending callers', { timeout: 5_000 }, async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let count = 0;
  const { bridge, read, cleanup } = await fixture(t, { executeTool: async () => {
    count++;
    started.resolve();
    return finish.promise;
  } });
  await bridge.bindNativeSession('first');
  const pending = assert.rejects(read(), /closed/);
  await started.promise;
  const cancel = new AbortController();
  const queued = assert.rejects(read('first', cancel.signal), { name: 'AbortError' });
  await bridge.steer({ sessionId: 'first', text: 'still here' });
  cancel.abort();
  await queued;
  bridge.setTurn();
  cleanup();
  await pending;
  finish.resolve({ success: false, output: 'cancelled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 1);
});
