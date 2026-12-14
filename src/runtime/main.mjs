import { redactCredentials } from './credential-sanitization.mjs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { RuntimeService } from './service.mjs';
import { ConversationDatabase } from './database.mjs';
import { RemoteManager } from './remote/manager.mjs';
import { normalizeProviderConfiguration } from './provider-policy.mjs';
import { buildRuntimeDoctor, buildRuntimeStatus } from './diagnostics.mjs';
import { RuntimeTstManager } from './runtime-tst-manager.mjs';
import { closeProviderUsageLedger, providerUsageSummary } from './usage-ledger.mjs';
import { DELETED_CHAT_PURGE_INTERVAL_MS, DELETED_CHAT_RETENTION_MS, purgeSessionArtifacts } from './session-retention.mjs';
import { cleanupOwnedProviderSessions } from './providers/session-cleanup.mjs';
import { readSessionEdits } from './session-edited-files.mjs';
import { BrowserControlManager } from './browser-control-manager.mjs';
import { DesktopHost } from './desktop-use.mjs';
import { SafariApprovalHost, localSafariPrompt } from './safari-approval.mjs';
import { AppBrowserHost } from './app-browser.mjs';
import { McpServerManager } from './mcp-manager.mjs';
import { TurnStore } from './turn-store.mjs';
import { RunStateProjection } from './run-state-projection.mjs';
import { RunWaitProjection } from './run-wait-projection.mjs';
import { SessionCommandSerializer } from './session-command-serializer.mjs';
import { persistDurableRuntimeEvent } from './runtime-event-durability.mjs';
import { ProviderControlPlane } from './providers/control-plane.mjs';
import { ProviderRuntimeManager } from './providers/runtime-manager.mjs';
import { localProviderOperations } from './providers/local-provider-operations.mjs';
import { ProviderAuthFlow } from './providers/provider-auth-flow.mjs';
import { CommandReceiptStore, commandReceiptResult } from './command-receipts.mjs';
import { CommandReceiptDatabaseFacade } from './command-receipt-database.mjs';
import { queueSafeSendParams, rehydrateQueuedSendParams } from './queued-send.mjs';

const dataDir = process.env.CUPPET_DATA_DIR || join(homedir(), '.cuppet-desktop');
process.env.CUPPET_DATA_DIR ??= dataDir;
const databasePath = join(dataDir, 'conversations.sqlite3');
const MAX_QUEUED_TURNS = 16;

const supervised = typeof process.send === 'function';
const write = (value) => {
  if (!supervised || process.connected) process.stdout.write(`${JSON.stringify(value)}\n`);
};
let remote;
let currentProviderConfig = null;
const purgingSessions = new Set();
let purgePromise;
const localState = new ConversationDatabase(databasePath);
const repository = localState.sqlRepository();
const turnStore = new TurnStore(repository, { legacyPath: join(dataDir, 'turn-state.sqlite3') });
const runState = new RunStateProjection(repository);
const runWaits = new RunWaitProjection(repository);
const sendCommands = new SessionCommandSerializer();
const commandReceipts = new CommandReceiptStore(repository);
const receiptDatabase = new CommandReceiptDatabaseFacade(localState, commandReceipts);
const providerRuntimeManager = new ProviderRuntimeManager();
const providerAuth = new ProviderAuthFlow({ emit: (event) => write({ kind: 'event', event }) });
const providerControl = new ProviderControlPlane({
  dataDir,
  providerRuntimeManager,
  operationsFactory: (providerID, options) => localProviderOperations(providerID, {
    ...options,
    signal: providerAuth.signal(providerID),
    runAuthTerminal: providerAuth.terminalAvailable() ? (command, args, options) => providerAuth.runTerminal(providerID, command, args, options) : undefined,
    onAuthenticationUrl: (url) => providerAuth.url(providerID, url),
    onAuthenticationOutput: (data) => providerAuth.output(providerID, data),
    onAuthenticationBrowserRequest: (request) => providerAuth.requestBrowser(providerID, request),
  }),
});
const emit = (event) => {
  try {
    persistDurableRuntimeEvent(event, turnStore);
  } catch (error) {
    const failure = {
      type: 'runtime.event.persist.failed',
      sessionId: typeof event?.sessionId === 'string' ? event.sessionId.slice(0, 256) : null,
      eventType: typeof event?.type === 'string' ? event.type.slice(0, 160) : null,
      message: cleanError(error),
    };
    write({ kind: 'event', event: failure });
    remote?.handleRuntimeEvent(failure);
    return;
  }
  runWaits.observe(event);
  if (event?.type === 'run.started' && event.sessionId && event.messageId) {
    turnStore.startRun({
      runId: event.messageId,
      sessionId: event.sessionId,
      sourceSessionId: event.sourceSessionId ?? null,
      projectId: event.projectId ?? null,
    });
  }
  if (event?.type === 'run.finished' && event.sessionId) {
    let queueOwnerSessionId = event.sessionId;
    if (event.messageId) {
      const durableRun = turnStore.getRun(event.messageId);
      queueOwnerSessionId = durableRun?.sourceSessionId ?? durableRun?.sessionId ?? event.sessionId;
      const message = localState?.getMessage?.(event.messageId);
      const status = event.status ?? message?.status ?? 'complete';
      turnStore.finishRun(event.messageId, { status, ...(status === 'error' ? { error: 'Generation failed.' } : {}) });
    }
    queueMicrotask(() => {
      void drainQueued(queueOwnerSessionId);
      if (event.sessionId !== queueOwnerSessionId) void drainQueued(event.sessionId);
    });
  }
  write({ kind: 'event', event });
  remote?.handleRuntimeEvent(event);
};
const tst = new RuntimeTstManager({
  dataDir: join(dataDir, 'tst'),
  resolveProjectForSession: (sessionId) => {
    if (!sessionId) return null;
    const session = localState.getSessionSummary(sessionId);
    if (!session?.projectId) return null;
    const project = localState.getProject(session.projectId);
    if (!project?.canonicalPath) return null;
    return { projectId: project.id, projectRoot: project.canonicalPath };
  },
});
const browserControl = new BrowserControlManager({ emit });
// Private integration requests go to Electron main without storage or remote fan-out.
const desktop = new DesktopHost(event => write({ kind: 'event', event }));
const safari = new SafariApprovalHost(event => write({ kind: 'event', event }));
const appBrowser = new AppBrowserHost({ emit: (event) => write({ kind: 'event', event }) });
const mcp = new McpServerManager({ emit });
const runtimeService = new RuntimeService({ database: receiptDatabase.database, databasePath, dataDir, emit, tst, browserControl, appBrowser, mcp, runState, providerRuntimeManager });
const service = {
  async handle(method, params = {}) {
    const context = tstContext(method, params);
    const result = await tst.runWithProject(context, async () => {
      if (method === 'tst.status') return tst.status;
      if (method === 'tst.graph.locate') return tst.graphLocate(String(params.pattern ?? '').slice(0, 512), typeof params.prefix === 'string' ? params.prefix.slice(0, 512) : undefined, Math.min(12, Math.max(1, Number(params.limit) || 12)));
      if (method === 'tst.graph.refresh') return tst.refreshGraphPaths(Array.isArray(params.paths) ? params.paths.slice(0, 64) : []);
      return runtimeService.handle(method, params);
    });
    if ((method === 'project.remove' || method === 'project.relocate') && params.projectId) await tst.unregisterProject(params.projectId).catch(() => undefined);
    return result;
  },
  async close() { safari.close(); desktop.close(); appBrowser.close(); await Promise.all([runtimeService.close(), tst.close(), browserControl.close(), mcp.close()]); },
};
remote = new RemoteManager({ dataDir, call: (method, params, context) => handle(method, params, context), emit });
const purgeTimer = setInterval(() => {
  void purgeExpiredDeleted();
  void cleanupOwnedProviderSessions(currentProviderConfig ?? {}).catch(() => undefined);
}, DELETED_CHAT_PURGE_INTERVAL_MS);
purgeTimer.unref?.();

// Desktop RPCs exist only on the inherited Electron pipe. RemoteManager
// calls the ordinary runtime dispatcher below and cannot select this route.
async function handleLocal(method, params = {}, context = {}) {
  switch (method) {
    case 'safari-approval.respond': return safari.respond(params);
    case 'session.send': {
      const interactive = supervised && process.platform === 'darwin' && process.env.CUPPET_USER_DATA_DIR &&
        process.env.CUPPET_NONINTERACTIVE !== '1' && process.env.CUPPET_PROVIDER_BENCHMARK !== '1';
      if (!interactive) return handle(method, params, context);
      return handle(method, {
        ...params,
        [localSafariPrompt]: (sessionId, signal) => safari.request({ signal, title: localState.getSessionSummary(sessionId)?.title }),
      }, context);
    }
    case 'desktop.respond': return desktop.respond(params);
    case 'desktop.stop': desktop.stop(params.token); return true;
    case 'desktop.send': {
      const { grant, sessionId, text, attachments, provider } = params;
      if (!boundedId(sessionId)) throw new Error('Desktop use requires a session.');
      return sendCommands.run(sessionId, () => {
        if (runState.isActive(sessionId) || turnStore.hasQueued(sessionId)) throw new Error('Desktop use requires an idle chat.');
        return tst.runWithProject(tstContext(method, { sessionId }), () =>
          runtimeService.send({ sessionId, text, attachments, provider }, { desktop, grant }));
      });
    }
    default: return handle(method, params, context);
  }
}

async function handle(method, params = {}, context = {}) {
  switch (method) {
    case 'status': return buildRuntimeStatus({ call: (name, value) => service.handle(name, value), providerConfig: boundedProvider(params.provider), version: '0.9.0-alpha.1' });
    case 'doctor': return buildRuntimeDoctor({ call: (name, value) => service.handle(name, value), providerConfig: boundedProvider(params.provider), version: '0.9.0-alpha.1' });
    case 'usage.summary': return providerUsageSummary();
    case 'provider.config.sync': return syncProviderConfig(params.provider);
    case 'provider.local.status': return providerControl.localStatus(boundedProviderID(params.providerID));
    case 'provider.local.connect': {
      const providerID = boundedProviderID(params.providerID);
      return providerAuth.connect(providerID, () => providerControl.localConnect(providerID));
    }
    case 'provider.authentication.respond': return providerAuth.respond(String(params.authId ?? ''), params.response);
    case 'provider.authentication.cancel': return providerAuth.cancel(String(params.authId ?? ''));
    case 'provider.local.detect': return providerControl.localDetect(boundedProviderID(params.providerID));
    case 'provider.local.probe': return providerControl.localProbe(boundedProviderID(params.providerID));
    case 'provider.local.update': return providerControl.localUpdate(boundedProviderID(params.providerID));
    case 'provider.models': return providerControl.models(boundedProvider(params.provider), {
      model: typeof params.model === 'string' ? params.model.slice(0, 1000) : '',
      refresh: params.refresh === true,
    });
    case 'integration.browser.status': return browserControl.status();
    case 'integration.browser.connect': return browserControl.connect();
    case 'integration.browser.disconnect': return browserControl.disconnect();
    // Sent by Electron main for the workspace panel's Browser tab. Not part of the remote command allowlist.
    case 'integration.appBrowser.sync': return appBrowser.sync(params);
    case 'integration.appBrowser.respond': return appBrowser.respond(params);
    // MCP server configuration is pushed by the Electron main process (the only holder of the decrypted values) and is
    // kept in memory only. These methods are not part of the remote command allowlist.
    case 'integration.mcp.sync': return mcp.configure(Array.isArray(params.servers) ? params.servers.slice(0, 16) : []);
    case 'integration.mcp.status': return mcp.status();
    case 'integration.mcp.restart': return mcp.restart(boundedId(params.serverId));
    case 'session.list': { await purgeExpiredDeleted(); return service.handle('session.list', params); }
    case 'session.deleted.list': {
      await purgeExpiredDeleted();
      const now = Date.now();
      return localState.listSessions({ archived: true })
        .filter((session) => Number(session.deletedAt) > 0 && now - Number(session.deletedAt) < DELETED_CHAT_RETENTION_MS)
        .map((session) => ({ ...session, purgeAt: Number(session.deletedAt) + DELETED_CHAT_RETENTION_MS }));
    }
    case 'session.edited-files': {
      const sessionId = boundedId(params.sessionId);
      if (!sessionId) throw new Error('sessionId is required');
      const session = localState.getSessionSummary(sessionId);
      if (!session) throw new Error(`unknown session: ${sessionId}`);
      const { files, undone } = await readSessionEdits(dataDir, sessionId);
      return { sessionId, projectId: session.projectId ?? null, files, undone };
    }
    case 'session.queue.list': return turnStore.listQueued(boundedId(params.sessionId));
    case 'session.queue.cancel': {
      const queueId = boundedId(params.queueId);
      const result = turnStore.cancelQueue(queueId);
      if (result) emit({ type: 'queue.cancelled', queueId, sessionId: params.sessionId });
      return { cancelled: result };
    }
    case 'session.run.latest': return turnStore.latestRun(boundedId(params.sessionId));
    case 'project.create-folder': return runReceiptProtectedCommand('project.create-folder', params, context.commandId, () => service.handle('project.create-folder', params));
    case 'session.create': return runReceiptProtectedCommand('session.create', params, context.commandId, () => context.commandId
      ? receiptDatabase.run({ commandId: context.commandId, method: 'session.create' }, () => service.handle('session.create', params))
      : service.handle('session.create', params));
    case 'session.send': {
      const sessionId = boundedId(params.sessionId);
      if (!sessionId) return sendOrQueue(params, context.commandId);
      return sendCommands.run(sessionId, () => sendOrQueue(params, context.commandId));
    }
    case 'session.steer': return runReceiptProtectedCommand('session.steer', params, context.commandId, () => service.handle('session.steer', params));
    case 'session.undo': return runReceiptProtectedCommand('session.undo', params, context.commandId, () => service.handle('session.undo', params));
    case 'session.search': { await purgeExpiredDeleted(); return localState.search(String(params.query ?? '').slice(0, 512), { limit: params.limit, includeArchived: params.includeArchived === true }); }
    case 'session.rename': return renameSession(params);
    case 'session.archive': return archiveSession(params, true);
    case 'session.restore': return archiveSession(params, false);
    case 'session.delete': return deleteSession(params);
    case 'project.rename': return renameProject(params);
    case 'remote.resume': return remote.resume();
    case 'remote.status': return remote.status();
    case 'remote.start': return remote.start({ ...params, provider: boundedProvider(params.provider) });
    case 'remote.stop': return remote.stop();
    case 'remote.invite': return remote.createInvite({ role: params.role === 'viewer' ? 'viewer' : 'trusted', ...(Number.isFinite(params.ttlMs) ? { ttlMs: Math.max(1000, Math.min(Math.trunc(params.ttlMs), 10 * 60_000)) } : {}) });
    case 'remote.devices': return remote.devices();
    case 'remote.revoke': return remote.revoke(String(params.deviceId ?? '').slice(0, 128));
    case 'remote.provider-config': return syncProviderConfig(params.provider);
    default: return service.handle(method, params);
  }
}

async function syncProviderConfig(value) {
  currentProviderConfig = boundedProvider(value);
  void cleanupOwnedProviderSessions(currentProviderConfig).catch(() => undefined);
  const result = await remote.setProviderConfig(currentProviderConfig);
  for (const sessionId of turnStore.queuedSessions()) queueMicrotask(() => void drainQueued(sessionId));
  return result;
}

function tstContext(method, params = {}) {
  const sessionId = boundedId(params.sessionId ?? params.sourceSessionId);
  let projectId = boundedId(params.projectId);
  if (sessionId) {
    const session = localState.getSessionSummary(sessionId);
    if (session?.projectId) projectId = session.projectId;
  }
  if (!projectId && method === 'session.create') projectId = boundedId(params.projectId);
  const project = projectId ? localState.getProject(projectId) : null;
  return { sessionId: sessionId || null, projectId: project?.id ?? (projectId || null), projectRoot: project?.canonicalPath ?? null };
}

function renameSession(params = {}) {
  const sessionId = boundedId(params.sessionId);
  const title = String(params.title ?? '').trim().slice(0, 160);
  if (!sessionId) throw new Error('sessionId is required');
  if (!title) throw new Error('chat title is required');
  const session = localState.renameSession(sessionId, title);
  if (!session) throw new Error(`unknown session: ${sessionId}`);
  emit({ type: 'session.updated', session });
  return session;
}

function archiveSession(params = {}, archived) {
  const sessionId = boundedId(params.sessionId);
  if (!sessionId) throw new Error('sessionId is required');
  const existing = localState.getSessionSummary(sessionId);
  if (!existing) throw new Error(`unknown session: ${sessionId}`);
  if (!archived && existing.deletedAt && Date.now() - Number(existing.deletedAt) >= DELETED_CHAT_RETENTION_MS) {
    throw new Error("This chat's 7-day recovery window has expired.");
  }
  if (!archived && purgingSessions.has(sessionId)) throw new Error('This chat has reached the end of its 7-day recovery window and is being removed.');
  assertSessionIdle(sessionId, archived ? 'archive' : 'restore');
  const session = localState.archiveSession(sessionId, archived);
  emit({ type: archived ? 'session.archived' : 'session.restored', session, sessionId });
  return session;
}

function deleteSession(params = {}) {
  const sessionId = boundedId(params.sessionId);
  if (!sessionId) throw new Error('sessionId is required');
  assertSessionIdle(sessionId, 'delete');
  if (!localState.getSessionSummary(sessionId)) throw new Error(`unknown session: ${sessionId}`);
  const session = localState.trashSession(sessionId);
  const purgeAt = Number(session.deletedAt) + DELETED_CHAT_RETENTION_MS;
  emit({ type: 'session.deleted', sessionId, session, purgeAt });
  return { deleted: true, archived: true, sessionId, deletedAt: session.deletedAt, purgeAt };
}

async function purgeExpiredDeleted(now = Date.now()) {
  if (purgePromise) return purgePromise;
  purgePromise = (async () => {
    const cutoff = now - DELETED_CHAT_RETENTION_MS;
    let purged = 0;
    for (const candidate of localState.listExpiredDeleted(cutoff, 100)) {
      const sessionId = boundedId(candidate.id);
      if (!sessionId || runState.isActive(sessionId) || turnStore.hasQueued(sessionId) || purgingSessions.has(sessionId)) continue;
      const current = localState.getSessionSummary(sessionId);
      if (!current?.deletedAt || current.deletedAt > cutoff) continue;
      purgingSessions.add(sessionId);
      try {
        await service.handle('session.cleanup', { sessionId });
        await purgeSessionArtifacts({ dataDir, sessionId });
        const latest = localState.getSessionSummary(sessionId);
        if (!latest?.deletedAt || latest.deletedAt > cutoff) continue;
        const messageIds = localState.getSessionMessages(sessionId).map((message) => message.id);
        const deleted = localState.deleteSession(sessionId);
        if (!deleted) continue;
        purged += 1;
        emit({
          type: 'session.purged',
          sessionId,
          messageIds,
          preserved: ['tst-memory', 'project-files'],
        });
      } catch (error) {
        emit({ type: 'session.purge.failed', sessionId, message: cleanError(error) });
      } finally {
        purgingSessions.delete(sessionId);
      }
    }
    return { purged, cutoff };
  })().finally(() => { purgePromise = undefined; });
  return purgePromise;
}

function renameProject(params = {}) {
  const projectId = boundedId(params.projectId);
  const name = String(params.name ?? '').trim().slice(0, 120);
  if (!projectId) throw new Error('projectId is required');
  if (!name) throw new Error('project name is required');
  const project = localState.renameProject(projectId, name);
  if (!project) throw new Error(`unknown project: ${projectId}`);
  emit({ type: 'project.updated', project });
  return project;
}

function assertSessionIdle(sessionId, action) {
  if (runState.isActive(sessionId)) throw new Error(`cannot ${action} a chat while it is generating`);
  if (turnStore.hasQueued(sessionId)) throw new Error(`cannot ${action} a chat while it has queued messages`);
}

async function runReceiptProtectedCommand(method, params = {}, commandId = null, execute) {
  const receiptId = typeof commandId === 'string' && commandId ? commandId : null;
  if (!receiptId) return execute();
  const replay = commandReceipts.resolve({ commandId: receiptId, method, params });
  if (replay?.replay) return replay.result;

  const sessionId = boundedId(params.sessionId) || null;
  const begun = commandReceipts.begin({ commandId: receiptId, method, sessionId, params });
  if (!begun.created) return commandReceiptResult(begun.receipt);
  try {
    const result = await execute();
    commandReceipts.accept(receiptId, result);
    return result;
  } catch (error) {
    const receipt = commandReceipts.get(receiptId);
    if (receipt?.state === 'accepted') return commandReceiptResult(receipt);
    commandReceipts.fail(receiptId, error);
    throw error;
  }
}

async function sendOrQueue(params = {}, commandId = null) {
  const sessionId = String(params.sessionId ?? '');
  const receiptId = typeof commandId === 'string' && commandId ? commandId : null;
  if (receiptId) {
    const replay = commandReceipts.resolve({ commandId: receiptId, method: 'session.send', params });
    if (replay?.replay) return replay.result;
  }

  if (params.continueMessageId === undefined && sessionId && runState.isActive(sessionId)) {
    let item;
    let result;
    try {
      localState.transaction(() => {
        if (receiptId) {
          const begun = commandReceipts.begin({ commandId: receiptId, method: 'session.send', sessionId, params });
          if (!begun.created) {
            result = commandReceiptResult(begun.receipt);
            return;
          }
        }
        const queuedCount = turnStore.countQueued(sessionId);
        if (queuedCount >= MAX_QUEUED_TURNS) throw new Error(`session queue is full (${MAX_QUEUED_TURNS} messages)`);
        item = turnStore.enqueue({
          id: `queue_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
          sessionId,
          params: queueSafeSendParams({ ...params, sessionId }),
          queuedAt: Date.now(),
        });
        const position = turnStore.countQueued(sessionId);
        result = { accepted: true, queued: true, sessionId, queueId: item.id, position };
        if (receiptId) commandReceipts.accept(receiptId, result);
      });
      if (item) emit({ type: 'queue.queued', sessionId, queueId: item.id, position: result.position, queuedAt: item.queuedAt });
      return result;
    } catch (error) {
      if (receiptId) commandReceipts.fail(receiptId, error);
      throw error;
    }
  }

  if (receiptId) commandReceipts.begin({ commandId: receiptId, method: 'session.send', sessionId: sessionId || null, params });
  try {
    const execute = () => service.handle('session.send', params);
    const result = receiptId
      ? await receiptDatabase.run({ commandId: receiptId, method: 'session.send', sourceSessionId: sessionId || null }, execute)
      : await execute();
    if (receiptId) commandReceipts.accept(receiptId, result);
    return result;
  } catch (error) {
    if (receiptId) {
      const receipt = commandReceipts.get(receiptId);
      if (receipt?.state === 'accepted') return commandReceiptResult(receipt);
      commandReceipts.fail(receiptId, error);
    }
    throw error;
  }
}

async function drainQueued(ownerSessionId) {
  if (!ownerSessionId || runState.isActive(ownerSessionId, { includeSource: true }) || !currentProviderConfig || localState.hasPendingRateLimit(ownerSessionId)) return;
  const item = turnStore.claimNext(ownerSessionId);
  if (!item) return;
  emit({ type: 'queue.started', sessionId: ownerSessionId, queueId: item.id, queuedAt: item.queuedAt });
  try {
    const params = rehydrateQueuedSendParams(item.params, currentProviderConfig);
    const result = await service.handle('session.send', params);
    turnStore.completeQueue(item.id);
    const runSessionId = result?.sessionId ?? ownerSessionId;
    emit({ type: 'queue.dispatched', sessionId: ownerSessionId, runSessionId, queueId: item.id });
    if (!runState.isActive(runSessionId)) queueMicrotask(() => void drainQueued(ownerSessionId));
  } catch (error) {
    turnStore.failQueue(item.id, error);
    emit({ type: 'queue.failed', sessionId: ownerSessionId, queueId: item.id, message: cleanError(error) });
    queueMicrotask(() => void drainQueued(ownerSessionId));
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', async (line) => {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
    if (!request || typeof request !== 'object' || typeof request.id !== 'string' || typeof request.method !== 'string') throw new Error('invalid runtime request');
  } catch (error) {
    write({ kind: 'protocol-error', error: error instanceof Error ? error.message : String(error) });
    return;
  }
  try {
    const result = await handleLocal(request.method, request.params ?? {}, { commandId: request.id });
    write({ kind: 'response', id: request.id, ok: true, result });
  } catch (error) {
    write({ kind: 'response', id: request.id, ok: false, error: error instanceof Error ? error.message : String(error), code: typeof error?.code === 'string' ? error.code : undefined });
  }
});

let closing;
let parentLost = false;
function onParentLost() {
  if (parentLost) return;
  parentLost = true;
  // There is no supervisor left to enforce the deadline if service.close stalls.
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), 4_000);
  void shutdown();
}

async function shutdown() {
  if (closing) return closing;
  input.close();
  clearInterval(purgeTimer);
  providerAuth.close();
  closing = remote.close().catch(() => undefined)
    .then(() => service.close()).catch(() => undefined)
    .then(() => closeProviderUsageLedger()).catch(() => undefined)
    .then(() => turnStore.close()).catch(() => undefined)
    .then(() => localState.close()).catch(() => undefined)
    .finally(() => {
      // Even process.exit can hang joining native workers. After closing stores
      // and services, bypass that join only when the desktop has disappeared.
      if (parentLost || (supervised && (!process.connected || process.ppid === 1))) {
        process.kill(process.pid, 'SIGKILL');
      } else {
        process.exit(0);
      }
    });
  return closing;
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.stdin.on('end', () => void shutdown());
if (supervised) {
  process.once('disconnect', onParentLost);
  input.on('error', onParentLost);
  process.stdout.on('error', onParentLost);
  if (!process.connected) onParentLost();
}
if (!closing) write({ kind: 'event', event: { type: 'runtime.ready', databasePath } });

function boundedProvider(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const normalized = normalizeProviderConfiguration({
    ...source,
    ...(typeof source.apiKey === 'string' ? { apiKey: source.apiKey.slice(0, 8192) } : {}),
    ...(typeof source.baseUrl === 'string' ? { baseUrl: source.baseUrl.slice(0, 500) } : {}),
    ...(Array.isArray(source.models) ? { models: source.models.slice(0, 512) } : {}),
    ...(Array.isArray(source.integrations) ? { integrations: source.integrations.slice(0, 256) } : {}),
  });
  return normalized;
}

function boundedProviderID(value) {
  const id = typeof value === 'string' ? value.trim().toLowerCase().slice(0, 80) : '';
  if (!id || !/^[a-z0-9._-]+$/.test(id)) throw new Error('A valid provider id is required.');
  return id;
}
function boundedId(value) { return typeof value === 'string' ? value.slice(0, 256) : ''; }
function cleanError(error) {
  return redactCredentials(error).slice(0, 500);
}
