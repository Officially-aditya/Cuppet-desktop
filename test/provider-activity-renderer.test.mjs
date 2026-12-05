import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { JournaledToolRuntime } from '../src/runtime/journaled-tool-runtime.mjs';
import { activityFromToolRuntimeEvent, providerActivity } from '../src/runtime/providers/activity.mjs';
import { ProviderRuntimeManager } from '../src/runtime/providers/runtime-manager.mjs';
import { hydrateTranscript, mergeTranscriptState, reduceTranscriptEvent } from '../src/renderer/react/chat-transcript.ts';
import { loadModule } from './helpers/load-tsx.mjs';

function managedAdapter(config = { providerID: 'opencode' }) {
  return {
    cuppetManagedRuntime: () => ({
      protocol: 'acp',
      backendId: 'opencode',
      descriptor: { id: 'opencode', label: 'OpenCode', transport: 'acp', command: 'opencode', args: [], envOverride: '', loginHint: '' },
      configuration: config,
    }),
  };
}

test('ToolRuntime events normalize to Cuppet execution Activity', () => {
  const opened = activityFromToolRuntimeEvent({
    type: 'tool.started', executionId: 'execution-1', callId: 'call-1', tool: 'tst_read', argumentsJson: '{"path":"a.ts"}',
  });
  assert.equal(opened.type, 'activity.tool.opened');
  assert.equal(opened.executionId, 'execution-1');
  assert.equal(opened.callId, 'call-1');
  assert.equal(opened.tool, 'tst_read');

  const closed = activityFromToolRuntimeEvent({
    type: 'tool.finished', executionId: 'execution-1', callId: 'call-1', tool: 'tst_read', success: false, message: 'failed',
  });
  assert.equal(closed.type, 'activity.tool.closed');
  assert.equal(closed.status, 'error');
  assert.equal(closed.details, 'failed');
});

test('managed ACP forwards canonical Activity directly', async () => {
  const activities = [];
  const manager = new ProviderRuntimeManager({
    usageRecorder: async () => {},
    acpRuntimeFactory: () => ({
      async start() {},
      async newSession() {},
      async runTurn(_input, hooks) {
        await hooks.onActivity(providerActivity('activity.reasoning.delta', { text: 'Inspecting.' }));
        return { text: '', usage: null };
      },
      async cancel() {},
      async close() {},
    }),
  });
  try {
    await manager.adapterFor({ sessionId: 'chat-activity', adapter: managedAdapter() }).stream([], {
      onActivity: async (activity) => activities.push(activity),
    });
    assert.deepEqual(activities.map((activity) => activity.type), ['activity.reasoning.delta']);
  } finally {
    await manager.close();
  }
});

test('JournaledToolRuntime emits canonical provider Activity and preserves execution lifecycle events', async () => {
  const emitted = [];
  const adapter = {
    async stream(_messages, options) {
      await options.onActivity?.(providerActivity('activity.reasoning.delta', { text: 'Provider thought.' }));
      const result = await options.executeTool({ id: 'call-1', name: 'cuppet_plan', arguments: '{"action":"overview"}' });
      assert.equal(result.success, true);
      options.onDelta('Done.');
      return { text: 'Done.', toolCalls: [] };
    },
  };
  const runtime = new JournaledToolRuntime({
    journal: null,
    emit: (event) => emitted.push(event),
    db: {
      getSession: () => ({ messages: [{ id: 'assistant-1', role: 'assistant', status: 'streaming', content: '' }] }),
      createToolExecution: () => ({}),
      finishToolExecution: () => ({}),
    },
    tst: { configured: false },
    planStore: { toolResult: async () => 'plan' },
    permissions: { authorize: async () => ({ source: 'test' }) },
    questions: null,
  });
  try {
    await runtime.run({
      adapter,
      messages: [{ role: 'user', content: 'work' }],
      sessionId: 'chat-activity',
      projectRoot: null,
      onDelta: async () => {},
    });
    const activities = emitted.filter((event) => event.type === 'runtime.activity');
    assert.ok(activities.some((event) => event.source === 'provider' && event.activity.type === 'activity.reasoning.delta'));
    assert.ok(activities.some((event) => event.source === 'execution' && event.activity.type === 'activity.tool.opened' && event.activity.tool === 'cuppet_plan'));
    assert.ok(activities.some((event) => event.source === 'execution' && event.activity.type === 'activity.tool.closed' && event.activity.status === 'success'));
    assert.equal(emitted.some((event) => event.type === 'message.reasoning'), false, 'provider reasoning must not be re-materialized as a legacy runtime event');
    assert.ok(emitted.some((event) => event.type === 'tool.started' && event.tool === 'cuppet_plan'), 'execution lifecycle tool.started must remain available');
    assert.ok(emitted.some((event) => event.type === 'tool.finished' && event.tool === 'cuppet_plan'), 'execution lifecycle tool.finished must remain available');
  } finally {
    await runtime.close();
  }
});

test('context usage persists request estimates, updates after tools, and accepts measured usage', async () => {
  const rows = [];
  const requests = [];
  const runtime = new JournaledToolRuntime({
    journal: null,
    db: {
      getSession: () => ({ messages: [{ id: 'assistant-usage', role: 'assistant', status: 'streaming' }] }),
      appendMessageActivity: (row) => {
        const saved = { ...row, sequence: rows.length + 1 };
        rows.push(saved);
        return saved;
      },
      createToolExecution: () => ({}),
      finishToolExecution: () => ({}),
    },
    tst: { configured: false },
    planStore: { toolResult: async () => 'Retained plan. '.repeat(100) },
    permissions: { authorize: async () => ({ source: 'test' }) },
    questions: null,
  });
  try {
    await runtime.run({
      sessionId: 'chat-usage',
      contextWindow: 128000,
      messages: [{ role: 'user', content: 'Inspect the plan.', imageAttachments: [{ dataUrl: 'x'.repeat(400000) }] }],
      onDelta: async () => {},
      adapter: {
        async stream(_messages, options) {
          const usage = hydrateTranscript(rows)['assistant-usage'].contextUsage;
          assert.equal(usage.estimated, true);
          assert.equal(usage.windowTokens, 128000);
          assert.ok(usage.usedTokens > 4, 'request estimate includes policy and tool schemas');
          assert.ok(usage.usedTokens < 10000, 'image bytes are not counted as text tokens');
          requests.push(usage);
          if (requests.length === 1) {
            return { text: '', toolCalls: [{ id: 'plan-call', name: 'cuppet_plan', arguments: '{"action":"overview"}' }] };
          }
          assert.ok(usage.usedTokens > requests[0].usedTokens, 'latest request includes the tool result');
          await options.onActivity(providerActivity('activity.usage', {
            contextUsage: { usedTokens: 6000, windowTokens: 258400 },
          }));
          return { text: 'Done.', toolCalls: [] };
        },
      },
    });
    assert.equal(requests.length, 2);
    const hydrated = hydrateTranscript(rows);
    const lastRow = rows.at(-1);
    assert.deepEqual(hydrated['assistant-usage'].contextUsage, {
      usedTokens: 6000, windowTokens: 258400, sequence: lastRow.sequence,
    });
    const stale = reduceTranscriptEvent(hydrated, { type: 'runtime.activity', ...rows[0] });
    assert.deepEqual(stale, hydrated, 'an older estimate cannot replace the measured request');
  } finally {
    await runtime.close();
  }
});

test('Kiro usage supersedes the local context estimate and its turn limit notice survives transcript hydration', () => {
  const messageId = 'kiro-turn';
  const row = (sequence, activity) => ({ messageId, source: 'provider', sequence, activity });
  const rows = [
    row(1, providerActivity('activity.usage', { contextUsage: { usedTokens: 6000, windowTokens: 128_000, estimated: true } })),
    row(2, providerActivity('activity.usage', { contextUsage: { usedPercent: 2.4 } })),
    row(3, providerActivity('activity.usage', { contextUsage: { usedPercent: 2.4, windowTokens: 1_000_000 } })),
    row(4, providerActivity('activity.warning', { code: 'provider_turn_limit', message: 'Kiro reached its model request limit for this turn.' })),
  ];
  assert.deepEqual(hydrateTranscript(rows.slice(0, 2))[messageId].contextUsage, { usedPercent: 2.4, sequence: 2 });
  const state = hydrateTranscript(rows)[messageId];
  assert.deepEqual(state.contextUsage, { usedPercent: 2.4, windowTokens: 1_000_000, sequence: 3 });
  assert.deepEqual(state.items.map(item => item.code), ['provider_turn_limit']);
});

test('the compact palette shows a token count from recorded Kiro context usage', () => {
  const { useChatPalette } = loadModule(fileURLToPath(new URL('../src/renderer/react/use-chat-palette.tsx', import.meta.url)));
  const messageId = 'kiro-turn';
  const row = (sequence, contextUsage) => ({
    messageId, source: 'provider', sequence, activity: providerActivity('activity.usage', { contextUsage }),
  });
  const renderUsage = (contextUsage) => renderToStaticMarkup(createElement(function CompactPalette() {
    return useChatPalette({
      value: '/compact', setValue: () => {}, commands: [{ id: 'compact', slash: 'compact' }],
      session: { id: 'kiro-chat' }, mode: 'build', composerKey: 'kiro-chat',
      contextUsage, focusComposer: () => {}, onSubmitCommand: async () => {},
    }).paletteView;
  }));
  const render = (...rows) => renderUsage(hydrateTranscript(rows)[messageId]?.contextUsage);
  const count = (used, window) => `${used.toLocaleString()} / ${window.toLocaleString()} tokens`;
  const opusWindow = 1_000_000;
  const initialEstimate = row(1, { usedTokens: 6_000, windowTokens: 128_000, estimated: true });
  const live = row(2, { usedPercent: 2.4 });
  const streaming = render(initialEstimate, live);
  assert.match(streaming, /2\.4% used/);
  assert.ok(!streaming.includes((128_000).toLocaleString()));

  const complete = render(initialEstimate, live, row(3, { usedPercent: 2.4, windowTokens: opusWindow }));
  assert.ok(complete.includes(`≈ ${count(24_000, opusWindow)} · 2.4% estimated`));
  assert.match(complete, /aria-valuemax="1000000" aria-valuenow="24000"/);
  const sizeOnly = row(3, { usedPercent: null, windowTokens: opusWindow });
  const lateUpdate = row(4, { usedPercent: 3 });
  assert.ok(render(initialEstimate, live, sizeOnly).includes(`≈ ${count(24_000, opusWindow)}`));
  assert.ok(render(live, sizeOnly, lateUpdate).includes(`≈ ${count(30_000, opusWindow)}`));
  const merged = mergeTranscriptState(hydrateTranscript([lateUpdate]), hydrateTranscript([sizeOnly]));
  assert.ok(renderUsage(merged[messageId].contextUsage).includes(`≈ ${count(30_000, opusWindow)}`));
  assert.ok(render(sizeOnly).includes(`${opusWindow.toLocaleString()}-token window`));
  assert.ok(render(row(1, { usedPercent: 7, windowTokens: 986_000 })).includes(`≈ ${count(69_020, 986_000)}`));
  const exact = render(row(1, { usedTokens: 6_000, windowTokens: 258_400 }));
  assert.ok(exact.includes(`${count(6_000, 258_400)} · 2.3%`));
  assert.doesNotMatch(exact, /estimated/);
});

test('canonical provider tool telemetry cannot leak as execution lifecycle', async () => {
  const emitted = [];
  const adapter = {
    async stream(_messages, options) {
      await options.onActivity?.(providerActivity('activity.tool.opened', { callId: 'provider-call', tool: 'provider_tool', argumentsJson: '{}' }));
      options.onDelta('Done.');
      return { text: 'Done.', toolCalls: [] };
    },
  };
  const runtime = new JournaledToolRuntime({
    journal: null,
    emit: (event) => emitted.push(event),
    db: {
      getSession: () => ({ messages: [{ id: 'assistant-provider-tool', role: 'assistant', status: 'streaming', content: '' }] }),
      createToolExecution: () => ({}),
      finishToolExecution: () => ({}),
    },
    tst: { configured: false },
    planStore: { toolResult: async () => 'plan' },
    permissions: { authorize: async () => ({ source: 'test' }) },
    questions: null,
  });
  try {
    await runtime.run({
      adapter,
      messages: [{ role: 'user', content: 'work' }],
      sessionId: 'chat-provider-tool',
      projectRoot: null,
      onDelta: async () => {},
    });
    assert.ok(emitted.some((event) => event.type === 'runtime.activity' && event.source === 'provider' && event.activity?.type === 'activity.tool.opened'));
    assert.equal(emitted.some((event) => event.type === 'tool.started' && event.callId === 'provider-call'), false);
  } finally {
    await runtime.close();
  }
});

test('Copilot keeps ambiguous pre-tool text out of the live assistant preview', async () => {
  const emitted = [];
  const finalDeltas = [];
  const descriptor = {
    id: 'github-copilot',
    label: 'GitHub Copilot',
    transport: 'acp',
    command: 'copilot',
    args: [],
    envOverride: '',
    textStream: { framing: 'tokenized-whitespace', preview: 'defer-unclassified' },
  };
  const manager = new ProviderRuntimeManager({
    usageRecorder: async () => {},
    acpRuntimeFactory: () => ({
      async start() {},
      async newSession() {},
      async runTurn(_input, hooks) {
        await hooks.onText('the\n\nrepository\n\nand\n\nreport\n\nits\n\nstatus');
        const toolResult = await hooks.executeTool({ id: 'call-preview', name: 'cuppet_plan', arguments: '{"action":"overview"}' });
        assert.equal(toolResult.success, true);
        await hooks.onText('Final answer.');
        return { text: 'the repository and report its status Final answer.', usage: null, stopReason: 'end_turn' };
      },
      async cancel() {},
      async close() {},
    }),
  });
  const adapter = {
    cuppetManagedRuntime: () => ({
      protocol: 'acp',
      backendId: 'github-copilot',
      descriptor,
      configuration: { providerID: 'github-copilot' },
    }),
  };
  const runtime = new JournaledToolRuntime({
    journal: null,
    emit: (event) => emitted.push(event),
    db: {
      getSession: () => ({ messages: [{ id: 'assistant-preview', role: 'assistant', status: 'streaming', content: '' }] }),
      createToolExecution: () => ({}),
      finishToolExecution: () => ({}),
    },
    providerRuntimeManager: manager,
    tst: { configured: false },
    planStore: { toolResult: async () => 'plan' },
    permissions: { authorize: async () => ({ source: 'test' }) },
    questions: null,
  });
  try {
    await runtime.run({
      adapter,
      messages: [{ role: 'user', content: 'Inspect the repository.' }],
      sessionId: 'chat-copilot-preview',
      projectRoot: null,
      onDelta: async (delta) => finalDeltas.push(delta),
    });
    const previews = emitted.filter((event) => event.type === 'message.preview').map((event) => String(event.content ?? ''));
    assert.ok(!previews.some((content) => content.includes('repository')));
    assert.deepEqual(finalDeltas, ['Final answer.']);
    const reasoning = emitted.filter((event) => event.type === 'runtime.activity' && event.source === 'provider' && event.activity?.type === 'activity.reasoning.delta');
    assert.ok(reasoning.some((event) => String(event.activity.text).includes('repository')));
  } finally {
    await runtime.close();
  }
});

test('aborting deferred provider text does not persist ambiguous pre-tool content', async () => {
  const emitted = [];
  const finalDeltas = [];
  const controller = new AbortController();
  const descriptor = {
    id: 'github-copilot',
    label: 'GitHub Copilot',
    transport: 'acp',
    command: 'copilot',
    args: [],
    envOverride: '',
    textStream: { framing: 'tokenized-whitespace', preview: 'defer-unclassified' },
  };
  const adapter = {
    cuppetManagedRuntime: () => ({
      protocol: 'acp',
      backendId: 'github-copilot',
      descriptor,
      configuration: { providerID: 'github-copilot' },
    }),
    async stream(_messages, { onDelta }) {
      await onDelta('ambiguous pre-tool text');
      controller.abort();
      const error = new Error('stopped');
      error.name = 'AbortError';
      throw error;
    },
  };
  const manager = {
    adapterFor: ({ adapter: selected }) => selected,
    async close() {},
  };
  const runtime = new JournaledToolRuntime({
    journal: null,
    emit: (event) => emitted.push(event),
    db: {
      getSession: () => ({ messages: [{ id: 'assistant-abort', role: 'assistant', status: 'streaming', content: '' }] }),
      createToolExecution: () => ({}),
      finishToolExecution: () => ({}),
    },
    providerRuntimeManager: manager,
    tst: { configured: false },
    planStore: { toolResult: async () => 'plan' },
    permissions: { authorize: async () => ({ source: 'test' }) },
    questions: null,
  });
  try {
    await assert.rejects(
      runtime.run({
        adapter,
        messages: [{ role: 'user', content: 'Inspect the repository.' }],
        sessionId: 'chat-copilot-abort',
        projectRoot: null,
        signal: controller.signal,
        onDelta: async (delta) => finalDeltas.push(delta),
      }),
      (error) => error?.name === 'AbortError',
    );
    assert.deepEqual(finalDeltas, []);
    const previews = emitted.filter((event) => event.type === 'message.preview').map((event) => String(event.content ?? ''));
    assert.ok(!previews.some((content) => content.includes('ambiguous')));
  } finally {
    await runtime.close();
  }
});

test('canonical provider activity and host emit failures cannot fail a successful turn', async () => {
  const adapter = {
    async stream(_messages, options) {
      await options.onActivity?.(providerActivity('activity.status', { message: 'Working.' }));
      options.onDelta('Done.');
      return { text: 'Done.', toolCalls: [] };
    },
  };
  const runtime = new JournaledToolRuntime({
    journal: null,
    emit: () => { throw new Error('renderer event observer failed'); },
    db: {
      getSession: () => ({ messages: [{ id: 'assistant-1', role: 'assistant', status: 'streaming', content: '' }] }),
      createToolExecution: () => ({}),
      finishToolExecution: () => ({}),
    },
    tst: { configured: false },
    planStore: { toolResult: async () => 'plan' },
    permissions: { authorize: async () => ({ source: 'test' }) },
    questions: null,
  });
  try {
    const result = await runtime.run({
      adapter,
      messages: [{ role: 'user', content: 'work' }],
      sessionId: 'chat-observer-failure',
      projectRoot: null,
      onDelta: async () => {},
    });
    assert.equal(result.usage, null);
  } finally {
    await runtime.close();
  }
});

test('renderer consumes one canonical transcript reducer without preload legacy suppression', async () => {
  const [preload, chatPane, chat, clientTranscript, transcript, database, runtime, activity, runtimeContract] = await Promise.all([
    readFile(new URL('../src/preload/preload.cjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/renderer/react/ChatPane.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/renderer/react/ChatTranscript.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/renderer/react/client-transcript.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/renderer/react/chat-transcript.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/runtime/database.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/runtime/journaled-tool-runtime.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/runtime/providers/activity.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/runtime/providers/runtime-contract.mjs', import.meta.url), 'utf8'),
  ]);
  assert.doesNotMatch(preload, /LEGACY_ACTIVITY_EVENTS/);
  assert.match(preload, /const listener = \(_event, payload\) => callback\(payload\)/);
  assert.doesNotMatch(preload, /projectActivityForLegacyUi/);

  assert.match(chatPane, /useClientTranscript\(session\)/);
  assert.doesNotMatch(chat, /hydrateTranscript\(/);
  assert.doesNotMatch(chat, /reduceTranscriptEvent\(/);
  assert.doesNotMatch(chat, /window\.cuppet\.onEvent/);
  assert.match(chat, /items=\{transcript\[message\.id\]\?\.items\}/);
  assert.match(chat, /providedTrace \?\? traceForItems\(items/);
  assert.match(chat, /useState\(\(\) => readTraceOpen\(message.id, live, live \|\| message.status === 'stopped'\)\)/);
  assert.match(chat, /traceOpen && <TraceView trace=\{trace\} messageId=\{message.id\}/);
  assert.doesNotMatch(chat, /TRACE_KEY_PREFIX/);
  assert.doesNotMatch(chat, /LEGACY_REASONING_KEY_PREFIX/);
  assert.doesNotMatch(chat, /event\.type === 'message\.reasoning'/);

  assert.match(clientTranscript, /hydrateTranscript\(activities\)/);
  assert.match(clientTranscript, /reduceTranscriptEvent\(current/);
  assert.match(clientTranscript, /mergeTranscriptState\(current, durable\)/);
  assert.match(clientTranscript, /window\.cuppet\.onEvent/);

  assert.match(transcript, /export function reduceTranscriptEvent/);
  assert.match(transcript, /export function hydrateTranscript/);
  assert.match(transcript, /export function mergeTranscriptState/);
  assert.match(transcript, /activity\.reasoning\.delta/);
  assert.match(transcript, /activity\.tool\./);

  const migrations = await readFile(new URL('../src/runtime/database-migrations.mjs', import.meta.url), 'utf8');
  assert.match(migrations, /CREATE TABLE IF NOT EXISTS message_activities/);
  assert.match(database, /appendMessageActivity/);
  assert.match(database, /activities:this\.listMessageActivities\(id\)/);
  assert.match(runtime, /appendMessageActivity/);
  assert.doesNotMatch(runtime, /type:\s*'message\.reasoning'/);
  assert.doesNotMatch(runtime, /onProviderEvent|activityFromLegacyProviderEvent/);
  assert.doesNotMatch(runtime, /Keep legacy runtime events|Temporary compatibility event/);
  assert.doesNotMatch(activity, /activityFromLegacyProviderEvent/);
  assert.doesNotMatch(runtimeContract, /legacyProviderRuntime|onProviderEvent/);
});
