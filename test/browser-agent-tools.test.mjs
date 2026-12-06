import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, symlink, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { appBrowserToolDefinitions, runAppBrowserTool, uploadFiles } from '../src/runtime/app-browser.mjs';
import { PermissionBroker } from '../src/runtime/permissions.mjs';
import { createDevtoolsSession, createNetworkLog, describeDialog, formatNetwork } from '../src/main/browser-agent-devtools.mjs';
import { createBrowserAgent, dragPath, viewportRequest } from '../src/main/browser-agent.mjs';

function fakeHost(answers = {}) {
  const requests = [];
  return {
    requests,
    request(projectId, op, args) {
      requests.push({ projectId, op, args });
      if (op === 'status') return Promise.resolve({ text: 'status', state: { url: answers.url ?? 'http://localhost:5173/app' } });
      if (op === 'resolve') return Promise.resolve({ url: args.url, origin: new URL(args.url).origin });
      return Promise.resolve({ text: `${op} done` });
    },
  };
}

function recorder() {
  const calls = [];
  return { calls, authorize: async (request) => { calls.push(request); return { allowed: true, source: 'test' }; } };
}

test('the agent is offered the full set of built-in browser tools', () => {
  const names = appBrowserToolDefinitions().map((tool) => tool.function.name);
  for (const op of ['status', 'navigate', 'snapshot', 'screenshot', 'click', 'type', 'press', 'scroll', 'select', 'hover', 'drag', 'upload', 'dialog', 'resize', 'wait', 'evaluate', 'console', 'network']) {
    assert.ok(names.includes(`cuppet_browser_${op}`), op);
  }
  for (const tool of appBrowserToolDefinitions()) assert.equal(tool.function.parameters.additionalProperties, false, tool.function.name);
});

test('network is a read and its arguments reach the page in camelCase', async () => {
  const host = fakeHost();
  const { calls, authorize } = recorder();
  await runAppBrowserTool({ host, name: 'cuppet_browser_network', args: { failed_only: false, all_pages: true, contains: '/api/' }, projectId: 'p1', authorize });
  assert.equal(calls[0].action, 'app-browser-read');
  assert.deepEqual(host.requests.at(-1), { projectId: 'p1', op: 'network', args: { failedOnly: false, allPages: true, contains: '/api/' } });
});

test('drag, dialog and resize are control actions on the page origin', async () => {
  for (const [name, args, op] of [
    ['cuppet_browser_drag', { from_ref: 'e1', to_ref: 'e2' }, 'drag'],
    ['cuppet_browser_dialog', { accept: false }, 'dialog'],
    ['cuppet_browser_resize', { width: 390, height: 844, mobile: true }, 'resize'],
  ]) {
    const host = fakeHost();
    const { calls, authorize } = recorder();
    await runAppBrowserTool({ host, name, args, projectId: 'p1', authorize });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].action, 'app-browser-control');
    assert.deepEqual(calls[0].resources, ['http://localhost:5173']);
    const sent = host.requests.at(-1);
    assert.equal(sent.op, op);
    assert.equal(sent.args.expectOrigin, 'http://localhost:5173');
    if (op === 'drag') assert.deepEqual({ fromRef: sent.args.fromRef, toRef: sent.args.toRef, from_ref: sent.args.from_ref }, { fromRef: 'e1', toRef: 'e2', from_ref: undefined });
  }
});

test('upload resolves project files, asks to read them and to give them to the site', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cuppet-upload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'fixtures'));
  await writeFile(join(root, 'fixtures', 'avatar.png'), 'png');
  const host = fakeHost({ url: 'https://example.com/settings' });
  const { calls, authorize } = recorder();
  // A `files` argument from the model is never passed through: only `paths` are resolved.
  await runAppBrowserTool({ host, name: 'cuppet_browser_upload', args: { ref: 'e4', paths: ['fixtures/avatar.png'], files: ['/etc/passwd'] }, projectId: 'p1', projectRoot: root, authorize });
  assert.deepEqual(calls.map((call) => call.action), ['read', 'app-browser-upload']);
  assert.deepEqual(calls[0].resources, ['fixtures/avatar.png']);
  assert.deepEqual(calls[1].resources, ['https://example.com', 'fixtures/avatar.png']);
  const sent = host.requests.at(-1);
  assert.equal(sent.op, 'upload');
  assert.deepEqual(sent.args.files, [await realpath(join(root, 'fixtures', 'avatar.png'))]);
  assert.equal(sent.args.paths, undefined);
});

test('upload refuses files outside the project, folders and missing files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cuppet-upload-'));
  const outside = await mkdtemp(join(tmpdir(), 'cuppet-outside-'));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]));
  await writeFile(join(outside, 'secret.txt'), 'secret');
  await symlink(join(outside, 'secret.txt'), join(root, 'link.txt'));
  await mkdir(join(root, 'dir'));
  await assert.rejects(uploadFiles(root, ['../secret.txt']), /does not exist|outside the project/);
  await assert.rejects(uploadFiles(root, [join(outside, 'secret.txt')]), /outside the project/);
  await assert.rejects(uploadFiles(root, ['link.txt']), /outside the project/);
  await assert.rejects(uploadFiles(root, ['dir']), /not a file/);
  await assert.rejects(uploadFiles(root, ['missing.txt']), /does not exist/);
  await assert.rejects(uploadFiles(root, []), /Give the project files/);
  await assert.rejects(uploadFiles(null, ['a']), /needs a project/);
});

test('Auto mode gives local dev servers files without asking; plan mode refuses uploads', async () => {
  const broker = new PermissionBroker({ interactive: false });
  broker.setAuto('s1', true);
  const local = await broker.authorize({ sessionId: 's1', action: 'app-browser-upload', resources: ['http://localhost:3000', 'a.png'] });
  assert.equal(local.allowed, true);
  await assert.rejects(broker.authorize({ sessionId: 's1', action: 'app-browser-upload', resources: ['https://example.com', 'a.png'] }), /interaction/);
  await assert.rejects(broker.authorize({ sessionId: 's2', action: 'app-browser-upload', resources: ['http://localhost:3000', 'a.png'], planMode: true }), /Plan mode/);
});

test('the network log follows redirects, failures and the current document', () => {
  const log = createNetworkLog(10);
  log.setMainFrame('main');
  const send = (requestId, url, extra = {}) => log.handle('Network.requestWillBeSent', { requestId, loaderId: extra.loaderId ?? 'l0', frameId: extra.frameId ?? 'main', type: extra.type ?? 'Fetch', request: { url, method: extra.method ?? 'GET' }, ...(extra.redirectResponse ? { redirectResponse: extra.redirectResponse } : {}) });
  send('d1', 'http://localhost/old', { type: 'Document', loaderId: 'd1' });
  log.handle('Network.responseReceived', { requestId: 'd1', response: { status: 200 } });
  send('x1', 'http://localhost/api/old-call');
  log.handle('Network.responseReceived', { requestId: 'x1', response: { status: 500, statusText: 'Server Error' } });
  send('d2', 'http://localhost/new', { type: 'Document', loaderId: 'd2' });
  send('d2', 'http://localhost/new/', { type: 'Document', loaderId: 'd2', redirectResponse: { status: 301 } });
  log.handle('Network.responseReceived', { requestId: 'd2', response: { status: 200, statusText: 'OK' } });
  send('x2', 'http://localhost/api/items', { method: 'POST' });
  log.handle('Network.loadingFailed', { requestId: 'x2', errorText: 'net::ERR_CONNECTION_REFUSED' });
  send('x3', 'http://localhost/api/aborted');
  log.handle('Network.loadingFailed', { requestId: 'x3', errorText: 'net::ERR_ABORTED', canceled: true });
  send('x4', 'data:text/plain,hi');

  const current = log.list({ failedOnly: false });
  assert.deepEqual(current.entries.map((entry) => entry.url), ['http://localhost/new', 'http://localhost/new/', 'http://localhost/api/items', 'http://localhost/api/aborted']);
  assert.equal(current.failed, 1);
  assert.deepEqual(log.list().entries.map((entry) => entry.url), ['http://localhost/api/items']);
  assert.equal(log.list({ allDocuments: true }).failed, 2);
  const text = formatNetwork(log.list({ failedOnly: false }), { failedOnly: false });
  assert.match(text, /4 requests since the page loaded, 1 failed\./);
  assert.match(text, /GET 301 http:\/\/localhost\/new \(Document, redirected\)/);
  assert.match(text, /POST failed net::ERR_CONNECTION_REFUSED http:\/\/localhost\/api\/items/);
  assert.match(text, /GET cancelled http:\/\/localhost\/api\/aborted/);
  assert.match(formatNetwork(log.list({ contains: 'nothing' })), /No request failed/);
  log.clear();
  assert.equal(log.list({ failedOnly: false }).total, 0);
});

test('the network log keeps a bounded number of requests', () => {
  const log = createNetworkLog(3);
  for (let index = 0; index < 5; index += 1) log.handle('Network.requestWillBeSent', { requestId: `r${index}`, type: 'Fetch', request: { url: `http://x/${index}` } });
  const listed = log.list({ failedOnly: false, allDocuments: true });
  assert.deepEqual(listed.entries.map((entry) => entry.url), ['http://x/2', 'http://x/3', 'http://x/4']);
  assert.equal(listed.dropped, 2);
});

test('dialogs are described for the agent', () => {
  assert.equal(describeDialog({ type: 'confirm', message: 'Delete?' }), 'a confirm dialog: "Delete?"');
  assert.match(describeDialog({ type: 'prompt', message: 'Name?', defaultPrompt: 'Ada' }), /default answer "Ada"/);
  assert.match(describeDialog({ type: 'beforeunload', message: '' }), /Leave site/);
});

test('resize sizes are checked and fitted into the Browser tab', () => {
  assert.deepEqual(viewportRequest({ width: 390, height: 844, mobile: true }, { width: 1280, height: 900 }), { width: 390, height: 844, mobile: true, scale: 1 });
  assert.equal(viewportRequest({ width: 2560, height: 1440 }, { width: 1280, height: 800 }).scale, 0.5);
  assert.throws(() => viewportRequest({ width: 100, height: 800 }, {}), /whole-number width/);
  assert.throws(() => viewportRequest({ width: 390.5, height: 800 }, {}), /whole-number width/);
  assert.throws(() => viewportRequest({ width: 5000, height: 800 }, {}), /whole-number width/);
});

test('a drag path moves in even steps and ends on the target', () => {
  const path = dragPath({ x: 0, y: 0 }, { x: 120, y: 60 }, 4);
  assert.deepEqual(path, [{ x: 30, y: 15 }, { x: 60, y: 30 }, { x: 90, y: 45 }, { x: 120, y: 60 }]);
});

function fakeDebugger({ attached = false } = {}) {
  const dbg = new EventEmitter();
  dbg.commands = [];
  dbg.attachedState = attached;
  dbg.isAttached = () => dbg.attachedState;
  dbg.attach = () => { dbg.attachedState = true; };
  dbg.sendCommand = async (method, params) => {
    dbg.commands.push({ method, params });
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
    if (method === 'Page.handleJavaScriptDialog') queueMicrotask(() => dbg.emit('message', {}, 'Page.javascriptDialogClosed', { result: params.accept }));
    return {};
  };
  return dbg;
}

test('a DevTools session tracks dialogs and refuses to share a debugger', async () => {
  const dbg = fakeDebugger();
  const session = createDevtoolsSession({ debugger: dbg, isDestroyed: () => false });
  assert.equal(await session.ready(), true);
  assert.deepEqual(dbg.commands.map((command) => command.method), ['Network.enable', 'Page.enable', 'Page.getFrameTree']);
  const watch = session.whenDialog();
  dbg.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Hi' });
  assert.equal((await watch.promise).message, 'Hi');
  assert.equal(await session.answerDialog({ accept: true }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.state.dialog, null);
  assert.equal(session.state.lastDialog.accepted, true);
  dbg.emit('detach', {}, 'target closed');
  assert.equal(session.state.attached, false);

  const taken = createDevtoolsSession({ debugger: fakeDebugger({ attached: true }), isDestroyed: () => false });
  assert.equal(await taken.ready(), false);
  assert.match(taken.state.failure, /another debugger client/);
  await assert.rejects(taken.send('Page.enable'), /another debugger client/);
});

test('a DevTools command that never answers times out', async () => {
  const dbg = fakeDebugger();
  dbg.sendCommand = () => new Promise(() => {});
  const session = createDevtoolsSession({ debugger: dbg, isDestroyed: () => false });
  const started = Date.now();
  await session.ready();
  assert.equal(session.state.networkEnabled, false);
  assert.equal(session.state.pageEnabled, false);
  assert.ok(Date.now() - started < 8_000);
});

test('an open dialog stops every page tool except answering it', async () => {
  const dbg = fakeDebugger();
  const contents = new EventEmitter();
  Object.assign(contents, {
    debugger: dbg,
    isDestroyed: () => false,
    getURL: () => 'http://localhost:3000/',
    isLoading: () => false,
    getZoomFactor: () => 1,
    loadURL: async () => {},
    // Page scripts stop while a dialog is open.
    executeJavaScriptInIsolatedWorld: () => new Promise(() => {}),
    sendInputEvent: () => {},
  });
  const state = { url: 'http://localhost:3000/', title: 'App', loading: false, error: null, consoleErrors: [] };
  const handle = { contents, state: () => state, viewSize: () => ({ width: 1280, height: 800 }), consoleEntries: () => [], navigate() {}, run() {} };
  const panes = { agentPage: async () => handle, state: () => state };
  const agent = createBrowserAgent({ panes, delay: () => Promise.resolve() });
  await agent.run('p1', 'console', {});
  dbg.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Discard changes?' });

  await assert.rejects(agent.run('p1', 'snapshot', {}), /confirm dialog: "Discard changes\?".*cuppet_browser_dialog/);
  await assert.rejects(agent.run('p1', 'click', { ref: 'e1', expectOrigin: 'http://localhost:3000' }), /Nothing else can be done/);
  const status = await agent.run('p1', 'status', {});
  assert.match(status.text, /confirm dialog/);
  const answered = await agent.run('p1', 'dialog', { accept: false, expectOrigin: 'http://localhost:3000' });
  assert.match(answered.text, /Dismissed a confirm dialog/);
  assert.deepEqual(dbg.commands.filter((command) => command.method === 'Page.handleJavaScriptDialog').map((command) => command.params), [{ accept: false }]);
  await assert.rejects(agent.run('p1', 'dialog', { expectOrigin: 'http://localhost:3000' }), /No dialog is open\. The last one/);
});
