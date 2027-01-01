import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CodexSessionRuntime, CodexSubscriptionProvider } from '../src/runtime/codex-provider.mjs';
import { JournaledToolRuntime } from '../src/runtime/journaled-tool-runtime.mjs';
import { classifyProviderError } from '../src/runtime/provider-error.mjs';

test('Codex reads its own exhausted windows once for a terminal rate limit', { timeout: 5_000 }, async t => {
  const now = Math.floor(Date.now() / 1000);
  const response = {
    rateLimits: { limitId: 'codex', primary: { usedPercent: 15, resetsAt: now + 5_000 } },
    rateLimitsByLimitId: {
      'selected-model': {
        limitId: 'selected-model',
        primary: { usedPercent: 100, resetsAt: now + 1_000 },
        secondary: { usedPercent: 100, resetsAt: now + 2_000 },
      },
      unrelated: { limitId: 'unrelated', primary: { usedPercent: 100, resetsAt: now + 9_000 } },
    },
  };
  const cases = [
    { name: 'uses the later exhausted window', error: { codexErrorInfo: 'usageLimitExceeded' }, expected: (now + 2_000) * 1000, reads: 1 },
    { name: 'uses explicit reset metadata', error: { codexErrorInfo: 'usageLimitExceeded', resetsAt: now + 3_000 }, expected: (now + 3_000) * 1000, reads: 0 },
    { name: 'falls back to manual continuation if the read fails', error: { codexErrorInfo: 'usageLimitExceeded' }, readFails: true, expected: null, reads: 1 },
    { name: 'ignores a retryable notification on a different failure', error: { codexErrorInfo: 'unauthorized', message: 'Unauthorized' }, reads: 0 },
  ];
  for (const sample of cases) await t.test(sample.name, async () => {
    const client = new FakeCodexClient({ toolCall: false });
    let quotaReads = 0;
    const request = client.request.bind(client);
    client.request = (method, ...args) => {
      if (method !== 'account/rateLimits/read') return request(method, ...args);
      quotaReads += 1;
      assert.ok(args[1] <= 3_000);
      if (sample.readFails) return Promise.reject(new Error('Account read unavailable'));
      return Promise.resolve(response);
    };
    client.finish = () => {
      client.emit('notification', { method: 'error', params: {
        threadId: 'thread-1', turnId: 'turn-1', willRetry: true,
        error: { codexErrorInfo: 'usageLimitExceeded' },
      } });
      client.emit('notification', { method: 'turn/completed', params: {
        threadId: 'thread-1', turn: { id: 'turn-1', status: 'failed', error: sample.error },
      } });
    };
    const runtime = new CodexSessionRuntime({ configuration: {
      providerID: 'codex', model: 'selected-model', codexLaunch: { command: 'fake' }, clientFactory: () => client,
    } });
    try {
      await assert.rejects(runtime.runTurn({ messages: [{ role: 'user', content: 'hello' }] }), error => {
        const failure = classifyProviderError(error, { providerID: 'codex' });
        assert.equal(failure.category, sample.error.codexErrorInfo === 'unauthorized' ? 'authentication' : 'rate_limit');
        assert.equal(failure.retryAt, sample.expected);
        return true;
      });
      assert.equal(quotaReads, sample.reads);
    } finally {
      await runtime.close();
    }
  });
});

class FakeCodexClient extends EventEmitter {
  constructor({ account = { type: 'chatgpt', planType: 'plus' }, toolCall = true } = {}) {
    super();
    this.account = account;
    this.toolCall = toolCall;
    this.requests = [];
    this.responses = [];
    this.startedTurn = deferred();
    this.startCount = 0;
    this.closeCount = 0;
    this.closed = false;
  }
  async start() { this.startCount += 1; return this; }
  async close() { this.closeCount += 1; this.closed = true; }
  async request(method, params = {}) {
    this.requests.push({ method, params });
    if (method === 'account/read') return { account: this.account, requiresOpenaiAuth: true };
    if (method === 'thread/start') { this.threadParams = params; return { thread: { id: 'thread-1' } }; }
    if (method === 'turn/start') {
      this.startedTurn.resolve(params);
      queueMicrotask(() => {
        if (this.toolCall) this.emit('request', { id: 500, method: 'item/tool/call', params: { callId: 'call-1', turnId: 'turn-1', tool: 'echo_tool', arguments: { value: 'hello' } } });
        else this.finish();
      });
      return { turn: { id: 'turn-1' } };
    }
    if (method === 'turn/interrupt') {
      queueMicrotask(() => this.emit('notification', { method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted' } } }));
      return {};
    }
    return {};
  }
  respond(id, result) {
    this.responses.push({ id, result });
    if (id === 500) queueMicrotask(() => this.finish());
  }
  respondError(id, message, code) { this.responses.push({ id, error: { message, code } }); }
  finish() {
    this.emit('notification', { method: 'item/agentMessage/delta', params: { delta: 'done' } });
    this.emit('notification', {
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        tokenUsage: {
          total: {
            inputTokens: 24,
            cachedInputTokens: 10,
            outputTokens: 7,
            reasoningOutputTokens: 2,
            totalTokens: 31,
          },
          last: {
            inputTokens: 5,
            cachedInputTokens: 3,
            outputTokens: 2,
            reasoningOutputTokens: 1,
            totalTokens: 7,
          },
          modelContextWindow: 258400,
        },
      },
    });
    this.emit('notification', { method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
  }
}

test('subscription provider streams through Codex while Cuppet executes dynamic tools', async () => {
  const client = new FakeCodexClient();
  const provider = new CodexSubscriptionProvider({
    providerID: 'codex',
    model: 'codex-default',
    primaryEffort: 'high',
    codexLaunch: { command: 'fake', args: [], source: 'test' },
    clientFactory: () => client,
  });
  const deltas = [];
  const activities = [];
  const toolCalls = [];
  const result = await provider.stream([{ role: 'user', content: 'Use the tool.' }], {
    onDelta: (delta) => deltas.push(delta),
    onActivity: (activity) => activities.push(activity),
    tools: [{ type: 'function', function: { name: 'echo_tool', description: 'Echo', parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false } } }],
    executeTool: async (call) => { toolCalls.push(call); return { output: 'tool-ok', success: true, paths: [], mutation: false }; },
  });

  assert.equal(result.text, 'done');
  assert.deepEqual(deltas, ['done']);
  assert.equal(result.usage.totalTokens, 31);
  assert.equal(result.usage.inputTokens, 24);
  assert.equal(result.usage.outputTokens, 7);
  assert.equal(result.usage.cachedInputTokens, 10);
  assert.equal(result.usage.reasoningTokens, 2);
  assert.deepEqual(activities.map((activity) => activity.type), [
    'activity.status',
    'activity.text.delta',
    'activity.usage',
    'activity.status',
  ]);
  assert.equal(activities[0].status, 'running');
  assert.equal(activities[1].text, 'done');
  assert.equal(activities[2].usage.totalTokens, 31);
  assert.deepEqual(activities[2].contextUsage, { usedTokens: 7, windowTokens: 258400 });
  assert.equal(activities[3].status, 'completed');
  assert.ok(!activities.some((activity) => activity.type.startsWith('activity.tool.')), 'provider transport must not duplicate ToolRuntime execution cards');
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].name, 'echo_tool');
  assert.deepEqual(JSON.parse(toolCalls[0].arguments), { value: 'hello' });
  assert.equal(client.responses[0].result.success, true);
  assert.equal(client.responses[0].result.contentItems[0].text, 'tool-ok');
  assert.equal(client.threadParams.ephemeral, true);
  assert.equal(client.threadParams.sandbox, 'read-only');
  assert.equal(client.threadParams.approvalPolicy, 'never');
  assert.deepEqual(client.threadParams.config, { model_reasoning_effort: 'high' });
  assert.equal(client.threadParams.dynamicTools[0].type, 'function');
  assert.equal(client.threadParams.dynamicTools[0].inputSchema.type, 'object');
  assert.match(client.threadParams.cwd, /cuppet-codex-runtime/);
  assert.equal(client.closed, true);
});

test('parallel Codex tools consume streamed commentary once and preserve subsequent text', { timeout: 5000 }, async () => {
  const client = new FakeCodexClient({ toolCall: false });
  const finish = client.finish.bind(client);
  const respond = client.respond.bind(client);
  const commentary = 'I found a gap in the handoff. The location field is classified as ordinary search.';
  const emitDelta = (delta, itemId) => client.emit('notification', {
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId, delta },
  });
  client.finish = () => {
    emitDelta(commentary.slice(0, 28), 'progress');
    emitDelta(commentary.slice(28), 'progress');
    for (let id = 501; id <= 504; id++) {
      client.emit('request', {
        id,
        method: 'item/tool/call',
        params: { callId: `call-${id}`, turnId: 'turn-1', tool: 'cuppet_plan', arguments: { action: 'overview' } },
      });
    }
    emitDelta('Check. ', 'answer');
    emitDelta('Check. ', 'answer');
  };
  client.respond = (id, result) => {
    respond(id, result);
    if (client.responses.length === 4) finish();
  };

  const events = [];
  const deltas = [];
  const runtime = new JournaledToolRuntime({
    journal: null,
    emit: (event) => events.push(event),
    db: { createToolExecution: () => ({}), finishToolExecution: () => ({}) },
    planStore: { toolResult: async () => 'plan' },
  });
  try {
    await runtime.run({
      adapter: new CodexSubscriptionProvider({ providerID: 'codex', codexLaunch: { command: 'fake' }, clientFactory: () => client }),
      messages: [{ role: 'user', content: 'Check the handoff.' }],
      sessionId: 'parallel-codex-tools',
      getAssistantMessageId: () => 'assistant-1',
      onDelta: async (delta) => deltas.push(delta),
    });

    const progress = events.filter((event) => event.type === 'runtime.activity' && event.activity.kind === 'commentary');
    assert.deepEqual(progress.map((event) => event.activity.text), [commentary]);
    assert.ok(events.indexOf(progress[0]) < events.findIndex((event) => event.type === 'tool.started'));
    assert.deepEqual(deltas, ['Check. Check. done']);
    assert.equal(events.filter((event) => event.type === 'tool.finished' && event.success).length, 4);
    assert.equal(client.responses.length, 4);
  } finally {
    await runtime.close();
  }
});

test('managed Codex runtime reuses one app-server while model and effort change per ephemeral thread', async () => {
  const client = new FakeCodexClient({ toolCall: false });
  const runtime = new CodexSessionRuntime({
    configuration: {
      codexLaunch: { command: 'fake', args: [], source: 'test' },
      clientFactory: () => client,
    },
  });
  try {
    await runtime.start();
    const first = await runtime.runTurn({
      messages: [{ role: 'user', content: 'first' }],
      selection: { model: 'gpt-first', effort: 'high' },
    });
    const second = await runtime.runTurn({
      messages: [{ role: 'user', content: 'second' }],
      selection: { model: 'gpt-second', effort: 'low' },
    });
    assert.equal(first.text, 'done');
    assert.equal(second.text, 'done');
    assert.equal(client.startCount, 1);
    assert.equal(client.closeCount, 0);
    const threadStarts = client.requests.filter((request) => request.method === 'thread/start');
    assert.equal(threadStarts.length, 2);
    assert.equal(threadStarts[0].params.model, 'gpt-first');
    assert.deepEqual(threadStarts[0].params.config, { model_reasoning_effort: 'high' });
    assert.equal(threadStarts[1].params.model, 'gpt-second');
    assert.deepEqual(threadStarts[1].params.config, { model_reasoning_effort: 'low' });
    assert.equal(threadStarts[0].params.ephemeral, true);
    assert.equal(threadStarts[1].params.ephemeral, true);
  } finally {
    await runtime.close();
  }
  assert.equal(client.closeCount, 1);
});

test('Codex provider exposes managed app-server runtime metadata without changing stateless fallback', () => {
  const provider = new CodexSubscriptionProvider({ providerID: 'codex', model: 'gpt-test' });
  const managed = provider.cuppetManagedRuntime();
  assert.equal(managed.protocol, 'codex-app-server');
  assert.equal(managed.backendId, 'codex');
  assert.equal(managed.configuration.model, 'gpt-test');
});

test('Codex Activity and text observers cannot fail a successful turn', async () => {
  const client = new FakeCodexClient({ toolCall: false });
  const provider = new CodexSubscriptionProvider({ codexLaunch: { command: 'fake', args: [], source: 'test' }, clientFactory: () => client });
  const result = await provider.stream([{ role: 'user', content: 'hello' }], {
    onDelta: async () => { throw new Error('renderer text observer failed'); },
    onActivity: async () => { throw new Error('renderer activity observer failed'); },
  });
  assert.equal(result.text, 'done');
  assert.equal(result.usage.totalTokens, 31);
  assert.equal(client.closed, true);
});

test('subscription provider interrupts the Codex turn on abort', async () => {
  const client = new FakeCodexClient({ toolCall: false });
  client.finish = () => {};
  const provider = new CodexSubscriptionProvider({ codexLaunch: { command: 'fake', args: [], source: 'test' }, clientFactory: () => client });
  const controller = new AbortController();
  const running = provider.stream([{ role: 'user', content: 'Keep working.' }], { signal: controller.signal });
  await client.startedTurn.promise;
  await new Promise(setImmediate);
  controller.abort();
  await assert.rejects(running, (error) => error?.name === 'AbortError');
  assert.ok(client.requests.some((request) => request.method === 'turn/interrupt'));
  assert.equal(client.closed, true);
});

test('Codex abort completes and retires the process when interrupt fails or never completes', async () => {
  for (const mode of ['failure', 'acknowledged', 'unresponsive']) {
    const client = new FakeCodexClient({ toolCall: false });
    client.finish = () => {};
    const request = client.request.bind(client);
    client.request = (method, params) => {
      if (method !== 'turn/interrupt') return request(method, params);
      if (mode === 'failure') return Promise.reject(new Error('interrupt failed'));
      if (mode === 'unresponsive') return new Promise(() => {});
      return Promise.resolve({});
    };
    const runtime = new CodexSessionRuntime({ configuration: { codexLaunch: { command: 'fake' }, clientFactory: () => client } });
    const controller = new AbortController();
    try {
      const running = runtime.runTurn({ messages: [] }, { signal: controller.signal });
      await client.startedTurn.promise;
      await new Promise(setImmediate);
      const rejected = assert.rejects(running, (error) => error.name === 'AbortError');
      controller.abort();
      await rejected;
      assert.deepEqual(runtime.snapshot(), { state: 'idle', active: false }, mode);
      assert.equal(client.closeCount, 1, mode);
    } finally { await runtime.close(); }
  }
});

test('Codex can abort while thread/start or turn/start is still waiting', async () => {
  for (const pendingMethod of ['thread/start', 'turn/start']) {
    const client = new FakeCodexClient({ toolCall: false });
    const waiting = deferred();
    const response = deferred();
    const request = client.request.bind(client);
    client.request = (method, params) => {
      if (method !== pendingMethod) return request(method, params);
      waiting.resolve();
      return response.promise;
    };
    const runtime = new CodexSessionRuntime({ configuration: { codexLaunch: { command: 'fake' }, clientFactory: () => client } });
    const controller = new AbortController();
    try {
      const running = runtime.runTurn({ messages: [] }, { signal: controller.signal });
      await waiting.promise;
      const rejected = assert.rejects(running, (error) => error.name === 'AbortError');
      controller.abort();
      await rejected;
      assert.equal(client.closed, true);
      response.resolve(pendingMethod === 'thread/start' ? { thread: { id: 'late-thread' } } : { turn: { id: 'late-turn' } });
      await new Promise(setImmediate);
      assert.equal(runtime.snapshot().active, false);
      if (pendingMethod === 'thread/start') assert.equal(client.requests.some(({ method }) => method === 'turn/start'), false);
    } finally { await runtime.close(); }
  }
});

test('Codex rejects a pre-aborted turn without starting a process', async () => {
  const client = new FakeCodexClient();
  const runtime = new CodexSessionRuntime({ configuration: { codexLaunch: { command: 'fake' }, clientFactory: () => client } });
  await assert.rejects(runtime.runTurn({}, { signal: AbortSignal.abort() }), (error) => error.name === 'AbortError');
  assert.equal(client.startCount, 0);
  await runtime.close();
});

test('Codex discards text from another thread or turn', async () => {
  const client = new FakeCodexClient({ toolCall: false });
  client.finish = () => {};
  const runtime = new CodexSessionRuntime({ configuration: { codexLaunch: { command: 'fake' }, clientFactory: () => client } });
  const deltas = [];
  try {
    const running = runtime.runTurn({}, { onDelta: (delta) => deltas.push(delta) });
    await client.startedTurn.promise;
    await new Promise(setImmediate);
    for (const [threadId, turnId] of [['old-thread', 'turn-1'], ['thread-1', 'old-turn'], ['thread-1', 'turn-1']]) {
      client.emit('notification', { method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'valid' } });
    }
    client.emit('notification', { method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
    assert.equal((await running).text, 'valid');
    assert.deepEqual(deltas, ['valid']);
  } finally { await runtime.close(); }
});

test('Codex ignores old notifications during thread creation and preserves early turn/start deltas', async () => {
  const client = new FakeCodexClient({ toolCall: false });
  const request = client.request.bind(client);
  client.request = (method, params) => {
    if (method === 'thread/start') {
      client.emit('notification', { method: 'item/agentMessage/delta', params: { threadId: 'old-thread', turnId: 'old-turn', delta: 'stale' } });
      client.emit('notification', { method: 'turn/completed', params: { threadId: 'old-thread', turn: { id: 'old-turn', status: 'failed' } } });
    }
    if (method === 'turn/start') {
      client.emit('notification', { method: 'item/agentMessage/delta', params: { threadId: 'thread-1', turnId: 'turn-1', delta: 'early ' } });
    }
    return request(method, params);
  };
  const runtime = new CodexSessionRuntime({ configuration: { codexLaunch: { command: 'fake' }, clientFactory: () => client } });
  try {
    assert.equal((await runtime.runTurn({})).text, 'early done');
  } finally { await runtime.close(); }
});

test('a cancelled Codex client cannot emit into the next turn or reset its runtime', async () => {
  const clients = [new FakeCodexClient({ toolCall: false }), new FakeCodexClient({ toolCall: false })];
  for (const client of clients) client.finish = () => {};
  let next = 0;
  const runtime = new CodexSessionRuntime({ configuration: { codexLaunch: { command: 'fake' }, clientFactory: () => clients[next++] } });
  const controller = new AbortController();
  try {
    const first = runtime.runTurn({}, { signal: controller.signal });
    await clients[0].startedTurn.promise;
    const rejected = assert.rejects(first, (error) => error.name === 'AbortError');
    controller.abort();
    await rejected;
    const second = runtime.runTurn({});
    await clients[1].startedTurn.promise;
    await new Promise(setImmediate);
    clients[0].emit('notification', { method: 'item/agentMessage/delta', params: { delta: 'stale' } });
    clients[0].emit('exit', { code: 0 });
    assert.equal(runtime.snapshot().state, 'running');
    FakeCodexClient.prototype.finish.call(clients[1]);
    assert.equal((await second).text, 'done');
    assert.equal(next, 2);
  } finally { await runtime.close(); }
});

test('subscription provider refuses API-key Codex auth', async () => {
  const client = new FakeCodexClient({ account: { type: 'apiKey' }, toolCall: false });
  const provider = new CodexSubscriptionProvider({ codexLaunch: { command: 'fake', args: [], source: 'test' }, clientFactory: () => client });
  await assert.rejects(provider.stream([{ role: 'user', content: 'hello' }]), /Connect your ChatGPT account/);
});

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

test('desktop dynamic tools only execute on the approved Codex thread and turn', { timeout: 5000 }, async () => {
  const client = new FakeCodexClient({ toolCall: false });
  const provider = new CodexSubscriptionProvider({
    providerID: 'codex', codexLaunch: { command: 'fake' }, clientFactory: () => client,
  });
  const calls = [];
  const name = 'cuppet_desktop_observe';
  const finish = client.finish.bind(client);
  client.finish = () => setImmediate(() => {
    for (const [id, threadId, turnId] of [
      [601, 'child-thread', 'turn-1'], [602, 'thread-1', 'previous-turn'],
      [603, undefined, undefined], [604, 'thread-1', 'turn-1'],
    ]) {
      client.emit('request', {
        method: 'item/tool/call', id, params: { callId: 'test-' + id, threadId, turnId, tool: name, arguments: {} },
      });
    }
    setImmediate(finish);
  });
  await provider.stream([{ role: 'user', content: 'Observe the window.' }], {
    onDelta: () => {},
    tools: [{ type: 'function', function: { name, description: 'Observe', parameters: { type: 'object', properties: {} } } }],
    executeTool: async call => {
      calls.push(call.id);
      return { success: true, contentItems: [{ type: 'inputImage', imageUrl: 'data:image/png;base64,QUJD' }] };
    },
  });
  assert.deepEqual(calls, ['test-604']);
  assert.deepEqual(client.responses.filter(r => r.error).map(r => r.id), [601,602,603]);
  assert.equal(client.responses.find(r => r.id === 604).result.contentItems[0].type, 'inputImage');
});

test('Codex receives a complete desktop observation with focus, handback and image on oversized emoji trees', { timeout: 5000 }, async t => {
  const { DesktopHost } = await import('../src/runtime/desktop-use.mjs');
  const client = new FakeCodexClient({ toolCall: false });
  const provider = new CodexSubscriptionProvider({
    providerID: 'codex', codexLaunch: { command: 'fake' }, clientFactory: () => client,
  });
  const nodes = Array.from({ length: 256 }, (_, index) => ({
    ref: index + 1, label: '📬'.repeat(160), value: '🌳'.repeat(160), role: 'AXTextField',
  }));
  assert.ok(JSON.stringify(nodes).length > 128 * 1024);
  const host = new DesktopHost(event => {
    if (event.type === 'desktop.request') host.respond({ ...event, reply: { ok: true, result: {
      nodes, snapshotId: 43, truncated: false, focused: true, focusedRef: 256,
      status: 'unconfirmed', width: 10, height: 20, image: 'QUJD',
    } } });
  });
  const desktop = host.begin({
    sessionId: 'chat', providerID: 'codex', token: 'fixture', mode: 'foreground',
    screenshots: true, signal: new AbortController().signal, allowed: () => true,
  });
  t.after(() => desktop.close());
  const finish = client.finish.bind(client);
  client.finish = () => setImmediate(() => client.emit('request', {
    id: 100, method: 'item/tool/call',
    params: { threadId: 'thread-1', turnId: 'turn-1', tool: 'cuppet_desktop_observe', arguments: { screenshot: true } },
  }));
  client.respond = (id, result) => {
    client.responses.push({ id, result });
    finish();
  };
  await provider.stream([{ role: 'user', content: 'Observe.' }], {
    tools: desktop.definitions(), executeTool: call => desktop.execute(call),
  });
  const { success, contentItems } = client.responses[0].result;
  assert.equal(success, true);
  const view = JSON.parse(contentItems[0].text);
  assert.ok(Buffer.byteLength(contentItems[0].text) <= 128 * 1024);
  assert.equal(view.truncated, true);
  assert.equal(view.snapshotId, 43);
  assert.equal(view.focusedRef, 256);
  assert.deepEqual(view.nodes.at(-1), nodes.at(-1));
  assert.ok(view.nodes.length < nodes.length);
  assert.equal(view.status, 'unconfirmed');
  assert.equal(view.actionSent, true);
  assert.match(view.nextStep, /Hand back/);
  assert.deepEqual([view.width, view.height], [10, 20]);
  assert.equal(contentItems[1].imageUrl, 'data:image/png;base64,QUJD');
});

function safariRequest(id, changes = {}) {
  return { method: 'mcpServer/elicitation/request', id, params: {
    threadId: 'thread-1', turnId: 'turn-1', serverName: 'cua_repl', environmentId: 'local',
    mode: 'form', message: 'Allow Computer Use to use "Safari"?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: {
      codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use', connector_name: 'Computer Use',
      tool_name: 'get_app_state', tool_params: { app: 'com.apple.Safari' }, tool_params_display: [{ name: 'app', display_name: 'App', value: 'Safari' }],
      persist: ['session', 'always'],
    },
    ...changes,
  } };
}

test('Codex cannot authorize Safari, including a cached or unsolicited Computer Use request', async () => {
  const client = new FakeCodexClient({ toolCall: false });
  const runtime = new CodexSessionRuntime({ configuration: {
    codexLaunch: { command: 'fake' }, clientFactory: () => client,
  } });
  let prompts = 0;
  const finish = client.finish.bind(client);
  client.finish = () => setImmediate(() => {
    client.emit('request', safariRequest(1));
    client.emit('request', safariRequest(2, { environmentId: null }));
    client.emit('request', safariRequest(3, { serverName: 'computer-use' }));
    client.emit('notification', { method: 'item/started', params: {
      threadId: 'thread-1', turnId: 'turn-1', item: { type: 'mcpToolCall', server: 'cua_repl', tool: 'js' },
    } });
    setImmediate(finish);
  });
  try {
    for (let i = 0; i < 2; i++) await runtime.runTurn({}, {
      requestSafariAccess: () => { prompts++; return true; },
    });
    assert.equal(client.threadParams.approvalPolicy, 'never');
    assert.equal(prompts, 0);
    assert.deepEqual(client.responses.map(r => r.result.action), Array(6).fill('cancel'));
    assert.equal(client.startCount, 1);
    assert.equal(client.closeCount, 0);
  } finally { await runtime.close(); }
});

test('managed Codex keeps desktop recovery and continued control inside the approved parent turn', { timeout: 5000 }, async t => {
  const { DesktopHost } = await import('../src/runtime/desktop-use.mjs');
  const client = new FakeCodexClient({ toolCall: false });
  const runtime = new JournaledToolRuntime({ db: {}, emit: () => {} });
  const signal = new AbortController().signal;
  const requests = [];
  const host = new DesktopHost(event => {
    if (event.type !== 'desktop.request') return;
    requests.push(event.request.op);
    const reply = requests.length === 2
      ? { ok: false, fatal: false, pause: 'window', error: 'Window still shared.' }
      : { ok: true, result: { snapshotId: requests.length, nodes: [{ label: 'Releases', value: '', ref: 1, actions: ['press'] }] } };
    host.respond({ ...event, reply });
  });
  const sessionId = 'codex-desktop';
  const desktop = host.offer({ sessionId, providerID: 'codex', signal, allowed: () => true });
  t.after(async () => { desktop.close(); await runtime.close(); });
  const finish = client.finish.bind(client);
  const invoke = (id, threadId, tool, args) => client.emit('request', {
    id, method: 'item/tool/call', params: { threadId, turnId: 'turn-1', callId: 'call-' + id, tool, arguments: args },
  });
  client.finish = () => setImmediate(() => {
    invoke(501, 'child', 'cuppet_desktop_request_access', { app: 'Safari' });
    invoke(502, 'thread-1', 'cuppet_desktop_request_access', { app: 'Safari', mode: 'background' });
  });
  client.respond = (id, result) => {
    client.responses.push({ id, result });
    if (id === 502) invoke(503, 'thread-1', 'cuppet_desktop_observe', {});
    else if (id === 503) invoke(504, 'thread-1', 'cuppet_desktop_wait', { contains: 'No match', timeoutMs: 100 });
    else if (id === 504 && result.success) {
      const { snapshotId, nodes } = JSON.parse(result.contentItems[0].text);
      invoke(505, 'thread-1', 'cuppet_desktop_act', { action: 'press', snapshotId, ref: nodes[0].ref });
    }
    else finish();
  };
  await runtime.run({
    adapter: new CodexSubscriptionProvider({ providerID: 'codex', codexLaunch: { command: 'fake' }, clientFactory: () => client }),
    messages: [{ role: 'user', content: 'Use Safari' }], sessionId, projectRoot: process.cwd(), desktop, signal,
    onDelta: async () => {},
  });
  assert.match((await client.startedTurn.promise).input[0].text, /cuppet_desktop_request_access/);
  const names = client.threadParams.dynamicTools.map(tool => tool.name).filter(name => name.startsWith('cuppet_desktop_'));
  assert.deepEqual(names, ['cuppet_desktop_request_access', 'cuppet_desktop_observe', 'cuppet_desktop_wait', 'cuppet_desktop_act']);
  assert.match(client.responses[0].error.message, /parent turn/);
  assert.deepEqual(client.responses.slice(1).map(r => r.result.success), [true, true, true, true]);
  const timeout = JSON.parse(client.responses.find(r => r.id === 504).result.contentItems[0].text);
  assert.equal(timeout.status, 'timed_out');
  assert.equal(timeout.matched, false);
  assert.equal(timeout.snapshotId, requests.length - 1);
  assert.equal(requests[0], 'access');
  assert.ok(requests.length >= 5);
  assert.ok(requests.slice(1, -1).every(op => op === 'observe'));
  assert.equal(requests.at(-1), 'act');
});
