import { randomUUID } from 'node:crypto';
import { writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { localCliEnvironment, resolveLocalCliExecutable } from '../../../local-cli-environment.mjs';
import { findRuntimeSetting, modelRuntimeSetting, reasoningRuntimeSetting, settingAdvertisesValue } from '../../capabilities.mjs';
import { providerActivity } from '../../activity.mjs';
import { isWorkingDirectoryAccessFailure, providerFailureError, providerFailureMetadata, providerProjectAccessError } from '../../provider-failure.mjs';
import { AcpProcess } from './acp-process.mjs';
import { AcpRpcChannel } from './acp-rpc.mjs';
import { AcpHostBridge } from './acp-host-bridge.mjs';
import {
  capabilitiesFromAcpSession,
  hasNativeAcpConfigOption,
  legacyAcpAdvertisesModel,
  withAcpCompatConfigOption,
  withAcpConfigOptions,
  withLegacyAcpModel,
} from './acp-capabilities.mjs';
import { AcpActivityNormalizer } from './acp-activity.mjs';
import { AcpTurnCompletionGate } from './acp-turn-completion.mjs';
import { providerSessionScope, providerSessionStore } from '../../session-store.mjs';

const REQUEST_TIMEOUT_MS = 30_000;
const STARTUP_TIMEOUT_MS = 120_000;
const AUTHENTICATION_TIMEOUT_MS = 5 * 60_000;
const MAX_PROMPT_BYTES = 2 * 1024 * 1024;
// A turn has no total deadline. It stops only after this long without ACP activity.
const DEFAULT_INACTIVITY_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_CANCEL_GRACE_MS = 15_000;

export class AcpSessionRuntime {
  #descriptor;
  #configuration;
  #projectRoot;
  #process;
  #rpc;
  #hostBridge;
  #environment;
  #scopeEnvironment;
  #resolveRuntime;
  #initialized = null;
  #explicitlyAuthenticated = false;
  #abortHandler = null;
  #session = null;
  #capabilities = null;
  #openingConfigUpdates = null;
  #resolveInitialModels = null;
  #state = 'idle';
  #activeTurn = null;
  #handleTurnNotification = null;
  #normalizer = new AcpActivityNormalizer();
  #inactivityTimeoutMs;
  #cancelGraceMs;
  #startupTimeoutMs;
  #authenticationTimeoutMs;
  #mcpConfigFile = null;
  #sessionStore;
  #scope;
  #command;
  #ownedSessions = new Map();
  #cleanupRecovery = null;

  constructor({ descriptor, configuration = {}, projectRoot = null, executeTool, requestAgentPermission, liveness = {}, resolveRuntimeImpl = descriptor?.resolveRuntime, sessionStore = providerSessionStore() }) {
    this.#descriptor = descriptor;
    this.#configuration = configuration;
    this.#sessionStore = sessionStore;
    this.#inactivityTimeoutMs = positiveMs(liveness.inactivityMs, DEFAULT_INACTIVITY_TIMEOUT_MS);
    this.#cancelGraceMs = positiveMs(liveness.cancelGraceMs, DEFAULT_CANCEL_GRACE_MS);
    this.#startupTimeoutMs = positiveMs(liveness.startupMs, STARTUP_TIMEOUT_MS);
    this.#authenticationTimeoutMs = positiveMs(liveness.authenticationMs, AUTHENTICATION_TIMEOUT_MS);
    this.#projectRoot = projectRoot ? resolve(projectRoot) : tmpdir();
    descriptor.assertProjectAccess?.(this.#projectRoot);
    this.#environment = providerEnvironment(descriptor, configuration);
    this.#scopeEnvironment = { ...this.#environment };
    this.#resolveRuntime = resolveRuntimeImpl;
    if (configuration.signal) {
      this.#abortHandler = () => { void this.close().catch(() => undefined); };
      configuration.signal.addEventListener('abort', this.#abortHandler, { once: true });
    }
    this.#hostBridge = new AcpHostBridge({ providerId: descriptor.id, projectRoot: this.#projectRoot, executeTool, requestAgentPermission });
    const requestedCommand = text(configuration.cliCommand) || text(this.#environment[descriptor.envOverride]) || descriptor.command;
    const deferStartForMcp = Boolean(descriptor?.mcpConfigArg);
    if (!deferStartForMcp && !descriptor.prepareEnvironment && (!this.#resolveRuntime || configuration.cliArgs?.length)) {
      this.#startProcess(resolveLocalCliExecutable(requestedCommand, this.#environment, { environment: this.#environment }));
    }
  }

  #startProcess(command) {
    const descriptor = this.#descriptor;
    const configuration = this.#configuration;
    this.#command = command;
    this.#scope = providerSessionScope(descriptor.id, command, this.#scopeEnvironment);
    const args = Array.isArray(configuration.cliArgs) && configuration.cliArgs.length
      ? configuration.cliArgs.map((value) => String(value))
      : [...descriptor.args];
    this.#process = new AcpProcess({ command, args, cwd: this.#projectRoot, env: this.#environment, label: descriptor.label });
    if (configuration.allowInteractiveAuth && typeof configuration.onAuthenticationOutput === 'function') {
      this.#process.onStderrData((data) => configuration.onAuthenticationOutput(data));
    }
    this.#rpc = new AcpRpcChannel({ processHandle: this.#process, label: descriptor.label, diagnosticError: (line) => descriptor.diagnosticError?.(line, configuration) });
    this.#rpc.setNotificationHandler(async (message) => {
      this.#observeConfigUpdate(message);
      await this.#handleTurnNotification?.(message);
    });
    this.#rpc.setRequestHandler(async (message) => {
      if (message.method === 'elicitation/create' && configuration.allowInteractiveAuth && typeof configuration.onAuthenticationBrowserRequest === 'function') {
        return configuration.onAuthenticationBrowserRequest(message.params);
      }
      const turn = this.#activeTurn;
      if (turn) turn.pendingHostRequests += 1;
      this.#touchActiveTurn();
      const finishCompletionRequest = this.#activeTurn?.completion?.beginRequest?.() ?? (() => {});
      try {
        const cuppetMcpTool = turn && message.method === 'session/request_permission' && message.params?.sessionId === turn.sessionId
          ? turn.hooks.toolSession?.permissionToolName?.(descriptor.mcpPermissionIdentity?.(message.params, this.#initialized))
          : null;
        return await this.#hostBridge.handle(message, cuppetMcpTool);
      } finally {
        finishCompletionRequest();
        if (turn) turn.pendingHostRequests -= 1;
        if (this.#activeTurn === turn) this.#touchActiveTurn();
      }
    });
  }

  async #applyMcpConfigFile(mcpServers) {
    if (!this.#descriptor?.mcpConfigArg || !Array.isArray(mcpServers) || !mcpServers.length) return;
    if (this.#mcpConfigFile) {
      const oldFile = this.#mcpConfigFile;
      const args = this.#configuration.cliArgs ?? [];
      if (args.at(-2) === this.#descriptor.mcpConfigArg && args.at(-1) === `@${oldFile}`) {
        this.#configuration = { ...this.#configuration, cliArgs: args.slice(0, -2) };
      }
      this.#mcpConfigFile = null;
      await rm(oldFile, { force: true });
    }
    const servers = normalizeMcpServers(mcpServers);
    if (!servers.length) return;
    const mcpConfig = {
      mcpServers: Object.fromEntries(servers.map((server) => [
        server.name,
        {
          type: 'local',
          tools: ['*'],
          command: server.command,
          args: server.args,
          env: Object.fromEntries(server.env.map((e) => [e.name, e.value])),
        },
      ])),
    };
    const configFile = join(tmpdir(), `cuppet-${this.#descriptor.id}-mcp-${randomUUID()}.json`);
    await writeFile(configFile, JSON.stringify(mcpConfig, null, 2), 'utf8');
    this.#mcpConfigFile = configFile;
    const currentArgs = Array.isArray(this.#configuration.cliArgs) && this.#configuration.cliArgs.length
      ? [...this.#configuration.cliArgs]
      : [...this.#descriptor.args];
    this.#configuration = {
      ...this.#configuration,
      cliArgs: [...currentArgs, this.#descriptor.mcpConfigArg, `@${configFile}`],
    };
  }

  async start({ mcpServers = [], selection, authenticateOnly = false, initializeOnly = false } = {}) {
    if (this.#configuration.signal?.aborted) throw new Error('Provider sign-in was cancelled.');
    if (this.#state === 'ready' || this.#state === 'running') return this.snapshot();
    if (this.#state === 'closed') throw new Error(`${this.#descriptor.label} runtime is closed.`);
    if (this.#state === 'starting') throw new Error(`${this.#descriptor.label} runtime is already starting.`);
    this.#state = 'starting';
    try {
      if (!this.#rpc) {
        let command;
        if (this.#resolveRuntime && !this.#configuration.cliArgs?.length) {
          const installation = await this.#resolveRuntime(this.#configuration, { environment: this.#environment });
          if (this.#state === 'closed') throw new Error(`${this.#descriptor.label} runtime is closed.`);
          if (!installation) throw providerFailureError(`No usable ${this.#descriptor.label} ACP runtime was found. Reconnect to install the missing runtime.`, {
            code: 'PROVIDER_EXECUTABLE_MISSING', category: 'executable_missing', retryable: false, action: 'reconnect_provider',
          });
          if (Array.isArray(installation.args)) this.#configuration = { ...this.#configuration, cliArgs: installation.args.map(String) };
          if (installation.env) this.#environment = { ...this.#environment, ...installation.env };
          command = installation.command;
        } else {
          const requestedCommand = text(this.#configuration.cliCommand) || text(this.#environment[this.#descriptor.envOverride]) || this.#descriptor.command;
          command = resolveLocalCliExecutable(requestedCommand, this.#environment, { environment: this.#environment });
        }
        await this.#applyMcpConfigFile(mcpServers);
        if (this.#descriptor.prepareEnvironment) {
          this.#environment = await this.#descriptor.prepareEnvironment(this.#environment, this.#configuration, command, mcpServers);
        }
        this.#startProcess(command);
      }
      await this.#rpc.ready();
      this.#initialized ??= await this.#rpc.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true }, terminal: true,
          ...(typeof this.#configuration.runAuthTerminal === 'function' ? { auth: { terminal: true } } : {}),
          ...(typeof this.#configuration.onAuthenticationBrowserRequest === 'function' ? { elicitation: { url: {} } } : {}),
        },
        clientInfo: { name: 'Cuppet Desktop', version: '0.9.0-alpha.1' },
      }, this.#startupTimeoutMs);
      if (initializeOnly) {
        this.#state = 'initialized';
        return this.snapshot();
      }
      const authenticateOnSessionRequired = this.#descriptor.authentication?.onSessionRequired === true;
      if (!this.#explicitlyAuthenticated && (authenticateOnly || !authenticateOnSessionRequired || this.#configuration.forceAuthentication === true)) {
        await authenticateIfNeeded(this.#rpc, this.#descriptor, this.#initialized, this.#environment, this.#authenticationTimeoutMs, this.#configuration);
      }
      if (authenticateOnly) {
        this.#state = 'authenticated';
        return this.snapshot();
      }
      this.#scheduleCleanupRecovery();
      try {
        await this.#openSession(mcpServers, selection);
      } catch (error) {
        if (!authenticateOnSessionRequired || !isAcpAuthenticationRequired(error)) throw error;
        await authenticateIfNeeded(this.#rpc, this.#descriptor, this.#initialized, this.#environment, this.#authenticationTimeoutMs, this.#configuration);
        await this.#openSession(mcpServers, selection);
      }
      this.#state = 'ready';
      return this.snapshot();
    } catch (error) {
      if (this.#state !== 'closed') this.#state = 'error';
      throw enrichProviderError(this.#descriptor, error, this.#rpc?.stderr() ?? '', this.#projectRoot);
    }
  }

  authenticationMethods() {
    return Array.isArray(this.#initialized?.authMethods) ? structuredClone(this.#initialized.authMethods) : [];
  }

  authenticationLaunch() {
    if (!this.#command || !this.#initialized) throw new Error('Initialize the provider before signing in.');
    return { command: this.#command, args: [...(this.#configuration.cliArgs?.length ? this.#configuration.cliArgs : this.#descriptor.args)], env: { ...this.#environment }, cwd: this.#projectRoot };
  }

  async authenticate(methodId) {
    const method = this.authenticationMethods().find((item) => item.id === methodId);
    if (!method || (method.type && method.type !== 'agent')) throw new Error('Select an advertised agent authentication method.');
    await this.#rpc.request('authenticate', { methodId }, this.#authenticationTimeoutMs);
    this.#explicitlyAuthenticated = true;
  }

  async newSession({ mcpServers = [], selection } = {}) {
    if (this.#state === 'idle') return this.start({ mcpServers, selection });
    if (this.#state !== 'ready') throw new Error(`${this.#descriptor.label} runtime must be ready before opening another ACP session.`);
    try {
      await this.#closeRetiredSession();
      if (this.#state === 'idle') return this.start({ mcpServers, selection });
      this.#scheduleCleanupRecovery();
      await this.#openSession(mcpServers, selection);
      return this.snapshot();
    } catch (error) {
      if (this.#state !== 'closed') this.#state = 'error';
      throw enrichProviderError(this.#descriptor, error, this.#rpc?.stderr() ?? '', this.#projectRoot);
    }
  }

  async applyModelSwitch(selection) {
    if (this.#state !== 'ready' || !this.#session) {
      throw new Error(`${this.#descriptor.label} runtime must be ready with an active session to switch models in-session.`);
    }
    try {
      await this.#applyConfiguredSettings(selection);
      return this.snapshot();
    } catch (error) {
      throw enrichProviderError(this.#descriptor, error, this.#rpc?.stderr() ?? '', this.#projectRoot);
    }
  }

  setHostHandlers(handlers = {}) {
    this.#hostBridge.setHandlers(handlers);
  }

  beginExternalToolRequest() {
    const turn = this.#activeTurn;
    if (!turn) return () => {};
    turn.pendingHostRequests += 1;
    this.#touchActiveTurn();
    const finishCompletionRequest = turn.completion?.beginRequest?.() ?? (() => {});
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      finishCompletionRequest();
      turn.pendingHostRequests -= 1;
      if (this.#activeTurn === turn) this.#touchActiveTurn();
    };
  }

  async capabilities() {
    if (this.#state === 'idle') await this.start();
    return this.#capabilities;
  }

  snapshot() {
    return Object.freeze({ state: this.#state, sessionId: text(this.#session?.sessionId) || null });
  }

  async runTurn(input = {}, hooks = {}) {
    if (this.#state === 'idle') await this.start();
    if (this.#state === 'ready' && !this.#session) await this.newSession();
    if (this.#state !== 'ready') throw new Error(`${this.#descriptor.label} runtime is not ready.`);
    if (this.#activeTurn) throw new Error(`${this.#descriptor.label} runtime already has an active turn.`);
    this.setHostHandlers({ executeTool: hooks.executeTool, requestAgentPermission: hooks.requestAgentPermission });
    const sessionId = text(this.#session?.sessionId);
    const signal = hooks.signal;
    if (signal?.aborted) throw abortError();
    const turn = {
      cancelled: false,
      stalled: false,
      pendingHostRequests: 0,
      activityTimer: null,
      terminateTimer: null,
      completion: new AcpTurnCompletionGate(this.#descriptor),
      hooks,
      sessionId,
      steeringReady: false,
    };
    this.#activeTurn = turn;
    this.#state = 'running';
    let output = '';
    let terminalFailure = null;
    let rejectPromptFailure;
    const promptFailure = new Promise((_, reject) => { rejectPromptFailure = reject; });
    const emit = async (activity) => {
      if (!activity) return;
      this.#touchActiveTurn();
      if (activity.type === 'activity.text.delta') {
        output += activity.text;
        await notifyObserver(hooks.onText, activity.text);
      }
      await notifyObserver(hooks.onActivity, activity);
    };
    this.#handleTurnNotification = async (message) => {
      const params = record(message.params);
      if (params.sessionId && String(params.sessionId) !== sessionId) return;
      if (this.#descriptor.rateLimitNotifications?.includes(message.method)) {
        if (this.#activeTurn !== turn || turn.cancelled || terminalFailure) return;
        terminalFailure = Object.assign(new Error(`${this.#descriptor.label} reached a rate limit.`), { code: 'rate_limit', data: params });
        rejectPromptFailure(terminalFailure);
        return;
      }
      if (message.method !== 'session/update' && message.method !== 'session/notification') return;
      if (!turn.steeringReady) {
        turn.steeringReady = true;
        void Promise.resolve(hooks.onSteeringReady?.()).catch(() => undefined);
      }
      const update = params.update ?? params;
      turn.completion.observeUpdate(update);
      this.#touchActiveTurn();
      const activity = this.#normalizer.normalize(update);
      const maxRetries = Number(this.#descriptor.maxPromptRetries);
      if (maxRetries > 0 && activity?.code === 'provider_retry' && activity.attempt > maxRetries) {
        if (terminalFailure) return;
        terminalFailure = providerFailureError(`${this.#descriptor.label} stopped after ${maxRetries} unsuccessful provider retries.`, {
          code: 'PROVIDER_RETRY_LIMIT', category: 'provider_unavailable', action: 'retry_later',
          diagnostic: activity.detail || activity.message,
        });
        this.#rpc.notify('session/cancel', { sessionId });
        rejectPromptFailure(terminalFailure);
        return;
      }
      await emit(activity);
    };
    const onAbort = () => {
      turn.cancelled = true;
      turn.completion.cancel();
      this.#rpc.notify('session/cancel', { sessionId });
      this.#armTermination(turn);
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    this.#armActivityWatchdog(turn);
    try {
      const prompt = await Promise.race([this.#rpc.request(
        'session/prompt',
        sessionPromptParams(this.#descriptor, sessionId, input.messages ?? [], this.#initialized, hooks.toolSession),
        null,
      ), promptFailure]);
      if (turn.stalled) throw stalledError(this.#descriptor);
      if (signal?.aborted || turn.cancelled) throw abortError();
      await Promise.race([turn.completion.afterPrompt(prompt), promptFailure]);
      if (turn.stalled) throw stalledError(this.#descriptor);
      if (signal?.aborted || turn.cancelled) throw abortError();
      const stopReason = text(prompt?.stopReason) || null;
      if (stopReason === 'max_turn_requests') {
        await emit(providerActivity('activity.warning', {
          code: 'provider_turn_limit',
          message: `${this.#descriptor.label} reached its model request limit for this turn. Send a follow-up to continue.`,
        }));
      }
      return { text: output, toolCalls: [], usage: normalizeUsage(prompt?.usage ?? prompt?._meta?.usage), stopReason };
    } catch (error) {
      if (signal?.aborted || turn.cancelled || error?.name === 'AbortError') throw abortError();
      if (terminalFailure) {
        this.#state = 'error';
        await this.#rpc.close();
        throw terminalFailure;
      }
      if (turn.stalled) throw stalledError(this.#descriptor);
      throw enrichProviderError(this.#descriptor, error, this.#rpc.stderr(), this.#projectRoot);
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
      turn.completion.cancel();
      clearTimeout(turn.activityTimer);
      clearTimeout(turn.terminateTimer);
      this.#handleTurnNotification = null;
      this.setHostHandlers();
      this.#activeTurn = null;
      if (this.#state === 'running') this.#state = 'ready';
    }
  }

  async cancel() {
    const sessionId = text(this.#session?.sessionId);
    if (!sessionId || !this.#activeTurn) return;
    const turn = this.#activeTurn;
    turn.cancelled = true;
    turn.completion?.cancel?.();
    this.#rpc.notify('session/cancel', { sessionId });
    this.#armTermination(turn);
  }

  async close() {
    if (this.#abortHandler) this.#configuration.signal?.removeEventListener('abort', this.#abortHandler);
    if (this.#state === 'closed') return;
    if (this.#activeTurn) await this.cancel().catch(() => undefined);
    if (!this.#activeTurn) await this.retireSession().catch(() => undefined);
    this.#state = 'closed';
    this.setHostHandlers();
    await this.#rpc?.close?.();
    for (const record of this.#ownedSessions.values()) {
      try { this.#sessionStore.release(record); } catch {}
    }
    if (this.#descriptor.cleanupSessions) await this.#cleanupRecords([...this.#ownedSessions.values()]);
    await this.#cleanupRecovery;
    if (this.#mcpConfigFile) {
      const file = this.#mcpConfigFile;
      this.#mcpConfigFile = null;
      await rm(file, { force: true }).catch(() => undefined);
    }
  }

  #touchActiveTurn() {
    const turn = this.#activeTurn;
    if (!turn || turn.stalled || turn.cancelled) return;
    this.#armActivityWatchdog(turn);
  }

  #armActivityWatchdog(turn) {
    clearTimeout(turn.activityTimer);
    // The agent is waiting on Cuppet while a tool or permission request is pending.
    if (turn.pendingHostRequests > 0) return;
    turn.activityTimer = setTimeout(() => {
      if (this.#activeTurn !== turn || turn.cancelled || turn.stalled) return;
      turn.stalled = true;
      turn.completion?.cancel?.();
      void notifyObserver(turn.hooks.onActivity, providerActivity('activity.warning', {
        code: 'provider_stalled',
        message: `${this.#descriptor.label} stopped producing ACP activity.`,
      }));
      this.#rpc.notify('session/cancel', { sessionId: turn.sessionId });
      this.#armTermination(turn);
    }, this.#inactivityTimeoutMs);
  }

  #armTermination(turn) {
    if (turn.terminateTimer) return;
    turn.terminateTimer = setTimeout(() => {
      if (this.#activeTurn === turn) this.#rpc.terminate();
    }, this.#cancelGraceMs);
  }

  async #closeRetiredSession() {
    return this.retireSession();
  }

  async retireSession() {
    if (this.#activeTurn) throw new Error('Cannot retire an active provider session.');
    const sessionId = text(this.#session?.sessionId);
    if (!sessionId) return;
    const record = this.#ownedSessions.get(sessionId);
    const canDelete = this.#sessionDeleteMethod(record) && this.#rpc?.healthy();
    const canClose = supportsSessionClose(this.#initialized) && this.#rpc?.healthy();
    this.#session = null;
    if (record) { try { this.#sessionStore.release(record); } catch {} }
    if (canDelete && record) {
      await this.#cleanupRecords([record]);
      return;
    }
    if (canClose) await this.#rpc.request('session/close', { sessionId }, 5_000).catch(() => undefined);
    if (record && this.#descriptor.cleanupSessions) {
      if (this.#descriptor.cleanupRequiresProcessExit || !canClose) {
        await this.#rpc?.close();
        this.#rpc = null;
        this.#process = null;
        this.#initialized = null;
        if (this.#state !== 'closed') this.#state = 'idle';
      }
      await this.#cleanupRecords([record]);
    }
  }

  #sessionDeleteMethod(record) {
    if (supportsSessionDelete(this.#initialized)) return 'session/delete';
    // A pending record can belong to an older engine using the same CLI binary.
    if (record && this.#ownedSessions.get(record.sessionId) === record) {
      return this.#descriptor.sessionDeleteMethod?.(this.#initialized);
    }
    return null;
  }

  async #cleanupRecords(records) {
    if (!records.length) return;
    for (const record of records) {
      try {
        const deleteMethod = this.#sessionDeleteMethod(record);
        if (deleteMethod && this.#rpc?.healthy()) {
          await this.#rpc.request(deleteMethod, { sessionId: record.sessionId }, 5_000);
        } else if (this.#descriptor.cleanupSessions) {
          if (this.#descriptor.cleanupRequiresProcessExit && this.#rpc?.processSnapshot()?.state === 'stopping') throw new Error('Provider is still writing session files; cleanup deferred.');
          await this.#descriptor.cleanupSessions({ command: this.#command, environment: this.#environment, records: [record] });
        } else continue;
        this.#sessionStore.complete(record);
        this.#ownedSessions.delete(record.sessionId);
      } catch (error) {
        if (/session.*(?:not found|does not exist)/i.test(error?.message ?? '')) {
          try { this.#sessionStore.complete(record); this.#ownedSessions.delete(record.sessionId); } catch {}
          continue;
        }
        try { this.#sessionStore.defer(record, error); } catch {}
      }
    }
  }

  async cleanupPendingSessions() {
    await this.start({ initializeOnly: true });
    const records = this.#sessionStore.pending(this.#scope);
    if (this.#descriptor.cleanupRequiresProcessExit) {
      await this.#rpc.close();
      this.#rpc = null;
      this.#initialized = null;
    }
    await this.#cleanupRecords(records);
  }

  #scheduleCleanupRecovery() {
    if (this.#cleanupRecovery) return;
    const records = this.#sessionStore.pending(this.#scope);
    if (!records.length) return;
    this.#cleanupRecovery = this.#cleanupRecords(records).catch(() => undefined).finally(() => { this.#cleanupRecovery = null; });
  }

  async #openSession(mcpServers = [], selection) {
    // Native-tool masking: a descriptor may select a provider mode (agent) that hides tools which
    // would otherwise run inside the provider and bypass Cuppet.
    const maskModeReady = typeof this.#descriptor?.prepareNativeMaskMode === 'function'
      ? await this.#descriptor.prepareNativeMaskMode().catch(() => false)
      : false;
    const descriptorMeta = record(this.#descriptor?.sessionMeta);
    const params = {
      cwd: this.#projectRoot,
      mcpServers: normalizeMcpServers(mcpServers),
      ...(Object.keys(descriptorMeta).length ? { _meta: { ...descriptorMeta } } : {}),
    };
    const configUpdates = new Map();
    this.#openingConfigUpdates = configUpdates;
    try {
      this.#session = await this.#rpc.request('session/new', params, this.#startupTimeoutMs);
    } finally {
      this.#openingConfigUpdates = null;
    }
    const sessionId = text(this.#session?.sessionId);
    if (!sessionId) throw new Error(`${this.#descriptor.label} ACP did not return a session id.`);
    this.#session = withAcpConfigOptions(this.#session, configUpdates.get(sessionId));
    const maskMode = maskModeReady ? this.#descriptor.nativeMaskMode?.(this.#session) : null;
    if (text(maskMode?.modeId)) {
      try { await this.#rpc.request('session/set_mode', { sessionId, modeId: text(maskMode.modeId) }, this.#startupTimeoutMs); }
      catch (error) { if (maskMode.required) throw error; }
    }
    if (this.#descriptor.sessionPersistence !== false) {
      try {
        const record = this.#sessionStore.track({ providerID: this.#descriptor.id, scope: this.#scope, sessionId: this.#session.sessionId, cwd: this.#projectRoot });
        this.#ownedSessions.set(record.sessionId, record);
      } catch (error) {
        if (error.ownedProviderSession) this.#ownedSessions.set(this.#session.sessionId, error.ownedProviderSession);
        throw error;
      }
    }
    this.#refreshCapabilities();
    await this.#waitForInitialModelOptions();
    await this.#refreshCommandSettings();
    this.#refreshCapabilities();
    await this.#applyRequiredSessionSettings();
    await this.#applyConfiguredSettings(selection);
  }

  #observeConfigUpdate({ method, params }) {
    if (method !== 'session/update' && method !== 'session/notification') return;
    const update = params?.update ?? params;
    const sessionId = text(params?.sessionId);
    if (!sessionId || update?.sessionUpdate !== 'config_option_update' || !Array.isArray(update.configOptions)) return;

    if (sessionId === text(this.#session?.sessionId)) {
      this.#session = withAcpConfigOptions(this.#session, update);
      this.#refreshCapabilities();
      if (this.#capabilities.models.length) this.#resolveInitialModels?.();
    } else if (!this.#session && this.#openingConfigUpdates?.size < 32) {
      // The provider can announce options before replying to session/new.
      this.#openingConfigUpdates.set(sessionId, update);
    }
  }

  async #waitForInitialModelOptions() {
    const timeoutMs = this.#descriptor.initialModelOptionsTimeoutMs?.(this.#initialized);
    if (!timeoutMs || this.#capabilities.models.length) return;
    const { promise, resolve } = Promise.withResolvers();
    const timer = setTimeout(resolve, Math.min(timeoutMs, this.#startupTimeoutMs));
    const stopWatching = this.#process.onExit(resolve);
    this.#resolveInitialModels = resolve;
    if (!this.#rpc.healthy()) resolve();
    try {
      await promise;
      if (!this.#rpc?.healthy()) {
        throw providerFailureError(`${this.#descriptor.label} ACP exited before reporting model options.`, {
          code: 'PROVIDER_PROCESS_EXITED', category: 'process_exited', retryable: true,
        });
      }
    } finally {
      clearTimeout(timer);
      stopWatching();
      this.#resolveInitialModels = null;
    }
  }

  async #applyRequiredSessionSettings() {
    for (const raw of Array.isArray(this.#descriptor?.requiredSessionSettings) ? this.#descriptor.requiredSessionSettings : []) {
      const requirement = record(raw);
      const envName = text(requirement.valueFromEnv);
      const requested = envName ? text(this.#environment?.[envName]) : text(requirement.value);
      const selector = { id: text(requirement.id), category: text(requirement.category) };
      const label = text(requirement.label) || selector.category || selector.id || 'required session setting';
      if (!requested) throw new Error(`${this.#descriptor.label} is missing the required ${label} value.`);
      const setting = findRuntimeSetting(this.#capabilities, selector);
      await this.#applySelectSetting(setting, requested, label);
      const applied = findRuntimeSetting(this.#capabilities, { id: setting?.id, category: selector.category });
      if (applied?.value !== requested) {
        throw new Error(`${this.#descriptor.label} did not confirm required ${label} '${requested}'. Refusing to run without the provider isolation setting.`);
      }
    }
  }

  async #applyConfiguredSettings(selection) {
    const explicitSelection = selection !== undefined;
    const configured = explicitSelection ? normalizeSessionSelection(selection) : sessionSelection(this.#configuration);
    const configuredModel = text(configured.model);
    if (configuredModel && configuredModel !== 'cli-default') {
      const modelSetting = modelRuntimeSetting(this.#capabilities);
      const appliedModel = await this.#applySelectSetting(modelSetting, configuredModel, 'model', { strict: explicitSelection });
      if (appliedModel) {
        // Model-dependent command settings (for example reasoning effort) must be
        // re-read after the provider accepts a model change.
        await this.#refreshCommandSettings();
        this.#refreshCapabilities();
      }
    }
    const configuredEffort = text(configured.effort);
    if (configuredEffort) {
      const reasoningSetting = reasoningRuntimeSetting(this.#capabilities);
      await this.#applySelectSetting(reasoningSetting, configuredEffort, 'reasoning effort', { strict: explicitSelection });
    }
  }

  async #applySelectSetting(setting, requested, label, { strict = true } = {}) {
    if (!setting) {
      if (!strict) return false;
      throw new Error(`${this.#descriptor.label} does not advertise a switchable ${label}; leaving its provider default unchanged.`);
    }
    if (!settingAdvertisesValue(setting, requested)) {
      if (!strict) return false;
      throw new Error(`${this.#descriptor.label} no longer advertises ${label} '${requested}'. Refresh provider capabilities.`);
    }
    if (setting.value === requested) return true;

    const sessionId = text(this.#session?.sessionId);
    if (hasNativeAcpConfigOption(this.#session, setting.id)) {
      const result = await this.#rpc.request('session/set_config_option', {
        sessionId,
        configId: setting.id,
        value: requested,
      }, REQUEST_TIMEOUT_MS);
      this.#session = withAcpConfigOptions(this.#session, result);
      this.#refreshCapabilities();
      return true;
    }

    if (isModelSetting(setting) && legacyAcpAdvertisesModel(this.#session, requested)) {
      await this.#rpc.request('session/set_model', { sessionId, modelId: requested }, REQUEST_TIMEOUT_MS);
      this.#session = withLegacyAcpModel(this.#session, requested);
      this.#refreshCapabilities();
      return true;
    }

    const commandSetting = descriptorCommandSetting(this.#descriptor, setting);
    if (commandSetting) {
      const executeMethod = text(commandSetting.executeMethod);
      const command = text(commandSetting.command);
      if (!executeMethod || !command) throw new Error(`${this.#descriptor.label} has an incomplete ACP command setting for ${label}.`);
      await this.#rpc.request(executeMethod, {
        sessionId,
        command: { command, args: { value: requested } },
      }, REQUEST_TIMEOUT_MS);
      await this.#refreshCommandSettings({ [setting.id]: requested });
      this.#refreshCapabilities();
      return true;
    }

    // Stable Config Options remain the generic fallback for agents that advertise
    // a normalized setting through another compatible session shape.
    const result = await this.#rpc.request('session/set_config_option', {
      sessionId,
      configId: setting.id,
      value: requested,
    }, REQUEST_TIMEOUT_MS);
    this.#session = withAcpConfigOptions(this.#session, result);
    this.#refreshCapabilities();
    return true;
  }

  async #refreshCommandSettings(currentOverrides = {}) {
    if (this.#descriptor.supportsSessionCommandSettings?.(this.#initialized) === false) return;
    const sessionId = text(this.#session?.sessionId);
    if (!sessionId) return;
    for (const raw of Array.isArray(this.#descriptor?.sessionCommandSettings) ? this.#descriptor.sessionCommandSettings : []) {
      const setting = record(raw);
      const id = text(setting.id);
      const command = text(setting.command);
      const optionsMethod = text(setting.optionsMethod);
      if (!id || !command || !optionsMethod) continue;
      try {
        const result = await this.#rpc.request(optionsMethod, { sessionId, command, partial: '' }, REQUEST_TIMEOUT_MS);
        const option = commandConfigOption(setting, result, this.#session, currentOverrides[id]);
        if (option) this.#session = withAcpCompatConfigOption(this.#session, option);
      } catch {
        // Descriptor command settings are capability probes, not startup authority.
        // If an older/newer agent omits the extension, leave the setting unavailable
        // and let an explicit user selection fail closed later rather than breaking chat.
      }
    }
  }

  #refreshCapabilities() {
    this.#capabilities = capabilitiesFromAcpSession(this.#session, this.#initialized);
  }
}

async function authenticateIfNeeded(rpc, descriptor, initialized, environment, timeoutMs, configuration = {}) {
  const policy = record(descriptor?.authentication);
  const preferred = Array.isArray(policy.methods) ? policy.methods : [];
  if (!preferred.length) return;
  const advertised = new Set((Array.isArray(initialized?.authMethods) ? initialized.authMethods : []).map((item) => text(item?.id)).filter(Boolean));
  if (!advertised.size) return;
  const selected = preferred.find((raw) => {
    const item = record(raw);
    const id = text(item.id);
    const requiredEnv = text(item.requiresEnv);
    return id && advertised.has(id) && (!requiredEnv || text(environment?.[requiredEnv]));
  });
  const selectedRecord = record(selected);
  const methodId = text(selectedRecord.id);
  if (!methodId) throw providerFailureError(descriptor.loginHint, {
    code: 'PROVIDER_AUTHENTICATION_REQUIRED', category: 'authentication', action: 'reauthenticate', providerID: descriptor.id,
  });
  const isInteractive = selectedRecord.interactive === true || methodId === 'oauth-personal' || methodId.includes('oauth');
  if (isInteractive && configuration.allowInteractiveAuth !== true && policy.allowCached !== true) {
    throw providerFailureError(`Sign in to ${descriptor.label} in Settings before continuing.`, {
      code: 'PROVIDER_AUTHENTICATION_REQUIRED', category: 'authentication', action: 'reauthenticate', providerID: descriptor.id,
    });
  }
  const meta = record(policy.meta);
  await rpc.request('authenticate', { methodId, ...(Object.keys(meta).length ? { _meta: meta } : {}) }, timeoutMs);
}

function commandConfigOption(setting, result, session, override) {
  const source = record(result);
  const options = [];
  const seen = new Set();
  let advertisedCurrent = '';
  for (const raw of Array.isArray(source.options) ? source.options : []) {
    const item = typeof raw === 'string' ? { value: raw } : record(raw);
    const value = text(item.value || item.id);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    if (item.current === true || item.selected === true || item.isCurrent === true) advertisedCurrent = value;
    options.push({
      value,
      name: text(item.label || item.name) || value,
      ...(text(item.description) ? { description: text(item.description) } : {}),
    });
  }
  if (!options.length) return null;
  const requestedCurrent = text(override);
  const responseCurrent = text(source.currentValue || source.current_value || source.current || source.value);
  const previousCurrent = compatSettingCurrent(session, text(setting.id));
  const candidates = [requestedCurrent, responseCurrent, advertisedCurrent, previousCurrent];
  const currentValue = candidates.find((value) => value && options.some((item) => item.value === value)) || '';
  return {
    id: text(setting.id),
    name: text(setting.label) || text(setting.id),
    category: text(setting.category),
    type: 'select',
    ...(currentValue ? { currentValue } : {}),
    options,
  };
}

function compatSettingCurrent(session, settingId) {
  const requested = text(settingId);
  if (!requested) return '';
  const options = Array.isArray(record(session)._cuppetConfigOptions) ? record(session)._cuppetConfigOptions : [];
  const match = options.find((raw) => text(record(raw).id) === requested);
  const source = record(match);
  return text(source.currentValue || source.current_value);
}

function descriptorCommandSetting(descriptor, setting) {
  const id = text(setting?.id);
  const category = text(setting?.category);
  return (Array.isArray(descriptor?.sessionCommandSettings) ? descriptor.sessionCommandSettings : [])
    .map(record)
    .find((item) => (id && text(item.id) === id) || (category && text(item.category) === category)) ?? null;
}

function isModelSetting(setting) {
  return text(setting?.category) === 'model' || text(setting?.id) === 'model';
}

function normalizeMcpServers(value) {
  return (Array.isArray(value) ? value : []).slice(0, 16).flatMap((raw) => {
    const server = record(raw);
    const name = text(server.name);
    const command = text(server.command);
    if (!name || !command) return [];
    const args = Array.isArray(server.args) ? server.args.slice(0, 64).map((item) => String(item)) : [];
    const env = (Array.isArray(server.env) ? server.env : []).slice(0, 64).flatMap((item) => {
      const variable = record(item);
      const variableName = text(variable.name);
      return variableName ? [{ name: variableName, value: String(variable.value ?? '') }] : [];
    });
    return [{ name, command, args, env }];
  });
}
function providerEnvironment(descriptor, configuration) {
  let environment = localCliEnvironment(process.env);
  const overrides = record(configuration?.cliEnv);
  for (const [key, value] of Object.entries(overrides).slice(0, 128)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (value === undefined || value === null) delete environment[key];
    else environment[key] = String(value).slice(0, 32_768);
  }
  // Provider descriptors own mandatory process policy. Apply that policy last so
  // generic launch overrides can supply credentials/test flags but cannot weaken a
  // provider's execution-isolation environment.
  if (typeof descriptor?.environment === 'function') {
    const transformed = descriptor.environment(environment, configuration);
    if (transformed && typeof transformed === 'object' && !Array.isArray(transformed)) environment = { ...transformed };
  }
  return environment;
}
function sessionSelection(configuration) {
  const source = record(configuration);
  const primary = record(source.primary);
  return {
    model: text(primary.modelID || source.model || source.modelID) || null,
    effort: text(source.primaryEffort || primary.variant) || null,
  };
}
function normalizeSessionSelection(selection) {
  const source = record(selection);
  return {
    model: text(source.model) || null,
    effort: text(source.effort) || null,
  };
}
function sessionPromptParams(descriptor, sessionId, messages, initialized, toolSession) {
  const toolInstructions = descriptor?.promptToolInstructions?.(initialized, toolSession);
  const content = [{ type: 'text', text: serializeConversation(messages, toolInstructions) }];
  if (initialized?.agentCapabilities?.promptCapabilities?.image === true) {
    for (const message of Array.isArray(messages) ? messages : []) {
      if (message?.role !== 'user' || !Array.isArray(message.imageAttachments)) continue;
      for (const attachment of message.imageAttachments) {
        const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(attachment?.dataUrl ?? '');
        if (match) content.push({ type: 'image', mimeType: match[1], data: match[2] });
      }
    }
  }
  const parameter = descriptor?.promptParameter === 'content' ? 'content' : 'prompt';
  const meta = descriptor?.promptMeta?.(initialized);
  return { sessionId, [parameter]: content, ...(meta ? { _meta: meta } : {}) };
}
function serializeConversation(messages, toolInstructions) {
  const prefix = toolInstructions ? `[SYSTEM]\n${toolInstructions}\n\n` : '';
  const conversation = (Array.isArray(messages) ? messages : []).map((message) => {
    const role = String(message?.role ?? 'user').toUpperCase();
    const content = typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? '');
    return `[${role}]\n${content}`;
  }).join('\n\n');
  const bytes = Buffer.from(conversation, 'utf8');
  const budget = MAX_PROMPT_BYTES - Buffer.byteLength(prefix);
  if (bytes.length <= budget) return prefix + conversation;
  return `${prefix}${bytes.subarray(bytes.length - budget).toString('utf8')}\n\n[Earlier compiled context truncated by Cuppet before ACP transport.]`;
}
function normalizeUsage(value){const s=record(value); if(!Object.keys(s).length)return null; const n=(v)=>Number.isFinite(Number(v))?Number(v):0; return {inputTokens:n(s.inputTokens??s.input_tokens),outputTokens:n(s.outputTokens??s.output_tokens),totalTokens:n(s.totalTokens??s.total_tokens),cachedInputTokens:n(s.cachedInputTokens??s.cached_input_tokens??s.cachedReadTokens),reasoningTokens:n(s.reasoningTokens??s.reasoning_tokens)};}
function supportsSessionClose(initialized){const capabilities=record(record(initialized).agentCapabilities); const sessions=record(capabilities.sessionCapabilities); return sessions.close !== undefined && sessions.close !== false;}
function supportsSessionDelete(initialized){const capabilities=record(record(initialized).agentCapabilities); const sessions=record(capabilities.sessionCapabilities); return sessions.delete !== undefined && sessions.delete !== false;}
async function notifyObserver(callback, ...args){if(typeof callback!=='function')return; try{await callback(...args);}catch{}}
function enrichProviderError(descriptor, error, stderr, cwd) {
  if (isWorkingDirectoryAccessFailure(`${cleanError(error)}\n${stderr}`)) {
    return providerProjectAccessError(descriptor.label, cwd, [cleanError(error), stderr].filter(Boolean).join('\n'), error);
  }
  if (providerFailureMetadata(error)) return error;
  const message = cleanError(error);
  if (isAcpAuthenticationRequired(error)) {
    return providerFailureError(`${descriptor.label} sign-in is required. Connect again in Settings.`, {
      code: 'PROVIDER_AUTHENTICATION_REQUIRED', category: 'authentication',
      action: 'reauthenticate', providerID: descriptor.id, cause: error,
    });
  }
  const detail = cleanError(stderr).trim();
  if (/not found|ENOENT/i.test(message)) return new Error(`${descriptor.label} CLI was not found. ${descriptor.loginHint}`);
  return new Error(detail && !message.includes(detail) ? `${descriptor.label}: ${message}\n${detail}` : `${descriptor.label}: ${message}`, { cause: error });
}
export function isAcpAuthenticationRequired(error) {
  return Number(error?.rpcCode) === -32000 && /auth|credential|api.?key|log.?in|sign.?in/i.test(error?.message ?? '')
    || /authentication required|not authenticated|unauthenticated|(?:log|sign)[ -]?in required|not logged in|missing (?:api[ _-]?key|credentials)|api[ _-]?key (?:is )?required/i.test(error?.message ?? '');
}
function cleanError(error){return error instanceof Error?error.message:String(error??'');}
function stalledError(descriptor){const error=new Error(`${descriptor.label} stopped responding via ACP. The provider/model may be unavailable, rate-limited, out of quota, or the agent process may have stalled.`); error.code='ACP_STALLED'; return error;}
function abortError(){const error=new Error('Provider request aborted.'); error.name='AbortError'; return error;}
function positiveMs(value,fallback){const number=Number(value); return Number.isFinite(number)&&number>0?number:fallback;}
function text(value){return typeof value==='string'?value.trim():'';}
function record(value){return value&&typeof value==='object'&&!Array.isArray(value)?value:{};}
