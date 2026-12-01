import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RuntimeClient } from '../src/main/runtime-client.mjs';
import { ConversationDatabase } from '../src/runtime/database.mjs';
import { createUntrackedChatProvider } from '../src/runtime/provider-factory.mjs';
import { classifyProviderError } from '../src/runtime/provider-error.mjs';
import { inspectProviderRateLimit, providerRetryAfter } from '../src/runtime/provider-rate-limit.mjs';
import { RuntimeService } from '../src/runtime/service.mjs';
import { normalizeProviderConfiguration } from '../src/runtime/provider-policy.mjs';

const resetAt = 2_000_000_000_000;
const originalPrompt = 'Implement the requested change.';
const picture = { name: 'reference.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AAAA' };

test('structured failures preserve rate signals and reject billing, auth, and speculative errors', () => {
  assert.equal(classifyProviderError(new Error('Wrapped', { cause: new Error('HTTP 429 Too Many Requests') })).category, 'rate_limit');
  assert.equal(classifyProviderError({ data: { codexErrorInfo: 'usageLimitExceeded' } }).category, 'rate_limit');
  assert.equal(classifyProviderError({ data: { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } } }).category, 'rate_limit');
  assert.equal(classifyProviderError({ rpcData: { errorKind: 'rate_limit', rateLimit: { status: 'rejected', resetsAt: resetAt / 1000 } } }).retryAt, resetAt);
  assert.equal(classifyProviderError(new Error('RESOURCE_EXHAUSTED (code 429)')).category, 'rate_limit');
  assert.equal(classifyProviderError({ data: { reason: 'USER_REQUEST_RATE_EXCEEDED' } }).category, 'rate_limit');
  assert.equal(classifyProviderError(Object.assign(new Error('Check billing.'), { status: 429, code: 'insufficient_quota' })).category, 'quota_exhausted');
  assert.equal(classifyProviderError(Object.assign(new Error('401 Unauthorized'), { status: 401 })).category, 'authentication');
  assert.equal(classifyProviderError({ status: 503, headers: new Headers({ 'Retry-After': '60' }) }).category, 'provider_unavailable');
  assert.equal(classifyProviderError(Object.assign(new Error('Provider may be rate-limited or stalled'), { code: 'ACP_STALLED' })).category, 'timeout');
  assert.equal(inspectProviderRateLimit({ rate_limit_info: { status: 'allowed_warning', resetsAt: resetAt / 1000 } }), null);
  const cycle = new Error('Unrelated cyclic error');
  cycle.cause = cycle;
  assert.equal(inspectProviderRateLimit(cycle), null);
  assert.equal(providerRetryAfter('20', resetAt), resetAt + 20_000);
  for (const invalid of ['-1', '20.5', 'tomorrow', '99999999999999999']) assert.equal(providerRetryAfter(invalid, resetAt), null);
  assert.equal(inspectProviderRateLimit({
    data: { status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1.250s' }] },
  }, resetAt).retryAt, resetAt + 1_250);
});

test('API transports keep Retry-After and distinguish a 429 caused by billing', async () => {
  const apiKey = 'test-opaque-provider-credential';
  for (const [providerID, model] of [
    ['openai', 'gpt-5'], ['anthropic', 'claude-sonnet-4'], ['google', 'gemini-3-pro-preview'],
    ['google-vertex', 'gemini-2.5-pro'], ['deepseek', 'deepseek-chat'],
  ]) {
    const provider = createUntrackedChatProvider({
      providerID, model, apiKey,
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: `provider echoed ${apiKey}` } }), {
        status: 429, headers: { 'Retry-After': new Date(resetAt).toUTCString() },
      }),
    });
    await assert.rejects(provider.stream([{ role: 'user', content: 'hello' }], {}), error => {
      const failure = classifyProviderError(error, { providerID });
      assert.equal(failure.category, 'rate_limit', providerID);
      assert.equal(failure.retryAt, resetAt, providerID);
      assert.ok(!JSON.stringify(failure).includes(apiKey));
      return true;
    });
  }

  const provider = createUntrackedChatProvider({
    providerID: 'openai', model: 'gpt-5', apiKey,
    fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'insufficient_quota', message: 'Add funds.' } }), {
      status: 429, headers: { 'Retry-After': '60' },
    }),
  });
  await assert.rejects(provider.stream([{ role: 'user', content: 'hello' }], {}), error =>
    classifyProviderError(error, { providerID: 'openai' }).category === 'quota_exhausted');
});

test('continuation survives a restart, honors the exact deadline, and reuses partial work', { timeout: 10_000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cuppet-rate-limit-'));
  const databasePath = join(dataDir, 'conversations.sqlite3');
  const sessionId = 'session_rate_limit';
  const database = new ConversationDatabase(databasePath);
  database.createSession({ id: sessionId, title: 'Rate-limited change' });
  database.close();
  let clock = resetAt - 60_000;
  t.mock.method(Date, 'now', () => clock);
  const requests = [];
  const turns = new EventEmitter();
  const makeService = () => new RuntimeService({
    databasePath, dataDir,
    emit(event) { if (event.type === 'run.finished') turns.emit('finished', event); },
    providerFactory: () => ({
      async stream(messages, { onDelta, executeTool }) {
        requests.push(messages);
        if (requests.length === 1) {
          await executeTool({ id: 'plan-read', name: 'cuppet_plan', arguments: '{"action":"overview"}' });
          await onDelta('Partial reply.');
          throw Object.assign(new Error('Provider declined this turn.'), {
            rpcData: { errorKind: 'rate_limit', rateLimit: { status: 'rejected', resetsAt: resetAt / 1000 } },
          });
        }
        if (requests.length === 2) {
          await onDelta('More work.');
          throw new Error('HTTP 429 Too Many Requests');
        }
        await onDelta('Work finished.');
        return { text: 'Work finished.', toolCalls: [] };
      },
    }),
  });
  let service = makeService();
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const provider = { providerID: 'claude-code' };
  let finished = once(turns, 'finished');
  const first = await service.handle('session.send', { sessionId, text: originalPrompt, provider, attachments: [picture] });
  assert.equal((await finished)[0].status, 'error');

  await service.close();
  service = makeService();
  const saved = await service.handle('session.get', { sessionId });
  assert.equal(saved.messages[1].content, 'Partial reply.');
  assert.equal(saved.messages[1].rateLimit?.retryAt, resetAt);
  assert.equal(saved.toolExecutions.some(tool => tool.toolName === 'cuppet_plan'), true);
  const resume = (messageId) => service.handle('session.send', { sessionId, continueMessageId: messageId, provider });
  clock = resetAt - 1;
  await assert.rejects(resume(first.messageId), /rate limit is still active/);
  assert.equal(requests.length, 1);
  clock = resetAt;
  finished = once(turns, 'finished');
  const second = await resume(first.messageId);
  assert.equal((await finished)[0].status, 'error');
  const repeated = await service.handle('session.get', { sessionId });
  assert.equal(repeated.messages.at(-1).content, 'More work.');
  assert.equal(repeated.messages.at(-1).rateLimit?.retryAt, null);
  await assert.rejects(resume(first.messageId), /no longer waiting/);
  finished = once(turns, 'finished');
  await resume(second.messageId);
  assert.equal((await finished)[0].status, 'complete');

  assert.equal(requests.length, 3);
  for (const request of requests.slice(1)) {
    const original = request.filter(message => message.content === originalPrompt);
    assert.equal(original.length, 1);
    assert.deepEqual(original[0].imageAttachments, [picture]);
    assert.ok(request.some(message => message.content === 'Partial reply.'));
    assert.match(request.at(-1).content, /^Continue my previous request/);
    assert.match(request.at(-1).content, /Recorded tool results[\s\S]*cuppet_plan/);
    assert.ok(!request.some(message => /Rate limit reached|paused this turn/.test(message.content)));
  }
  assert.ok(requests[2].some(message => message.content === 'More work.'));
  const final = await service.handle('session.get', { sessionId });
  assert.deepEqual(final.messages.map(message => message.content), [originalPrompt, 'Partial reply.', 'More work.', 'Work finished.']);
  await assert.rejects(resume(second.messageId), /no longer waiting/);
});

test('the runtime holds queued prompts across restart until a user continues', { timeout: 20_000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cuppet-rate-limit-queue-'));
  const database = new ConversationDatabase(join(dataDir, 'conversations.sqlite3'));
  const sessionId = 'session_queued_limit';
  database.createSession({ id: sessionId, title: 'Queued work' });
  database.close();

  const requests = [];
  const firstRequest = Promise.withResolvers();
  const fail = Promise.withResolvers();
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    if (requests.length === 1) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(asSse({ type: 'response.output_text.delta', delta: 'Work so far.' }));
      firstRequest.resolve();
      await fail.promise;
      response.end(asSse({ type: 'response.failed', response: { error: { code: 'rate_limit_exceeded', message: 'Try again later.' } } }));
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(asSse({ type: 'response.output_text.delta', delta: requests.length === 2 ? 'Resumed.' : 'Queued prompt finished.' })
      + asSse({ type: 'response.completed', response: {} }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const provider = normalizeProviderConfiguration({
    providerID: 'openai', model: 'gpt-5', apiKey: 'test-provider-key', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
  });
  const newClient = () => new RuntimeClient({
    entry: fileURLToPath(new URL('../src/runtime/main.mjs', import.meta.url)),
    dataDir, environment: { CUPPET_PE3: '0' },
  });
  let client = newClient();
  t.after(async () => {
    fail.resolve();
    await client.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  await client.start();
  await client.request('provider.config.sync', { provider });
  const firstFinished = nextRunFinished(client, sessionId);
  const first = await client.request('session.send', { sessionId, text: originalPrompt, provider });
  await firstRequest.promise;
  assert.equal((await client.request('session.send', { sessionId, text: 'A queued follow-up.', provider })).queued, true);
  fail.resolve();
  assert.equal((await firstFinished).status, 'error');
  assert.equal((await client.request('session.queue.list', { sessionId })).length, 1);
  assert.equal(requests.length, 1);

  await client.stop();
  client = newClient();
  await client.start();
  await client.request('provider.config.sync', { provider });
  assert.equal((await client.request('session.queue.list', { sessionId })).length, 1);
  const saved = await client.request('session.get', { sessionId });
  assert.equal(saved.messages.at(-1).rateLimit?.retryAt, null);
  assert.equal(requests.length, 1);
  const allFinished = nextRunFinished(client, sessionId, 2);
  const params = { sessionId, continueMessageId: first.messageId, provider };
  const clicks = await Promise.allSettled([client.request('session.send', params), client.request('session.send', params)]);
  assert.equal(clicks.filter(result => result.status === 'fulfilled').length, 1);
  await allFinished;
  assert.equal(requests.length, 3);
  assert.match(JSON.stringify(requests[1].input), /Implement the requested change.*Work so far.*Continue my previous request/);
  assert.doesNotMatch(JSON.stringify(requests[1].input), /Rate limit reached|queued follow-up/);
  const history = await client.request('session.get', { sessionId });
  assert.deepEqual(history.messages.map(message => message.content), [
    originalPrompt, 'Work so far.', 'Resumed.', 'A queued follow-up.', 'Queued prompt finished.',
  ]);
});

function asSse(event) {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function nextRunFinished(client, sessionId, runCount = 1) {
  return new Promise(resolve => {
    const listener = (event) => {
      if (event.type !== 'run.finished' || event.sessionId !== sessionId || --runCount) return;
      client.off('event', listener);
      resolve(event);
    };
    client.on('event', listener);
  });
}
