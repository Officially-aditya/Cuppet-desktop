import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadModule } from './helpers/load-tsx.mjs';
import { ConversationDatabase } from '../src/runtime/database.mjs';
import { ToolRuntime } from '../src/runtime/tool-runtime.mjs';
import { RuntimeService } from '../src/runtime/service.mjs';
import { activityFromToolRuntimeEvent } from '../src/runtime/providers/activity.mjs';
import { validateIpcArguments } from '../src/shared/ipc-contract.mjs';

const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const source = (name) => new URL(`../src/renderer/react/${name}`, import.meta.url).pathname;
const { collectToolScreenshots, screenshotCaption, MAX_TURN_SCREENSHOTS } = loadModule(source('tool-screenshots.ts'));
const { reduceTranscriptEvent } = loadModule(source('chat-transcript.ts'));
const { ToolScreenshots } = loadModule(source('ToolScreenshots.tsx'));

const png = (fill = 'A') => `data:image/png;base64,${fill.repeat(64)}`;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'cuppet-tool-images-'));
  const path = join(dir, 'db.sqlite3');
  const db = new ConversationDatabase(path);
  db.createSession({ id: 's1', now: 1 });
  db.createSession({ id: 's2', now: 1 });
  db.appendMessage({ id: 'a1', sessionId: 's1', role: 'assistant', status: 'streaming', now: 2 });
  return { dir, path, db, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function execution(db, id, sessionId = 's1', now = 3) {
  db.createToolExecution({ id, sessionId, messageId: sessionId === 's1' ? 'a1' : null, callId: `call-${id}`, toolName: 'browser_observe', now });
  db.finishToolExecution(id, { status: 'complete', output: 'observed', now });
}

test('the database keeps valid screenshots in order and skips other data', (t) => {
  const { db, cleanup } = fixture();
  t.after(cleanup);
  execution(db, 'x1');
  const saved = db.saveToolExecutionImages('x1', [
    { dataUrl: png('A') },
    { dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' },
    { dataUrl: 'data:image/png;base64,not base64!' },
    { dataUrl: 'data:image/jpeg;base64,' + 'B'.repeat(32) },
    { dataUrl: 42 },
  ]);
  assert.equal(saved, 2);
  assert.deepEqual({ ...db.getToolExecutionImage('x1', 0) }, { executionId: 'x1', sessionId: 's1', index: 0, mime: 'image/png', dataUrl: png('A') });
  assert.equal(db.getToolExecutionImage('x1', 1).mime, 'image/jpeg');
  assert.equal(db.getToolExecutionImage('x1', 2), null);
  assert.equal(db.saveToolExecutionImages('x1', []), 0);
  assert.throws(() => db.saveToolExecutionImages('missing', [{ dataUrl: png() }]), /unknown tool execution/);
});

test('each chat keeps only its newest 40 screenshots, and other chats are untouched', (t) => {
  const { db, cleanup } = fixture();
  t.after(cleanup);
  execution(db, 'other', 's2');
  db.saveToolExecutionImages('other', [{ dataUrl: png('C') }], { now: 1 });
  for (let call = 0; call < 6; call += 1) {
    execution(db, `x${call}`, 's1', 10 + call);
    db.saveToolExecutionImages(`x${call}`, Array.from({ length: 8 }, () => ({ dataUrl: png() })), { now: 10 + call });
  }
  // 48 stored, so the 8 from the oldest call are gone.
  assert.equal(db.getToolExecutionImage('x0', 0), null);
  assert.equal(db.getToolExecutionImage('x0', 7), null);
  assert.ok(db.getToolExecutionImage('x1', 0));
  assert.ok(db.getToolExecutionImage('x5', 7));
  assert.ok(db.getToolExecutionImage('other', 0));
  db.deleteSession('s2');
  assert.equal(db.getToolExecutionImage('other', 0), null);
});

test('browserControl screenshots are stored and counted on the finished event, other tools are not', async (t) => {
  const { db, cleanup } = fixture();
  t.after(cleanup);
  const events = [];
  const contentItems = [{ type: 'inputText', text: 'page' }, { type: 'inputImage', imageUrl: png('D') }, { type: 'inputImage', imageUrl: png('E') }];
  const toolRuntime = new ToolRuntime({
    tst: { configured: false },
    planStore: { async toolResult() { return null; } },
    permissions: { async authorize() { return { source: 'test' }; }, close() {} },
    db,
    emit: (event) => events.push(event),
    externalTools: { has: (name) => name === 'browser_observe', definitions: () => [], call: async () => ({ output: 'observed', contentItems }) },
    mcpTools: { has: (name) => name === 'mcp_shot', definitions: () => [], describe: () => ({ serverId: 'srv', serverName: 'Srv', toolName: 'shot', readOnly: true }), call: async () => ({ output: 'shot', contentItems }) },
  });
  const results = [];
  const adapter = {
    async stream(_messages, { executeTool }) {
      results.push(await executeTool({ id: 'c1', name: 'browser_observe', arguments: '{}' }));
      results.push(await executeTool({ id: 'c2', name: 'mcp_shot', arguments: '{}' }));
      return { text: '', toolCalls: [] };
    },
  };
  await toolRuntime.run({ adapter, messages: [{ role: 'user', content: 'look' }], sessionId: 's1', integrations: ['browserControl', 'mcp'], signal: new AbortController().signal, onDelta: async () => {}, getAssistantMessageId: () => 'a1' });

  // The model still receives the images.
  assert.equal(results[0].contentItems.filter((item) => item.type === 'inputImage').length, 2);
  const finished = events.filter((event) => event.type === 'tool.finished');
  assert.equal(finished.length, 2);
  assert.equal(finished[0].imageCount, 2);
  assert.equal(finished[1].imageCount, undefined);
  assert.equal(db.getToolExecutionImage(finished[0].executionId, 1).dataUrl, png('E'));
  assert.equal(db.getToolExecutionImage(finished[1].executionId, 0), null);

  const activity = activityFromToolRuntimeEvent(finished[0]);
  assert.equal(activity.imageCount, 2);
  assert.equal(activity.executionId, finished[0].executionId);
  assert.equal(activityFromToolRuntimeEvent({ ...finished[0], imageCount: 0 }).imageCount, undefined);
  assert.equal(activityFromToolRuntimeEvent({ ...finished[0], imageCount: 99 }).imageCount, 8);
});

test('a failed screenshot save does not fail the browser tool', async () => {
  const events = [];
  const db = {
    createToolExecution() {}, finishToolExecution() {},
    saveToolExecutionImages() { throw new Error('disk full'); },
  };
  const toolRuntime = new ToolRuntime({
    tst: { configured: false },
    planStore: { async toolResult() { return null; } },
    permissions: { async authorize() { return { source: 'test' }; }, close() {} },
    db,
    emit: (event) => events.push(event),
    externalTools: { has: () => true, definitions: () => [], call: async () => ({ output: 'ok', contentItems: [{ type: 'inputImage', imageUrl: png() }] }) },
  });
  let result;
  const adapter = { async stream(_m, { executeTool }) { result = await executeTool({ id: 'c1', name: 'browser_observe', arguments: '{}' }); return { text: '', toolCalls: [] }; } };
  await toolRuntime.run({ adapter, messages: [], sessionId: 's1', integrations: ['browserControl'], signal: new AbortController().signal, onDelta: async () => {} });
  assert.equal(result.success, true);
  assert.equal(events.find((event) => event.type === 'tool.finished').imageCount, undefined);
});

test('session.tool-image returns a chat\'s own screenshots only', async (t) => {
  const { db, path, cleanup } = fixture();
  const runtime = new RuntimeService({ database: db, databasePath: path });
  t.after(async () => { await runtime.close(); cleanup(); });
  execution(db, 'x1');
  db.saveToolExecutionImages('x1', [{ dataUrl: png('F') }]);
  assert.deepEqual(await runtime.handle('session.tool-image', { sessionId: 's1', executionId: 'x1', index: 0 }),
    { name: 'Browser screenshot 1', mime: 'image/png', dataUrl: png('F') });
  assert.equal(await runtime.handle('session.tool-image', { sessionId: 's1', executionId: 'x1', index: 1 }), null);
  assert.equal(await runtime.handle('session.tool-image', { sessionId: 's1', executionId: 'gone', index: 0 }), null);
  await assert.rejects(runtime.handle('session.tool-image', { sessionId: 's2', executionId: 'x1', index: 0 }), /does not belong/);
  await assert.rejects(runtime.handle('session.tool-image', { sessionId: 's1', executionId: '', index: 0 }), /executionId/);
  for (const index of [-1, 8, 0.5]) await assert.rejects(runtime.handle('session.tool-image', { sessionId: 's1', executionId: 'x1', index }), /index/);
});

test('the IPC boundary validates sessions.toolImage arguments', () => {
  assert.doesNotThrow(() => validateIpcArguments('sessions.toolImage', ['s', 'x', 0]));
  assert.doesNotThrow(() => validateIpcArguments('sessions.toolImage', ['s', 'x', 7]));
  for (const index of [-1, 8, 0.5, '0', undefined]) assert.throws(() => validateIpcArguments('sessions.toolImage', ['s', 'x', index]), /index/);
  assert.throws(() => validateIpcArguments('sessions.toolImage', ['s', '', 0]), /executionId/);
});

test('transcript tool items carry the execution id and screenshot count', () => {
  let state = {};
  state = reduceTranscriptEvent(state, { type: 'runtime.activity', messageId: 'm1', source: 'execution', sequence: 1, activity: { type: 'activity.tool.opened', callId: 'c1', executionId: 'x1', tool: 'browser_observe' } });
  state = reduceTranscriptEvent(state, { type: 'runtime.activity', messageId: 'm1', source: 'execution', sequence: 2, activity: { type: 'activity.tool.closed', callId: 'c1', executionId: 'x1', tool: 'browser_observe', status: 'success', imageCount: 2 } });
  const [item] = state.m1.items;
  assert.equal(item.executionId, 'x1');
  assert.equal(item.imageCount, 2);
  const { groups, total } = collectToolScreenshots(state.m1.items);
  assert.equal(total, 2);
  assert.equal(groups[0].sequence, 2);
  assert.deepEqual(groups[0].shots.map((shot) => shot.key), ['x1:0', 'x1:1']);
});

test('a turn shows its latest screenshots from completed calls only', () => {
  const items = [
    { type: 'tool', status: 'running', tool: 'browser_observe', executionId: 'run', imageCount: 3 },
    { type: 'tool', status: 'error', tool: 'browser_observe', executionId: 'err', imageCount: 3 },
    { type: 'tool', status: 'complete', tool: 'tst_read', executionId: 'read' },
    { type: 'tool', status: 'complete', tool: 'browser_observe', imageCount: 2 },
    ...Array.from({ length: 5 }, (_, call) => ({ type: 'tool', status: 'complete', tool: 'browser_observe', executionId: `x${call}`, imageCount: 3 })),
    { type: 'reasoning', text: 'thinking' },
  ];
  const { groups, total } = collectToolScreenshots(items.map((item, sequence) => ({ ...item, sequence })));
  const shots = groups.flatMap(group => group.shots);
  assert.deepEqual(groups.map(group => group.omitted), [3, 0, 0, 0]);
  assert.equal(total, 15);
  assert.equal(shots.length, MAX_TURN_SCREENSHOTS);
  assert.equal(shots[0].key, 'x1:0');
  assert.equal(shots.at(-1).key, 'x4:2');
  assert.equal(screenshotCaption('browser_observe'), 'Observe');
  assert.equal(screenshotCaption('browser_inspect_element'), 'Inspect element');
  assert.equal(screenshotCaption(''), 'Screenshot');
});

test('inline screenshots retain the Chrome source and action without a gallery card', () => {
  const shots = [{ key: 'x1:0', executionId: 'x1', index: 0, tool: 'browser_observe' }];
  const html = renderToStaticMarkup(React.createElement(ToolScreenshots, { sessionId: 's1', shots, omitted: 2 }));
  assert.match(html, /Screenshots from your Chrome/);
  assert.match(html, /via browserControl/);
  assert.match(html, /aria-label="View observe screenshot from your Chrome"/);
  assert.match(html, /Loading screenshot/);
  assert.match(html, /2 earlier screenshots omitted/);
  assert.doesNotMatch(html, /<section|<figcaption|tool-screenshots-header|tool-screenshots-toggle/);

  const multi = [
    { key: 'x1:0', executionId: 'x1', index: 0, tool: 'browser_observe' },
    { key: 'x2:0', executionId: 'x2', index: 0, tool: 'browser_observe' },
    { key: 'x3:0', executionId: 'x3', index: 0, tool: 'browser_observe' },
  ];
  const multiHtml = renderToStaticMarkup(React.createElement(ToolScreenshots, { sessionId: 's1', shots: multi, omitted: 0 }));
  assert.equal(multiHtml.match(/<button/g).length, 3);
  assert.doesNotMatch(multiHtml, /omitted|tool-screenshots-toggle/);

  assert.equal(renderToStaticMarkup(React.createElement(ToolScreenshots, { sessionId: 's1', shots: [], omitted: 0 })), '');
});

test('parallel captures stay at their completion events between updates, including after reload', () => {
  const { hydrateTranscript, mergeTranscriptState } = loadModule(source('chat-transcript.ts'));
  const { groupTrace } = loadModule(source('trace-summary.ts'));
  const open = executionId => ({ type: 'activity.tool.opened', executionId, tool: 'browser_observe' });
  const close = executionId => ({ ...open(executionId), type: 'activity.tool.closed', status: 'success', imageCount: 1 });
  const comment = text => ({ type: 'activity.reasoning.delta', kind: 'commentary', text });
  const events = [open('a'), open('b'), comment('before'), close('b'), comment('between'), close('a'), comment('after')]
    .map((activity, sequence) => ({ type: 'runtime.activity', messageId: 'm', activity, sequence,
      source: activity.kind ? 'provider' : 'execution', createdAt: sequence + 1 }));
  const live = events.reduce(reduceTranscriptEvent, {});
  const durable = hydrateTranscript(events.toReversed());
  for (const state of [live, durable, mergeTranscriptState(live, durable)]) {
    const trace = state.m.items;
    assert.deepEqual(trace.filter(item => item.type === 'tool').map(item => [item.executionId, item.sequence, item.imageSequence]),
      [['a', 0, 5], ['b', 1, 3]]);
    const groups = groupTrace(trace, collectToolScreenshots(trace).groups);
    assert.deepEqual(groups.map(group => group.type === 'screenshots' ? group.shots[0].key : group.text ?? group.type),
      ['work-group', 'before', 'b:0', 'between', 'a:0', 'after']);
  }
});

test('overlapping provider calls keep their own screenshots when the execution order differs', () => {
  const event = (source, phase, callId, executionId) => ({
    type: 'runtime.activity', source, messageId: 'm',
    activity: {
      type: 'activity.tool.' + phase, tool: 'browser_observe', callId, executionId,
      ...(phase === 'closed' ? { status: 'success', imageCount: executionId ? 1 : undefined } : {}),
    },
  });
  const events = [
    event('provider', 'opened', 'one'), event('provider', 'opened', 'two'),
    event('execution', 'opened', 'two', 'second'), event('execution', 'opened', 'one', 'first'),
    event('execution', 'closed', 'two', 'second'), event('provider', 'closed', 'two'),
    event('execution', 'closed', 'one', 'first'), event('provider', 'closed', 'one'),
  ];
  // Without explicit sequence numbers the reducer still has to retain arrival order.
  const { m: { items } } = events.reduce(reduceTranscriptEvent, {});
  assert.deepEqual(items.map(item => [item.id, item.executionId]), [['one', 'first'], ['two', 'second']]);
  const { groups } = collectToolScreenshots(items);
  assert.deepEqual(groups.map(group => group.shots[0].key), ['second:0', 'first:0']);
  assert.ok(groups[0].sequence < groups[1].sequence);
});

test('a live result that arrived mid-call is shown once when earlier activity loads', () => {
  const { hydrateTranscript, mergeTranscriptState } = loadModule(source('chat-transcript.ts'));
  const open = { type: 'runtime.activity', messageId: 'm', source: 'provider', sequence: 1,
    activity: { type: 'activity.tool.opened', tool: 'browser_observe', callId: 'provider-id' } };
  const result = { ...open, source: 'execution', sequence: 2, activity: { ...open.activity,
    type: 'activity.tool.closed', executionId: 'exec', status: 'success', imageCount: 1 } };
  const live = reduceTranscriptEvent({}, result);
  const history = hydrateTranscript([open, result]);
  const merged = mergeTranscriptState(live, history).m.items;
  assert.equal(merged.length, 1);
  assert.equal(merged[0].sequence, 1);
  const { total, groups } = collectToolScreenshots(merged);
  assert.equal(total, 1);
  assert.equal(groups[0].sequence, 2);
});

test('the turn limit trims the oldest result first and keeps the original attachment indexes', () => {
  const call = (executionId, sequence, imageSequence, imageCount) => ({
    type: 'tool', tool: 'browser_observe', status: 'complete', executionId, sequence, imageSequence, imageCount,
  });
  const { groups, total } = collectToolScreenshots([
    call('later', 1, 5, 8), call('earlier', 2, 3, 9),
    call('invalid', 6, 7, 1.5), call('negative', 8, 9, -1),
  ]);
  assert.equal(total, 16);
  assert.deepEqual(groups.map(group => [group.sequence, group.omitted]), [[3, 4], [5, 0]]);
  assert.deepEqual(groups[0].shots.map(shot => shot.key), ['earlier:4', 'earlier:5', 'earlier:6', 'earlier:7']);
  assert.equal(groups[1].shots.length, 8);
  assert.equal(groups[1].shots[0].key, 'later:0');
});
