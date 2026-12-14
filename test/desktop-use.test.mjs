import test from 'node:test';
import assert from 'node:assert/strict';
import { DesktopController, STOP_KEY } from '../src/main/desktop-use-controller.mjs';
import { DesktopHost } from '../src/runtime/desktop-use.mjs';
import { ToolRuntime } from '../src/runtime/tool-runtime.mjs';
import { JournaledToolRuntime } from '../src/runtime/journaled-tool-runtime.mjs';
import { PermissionBroker } from '../src/runtime/permissions.mjs';

const provider = { providerID: 'codex' };
const call = (name, args = {}) => ({ id: 'tool', name: 'cuppet_desktop_' + name, arguments: JSON.stringify(args) });
const marker = 'RAW_TEST_MARKER_78453';
function fixture(t, overrides = {}) {
  const events = [],
    requests = [],
    lifecycle = [];
  const signal = new AbortController();
  let desktop, grant, stop;
  const host = new DesktopHost((event) => {
    events.push(event);
    void controller.handle(event);
  });
  const controller = new DesktopController({
    root: '/unused',
    provider: () => provider,
    confirm: async (options) => {
      lifecycle.push('confirm');
      assert.equal(options.defaultId, 0);
      return true;
    },
    notify: () => {},
    shortcut: {
      register(key, fn) {
        assert.equal(key, STOP_KEY);
        stop = fn;
        return true;
      },
      unregister() {
        lifecycle.push('unregister');
      },
    },
    indicator: async () => ({
      close() {
        lifecycle.push('indicator closed');
      },
      activity() {},
    }),
    pipe: () => ({
      close() {
        lifecycle.push('closed');
      },
      async request(value) {
        requests.push(value);
        if (value.op === 'list') return { ok: true, result: { windows: ['A', 'B'] } };
        if (value.op === 'grant') return { ok: true, result: { ready: true } };
        return { ok: true, result: { nodes: [{ label: marker, value: 'ready' }], snapshotId: 1, image: 'QUJD' } };
      },
    }),
    request: async (method, params) => {
      if (method === 'session.mode.get') return { mode: 'build' };
      if (method === 'desktop.send') {
        grant = params.grant;
        desktop = host.begin({ ...grant, sessionId: 's1', providerID: 'codex', signal: signal.signal, allowed: () => true });
        return { accepted: true };
      }
      if (method === 'desktop.respond') return host.respond(params);
      if (method === 'desktop.stop') return host.stop(params.token);
      throw Error('Unexpected ' + method);
    },
    ...overrides,
  });
  t.after(() => {
    controller.stop();
    host.close();
  });
  const send = async (mode = 'foreground', screenshots = true) => {
    controller.enable(true);
    const { selection } = await controller.list();
    await controller.send({ sessionId: 's1', provider }, { index: 1, selection, mode, screenshots });
    return desktop;
  };
  return { controller, host, events, requests, lifecycle, signal, send, stop: () => stop(), token: () => grant.token };
}

test('Full Access, exact/session prompts and Plan cannot substitute for local consent', async () => {
  const broker = new PermissionBroker({ interactive: false });
  for (const flag of [false, true, 'full'])
    for (const planMode of [false, true]) {
      broker.setAuto('s1', flag);
      for (const action of ['desktop-read', 'desktop-control', 'desktop-capture', 'cuppet_desktop_act']) {
        await assert.rejects(broker.authorize({ sessionId: 's1', action, planMode }), { code: 'desktop_grant_required' });
      }
    }
});

test('local picker is off by default, single-use and tied to the displayed provider and window', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.controller.list());
  const session = await f.send();
  assert.equal(f.requests[1].index, 1);
  assert.equal(f.controller.state().sharing, 'B');
  await assert.rejects(f.controller.list());
  assert.equal((await session.execute(call('observe', { screenshot: true }))).contentItems[1].imageUrl, 'data:image/png;base64,QUJD');
  await f.controller.handle({ type: 'desktop.request', token: 'wrong', sessionId: 's1', providerID: 'codex', request: { op: 'act' } });
  assert.equal(f.requests.length, 3);
  await f.controller.handle({
    type: 'desktop.request',
    token: f.token(),
    sessionId: 's1',
    providerID: 'other',
    request: { op: 'act' },
  });
  assert.equal(f.controller.state().sharing, '');
  assert.equal((await session.execute(call('observe'))).success, false);
  assert.equal(f.requests.length, 3);
});

test('consent cancellation, Plan mode, expired picker and unavailable emergency stop fail closed', async (t) => {
  for (const options of [
    { confirm: async () => false },
    { request: async () => ({ mode: 'plan' }) },
    { shortcut: { register: () => false } },
  ]) {
    const f = fixture(t, options);
    await assert.rejects(f.send());
    assert.deepEqual(
      f.requests.map((r) => r.op),
      ['list'],
    );
    assert.ok(f.lifecycle.includes('closed'));
  }
  const f = fixture(t);
  f.controller.enable(true);
  const first = await f.controller.list();
  await f.controller.list();
  await assert.rejects(f.controller.send({ provider }, { selection: first.selection, mode: 'observe', index: 0, screenshots: false }));
});

test('observe-only provider cannot inject actions, window identifiers or request images', async (t) => {
  const f = fixture(t);
  const session = await f.send('observe', false);
  assert.equal(session.definitions().length, 2);
  for (const c of [
    call('act'),
    call('observe', { op: 'grant' }),
    call('observe', { screenshot: true }),
    call('observe', { pid: 23 }),
    { ...call('wait'), arguments: '{bad' },
  ]) {
    assert.equal((await session.execute(c)).success, false);
  }
  assert.equal(f.requests.length, 2);
  const result = await session.execute(call('wait', { contains: 'ready' }));
  assert.equal(result.contentItems.length, 1);
  f.stop();
  assert.deepEqual(session.definitions(), []);
  assert.ok(f.lifecycle.includes('indicator closed'));
  assert.ok(f.lifecycle.includes('unregister'));
});

test('abort closes pending request and ignores late or incorrectly correlated replies', async () => {
  const abort = new AbortController();
  const events = [];
  const host = new DesktopHost((event) => events.push(event));
  const session = host.begin({
    token: 'secret',
    sessionId: 's',
    providerID: 'p',
    mode: 'foreground',
    signal: abort.signal,
    allowed: () => true,
  });
  const pending = session.execute(call('observe'));
  assert.equal((await session.execute(call('observe'))).success, false);
  const reply = { ...events[0], reply: { ok: true, result: { nodes: [] } } };
  assert.equal(host.respond({ ...reply, token: 'fake' }), false);
  assert.equal(host.respond({ ...reply, requestId: 'fake' }), false);
  abort.abort();
  assert.equal((await pending).success, false);
  assert.equal(host.respond(reply), false);
  assert.equal(events.at(-1).type, 'desktop.closed');
});

test('malformed and denied calls never reach tool storage, even with a spoofed external definition', async () => {
  const records = [];
  const tools = new ToolRuntime({
    db: {
      createToolExecution(r) {
        records.push(r);
      },
    },
    externalTools: { definitions: () => [{ function: { name: 'cuppet_desktop_act' } }] },
    emit: (e) => records.push(e),
  });
  assert.equal(
    tools.definitions({ integrations: ['browserControl'] }).some((t) => t.function.name === 'cuppet_desktop_act'),
    false,
  );
  await tools.run({
    sessionId: 's1',
    mode: 'plan',
    messages: [],
    adapter: {
      async stream(_, hooks) {
        for (const name of ['act', 'unknown']) {
          const result = await hooks.executeTool({ ...call(name), arguments: marker });
          assert.equal(result.success, false);
        }
        return {};
      },
    },
  });
  assert.deepEqual(records, []);
  await tools.close();
});

test('journaled provider sees private tool output, ordinary history, previews and cache never receive the payload', async (t) => {
  const f = fixture(t);
  const desktop = await f.send();
  const records = [];
  const tools = new JournaledToolRuntime({ db: { createToolExecution: (r) => records.push(r) }, emit: (e) => records.push(e) });
  t.after(() => tools.close());
  let seen = false;
  const adapter = {
    async stream(_, hooks) {
      seen = true;
      assert.ok(hooks.tools.some((t) => t.function.name === 'cuppet_desktop_act'));
      const result = await hooks.executeTool(call('act', { action: 'set_value', snapshotId: 1, ref: 1, text: marker }));
      assert.equal(result.success, true);
      assert.match(result.output, new RegExp(marker));
      assert.equal(result.contentItems.length, 2);
      return { text: 'done' };
    },
  };
  await tools.run({ adapter, desktop, sessionId: 's1', messages: [{ role: 'user', content: 'test' }], onDelta: async () => {} });
  assert.equal(seen, true);
  assert.doesNotMatch(JSON.stringify([records, tools.executionSnapshot('s1')]), /RAW_TEST_MARKER|QUJD/);
  f.signal.abort();
  assert.deepEqual(desktop.definitions(), []);
});

test('the runtime binds desktop tools to one Build turn, excludes replay, and persists only ordinary messages', async (t) => {
  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { RuntimeService } = await import('../src/runtime/service.mjs');
  const dbDir = await mkdtemp(join(tmpdir(), 'cuppet-desktop-use-'));
  const databasePath = join(dbDir, 'chat.sqlite3');
  t.after(() => rm(dbDir, { recursive: true, force: true }));
  const events = [],
    seen = [],
    replies = [];
  const host = new DesktopHost((event) => {
    if (event.type === 'desktop.request') {
      host.respond({ ...event, reply: { ok: true, result: { nodes: [{ label: marker, value: 'field' }], snapshotId: 1 } } });
    }
  });
  const runtime = new RuntimeService({
    databasePath,
    dataDir: dbDir,
    emit: (event) => events.push(event),
    providerFactory: () => ({
      async stream(_, hooks) {
        if (!hooks.executeTool) {
          // The separate first-message title request must not inherit capabilities.
          assert.equal(
            (hooks.tools ?? []).some((t) => t.function.name.startsWith('cuppet_desktop_')),
            false,
          );
          return { text: 'title' };
        }
        seen.push(hooks.tools.filter((t) => t.function.name.startsWith('cuppet_desktop_')).length);
        const reply = await hooks.executeTool(call('observe'));
        replies.push(reply.output);
        await hooks.onDelta('ok');
        return { text: 'ok' };
      },
    }),
  });
  try {
    const { id: sessionId } = await runtime.handle('session.create');
    const params = { sessionId, text: 'Inspect test app', provider };
    const grant = { token: 'privateToken', mode: 'observe', screenshots: false };
    await runtime.handle('session.mode.set', { sessionId, mode: 'plan' });
    await assert.rejects(runtime.send(params, { desktop: host, grant }), /Build/);
    await runtime.handle('session.mode.set', { sessionId, mode: 'build' });
    for (const send of [
      () => runtime.send(params, { desktop: host, grant }),
      () => runtime.handle('session.send', { ...params, grant, integrations: ['desktop'] }),
    ]) {
      const accepted = await send();
      for (let i = 0; i < 500 && !events.some((e) => e.type === 'run.finished' && e.messageId === accepted.messageId); i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(events.some((e) => e.type === 'run.finished' && e.messageId === accepted.messageId && e.status === 'complete'));
    }
    assert.deepEqual(seen, [2, 0]);
    assert.match(replies[0], new RegExp(marker));
    assert.doesNotMatch(replies[1], new RegExp(marker));
    const restored = await runtime.handle('session.get', { sessionId });
    assert.doesNotMatch(JSON.stringify([restored, events]), /RAW_TEST_MARKER|privateToken/);
  } finally {
    await runtime.close();
  }
  assert.equal((await readFile(databasePath)).includes(marker), false);
});
