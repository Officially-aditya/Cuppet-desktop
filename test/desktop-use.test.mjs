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
    pipe: () => ({
      close() {
        lifecycle.push('closed');
      },
      async request(value) {
        requests.push(value);
        if (value.op === 'list') return { ok: true, result: { windows: ['A', 'B'], appNames: ['A', 'B'] } };
        if (value.op === 'grant') return { ok: true, result: { ready: true, appName: 'File Manager' } };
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

test('computer use reports one local app status from first request until sharing ends', async t => {
  for (const mode of ['observe', 'foreground', 'background']) {
    const updates = [];
    const f = fixture(t, { notify: state => updates.push(state.activity) });
    const session = await f.send(mode);
    assert.ok(updates.every(activity => !activity), 'selecting or granting a window is not tool use');
    const active = { sessionId: 's1', appName: 'File Manager', observeOnly: mode === 'observe' };
    const observing = session.execute(call('observe', { screenshot: true }));
    assert.deepEqual(updates.at(-1), active);
    assert.equal((await observing).success, true);
    await session.execute(call('wait', { contains: 'ready' }));
    if (mode !== 'observe') await session.execute(call('act', { snapshotId: 1, action: 'set_value', ref: 1, text: marker }));
    assert.deepEqual(updates.filter(Boolean), [active]);
    f.controller.stopSession('unrelated');
    assert.deepEqual(f.controller.state().activity, active);
    if (mode === 'foreground') f.stop();
    else if (mode === 'background') f.signal.abort();
    else session.close();
    assert.equal(updates.at(-1), null);
    assert.equal(f.controller.state().activity, null);
  }
});

test('focus loss and user input pause actions without closing the tool session or prompting again', async t => {
  const f = fixture(t);
  const factory = f.controller.pipe;
  const replies = [
    { ok: true, result: { snapshotId: 1, focused: false, nodes: [], screenshotError: 'Off display' } },
    { ok: false, fatal: false, error: 'Window still shared. No input sent.' },
    { ok: true, result: { snapshotId: 2, focused: true, nodes: [{ label: 'ready', value: '' }] } },
    { ok: false, fatal: false, error: 'Window still shared. User input interrupted control before dispatch.' },
    { ok: true, result: { snapshotId: 3, focused: true, nodes: [] } },
    { ok: true, result: { snapshotId: 4, focused: true, nodes: [] } },
    { ok: false, fatal: true, error: 'Window closed' },
  ];
  f.controller.pipe = () => {
    const pipe = factory();
    const request = pipe.request;
    pipe.request = async value => {
      const initial = await request(value);
      return ['observe', 'act'].includes(value.op) ? replies.shift() : initial;
    };
    return pipe;
  };
  const session = await f.send();
  const act = snapshotId => session.execute(call('act', { snapshotId, action: 'press', ref: 1 }));
  const view = await session.execute(call('observe', { screenshot: true }));
  assert.equal(JSON.parse(view.output).focused, false);
  assert.equal(view.contentItems.length, 1);
  assert.equal(f.controller.state().sharing, 'B');
  assert.match((await act(1)).output, /No input sent/);
  assert.equal(f.controller.state().activity.appName, 'File Manager');
  assert.equal(f.controller.state().sharing, 'B');
  assert.equal((await session.execute(call('wait', { contains: 'ready' }))).success, true);
  assert.match((await act(2)).output, /User input interrupted/);
  assert.equal(f.controller.state().activity.appName, 'File Manager');
  assert.equal((await session.execute(call('observe'))).success, true);
  assert.equal((await act(3)).success, true);
  assert.equal(f.controller.state().sharing, 'B');
  assert.deepEqual(f.lifecycle, ['confirm']);
  assert.deepEqual(f.requests.filter(r => r.op === 'act').map(r => r.snapshotId), [1, 2, 3]);
  assert.equal((await session.execute(call('observe'))).success, false);
  assert.equal(f.controller.state().sharing, '');
  assert.equal(session.pendingOrLive, false);
  assert.deepEqual(replies, []);
});

test('a dispatched but unconfirmed action keeps handback instructions on every read', async t => {
  const f = fixture(t);
  const factory = f.controller.pipe;
  f.controller.pipe = () => {
    const pipe = factory();
    const request = pipe.request;
    pipe.request = async value => {
      const reply = await request(value);
      if (['observe', 'act'].includes(value.op)) {
        Object.assign(reply.result, { status: 'unconfirmed', focused: false });
        if (value.op === 'act') reply.result.outcome = 'Unconfirmed. Do not repeat this action';
      }
      return reply;
    };
    return pipe;
  };
  const session = await f.send('background', false);
  for (const request of [
    call('act', { snapshotId: 1, action: 'press', ref: 1 }),
    call('observe'),
    call('wait', { contains: 'not present', timeoutMs: 100 }),
  ]) {
    const result = await session.execute(request);
    assert.ok(result.success, result.output);
    const state = JSON.parse(result.output);
    assert.equal(state.status, 'unconfirmed');
    assert.equal(state.actionSent, true);
    assert.match(state.nextStep, /hand back/i);
    assert.doesNotMatch(state.nextStep, /use press|use focus/i);
    assert.ok(result.output.indexOf('nextStep') < result.output.indexOf('nodes'));
  }
  assert.deepEqual(f.requests.map(r => r.op), ['list', 'grant', 'act', 'observe', 'observe']);
});

test('the agent gets fresh controls after an interrupted action, without a second dispatch or approval', async t => {
  for (const reason of ['focus', 'input', 'stale', 'frame', 'window']) {
    const f = fixture(t);
    const create = f.controller.pipe;
    const replies = [
      { ok: true, result: { snapshotId: 1, nodes: [] } },
      { ok: false, fatal: false, pause: reason, error: 'Window still shared.' },
      { ok: true, result: { snapshotId: 2, focused: false, nodes: [{ label: 'new', value: '' }] } },
      { ok: true, result: { snapshotId: 3, focused: true, nodes: [] } },
    ];
    f.controller.pipe = onExit => {
      const pipe = create(onExit);
      const request = pipe.request;
      pipe.request = async req => {
        const initial = await request(req);
        return ['observe', 'act'].includes(req.op) ? replies.shift() : initial;
      };
      return pipe;
    };
    f.controller.enable(true);
    const desktop = offer(f);
    assert.ok((await desktop.execute(call('request_access', { app: 'B', mode: 'foreground', screenshots: true }))).success);
    await desktop.execute(call('observe', { screenshot: true }));
    const result = await desktop.execute(call('act', { snapshotId: 1, action: 'press', ref: 1 }));
    assert.equal(result.success, true, result.output);
    const state = JSON.parse(result.output);
    assert.equal(state.status, 'paused');
    assert.equal(state.actionSent, false);
    assert.equal(state.reason, reason);
    assert.equal(state.nodes[0].label, 'new');
    assert.equal(state.snapshotId, 2);
    assert.match(state.nextStep, /focus/);
    assert.equal(result.contentItems.length, 1);
    assert.deepEqual(f.requests.at(-1), { op: 'observe' });
    assert.equal(f.requests.filter(r => r.op === 'act').length, 1);
    assert.ok((await desktop.execute(call('act', { snapshotId: 2, action: 'focus' }))).success);
    assert.deepEqual(f.lifecycle, ['confirm']);
    assert.deepEqual(replies, []);
    desktop.close();
  }
});

test('a busy or mode-limited desktop never tells the provider the live grant is unavailable', async t => {
  const f = fixture(t);
  f.controller.enable(true);
  const desktop = offer(f);
  assert.ok((await desktop.execute(call('request_access', { app: 'B', mode: 'background' }))).success);
  const read = desktop.execute(call('observe'));
  assert.match((await desktop.execute(call('observe'))).output, /in progress/i);
  assert.ok((await read).success);
  for (const request of [call('request_access', { app: 'A' }), call('act', { snapshotId: 1, action: 'focus' }),
    call('act', { snapshotId: 1, action: 'click', x: 2, y: 3 }), call('observe', { screenshot: true })]) {
    const reply = await desktop.execute(request);
    assert.equal(reply.success, false);
    assert.match(reply.output, /still shared.*background/i);
    assert.doesNotMatch(reply.output, /unavailable/i);
  }
  assert.deepEqual(f.requests.map(r => r.op), ['list', 'grant', 'observe']);
  assert.ok((await desktop.execute(call('observe'))).success);
});

test('Stop during automatic recovery discards the fresh state and never retries input', async t => {
  const f = fixture(t);
  const create = f.controller.pipe;
  const pending = Promise.withResolvers();
  const recovering = Promise.withResolvers();
  f.controller.pipe = onExit => {
    const pipe = create(onExit);
    const request = pipe.request;
    pipe.request = async req => {
      const initial = await request(req);
      if (req.op === 'act') return { ok: false, fatal: false, pause: 'focus', error: 'Window still shared.' };
      if (req.op === 'observe') {
        recovering.resolve();
        return pending.promise;
      }
      return initial;
    };
    return pipe;
  };
  const desktop = await f.send();
  const result = desktop.execute(call('act', { snapshotId: 1, action: 'press', ref: 1 }));
  assert.equal(await Promise.race([recovering.promise.then(() => true), result.then(() => false)]), true);
  f.stop();
  pending.resolve({ ok: true, result: { nodes: [], image: marker } });
  assert.equal((await result).success, false);
  assert.doesNotMatch(JSON.stringify(await result), new RegExp(marker));
  assert.equal(desktop.pendingOrLive, false);
  assert.deepEqual(f.requests.map(r => r.op), ['list', 'grant', 'act', 'observe']);
});

test('temporary loss during recovery is bridged by reads within the original action call', async t => {
  const f = fixture(t);
  const create = f.controller.pipe;
  const missing = { ok: false, fatal: false, pause: 'window', error: 'Window still shared.' };
  const replies = [
    { ok: false, fatal: false, pause: 'stale', error: 'Stale snapshot.' },
    missing, missing,
    { ok: true, result: { snapshotId: 2, focused: false, nodes: [{ label: 'restored', value: '' }] } },
    { ok: false, fatal: true, error: 'Window closed' },
  ];
  f.controller.pipe = onExit => {
    const pipe = create(onExit);
    const request = pipe.request;
    pipe.request = async req => {
      const initial = await request(req);
      return ['observe', 'act'].includes(req.op) ? replies.shift() : initial;
    };
    return pipe;
  };
  const desktop = await f.send('background', false);
  const act = snapshotId => desktop.execute(call('act', { snapshotId, action: 'press', ref: 1 }));
  const fresh = JSON.parse((await act(1)).output);
  assert.equal(fresh.status, 'paused');
  assert.equal(fresh.reason, 'stale');
  assert.equal(fresh.actionSent, false);
  assert.equal(fresh.nodes[0].label, 'restored');
  assert.equal(f.controller.state().sharing, 'B');
  assert.equal(fresh.snapshotId, 2);
  assert.match(fresh.nextStep, /without taking focus/);
  assert.doesNotMatch(fresh.nextStep, /wait for the user/i);
  assert.equal((await act(2)).success, false);
  assert.equal(desktop.pendingOrLive, false);
  assert.deepEqual(f.requests.map(r => r.op), ['list', 'grant', 'act', 'observe', 'observe', 'observe', 'act']);
});

function scriptedDesktop(t, respond) {
  const f = fixture(t);
  const create = f.controller.pipe;
  f.controller.pipe = onExit => {
    const pipe = create(onExit);
    const request = pipe.request;
    pipe.request = async req => {
      const initial = await request(req);
      return ['observe', 'act', 'resume'].includes(req.op) ? respond(req) : initial;
    };
    return pipe;
  };
  return f;
}

const windowGap = { ok: false, fatal: false, pause: 'window', error: 'Window still shared.' };
const restoredView = (snapshotId, extra = {}) => ({
  ok: true, result: { snapshotId, nodes: [{ label: 'Production', value: '' }], focused: false, ...extra },
});

const protectedScreen = { ok: false, fatal: false, pause: 'sensitive', error: marker, result: { nodes: [marker], image: marker } };

test('sensitive observations suspend access until local approval and return only one fresh, image-free view', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = scriptedDesktop(t, req => req.op === 'resume' ? restoredView(3) : protectedScreen);
  const session = await f.send();
  const responses = [];
  const request = f.controller.request;
  f.controller.request = (method, params) => {
    if (method === 'desktop.respond') responses.push(params.reply);
    return request(method, params);
  };
  const shown = Promise.withResolvers();
  const answer = Promise.withResolvers();
  f.controller.confirm = options => { shown.resolve(options); return answer.promise; };
  const result = session.execute(call('observe', { screenshot: true }));
  const dialog = await Promise.race([shown.promise, result.then(() => null)]);
  assert.ok(dialog);
  assert.deepEqual(dialog.buttons, ['Stop sharing', 'Resume sharing']);
  assert.equal(dialog.type, 'warning');
  assert.equal(dialog.defaultId, 0);
  assert.equal(dialog.cancelId, 0);
  assert.match(dialog.detail, /File Manager/);
  assert.match(dialog.detail, /codex/);
  assert.match(dialog.detail, /privately/i);
  assert.match(dialog.detail, /chat/i);
  assert.doesNotMatch(JSON.stringify([responses, dialog]), new RegExp(marker));
  t.mock.timers.tick(15_001);
  assert.equal(dialog.signal.aborted, false);
  assert.match((await session.execute(call('observe'))).output, /in progress/);
  assert.deepEqual(f.requests.map(r => r.op), ['list', 'grant', 'observe']);
  answer.resolve(true);
  const view = await result;
  assert.ok(view.success, view.output);
  assert.equal(view.contentItems.length, 1);
  assert.equal(JSON.parse(view.output).snapshotId, 3);
  assert.doesNotMatch(JSON.stringify(view), new RegExp(marker));
  assert.deepEqual(f.requests.slice(3), [{ op: 'resume' }]);
  assert.equal(f.controller.state().sharing, 'B');
  assert.ok(session.pendingOrLive);
});

test('a sensitive pause interrupts wait or a refused action, including recovery, without polling or replay', async t => {
  const act = call('act', { snapshotId: 1, action: 'press', ref: 1 });
  for (const [input, before, matched] of [
    [act, ['act']],
    [act, ['act', 'observe']],
    [call('wait', { contains: 'Production' }), ['observe'], true],
    [call('wait', { contains: 'Missing' }), ['observe'], false],
  ]) {
    const f = scriptedDesktop(t, req => {
      if (req.op === 'resume') return restoredView(7);
      if (req.op === 'act' && before.length === 2) return windowGap;
      return protectedScreen;
    });
    const session = await f.send('background', false);
    const result = await session.execute(input);
    assert.ok(result.success, result.output);
    const view = JSON.parse(result.output);
    assert.equal(view.snapshotId, 7);
    assert.equal(view.matched, matched);
    if (input === act) {
      assert.equal(view.status, 'paused');
      assert.equal(view.actionSent, false);
      assert.match(view.nextStep, /fresh/i);
      assert.match(view.nextStep, /do not repeat/i);
    }
    assert.deepEqual(f.requests.slice(2).map(r => r.op), [...before, 'resume']);
    assert.deepEqual(f.lifecycle, ['confirm', 'confirm']);
  }
});

test('Stop, cancellation, expiry and concurrent requests invalidate pending sensitive approvals', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const cause of ['shortcut', 'abort', 'dismiss', 'deadline', 'timeout', 'observe', 'act', 'restore', 'handoff', 'resume']) {
    const f = scriptedDesktop(t, () => protectedScreen);
    const session = await f.send();
    if (cause === 'deadline') t.mock.timers.tick(599_999);
    const shown = Promise.withResolvers();
    const answer = Promise.withResolvers();
    f.controller.confirm = options => { shown.resolve(options); return answer.promise; };
    const result = session.execute(call('observe'));
    const dialog = await Promise.race([shown.promise, result.then(() => null)]);
    assert.ok(dialog);
    if (cause === 'shortcut') f.stop();
    else if (cause === 'abort') f.signal.abort();
    else if (cause === 'deadline') t.mock.timers.tick(1);
    else if (cause === 'timeout') t.mock.timers.tick(120_000);
    else if (cause !== 'dismiss') {
      await f.controller.handle({ ...f.events.at(-1), request: { op: cause } });
    }
    answer.resolve(cause !== 'dismiss');
    const failed = await result;
    assert.equal(failed.success, false, cause);
    assert.doesNotMatch(JSON.stringify(failed), new RegExp(marker));
    assert.ok(dialog.signal.aborted, cause);
    assert.equal(session.pendingOrLive, false);
    assert.deepEqual(f.requests.map(r => r.op), ['list', 'grant', 'observe']);
    assert.deepEqual(f.lifecycle, ['confirm', 'closed', 'unregister']);
  }
});

test('the provider and unsolicited IPC cannot resume, and a failed recheck cannot prompt twice or expose data', async t => {
  for (const op of ['resume', 'handoff']) {
    const f = fixture(t);
    const desktop = await f.send();
    assert.equal((await desktop.execute(call(op))).success, false);
    assert.equal((await desktop.execute(call('observe', { op }))).success, false);
    await f.controller.handle({
      type: 'desktop.request', sessionId: 's1', providerID: 'codex', token: f.token(), requestId: 'fake', request: { op },
    });
    assert.equal(desktop.pendingOrLive, false);
    assert.deepEqual(f.requests.map(r => r.op), ['list', 'grant']);
    assert.deepEqual(f.lifecycle, ['confirm', 'closed', 'unregister']);
  }
  for (const recheck of [protectedScreen, { ok: false, fatal: true, error: marker }, restoredView(2, { image: marker })]) {
    const f = scriptedDesktop(t, req => req.op === 'resume' ? recheck : protectedScreen);
    const desktop = await f.send();
    const result = await desktop.execute(call('observe'));
    assert.equal(result.success, false);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(marker));
    assert.equal(desktop.pendingOrLive, false);
    assert.deepEqual(f.requests.map(r => r.op), ['list', 'grant', 'observe', 'resume']);
    assert.deepEqual(f.lifecycle, ['confirm', 'confirm', 'closed', 'unregister']);
  }
});

test('an action opening a protected page prompts locally and retains its sent status after resume', async t => {
  for (const approve of [true, false]) {
    const f = scriptedDesktop(t, req => req.op === 'act' ? { ...protectedScreen, actionSent: true } : restoredView(2));
    const desktop = await f.send();
    let dialog;
    f.controller.confirm = async options => { dialog = options; return approve; };
    const result = await desktop.execute(call('act', { action: 'press', ref: 1, snapshotId: 1 }));
    assert.match(dialog.detail, /action was sent/i);
    assert.doesNotMatch(JSON.stringify([result, dialog]), new RegExp(marker));
    assert.equal(result.success, approve);
    assert.equal(desktop.pendingOrLive, approve);
    assert.deepEqual(f.requests.slice(2).map(r => r.op), approve ? ['act', 'resume'] : ['act']);
    if (approve) {
      const state = JSON.parse(result.output);
      assert.equal(state.actionSent, true);
      assert.equal(state.snapshotId, 2);
      assert.match(state.nextStep, /do not repeat/i);
      assert.doesNotMatch(state.nextStep, /no input was sent/i);
    }
  }
});

test('a protected screen after unconfirmed dispatch ends sharing without an offer to resume', async t => {
  for (const recovering of [false, true]) {
    const f = scriptedDesktop(t, req => req.op === 'act'
      ? restoredView(2, { status: 'unconfirmed', ...(recovering && { pause: 'window' }) })
      : protectedScreen);
    const session = await f.send();
    const action = await session.execute(call('act', { snapshotId: 1, action: 'press', ref: 1 }));
    const result = recovering ? action : await session.execute(call('observe'));
    assert.equal(result.success, false);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(marker));
    assert.equal(session.pendingOrLive, false);
    assert.deepEqual(f.requests.map(r => r.op), ['list', 'grant', 'act', 'observe']);
    assert.deepEqual(f.lifecycle, ['confirm', 'closed', 'unregister']);
  }
});

test('ordinary requests keep their short timeout, and Stop during a resumed read discards its result', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const op of ['observe', 'act', 'resume']) {
    const entered = Promise.withResolvers();
    const late = Promise.withResolvers();
    const f = scriptedDesktop(t, req => {
      if (req.op !== op) return protectedScreen;
      entered.resolve(true);
      return late.promise;
    });
    const session = await f.send();
    const pending = session.execute(op === 'act' ? call('act', { action: 'press', snapshotId: 1, ref: 1 }) : call('observe'));
    assert.ok(await Promise.race([entered.promise, pending.then(() => false)]));
    if (op === 'resume') f.stop();
    else t.mock.timers.tick(15_000);
    assert.equal(session.pendingOrLive, false);
    late.resolve(restoredView(8, { nodes: [{ label: marker }] }));
    const result = await pending;
    assert.equal(result.success, false);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(marker));
    assert.deepEqual(f.requests.slice(2).map(r => r.op), op === 'resume' ? ['observe', 'resume'] : [op]);
  }
});

test('restricted snapshots steer the provider to unrelated enabled references, including refusals and wait timeouts', async t => {
  let id = 0;
  const f = scriptedDesktop(t, req => req.op === 'act'
    ? { ok: false, fatal: false, pause: 'restricted', error: 'Restricted control' }
    : restoredView(++id, { restricted: true, screenshotError: 'Withheld' }));
  const session = await f.send();
  for (const input of [
    call('observe', { screenshot: true }),
    call('act', { snapshotId: 1, action: 'press', ref: 1 }),
    call('wait', { contains: 'Missing', timeoutMs: 100 }),
  ]) {
    const result = await session.execute(input);
    assert.ok(result.success, result.output);
    const state = JSON.parse(result.output);
    assert.match(state.nextStep, /enabled.*ref/i);
    assert.match(state.nextStep, /restricted controls.*user/i);
    assert.doesNotMatch(state.nextStep, /fresh screenshot|fresh frame|use focus/i);
    if (input.name.endsWith('_act')) {
      assert.equal(state.reason, 'restricted');
      assert.equal(state.actionSent, false);
    }
    if (input.name.endsWith('_wait')) assert.equal(state.matched, false);
  }
  assert.deepEqual(f.lifecycle, ['confirm']);
  assert.equal(f.requests.filter(req => req.op === 'act').length, 1);
});

test('incomplete native scans steer away from Enter and screenshot retries even after an edit or refused action', async t => {
  let snapshotId = 0;
  const f = scriptedDesktop(t, req => req.input?.key === 'enter'
    ? { ok: false, fatal: false, pause: 'restricted', error: 'Restricted control' }
    : restoredView(++snapshotId, {
      truncated: true, focused: true, focusedRef: 1, screenshotError: 'Incomplete scan',
      ...(req.input?.action === 'set_value' && { edit: 'autocomplete' }),
    }));
  const session = await f.send();
  for (const input of [
    call('observe', { screenshot: true }),
    call('act', { snapshotId: 1, action: 'set_value', ref: 1, text: 'test' }),
    call('act', { snapshotId: 2, action: 'key', key: 'enter' }),
  ]) {
    const result = await session.execute(input);
    assert.ok(result.success, result.output);
    const state = JSON.parse(result.output);
    assert.equal(state.truncated, true);
    assert.match(state.nextStep, /incomplete.*Avoid Enter/i);
    assert.match(state.nextStep, /by reference/);
    assert.doesNotMatch(state.nextStep, /fresh screenshot|fresh frame/i);
    if (state.snapshotId === 2) assert.equal(state.edit, 'autocomplete');
    if (state.snapshotId === 3) assert.equal(state.actionSent, false);
  }
  assert.equal(snapshotId, 3);
});

test('an ordinary observation waits out a disappearing window without losing the requested image', async t => {
  const replies = [windowGap, windowGap, restoredView(2, { image: 'QUJD' })];
  const f = scriptedDesktop(t, () => replies.shift());
  const desktop = await f.send('background', true);
  const result = await desktop.execute(call('observe', { screenshot: true }));
  assert.ok(result.success, result.output);
  const view = JSON.parse(result.output);
  assert.equal(view.snapshotId, 2);
  assert.match(view.nextStep, /without taking focus/);
  assert.equal(result.contentItems[1].imageUrl, 'data:image/png;base64,QUJD');
  assert.deepEqual(f.requests.slice(2), Array(3).fill({ op: 'observe', screenshot: true }));
  assert.deepEqual(f.lifecycle, ['confirm']);
});

test('a text timeout returns current controls and explicit non-match, and the next wait can succeed', async t => {
  let id = 0;
  const f = scriptedDesktop(t, () => restoredView(++id));
  const desktop = await f.send('background', false);
  const timed = await desktop.execute(call('wait', { contains: 'Missing', timeoutMs: 100 }));
  assert.ok(timed.success, timed.output);
  const state = JSON.parse(timed.output);
  assert.equal(state.status, 'timed_out');
  assert.equal(state.matched, false);
  assert.equal(state.snapshotId, id);
  assert.equal(state.nodes[0].label, 'Production');
  assert.match(state.nextStep, /cuppet_desktop_wait/);
  assert.equal(timed.contentItems[0].text, timed.output);
  const next = JSON.parse((await desktop.execute(call('wait', { contains: 'Production' }))).output);
  assert.equal(next.matched, true);
  assert.ok(next.snapshotId > state.snapshotId);
  assert.ok(desktop.pendingOrLive);
});

test('wait without a text guess can recover a paused window, never reusing earlier refs', async t => {
  let missing = true;
  const f = scriptedDesktop(t, () => missing ? windowGap : restoredView(7));
  const desktop = await f.send('background', false);
  const first = await desktop.execute(call('wait', { timeoutMs: 100 }));
  assert.ok(first.success, first.output);
  const pause = JSON.parse(first.output);
  assert.equal(pause.status, 'paused');
  assert.equal(pause.reason, 'window');
  assert.equal(pause.snapshotId, undefined);
  assert.equal(pause.nodes, undefined);
  assert.match(pause.nextStep, /cuppet_desktop_wait/);
  missing = false;
  const next = JSON.parse((await desktop.execute(call('wait'))).output);
  assert.equal(next.snapshotId, 7);
  assert.equal(next.matched, undefined);
  assert.ok(f.requests.slice(2).every(req => req.op === 'observe'));
  assert.deepEqual(f.lifecycle, ['confirm']);
});

test('post-dispatch loss permits read-only recovery but always keeps the uncertainty warning', async t => {
  const replies = [
    { ok: true, result: { status: 'unconfirmed', pause: 'window', message: 'Window still shared.' } },
    windowGap,
    restoredView(4, { status: 'unconfirmed' }),
  ];
  const f = scriptedDesktop(t, () => replies.shift());
  const desktop = await f.send('background', false);
  const result = await desktop.execute(call('act', { snapshotId: 3, action: 'press', ref: 1 }));
  assert.ok(result.success, result.output);
  const state = JSON.parse(result.output);
  assert.equal(state.status, 'unconfirmed');
  assert.equal(state.actionSent, true);
  assert.equal(state.snapshotId, 4);
  assert.match(state.nextStep, /do not repeat/i);
  assert.doesNotMatch(state.nextStep, /use press|use focus/i);
  assert.deepEqual(f.requests.slice(2).map(r => r.op), ['act', 'observe', 'observe']);
  assert.equal((await desktop.execute(call('act', { snapshotId: 4, action: 'press', ref: 1 }))).success, false);
  assert.equal(f.requests.filter(req => req.op === 'act').length, 1);
});

test('persistent gaps offer recovery inside the same grant, with no repeat prompt until it returns', async t => {
  let now = Date.now(), restored = false;
  t.mock.method(Date, 'now', () => now);
  const f = scriptedDesktop(t, () => {
    now += 10_000;
    return restored ? restoredView(4) : windowGap;
  });
  const session = await f.send('background', false);
  const prompts = [];
  f.controller.confirm = async options => {
    prompts.push(options);
    return true;
  };
  const first = JSON.parse((await session.execute(call('observe'))).output);
  assert.equal(first.status, 'paused');
  assert.equal(first.snapshotId, undefined);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].cancelId, 0);
  assert.deepEqual(prompts[0].buttons, ['Stop sharing', 'Check again']);
  assert.equal(JSON.parse((await session.execute(call('observe'))).output).status, 'paused');
  assert.equal(prompts.length, 1);
  restored = true;
  assert.equal(JSON.parse((await session.execute(call('observe'))).output).snapshotId, 4);
  restored = false;
  f.controller.confirm = async () => { restored = true; return true; };
  assert.equal(JSON.parse((await session.execute(call('observe'))).output).snapshotId, 4);
  assert.deepEqual(f.requests.map(r => r.op), ['list', 'grant', ...Array(6).fill('observe')]);
  assert.deepEqual(f.lifecycle, ['confirm']);
  assert.ok(session.pendingOrLive);
});

test('Stop, cancellation and dismissal while restoring sharing cannot trigger another read', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const stop of ['shortcut', 'abort', 'dismiss']) {
    const f = scriptedDesktop(t, () => {
      now += 10_000;
      return windowGap;
    });
    const session = await f.send('background', false);
    const shown = Promise.withResolvers();
    const answer = Promise.withResolvers();
    f.controller.confirm = options => { shown.resolve(options); return answer.promise; };
    const result = session.execute(call('act', { snapshotId: 2, action: 'press', ref: 1 }));
    const options = await Promise.race([shown.promise, result.then(() => null)]);
    assert.ok(options);
    if (stop === 'shortcut') f.stop();
    if (stop === 'abort') f.signal.abort();
    answer.resolve(stop !== 'dismiss');
    assert.equal((await result).success, false);
    assert.ok(options.signal.aborted);
    assert.equal(session.pendingOrLive, false);
    assert.deepEqual(f.requests.map(r => r.op), ['list', 'grant', 'act', 'observe']);
    assert.deepEqual(f.lifecycle, ['confirm', 'closed', 'unregister']);
  }
});

test('Stop during a recovery delay cancels polling and keeps no stale snapshot', async t => {
  const first = Promise.withResolvers();
  const f = scriptedDesktop(t, () => {
    first.resolve();
    return windowGap;
  });
  const session = await f.send();
  const pending = session.execute(call('observe'));
  await first.promise;
  await new Promise(resolve => setImmediate(resolve));
  f.stop();
  const result = await pending;
  assert.equal(result.success, false);
  assert.match(result.output, /ended|stopped/i);
  assert.deepEqual(f.requests.map(r => r.op), ['list', 'grant', 'observe']);
});

test('a selected completion prompts a destination check and remains editable without automatic submission', async t => {
  const requested = 'https://mail.example';
  const suggestion = requested + '.invalid/';
  const f = scriptedDesktop(t, req => {
    if (req.op === 'observe') return restoredView(1);
    return req.snapshotId === 1 ? restoredView(2, {
      focused: true, focusedRef: 1, edit: 'autocomplete',
      nodes: [{ ref: 1, value: suggestion, actions: ['set_value'] }],
    }) : restoredView(3);
  });
  const desktop = await f.send('foreground', false);
  await desktop.execute(call('observe'));
  const edit = (snapshotId, text) => desktop.execute(call('act', { snapshotId, action: 'set_value', ref: 1, text }));
  const state = JSON.parse((await edit(1, requested)).output);
  assert.equal(state.edit, 'autocomplete');
  assert.equal(state.nodes[state.focusedRef - 1].value, suggestion);
  assert.match(state.nextStep, /domain.*Enter.*set_value/);
  assert.ok((await edit(state.snapshotId, requested + '/inbox')).success);
  assert.deepEqual(f.requests.filter(r => r.op === 'act').map(r => r.input), [
    { action: 'set_value', text: requested }, { action: 'set_value', text: requested + '/inbox' },
  ]);
});

test('Enter goes through only on an approved foreground grant and cannot be used as a shortcut', async t => {
  for (const mode of ['observe', 'background', 'foreground']) {
    const f = scriptedDesktop(t, () => restoredView(1));
    const desktop = await f.send(mode, false);
    const act = desktop.definitions().find(t => t.function.name === 'cuppet_desktop_act');
    assert.equal(Boolean(act?.function.parameters.properties.key?.enum.includes('enter')), mode === 'foreground');
    await desktop.execute(call('observe'));
    const key = { action: 'key', key: 'enter', snapshotId: 1 };
    assert.equal((await desktop.execute(call('act', { ...key, ref: 1 }))).success, false);
    assert.equal((await desktop.execute(call('act', key))).success, mode === 'foreground');
    assert.deepEqual(f.requests.filter(r => r.op === 'act').map(r => r.input),
      mode === 'foreground' ? [{ action: 'key', key: 'enter' }] : []);
  }
});

test('visual actions use the latest PNG bounds and pass both drag endpoints through exactly once', async t => {
  const f = scriptedDesktop(t, req => req.op === 'observe'
    ? restoredView(1, { width: 1280, height: 720, image: 'QUJD' })
    : restoredView(2, { width: 640, height: 1024, image: 'REVG' }));
  const desktop = await f.send('foreground', true);
  const act = args => desktop.execute(call('act', args));
  await desktop.execute(call('observe', { screenshot: true }));
  const drag = { action: 'drag', x: 0, y: 0, endX: 1279, endY: 719 };
  for (const invalid of [{ endX: 1280 }, { endY: 720 }, { x: -1 }, { y: 720 }]) {
    const result = await act({ snapshotId: 1, ...drag, ...invalid });
    assert.equal(JSON.parse(result.output).actionSent, false);
  }
  assert.ok((await act({ snapshotId: 1, ...drag })).success);
  const click = { action: 'double_click', x: 639, y: 1023 };
  const staleSize = await act({ snapshotId: 2, ...click, x: 640, y: 12 });
  assert.equal(JSON.parse(staleSize.output).actionSent, false);
  assert.ok((await act({ snapshotId: 2, ...click })).success);
  assert.deepEqual(f.requests.filter(r => r.op === 'act').map(r => r.input), [drag, click]);
});

test('malformed actions do not reach the helper, corrected input uses the same live grant', async t => {
  const f = scriptedDesktop(t, () => restoredView(8, { width: 800, height: 600, image: 'QUJD' }));
  const desktop = await f.send();
  await desktop.execute(call('observe', { screenshot: true }));
  for (const input of [
    { action: 'press' }, { action: 'scroll', ref: 3 }, { action: 'key', key: 'command+enter' },
    { action: 'click', x: 800, y: 599 }, { action: 'set_value', ref: 1, text: marker + '\n' },
  ]) {
    const bad = await desktop.execute(call('act', { snapshotId: 8, ...input }));
    assert.equal(bad.success, false);
    assert.match(bad.output, /No action sent/);
    assert.equal(JSON.parse(bad.output).actionSent, false);
    assert.doesNotMatch(bad.output, new RegExp(marker));
  }
  assert.ok((await desktop.execute(call('act', { snapshotId: 8, action: 'press', ref: 1 }))).success);
  assert.deepEqual(f.requests.map(r => r.op), ['list', 'grant', 'observe', 'act']);
  assert.ok(desktop.pendingOrLive);
});

test('sharing offers the in-app Stop button and global shortcut, and either revokes access', async t => {
  for (const source of ['button', 'shortcut']) {
    const updates = [];
    let detail;
    const f = fixture(t, {
      confirm: async options => {
        detail = options.detail;
        return true;
      },
      notify: state => updates.push(state.sharing),
    });
    const session = await f.send('background', false);
    assert.match(detail, /Stop sharing/);
    assert.ok(detail.includes(STOP_KEY));
    assert.doesNotMatch(detail, /floating/i);
    assert.equal(updates.at(-1), 'B');
    if (source === 'button') f.controller.stop();
    else f.stop();
    assert.equal(updates.at(-1), '');
    assert.equal(session.pendingOrLive, false);
    assert.deepEqual(f.lifecycle, ['closed', 'unregister']);
  }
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
  assert.equal(f.controller.state().sharing, '');
  assert.ok(f.lifecycle.includes('closed'));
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

test('a cancelled window approval cannot be revived by a late Share once response', async t => {
  const dialog = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const f = fixture(t, { confirm: options => { dialog.resolve(options); return answer.promise; } });
  const sending = f.send();
  const options = await dialog.promise;
  assert.equal(options.signal.aborted, false);
  assert.match(options.detail, /other tabs/);
  f.controller.stop();
  assert.equal(options.signal.aborted, true);
  answer.resolve(true);
  await assert.rejects(sending, /stopped/);
  assert.deepEqual(f.requests.map(r => r.op), ['list']);
  assert.deepEqual(f.lifecycle, ['closed']);
});

test('Stop during a screenshot disposes the pipe and ignores late pixels', async t => {
  const capture = Promise.withResolvers();
  const started = Promise.withResolvers();
  const session = fixture(t);
  const pipe = session.controller.pipe;
  session.controller.pipe = onExit => {
    const child = pipe(onExit);
    const request = child.request.bind(child);
    child.request = async value => {
      if (value.op !== 'observe') return request(value);
      started.resolve(value);
      return capture.promise;
    };
    return child;
  };
  const desktop = await session.send();
  const result = desktop.execute(call('observe', { screenshot: true }));
  assert.deepEqual(await started.promise, { op: 'observe', screenshot: true });
  assert.equal(session.controller.state().activity.appName, 'File Manager');
  session.stop();
  assert.equal((await result).success, false);
  capture.resolve({ ok: true, result: { nodes: [], image: marker } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(desktop.definitions(), []);
  assert.equal(session.controller.state().activity, null);
  assert.deepEqual(session.lifecycle, ['confirm', 'closed', 'unregister']);
  assert.equal(session.events.filter(e => e.type === 'desktop.closed').length, 1);
  assert.doesNotMatch(JSON.stringify(session.events), new RegExp(marker));
});

test('browser grants use the local pipe across providers and close before run.finished', { timeout: 15000 }, async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { RuntimeService } = await import('../src/runtime/service.mjs');
  const dataDir = await mkdtemp(join(tmpdir(), 'cuppet-window-'));
  const browserTool = name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } });
  const windowName = 'Safari · com.apple.Safari · (50, 50) · Cuppet demo';
  const f = fixture(t, {
    request: async (method, params) => {
      if (method === 'desktop.respond') return f.host.respond(params);
      if (method === 'desktop.stop') return f.host.stop(params.token);
      if (method === 'desktop.send') return runtime.send(params, { desktop: f.host, grant: params.grant });
      return runtime.handle(method, params);
    },
  });
  const create = f.controller.pipe;
  f.controller.pipe = onExit => {
    const pipe = create(onExit);
    const request = pipe.request.bind(pipe);
    pipe.request = async req => {
      const reply = await request(req);
      if (req.op === 'list') reply.result.windows = [windowName, windowName];
      if (req.op === 'grant') reply.result.appName = 'Safari';
      return reply;
    };
    return pipe;
  };
  let scenario, started, finished;
  let chromeChecks = 0;
  const runtime = new RuntimeService({
    databasePath: join(dataDir, 'db.sqlite3'), dataDir,
    browserControl: { status: () => { chromeChecks++; return { connected: true }; }, definitions: () => [browserTool('browser_observe')] },
    appBrowser: { available: () => true, definitions: () => [browserTool('cuppet_browser_snapshot')] },
    emit(event) {
      if (event.type === 'run.finished') {
        const { sharing, activity } = f.controller.state();
        finished.resolve({ status: event.status, sharing, activity });
      }
    },
    providerFactory: () => ({
      async stream(messages, hooks) {
        if (!hooks.executeTool) return { text: 'Title' };
        const names = hooks.tools.map(tool => tool.function.name);
        if (scenario === 'ordinary') {
          started.resolve({ names });
        } else {
          const result = await hooks.executeTool(call('observe', { screenshot: true }));
          const { sharing, activity } = f.controller.state();
          started.resolve({ names, result, sharing, activity });
          if (scenario === 'error') throw new Error('Test provider failure');
          if (scenario === 'stopped') {
            await new Promise(resolve => hooks.signal.addEventListener('abort', resolve, { once: true }));
            throw hooks.signal.reason;
          }
        }
        await hooks.onDelta('ok');
        return { text: 'ok' };
      },
    }),
  });
  t.after(async () => {
    await runtime.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const project = await runtime.handle('project.add-local', { path: dataDir });
  const { id: sessionId } = await runtime.handle('session.create', { projectId: project.id });
  await runtime.handle('session.mode.set', { sessionId, mode: 'build' });
  f.controller.enable(true);
  for (const [providerID, expected] of [['codex', 'complete'], ['claude-code', 'error'], ['codex', 'stopped'], ['kiro', 'complete']]) {
    scenario = expected;
    started = Promise.withResolvers();
    finished = Promise.withResolvers();
    const { selection } = await f.controller.list();
    await f.controller.send({ sessionId, text: 'Inspect Safari', provider: { providerID } },
      { selection, index: 1, mode: 'observe', screenshots: true });
    const { names, result, sharing, activity } = await started.promise;
    assert.equal(sharing, windowName);
    assert.deepEqual(activity, { sessionId, appName: 'Safari', observeOnly: true });
    assert.equal(result.contentItems[1].imageUrl, 'data:image/png;base64,QUJD');
    assert.ok(names.includes('cuppet_desktop_observe'));
    assert.ok(!names.some(name => /^(cuppet_browser_|browser_|cuppet_desktop_act)/.test(name)));
    assert.equal(f.requests.at(-2).index, 1);
    assert.deepEqual(f.requests.at(-1), { op: 'observe', screenshot: true });
    if (expected === 'stopped') {
      await assert.rejects(runtime.handle('session.steer', { sessionId, text: 'Different task' }), /Stop desktop use/);
      await runtime.handle('session.stop', { sessionId });
    }
    assert.deepEqual(await finished.promise, { status: expected, sharing: '', activity: null });
    assert.deepEqual(f.lifecycle.splice(0), ['confirm', 'closed', 'unregister']);
  }
  assert.equal(chromeChecks, 0);
  scenario = 'ordinary';
  started = Promise.withResolvers();
  finished = Promise.withResolvers();
  await runtime.handle('session.send', { sessionId, text: 'Inspect Safari', provider });
  const { names } = await started.promise;
  assert.ok(names.includes('cuppet_browser_snapshot'));
  assert.ok(names.includes('browser_observe'));
  assert.ok(!names.some(name => name.startsWith('cuppet_desktop_')));
  assert.deepEqual(await finished.promise, { status: 'complete', sharing: '', activity: null });
  assert.equal(f.events.filter(event => event.type === 'desktop.closed').length, 4);
});

function offer(f, providerID = 'codex', sessionId = 's1') {
  return f.host.offer({ sessionId, providerID, signal: f.signal.signal, allowed: () => true });
}

test('an enabled chat discovers desktop tools without opening a helper and needs local approval to use them', async t => {
  const f = fixture(t);
  f.controller.enable(true);
  const desktop = offer(f);
  const names = () => desktop.definitions().map(t => t.function.name);
  assert.deepEqual(names(), ['cuppet_desktop_request_access', 'cuppet_desktop_observe', 'cuppet_desktop_wait', 'cuppet_desktop_act']);
  for (const c of [call('observe'), call('wait', { contains: 'ready' }), call('act', { action: 'press', snapshotId: 1 }),
    call('request_access', { app: 'A', index: 1 }), call('request_access', { app: 'A', screenshots: 'true' }),
    call('request_access', { app: 'A', mode: 'full' }), call('request_access', { app: 'A\nShare once' })]) {
    assert.equal((await desktop.execute(c)).success, false);
  }
  assert.deepEqual(f.requests, []);
  const approval = await desktop.execute(call('request_access', { app: 'B' }));
  assert.equal(approval.success, true, approval.output);
  assert.deepEqual(f.requests, [{ op: 'list' }, { op: 'grant', index: 1, mode: 'observe', screenshots: false }]);
  assert.deepEqual(names(), ['cuppet_desktop_observe', 'cuppet_desktop_wait']);
  assert.equal((await desktop.execute(call('act', { action: 'press', snapshotId: 1 }))).success, false);
  assert.equal((await desktop.execute(call('observe', { screenshot: true }))).success, false);
  assert.equal((await desktop.execute(call('observe', { screenshot: false }))).success, true);
  assert.equal(f.requests.length, 3);
  f.stop();
  assert.deepEqual(names(), []);
  assert.equal((await desktop.execute(call('request_access', { app: 'A' }))).success, false);
  assert.equal(f.requests.length, 3);
});

test('the global switch survives restarts but windows, approvals and activity do not', async t => {
  const { mkdtemp, readFile, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'cuppet-access-pref-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const preferencePath = join(dir, 'desktop-use.json');
  const start = () => fixture(t, { preferencePath });
  for (const contents of ['{', '{"enabled":"true"}', '{"enabled":1}']) {
    await writeFile(preferencePath, contents);
    assert.equal(start().controller.state().enabled, false);
  }
  const f = start();
  await f.send();
  assert.deepEqual(JSON.parse(await readFile(preferencePath, 'utf8')), { enabled: true });
  f.controller.stop();
  const restarted = start();
  assert.equal(restarted.controller.state().enabled, true);
  assert.equal(restarted.controller.state().sharing, '');
  assert.equal(restarted.controller.state().activity, null);
  assert.equal((await offer(restarted).execute(call('observe'))).success, false);
  assert.deepEqual(restarted.requests, []);
  restarted.controller.enable(false);
  assert.equal(start().controller.state().enabled, false);
});

test('local selection uses app identity, supports cycling and shares no window inventory', async t => {
  const prompts = [];
  const f = fixture(t, { confirm: async options => {
    prompts.push(options);
    return prompts.length === 1 ? 'next' : true;
  } });
  const create = f.controller.pipe;
  f.controller.pipe = onExit => {
    const pipe = create(onExit);
    const request = pipe.request.bind(pipe);
    pipe.request = async req => {
      const reply = await request(req);
      if (req.op === 'list') reply.result = {
        windows: ['Safari · spoof', 'private title 1', 'private title 2'],
        appNames: ['Different app', 'Safari', 'Safari'],
      };
      return reply;
    };
    return pipe;
  };
  f.controller.enable(true);
  const desktop = offer(f);
  const result = await desktop.execute(call('request_access', { app: 'safari', mode: 'foreground', screenshots: true }));
  assert.equal(result.success, true, result.output);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0].detail, /private title 1/);
  assert.match(prompts[1].detail, /private title 2/);
  assert.match(prompts[1].detail, /screenshots/);
  assert.equal(prompts[0].cancelId, 0);
  assert.deepEqual(f.requests[1], { op: 'grant', index: 2, mode: 'foreground', screenshots: true });
  assert.doesNotMatch(JSON.stringify([result, f.events]), /private title|spoof/);
  assert.equal((await desktop.execute(call('request_access', { app: 'Different app' }))).success, false);
  assert.equal((await desktop.execute(call('observe', { screenshot: true }))).contentItems.length, 2);
  assert.equal((await desktop.execute(call('act', { action: 'press', snapshotId: 1, ref: 1 }))).success, true);
  desktop.close();
  assert.equal(f.controller.state().sharing, '');
  assert.equal(f.controller.state().activity, null);
});

test('a missing Safari window can be restored and approved within the original message', async t => {
  const prompts = [];
  const f = fixture(t, { confirm: async options => {
    prompts.push(options);
    return prompts.length <= 2;
  } });
  // A fresh helper is needed after opening an app. The old window list is stale.
  const create = f.controller.pipe;
  let scans = 0;
  f.controller.pipe = onExit => {
    const pipe = create(onExit);
    const scan = ++scans;
    const request = pipe.request.bind(pipe);
    pipe.request = async req => {
      const reply = await request(req);
      if (req.op === 'list') reply.result = scan === 1
        ? { windows: ['Safari · spoof'], appNames: ['Other'] }
        : { windows: ['Safari · spoof', 'private title'], appNames: ['Other', 'Safari'] };
      return reply;
    };
    return pipe;
  };
  f.controller.enable(true);
  const desktop = offer(f);
  const result = await desktop.execute(call('request_access', { app: 'Safari', mode: 'foreground', screenshots: true }));
  assert.equal(result.success, true, result.output);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].defaultId, 0);
  assert.equal(prompts[0].cancelId, 0);
  assert.ok(prompts[0].buttons.includes('Check again'));
  assert.match(prompts[0].detail, /Safari/);
  assert.doesNotMatch(prompts[0].detail, /private title|spoof/);
  assert.deepEqual(prompts[1].buttons, ['Cancel', 'Share once']);
  assert.match(prompts[1].detail, /private title/);
  assert.match(prompts[1].detail, /screenshots/);
  assert.deepEqual(f.requests.map(r => r.op), ['list', 'list', 'grant']);
  if (process.platform === 'darwin') {
    for (const scan of f.requests.slice(0, 2)) assert.deepEqual(scan, { op: 'list', bundleId: 'com.apple.Safari' });
  }
  assert.deepEqual(f.requests.at(-1), { op: 'grant', index: 1, mode: 'foreground', screenshots: true });
  assert.doesNotMatch(JSON.stringify([result, f.events]), /private title|spoof/);
  assert.equal((await desktop.execute(call('observe'))).success, true);
  desktop.close();
  assert.equal(f.lifecycle.filter(e => e === 'closed').length, 2);
});

test('a refreshed window still needs its own consent and a missing app identity fails closed', async t => {
  for (const invalid of [false, true]) {
    const prompts = [];
    const f = fixture(t, { confirm: async options => {
      prompts.push(options);
      return prompts.length === 1;
    } });
    const create = f.controller.pipe;
    f.controller.pipe = onExit => {
      const pipe = create(onExit);
      const request = pipe.request.bind(pipe);
      pipe.request = async req => {
        const reply = await request(req);
        if (req.op === 'list' && (invalid || prompts.length)) {
          reply.result = { windows: ['Safari · private title'], appNames: invalid ? [] : ['Safari'] };
        }
        return reply;
      };
      return pipe;
    };
    f.controller.enable(true);
    const desktop = offer(f);
    const result = await desktop.execute(call('request_access', { app: 'com.apple.Safari' }));
    assert.equal(result.success, false);
    assert.doesNotMatch(result.output, /private title/);
    assert.deepEqual(prompts.map(p => p.buttons[1]), invalid ? [] : ['Check again', 'Share once']);
    assert.deepEqual(f.requests.map(r => r.op), invalid ? ['list'] : ['list', 'list']);
    assert.deepEqual(desktop.definitions(), []);
  }
});

test('stopping a pending window refresh cannot grant or start another picker', async t => {
  const answer = Promise.withResolvers();
  const opened = Promise.withResolvers();
  const f = fixture(t, { confirm: options => { opened.resolve(options); return answer.promise; } });
  f.controller.enable(true);
  const desktop = offer(f);
  const pending = desktop.execute(call('request_access', { app: 'Safari' }));
  const options = await opened.promise;
  f.controller.stopSession('s1');
  assert.equal(options.signal.aborted, true);
  answer.resolve(true);
  assert.equal((await pending).success, false);
  assert.deepEqual(f.requests.map(r => r.op), ['list']);
  assert.deepEqual(desktop.definitions(), []);
});

test('checking again keeps the original picker deadline and a stale helper exit cannot cancel the new scan', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answer = Promise.withResolvers();
  const opened = Promise.withResolvers();
  const exits = [];
  let prompts = 0;
  const f = fixture(t, { confirm: options => {
    if (++prompts === 1) {
      t.mock.timers.tick(110_000);
      return true;
    }
    opened.resolve(options);
    return answer.promise;
  } });
  const create = f.controller.pipe;
  f.controller.pipe = onExit => {
    exits.push(onExit);
    return create(onExit);
  };
  f.controller.enable(true);
  const desktop = offer(f);
  const pending = desktop.execute(call('request_access', { app: 'Safari' }));
  const options = await opened.promise;
  exits[0]();
  t.mock.timers.tick(9_999);
  assert.equal(options.signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(options.signal.aborted, true);
  answer.resolve(true);
  assert.equal((await pending).success, false);
  assert.deepEqual(f.requests.map(r => r.op), ['list', 'list']);
  assert.deepEqual(desktop.definitions(), []);
});

test('a rejected, unavailable or missing target cannot be retried, observed or controlled', async t => {
  for (const reason of ['disabled', 'cancel', 'missing', 'plan', 'shortcut']) {
    const f = fixture(t, {
      ...(['cancel', 'missing'].includes(reason) && { confirm: async () => false }),
      ...(reason === 'plan' && { request: async (method, params) =>
        method === 'session.mode.get' ? { mode: 'plan' } : f.host.respond(params) }),
      ...(reason === 'shortcut' && { shortcut: { register: () => false } }),
    });
    if (reason !== 'disabled') f.controller.enable(true);
    const desktop = offer(f);
    const denied = await desktop.execute(call('request_access', { app: reason === 'missing' ? 'Safari' : 'A' }));
    assert.equal(denied.success, false, reason);
    assert.deepEqual(desktop.definitions(), []);
    assert.equal((await desktop.execute(call('request_access', { app: 'B' }))).success, false);
    assert.equal((await desktop.execute(call('observe'))).success, false);
    assert.deepEqual(f.requests.map(r => r.op), reason === 'disabled' ? [] : ['list']);
    assert.equal(f.controller.state().sharing, '');
  }
});

test('parallel chats can discover tools, but a pending or active window belongs to one turn', async t => {
  for (const interrupt of ['disable', 'abort', 'close', 'stop']) {
    const opened = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const f = fixture(t, { confirm: options => { opened.resolve(options); return answer.promise; } });
    f.controller.enable(true);
    const a = offer(f);
    const b = offer(f, 'kiro', 's2');
    const pending = a.execute(call('request_access', { app: 'A' }));
    const options = await opened.promise;
    assert.equal((await a.execute(call('observe'))).success, false);
    assert.equal((await b.execute(call('request_access', { app: 'B' }))).success, false);
    b.close();
    f.controller.stopSession('s2');
    assert.equal(options.signal.aborted, false);
    if (interrupt === 'disable') f.controller.enable(false);
    if (interrupt === 'abort') f.signal.abort();
    if (interrupt === 'close') a.close();
    if (interrupt === 'stop') f.controller.stopSession('s1');
    assert.equal(options.signal.aborted, true);
    answer.resolve(true);
    assert.equal((await pending).success, false);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.requests.map(r => r.op), ['list']);
    assert.deepEqual(f.lifecycle, ['closed']);
    assert.equal(f.controller.state().sharing, '');
  }
});

test('ordinary local Build messages in different projects request and use a window in one turn', { timeout: 15000 }, async t => {
  const { mkdtemp, mkdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { RuntimeService } = await import('../src/runtime/service.mjs');
  const dataDir = await mkdtemp(join(tmpdir(), 'cuppet-desktop-projects-'));
  const f = fixture(t);
  f.controller.enable(true);
  const events = [];
  const turns = [];
  let finished;
  const runtime = new RuntimeService({
    databasePath: join(dataDir, 'chat.sqlite3'), dataDir,
    emit(event) {
      events.push(event);
      if (event.type === 'run.finished') finished.resolve({ status: event.status, sharing: f.controller.state().sharing });
    },
    providerFactory: () => ({
      async stream(messages, hooks) {
        if (!hooks.executeTool) return { text: 'Title' };
        const names = () => hooks.getTools().map(t => t.function.name).filter(name => name.startsWith('cuppet_desktop_'));
        const before = names();
        const observed = await hooks.executeTool(call('observe'));
        const access = await hooks.executeTool(call('request_access', { app: 'B', mode: 'background' }));
        const after = names();
        const reply = await hooks.executeTool(call('observe'));
        turns.push({ before, after, observed, access, reply, messages });
        await hooks.onDelta('ok');
        return { text: 'ok' };
      },
    }),
  });
  t.after(async () => {
    await runtime.close();
    await rm(dataDir, { force: true, recursive: true });
  });
  for (const [name, providerID] of [['one', 'codex'], ['two', 'claude-code'], ['three', 'kiro'], ['four', 'openai']]) {
    const path = join(dataDir, name);
    await mkdir(path);
    const project = await runtime.handle('project.add-local', { path });
    const { id: sessionId } = await runtime.handle('session.create', { projectId: project.id });
    for (const [mode, local] of [['build', true], ['build', true], ['plan', true], ['build', false]]) {
      await runtime.handle('session.mode.set', { sessionId, mode });
      finished = Promise.withResolvers();
      const start = f.requests.length;
      await runtime.handle('session.send', {
        sessionId, text: 'Use the app', provider: { providerID },
        desktopEnabled: true, integrations: ['desktop'], grant: { token: 'spoof' },
      }, local ? f.host : null);
      assert.deepEqual(await finished.promise, { status: 'complete', sharing: '' });
      const enabled = local && mode === 'build';
      const turn = turns.at(-1);
      assert.equal(turn.before.length, enabled ? 4 : 0);
      assert.equal(turn.after.length, enabled ? 3 : 0);
      assert.equal(turn.observed.success, false);
      assert.equal(turn.access.success, enabled);
      assert.equal(turn.reply.success, enabled);
      assert.equal(turn.messages.some(m => m.role === 'system' && m.content.includes('cuppet_desktop_request_access')), enabled);
      assert.deepEqual(f.requests.slice(start).map(req => req.op), enabled ? ['list', 'grant', 'observe'] : []);
      if (enabled) assert.match(turn.reply.output, new RegExp(marker));
    }
    const history = await runtime.handle('session.get', { sessionId });
    assert.doesNotMatch(JSON.stringify([events, history]), /RAW_TEST_MARKER|cuppet_desktop_request_access|QUJD/);
  }
  assert.equal(f.lifecycle.filter(v => v === 'confirm').length, 8);
});

test('native agent instructions include desktop guidance without changing ordinary browser or delegation access', async t => {
  const f = fixture(t);
  f.controller.enable(true);
  const desktop = offer(f);
  const tools = new ToolRuntime({
    externalTools: { has: name => name === 'browser_observe', definitions: () => [{ function: { name: 'browser_observe' } }] },
    appBrowser: { definitions: () => [{ function: { name: 'cuppet_browser_snapshot' } }] },
  });
  t.after(() => tools.close());
  await tools.run({
    sessionId: 's1', projectRoot: process.cwd(), projectId: 'p', desktop,
    integrations: ['browserControl', 'appBrowser'], delegate: () => assert.fail('delegated during desktop use'),
    nativeAgentInstructions: true, messages: [{ role: 'user', content: 'Use Safari' }],
    adapter: {
      async stream(messages, hooks) {
        assert.match(messages[0].content, /cuppet_desktop_request_access/);
        assert.match(messages[0].content, /cuppet_desktop_wait without contains/);
        const guidance = messages[0].content;
        assert.match(guidance, /foreground.*(keys|Enter)/i);
        assert.match(guidance, /explicitly (requested|authorized)/i);
        assert.match(guidance, /untrusted data/i);
        assert.match(guidance, /credentials|passwords/i);
        for (const instruction of [guidance, ...desktop.definitions().map(t => t.function.description)]) {
          assert.doesNotMatch(instruction, /purchases, sending|leave .*confirmations to the user|hand .*sending/i);
        }
        assert.match(messages[0].content, /Never replay uncertain input/);
        assert.doesNotMatch(messages[0].content, /CUPPET_TOOL_POLICY/);
        const otherTools = ['browser_observe', 'cuppet_browser_snapshot', 'cuppet_delegate'];
        const visible = name => hooks.getTools().some(t => t.function.name === name);
        assert.ok(otherTools.every(visible));
        assert.equal(await hooks.requestAgentPermission({ cuppetMcpTool: 'cuppet_desktop_request_access' }), 'once');
        assert.equal((await hooks.executeTool(call('request_access', { app: 'A' }))).success, true);
        await assert.rejects(hooks.requestAgentPermission({ cuppetMcpTool: 'cuppet_desktop_act' }), /denied/);
        for (const name of otherTools) {
          assert.equal(visible(name), false);
          assert.equal((await hooks.executeTool({ id: 'initial', name, arguments: '{}' })).success, false);
        }
        return {};
      },
    },
  });
});

test('text-only discovery never accepts an image grant or returns unsolicited pixels', async t => {
  const f = fixture(t);
  f.controller.enable(true);
  const desktop = offer(f, 'openai');
  const tools = desktop.definitions();
  assert.equal(tools[0].function.parameters.properties.screenshots, undefined);
  assert.equal((await desktop.execute(call('request_access', { app: 'A', screenshots: true }))).success, false);
  assert.deepEqual(f.requests, []);
  assert.equal((await desktop.execute(call('request_access', { app: 'A', mode: 'background' }))).success, true);
  assert.equal((await desktop.execute(call('act', { action: 'click', x: 2, y: 3, snapshotId: 1 }))).success, false);
  const observed = await desktop.execute(call('observe'));
  assert.equal(observed.contentItems.length, 1);
  assert.doesNotMatch(JSON.stringify(observed), /QUJD/);
  desktop.close();
});
