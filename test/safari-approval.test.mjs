import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SafariApprovalDialog } from '../src/main/safari-approval.mjs';
import { SafariApprovalHost, localSafariPrompt } from '../src/runtime/safari-approval.mjs';
import { queueSafeSendParams } from '../src/runtime/queued-send.mjs';
import { RuntimeService } from '../src/runtime/service.mjs';

test('Safari approval requires an explicit local choice for the current request', async t => {
  const events = [];
  const host = new SafariApprovalHost(event => events.push(event));
  t.after(() => host.close());
  const signal = new AbortController().signal;
  const ask = () => host.request({ signal, title: 'My chat' });
  const first = ask();
  const { requestId } = events[0];
  assert.equal(events[0].type, 'safari-approval.request');
  assert.equal(await ask(), false);
  assert.equal(host.respond({ requestId: 'stale', approved: true }), false);
  assert.equal(host.respond({ requestId, approved: 'true' }), true);
  assert.equal(await first, false);
  const next = ask();
  assert.equal(host.respond({ requestId, approved: true }), false);
  assert.equal(host.respond({ requestId: events[1].requestId, approved: true }), true);
  assert.equal(await next, true);
  assert.equal(await host.request({ signal: AbortSignal.abort() }), false);
  const last = ask();
  host.close();
  assert.equal(await last, false);
  assert.equal(events.at(-1).type, 'safari-approval.cancel');
  assert.equal(host.respond({ requestId: events.at(-1).requestId, approved: true }), false);
});

test('timed out and cancelled Safari prompts cannot accept late responses', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events = [];
  const host = new SafariApprovalHost(event => events.push(event));
  for (const timeout of [true, false]) {
    const controller = new AbortController();
    const pending = host.request({ signal: controller.signal });
    const { requestId } = events.at(-1);
    if (timeout) t.mock.timers.tick(120_000);
    else controller.abort();
    assert.deepEqual(events.at(-1), { type: 'safari-approval.cancel', requestId });
    assert.equal(host.respond({ requestId, approved: true }), false);
    assert.equal(await pending, false);
  }
});

test('the local dialog defaults to Cancel and ignores late, failed and closed-window replies', async () => {
  const prompt = new SafariApprovalDialog();
  const window = { isDestroyed: () => false };
  const event = { requestId: 'one', title: 'Example\n\u202Echat', message: 'Spoofed prompt' };
  const ask = showMessageBox => prompt.ask(event, window, { showMessageBox });
  let options;
  assert.equal(await ask((_, provided) => { options = provided; return { response: 1 }; }), true);
  assert.match(options.message, /Safari/);
  assert.doesNotMatch(JSON.stringify(options), /Spoofed|\u202E/);
  assert.equal(options.buttons[options.cancelId], 'Cancel');
  assert.equal(options.defaultId, options.cancelId);
  assert.equal(await ask(() => ({ response: 0 })), false);
  assert.equal(await ask(() => { throw new Error('closed'); }), false);
  assert.equal(await prompt.ask(event, null, {}), false);
  let resolve;
  const pending = ask((_, provided) => {
    options = provided;
    return new Promise(done => { resolve = done; });
  });
  prompt.cancel('other');
  assert.equal(options.signal.aborted, false);
  prompt.cancel('one');
  assert.equal(options.signal.aborted, true);
  resolve({ response: 1 });
  assert.equal(await pending, false);
});

test('Build turns can ask for Safari locally without inheriting consent from Full Access or chat history', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cuppet-safari-'));
  const seen = [], events = [];
  const runtime = new RuntimeService({
    dataDir, databasePath: join(dataDir, 'db.sqlite3'),
    emit: event => events.push(event),
    providerFactory: () => ({
      async stream(_, hooks) {
        if (!hooks.executeTool) return { text: 'Title' };
        seen.push(hooks.requestSafariAccess ? await hooks.requestSafariAccess(hooks.signal) : 'no prompt');
        await hooks.onDelta('ok');
        return { text: 'ok' };
      },
    }),
  });
  t.after(async () => { await runtime.close(); await rm(dataDir, { recursive: true, force: true }); });
  const project = await runtime.handle('project.add-local', { path: dataDir });
  const { id: sessionId } = await runtime.handle('session.create', { projectId: project.id });
  const params = { sessionId, text: 'Inspect Safari', provider: { providerID: 'codex' } };
  const requests = [];
  const requestSafariAccess = async id => { requests.push(id); return false; };
  const run = async changes => {
    const result = await runtime.handle('session.send', { ...params, ...changes });
    const completed = () => events.find(e => e.type === 'run.finished' && e.messageId === result.messageId);
    for (let i = 0; !completed() && i < 300; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(completed()?.status, 'complete');
  };
  await runtime.handle('session.mode.set', { sessionId, mode: 'plan' });
  await run({ [localSafariPrompt]: requestSafariAccess });
  await runtime.handle('session.mode.set', { sessionId, mode: 'build' });
  await runtime.handle('session.auto.set', { sessionId, enabled: 'full' });
  await run({ [localSafariPrompt]: requestSafariAccess });
  await run({ requestSafariAccess, localSafariPrompt: true });
  await run(queueSafeSendParams({ ...params, [localSafariPrompt]: requestSafariAccess }));
  await run({ [localSafariPrompt]: requestSafariAccess, provider: { providerID: 'other' } });
  assert.deepEqual(seen, ['no prompt', false, 'no prompt', 'no prompt', 'no prompt']);
  assert.deepEqual(requests, [sessionId]);
  assert.doesNotMatch(JSON.stringify(events), /safari-approval|requestSafariAccess/);
});

test('a Safari prompt blocks steering and switching to Plan invalidates an outstanding grant', { timeout: 5000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cuppet-safari-mode-'));
  const prompt = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const decision = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const runtime = new RuntimeService({
    dataDir, databasePath: join(dataDir, 'db.sqlite3'),
    emit: event => { if (event.type === 'run.finished') finished.resolve(event); },
    providerFactory: () => ({
      async stream(_, hooks) {
        if (!hooks.executeTool) return { text: 'Title' };
        decision.resolve(await hooks.requestSafariAccess(hooks.signal));
        return { text: 'ok' };
      },
    }),
  });
  t.after(async () => { answer.resolve(false); await runtime.close(); await rm(dataDir, { recursive: true, force: true }); });
  const { id: sessionId } = await runtime.handle('session.create');
  await runtime.handle('session.mode.set', { sessionId, mode: 'build' });
  await runtime.handle('session.send', {
    sessionId, text: 'Read Safari', provider: { providerID: 'codex' },
    [localSafariPrompt]: (_, signal) => { prompt.resolve(signal); return answer.promise; },
  });
  const signal = await prompt.promise;
  assert.equal(signal.aborted, false);
  await assert.rejects(runtime.handle('session.steer', { sessionId, text: 'Different task' }), /Stop desktop use/);
  await runtime.handle('session.mode.set', { sessionId, mode: 'plan' });
  assert.equal(signal.aborted, true);
  answer.resolve(true);
  assert.equal(await decision.promise, false);
  await finished.promise;
});
