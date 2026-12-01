import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAppServerClient, resolveCodexAppServerCommand } from './codex-app-server.mjs';
import { parseCodexAccount } from './codex-account.mjs';
import { codexRateLimitRetryAt } from './provider-plan-usage.mjs';
import { inspectProviderRateLimit } from './provider-rate-limit.mjs';
import { providerActivity } from './providers/activity.mjs';

const SAFE_CODEX_CWD = join(tmpdir(), 'cuppet-codex-runtime');
const MAX_PROMPT_BYTES = 2 * 1024 * 1024;
const RATE_LIMIT_READ_TIMEOUT_MS = 3_000;

export class CodexSubscriptionProvider {
  #configuration;

  constructor(configuration = {}) { this.#configuration = { ...configuration }; }

  cuppetManagedRuntime() {
    return {
      protocol: 'codex-app-server',
      backendId: 'codex',
      configuration: this.#configuration,
    };
  }

  async stream(messages, options = {}) {
    const runtime = new CodexSessionRuntime({ configuration: this.#configuration });
    try {
      await runtime.start();
      return await runtime.runTurn({ messages, selection: codexSessionSelection(this.#configuration) }, options);
    } finally {
      await runtime.close().catch(() => undefined);
    }
  }
}

export class CodexSessionRuntime {
  #configuration;
  #client = null;
  #state = 'idle';
  #activeTurn = null;

  constructor({ configuration = {} } = {}) {
    this.#configuration = { ...configuration };
  }

  async start() {
    if (this.#state === 'ready' || this.#state === 'running') return this.snapshot();
    if (this.#state === 'closed') throw new Error('Codex app-server runtime is closed.');
    if (this.#state === 'starting') throw new Error('Codex app-server runtime is already starting.');
    this.#state = 'starting';
    const launch = this.#configuration.codexLaunch ?? await resolveCodexAppServerCommand();
    if (!launch) {
      this.#state = 'error';
      throw new Error('Official Codex app-server is unavailable. Reinstall Cuppet or configure CUPPET_CODEX_APP_SERVER_BIN for development.');
    }
    await mkdir(SAFE_CODEX_CWD, { recursive: true, mode: 0o700 });

    const client = typeof this.#configuration.clientFactory === 'function'
      ? this.#configuration.clientFactory(launch)
      : new CodexAppServerClient(launch);
    this.#client = client;
    this.#installClientHandlers(client);
    try {
      await client.start();
      const account = parseCodexAccount(await client.request('account/read', {}));
      if (!account.loggedIn) throw new Error('Connect your ChatGPT account in Settings to use the Codex subscription provider.');
      this.#state = 'ready';
      return this.snapshot();
    } catch (error) {
      this.#state = 'error';
      if (this.#client === client) this.#client = null;
      await client.close().catch(() => undefined);
      throw error;
    }
  }

  snapshot() {
    return Object.freeze({ state: this.#state, active: Boolean(this.#activeTurn) });
  }

  async runTurn(input = {}, hooks = {}) {
    if (hooks.signal?.aborted) throw abortError();
    if (this.#state === 'idle' || this.#state === 'error') await this.start();
    if (this.#state !== 'ready') throw new Error('Codex app-server runtime is not ready.');
    if (this.#activeTurn) throw new Error('Codex app-server runtime already has an active turn.');
    const client = this.#client;
    if (!client) throw new Error('Codex app-server is unavailable.');

    const dynamicTools = toDynamicTools(hooks.tools);
    if (dynamicTools.length && typeof hooks.executeTool !== 'function') throw new Error('Cuppet tool execution bridge is unavailable for Codex.');
    const completed = deferred();
    // Cancellation and process exit can happen while a startup request is pending.
    completed.promise.catch(() => undefined);
    const selection = normalizeCodexSelection(input.selection, this.#configuration);
    const turn = {
      completed,
      text: '',
      usage: null,
      threadId: null,
      turnId: null,
      error: null,
      signal: hooks.signal,
      hooks,
      abortListener: null,
      cancellation: null,
    };
    this.#activeTurn = turn;
    this.#state = 'running';
    const request = (method, params) => {
      if (hooks.signal?.aborted) throw abortError();
      const pending = client.request(method, params);
      return Promise.race([pending, completed.promise.then(() => pending)]);
    };
    turn.abortListener = () => { void this.cancel(); };
    hooks.signal?.addEventListener('abort', turn.abortListener, { once: true });
    if (hooks.signal?.aborted) turn.abortListener();

    try {
      const threadParams = {
        cwd: SAFE_CODEX_CWD,
        approvalPolicy: 'never',
        sandbox: 'read-only',
        ephemeral: true,
        serviceName: 'Cuppet',
        developerInstructions: [
          'Cuppet is the sole authority for filesystem, shell, memory, questions, edits, validation, and project state.',
          'Use only the dynamic Cuppet tools supplied by the host for those operations.',
          'Do not use Codex built-in shell, filesystem, patch, web, or mutation tools. The Codex working directory is intentionally not the user project.',
          'Do not stop with an incomplete task or a partial fix. Address all stated requirements and validate relevant edge cases before declaring completion; passing the first available check is not sufficient.',
          'For implementation work, run meaningful tests against the full requirements before marking the task complete. Include boundary and failure cases that could disprove the fix, not only happy-path checks or tests tailored to pass the current code. Where practical, confirm new regression tests fail on the original code and pass with the fix; investigate failures rather than weakening the tests.',
        ].join('\n'),
        dynamicTools,
      };
      if (selection.model && selection.model !== 'codex-default') threadParams.model = selection.model;
      const configuredEffort = reasoningEffort(selection.effort);
      if (configuredEffort) threadParams.config = { model_reasoning_effort: configuredEffort };

      const startedThread = await request('thread/start', threadParams);
      turn.threadId = String(record(startedThread).thread?.id ?? '');
      if (!turn.threadId) throw new Error('Codex app-server did not return a thread ID.');

      // Emit Cuppet's turn state before issuing turn/start. Some app-server
      // implementations can deliver notifications immediately after accepting
      // the request, so emitting afterward can invert the Activity ordering.
      await notifyObserver(hooks.onActivity, providerActivity('activity.status', {
        phase: 'turn',
        status: 'running',
        transport: 'codex-app-server',
      }));
      const turnInput = [{ type: 'text', text: serializeConversation(input.messages) }];
      for (const msg of Array.isArray(input.messages) ? input.messages : []) {
        if (msg?.role === 'user' && Array.isArray(msg.imageAttachments)) {
          for (const img of msg.imageAttachments) {
            if (typeof img?.dataUrl === 'string' && img.dataUrl && /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(img.dataUrl)) {
              turnInput.push({ type: 'image', imageUrl: img.dataUrl });
            }
          }
        }
      }
      const startedTurn = await request('turn/start', {
        threadId: turn.threadId,
        input: turnInput,
      });
      const initialTurn = record(record(startedTurn).turn);
      turn.turnId = String(initialTurn.id ?? '');
      if (!turn.turnId) throw new Error('Codex app-server did not return a turn ID.');

      const finished = initialTurn.status === 'failed' ? initialTurn : await completed.promise;
      if (hooks.signal?.aborted || finished.status === 'interrupted') throw abortError();
      if (finished.status && !['completed', 'complete'].includes(finished.status)) {
        const { error: data } = finished;
        const cause = turn.error && turn.error !== data ? turn.error : undefined;
        throw Object.assign(new Error(data?.message || cause?.message || `Codex turn ${finished.status}.`, { cause }), { data });
      }
      return { text: turn.text, toolCalls: [], usage: finished.usage };
    } catch (error) {
      if (hooks.signal?.aborted || turn.cancellation) throw abortError();
      const rateLimit = inspectProviderRateLimit(error);
      if (rateLimit && rateLimit.retryAt === null && this.#client === client) {
        // This client has already verified ChatGPT sign-in. Read the official limits once for this failure.
        const snapshot = await client.request('account/rateLimits/read', {}, RATE_LIMIT_READ_TIMEOUT_MS).catch(() => null);
        if (hooks.signal?.aborted || turn.cancellation) throw abortError();
        const retryAt = codexRateLimitRetryAt(snapshot, { limitId: rateLimit.limitId, model: selection.model });
        if (retryAt !== null) throw Object.assign(new Error(error.message, { cause: error }), { retryAt });
      }
      throw error;
    } finally {
      if (turn.abortListener) hooks.signal?.removeEventListener('abort', turn.abortListener);
      if (this.#activeTurn === turn) this.#activeTurn = null;
      if (this.#state !== 'closed' && this.#client) this.#state = 'ready';
    }
  }

  async cancel() {
    const turn = this.#activeTurn;
    const client = this.#client;
    if (turn?.cancellation) return turn.cancellation;
    if (!turn || !client) return;
    this.#client = null;
    if (this.#state !== 'closed') this.#state = 'idle';
    turn.cancellation = (async () => {
      try {
        if (turn.threadId && turn.turnId) {
          void client.request('turn/interrupt', { threadId: turn.threadId, turnId: turn.turnId }, 5_000).catch(() => undefined);
        }
        // The runtime is discarded after an aborted turn. Retire it now rather
        // than depending on an interrupt acknowledgement or turn/completed.
        await client.close().catch(() => undefined);
      } finally {
        turn.completed.reject(abortError());
      }
    })();
    return turn.cancellation;
  }

  async close() {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    await this.cancel().catch(() => undefined);
    const client = this.#client;
    this.#client = null;
    await client?.close().catch(() => undefined);
  }

  #installClientHandlers(client) {
    client.on('request', (message) => {
      if (this.#client !== client) return;
      const turn = this.#activeTurn;
      if (!turn) {
        client.respondError(message.id, 'Codex requested a tool outside an active Cuppet turn.');
        return;
      }
      void handleServerRequest({ client, message, executeTool: turn.hooks.executeTool, signal: turn.signal }).catch((error) => {
        client.respondError(message.id, cleanError(error));
      });
    });
    client.on('notification', (message) => {
      if (this.#client !== client) return;
      const turn = this.#activeTurn;
      if (!turn?.threadId) return;
      const params = record(message.params);
      if (message.method === 'error' && params.willRetry === false) {
        if (params.threadId && String(params.threadId) !== turn.threadId) return;
        if (turn.turnId && params.turnId && String(params.turnId) !== turn.turnId) return;
        turn.error = params.error;
        return;
      }
      if (message.method === 'item/agentMessage/delta') {
        if (turn.threadId && params.threadId && String(params.threadId) !== turn.threadId) return;
        if (turn.turnId && params.turnId && String(params.turnId) !== turn.turnId) return;
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (delta) {
          turn.text += delta;
          void notifyObserver(turn.hooks.onDelta ?? turn.hooks.onText, delta);
          void notifyObserver(turn.hooks.onActivity, providerActivity('activity.text.delta', { text: delta }));
        }
        return;
      }
      if (message.method === 'thread/tokenUsage/updated') {
        const eventThreadId = String(params.threadId ?? '');
        const eventTurnId = String(params.turnId ?? '');
        if (turn.threadId && eventThreadId && eventThreadId !== turn.threadId) return;
        if (turn.turnId && eventTurnId && eventTurnId !== turn.turnId) return;
        const tokenUsage = record(params.tokenUsage);
        const nextUsage = normalizeUsage(tokenUsage.total) ?? normalizeUsage(tokenUsage.last);
        if (nextUsage) {
          turn.usage = nextUsage;
          const lastUsage = normalizeUsage(tokenUsage.last);
          const windowTokens = number(tokenUsage.modelContextWindow);
          const contextUsage = lastUsage && windowTokens > 0
            ? { usedTokens: lastUsage.totalTokens || lastUsage.inputTokens + lastUsage.outputTokens, windowTokens }
            : null;
          void notifyObserver(turn.hooks.onActivity, providerActivity('activity.usage', {
            usage: nextUsage,
            ...(contextUsage ? { contextUsage } : {}),
          }));
        }
        return;
      }
      if (message.method === 'turn/completed') {
        const completedTurn = record(params.turn);
        const completedTurnId = String(completedTurn.id ?? params.turnId ?? '');
        const completedThreadId = String(params.threadId ?? '');
        if (turn.threadId && completedThreadId && completedThreadId !== turn.threadId) return;
        if (turn.turnId && completedTurnId && completedTurnId !== turn.turnId) return;
        const status = String(completedTurn.status ?? params.status ?? 'completed');
        const legacyUsage = normalizeUsage(completedTurn.usage ?? params.usage);
        void notifyObserver(turn.hooks.onActivity, providerActivity('activity.status', {
          phase: 'turn',
          status,
          transport: 'codex-app-server',
        }));
        turn.completed.resolve({ status, usage: turn.usage ?? legacyUsage, error: completedTurn.error });
      }
    });
    client.on('exit', ({ code, signal: exitSignal }) => {
      if (this.#client !== client) return;
      this.#client = null;
      if (this.#state !== 'closed') this.#state = 'idle';
      this.#activeTurn?.completed.reject(new Error(`Codex app-server exited during turn (${code ?? 'null'}${exitSignal ? `, ${exitSignal}` : ''})`));
    });
  }
}

export function codexSessionSelection(configuration = {}) {
  const source = record(configuration);
  const primary = record(source.primary);
  return Object.freeze({
    model: safeText(primary.modelID || source.model || source.modelID, 240) || null,
    effort: reasoningEffort(source.primaryEffort || primary.variant) || null,
  });
}

async function handleServerRequest({ client, message, executeTool, signal }) {
  if (message.method === 'item/tool/call') {
    if (signal?.aborted) throw abortError();
    if (typeof executeTool !== 'function') throw new Error('Cuppet dynamic tool bridge is unavailable.');
    const params = record(message.params);
    const name = String(params.tool ?? '');
    if (!name) throw new Error('Codex requested an unnamed dynamic tool.');
    const result = await executeTool({
      id: String(params.callId ?? `codex_${message.id}`),
      name,
      arguments: JSON.stringify(record(params.arguments)),
    });
    client.respond(message.id, {
      contentItems: dynamicToolContentItems(result),
      success: result?.success === true,
    });
    return;
  }

  if (message.method === 'item/commandExecution/requestApproval' || message.method === 'item/fileChange/requestApproval') {
    client.respond(message.id, { decision: 'decline' });
    return;
  }
  client.respondError(message.id, `Unsupported Codex server request: ${message.method}`, -32601);
}

function normalizeCodexSelection(selection, configuration) {
  if (selection === undefined) return codexSessionSelection(configuration);
  const source = record(selection);
  return {
    model: safeText(source.model, 240) || null,
    effort: reasoningEffort(source.effort) || null,
  };
}

function dynamicToolContentItems(result) {
  const items = Array.isArray(result?.contentItems) ? result.contentItems : [];
  const output = [];
  for (const item of items.slice(0, 8)) {
    if (item?.type === 'inputText' && typeof item.text === 'string') {
      output.push({ type: 'inputText', text: item.text.slice(0, 128 * 1024) });
      continue;
    }
    if (item?.type === 'inputImage' && typeof item.imageUrl === 'string' && item.imageUrl.length <= 32 * 1024 * 1024 && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(item.imageUrl)) {
      output.push({ type: 'inputImage', imageUrl: item.imageUrl });
    }
  }
  if (!output.length) output.push({ type: 'inputText', text: String(result?.output ?? '').slice(0, 128 * 1024) });
  return output;
}

function toDynamicTools(definitions) {
  return (Array.isArray(definitions) ? definitions : []).flatMap((definition) => {
    const fn = record(definition?.function);
    const name = String(fn.name ?? '');
    if (!name || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) return [];
    return [{
      type: 'function',
      name,
      description: String(fn.description ?? '').slice(0, 4_000),
      inputSchema: record(fn.parameters),
    }];
  });
}

function serializeConversation(messages) {
  const text = (Array.isArray(messages) ? messages : []).map((message) => {
    const role = String(message?.role ?? 'user').toUpperCase();
    const content = typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? '');
    return `[${role}]\n${content}`;
  }).join('\n\n');
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= MAX_PROMPT_BYTES) return text;
  return `${bytes.subarray(bytes.length - MAX_PROMPT_BYTES).toString('utf8')}\n\n[Earlier compiled context truncated by Cuppet before Codex transport.]`;
}

function normalizeUsage(value) {
  const usage = record(value);
  if (!Object.keys(usage).length) return null;
  return {
    inputTokens: number(usage.inputTokens ?? usage.input_tokens ?? usage.totalInputTokens),
    outputTokens: number(usage.outputTokens ?? usage.output_tokens ?? usage.totalOutputTokens),
    totalTokens: number(usage.totalTokens ?? usage.total_tokens),
    cachedInputTokens: number(usage.cachedInputTokens ?? usage.cached_input_tokens ?? usage.cacheReadInputTokens ?? usage.cache_read_input_tokens),
    reasoningTokens: number(usage.reasoningOutputTokens ?? usage.reasoning_output_tokens ?? usage.reasoningTokens ?? usage.reasoning_tokens),
  };
}
async function notifyObserver(callback, ...args) { if (typeof callback !== 'function') return; try { await callback(...args); } catch {} }
function reasoningEffort(value) {
  const effort = typeof value === 'string' ? value.trim().slice(0, 80) : '';
  return /^[A-Za-z0-9._-]+$/.test(effort) ? effort : '';
}
function safeText(value, max) { return typeof value === 'string' ? value.trim().slice(0, max) : ''; }
function number(value) { const parsed = Number(value); return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0; }
function record(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function cleanError(error) { return (error instanceof Error ? error.message : String(error)).replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [redacted]').slice(0, 2000); }
function abortError() { const error = new Error('Generation stopped'); error.name = 'AbortError'; return error; }
function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
