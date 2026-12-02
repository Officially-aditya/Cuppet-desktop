import { tmpdir } from 'node:os';
import { kiroAcpExtensionMethods, localCliDescriptor } from './local-cli-descriptors.mjs';
import { localCliEnvironment, resolveLocalCliExecutable } from './local-cli-environment.mjs';
import { emptyPlanUsage, normalizeKiroPlanUsage, record, text } from './plan-usage-normalizers.mjs';
import { providerSessionScope, providerSessionStore } from './providers/session-store.mjs';
import { AcpProcess } from './providers/transports/acp/acp-process.mjs';
import { AcpRpcChannel } from './providers/transports/acp/acp-rpc.mjs';
import { isAcpAuthenticationRequired } from './providers/transports/acp/acp-session.mjs';

const ACCOUNT_USAGE_METHOD = '_kiro/account/getUsage';
const REQUEST_TIMEOUT_MS = 10_000;

export async function readKiroPlanUsage(options = {}) {
  const descriptor = localCliDescriptor('kiro');
  const configuration = record(options.configuration);
  const env = localCliEnvironment({ ...(options.env ?? process.env), ...record(configuration.cliEnv) }, { home: options.home });
  const requested = text(configuration.cliCommand, 1_000) || text(env[descriptor.envOverride], 1_000) || descriptor.command;
  const command = resolveLocalCliExecutable(requested, env, { environment: env });
  const args = Array.isArray(configuration.cliArgs) && configuration.cliArgs.length
    ? configuration.cliArgs.map(String)
    : descriptor.args;
  const launch = { command, args, cwd: tmpdir(), env, label: descriptor.label };
  const settings = { ...options, cleanupKiroSessions: options.cleanupKiroSessions ?? descriptor.cleanupSessions };
  try {
    const report = await queryKiroUsage(launch, settings);
    if (report) return report;
    // Some V3 builds leave account usage in the V2 /usage command.
    return await queryKiroUsage({ ...launch, args: legacyArguments(args) }, settings, { legacyOnly: true })
      ?? unavailableUsage();
  } catch (error) {
    if (error?.code === 'PROVIDER_EXECUTABLE_MISSING') {
      return emptyPlanUsage('kiro', 'unavailable', 'Kiro CLI is unavailable. Connect Kiro in Settings → Platform.');
    }
    if (isAcpAuthenticationRequired(error)) {
      return emptyPlanUsage('kiro', 'signed-out', 'Connect Kiro in Settings → Platform to view plan usage.');
    }
    throw error;
  }
}

async function queryKiroUsage(launch, options, { legacyOnly = false } = {}) {
  const client = (options.createKiroClient ?? createClient)(launch);
  let sessionStore;
  let ownedSession;
  try {
    await client.ready();
    const initialized = await client.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'Cuppet Desktop', version: '0.9.0-alpha.1' },
    }, REQUEST_TIMEOUT_MS);
    const extensions = kiroAcpExtensionMethods(initialized);
    if (extensions) {
      if (legacyOnly || !extensions.includes(ACCOUNT_USAGE_METHOD)) return null;
      try {
        const result = await client.request(ACCOUNT_USAGE_METHOD, {}, REQUEST_TIMEOUT_MS);
        return usageReport(result);
      } catch (error) {
        if (error?.rpcCode === -32601) return null;
        throw error;
      }
    }

    sessionStore = options.sessionStore ?? providerSessionStore();
    const usageAdvertised = watchLegacyUsageCommand(client);
    const { sessionId } = await client.request('session/new', { cwd: launch.cwd, mcpServers: [] }, REQUEST_TIMEOUT_MS);
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('Kiro ACP did not return a session ID.');
    try {
      ownedSession = sessionStore.track({
        providerID: 'kiro', scope: providerSessionScope('kiro', launch.command, launch.env), sessionId, cwd: launch.cwd,
      });
    } catch (error) {
      ownedSession = error.ownedProviderSession;
      throw error;
    }
    if (!await usageAdvertised(sessionId)) return unavailableUsage();

    try {
      const result = await client.request('_kiro.dev/commands/execute', {
        sessionId, command: { command: 'usage', args: {} },
      }, REQUEST_TIMEOUT_MS);
      return usageReport(result);
    } catch (error) {
      if (error?.rpcCode === -32601) return unavailableUsage();
      throw error;
    }
  } finally {
    let closeError;
    try { await client.close(); } catch (error) { closeError = error; }
    if (ownedSession) {
      try {
        sessionStore.release(ownedSession);
        if (closeError) throw closeError;
        await options.cleanupKiroSessions({ command: launch.command, environment: launch.env, records: [ownedSession] });
        sessionStore.complete(ownedSession);
      } catch (error) {
        try { sessionStore.defer(ownedSession, error); } catch {}
      }
    }
  }
}

function watchLegacyUsageCommand(client) {
  const advertised = new Map();
  let sessionId;
  const { promise, resolve } = Promise.withResolvers();
  client.setNotificationHandler(({ method, params }) => {
    if (method !== '_kiro.dev/commands/available' || typeof params?.sessionId !== 'string' || !Array.isArray(params.commands)) return;
    const hasUsage = params.commands.some(item => item?.name === '/usage' || item?.name === 'usage');
    if (sessionId === params.sessionId) resolve(hasUsage);
    else if (!sessionId && advertised.size < 32) advertised.set(params.sessionId, hasUsage);
  });
  return async (id) => {
    sessionId = id;
    if (advertised.has(id)) return advertised.get(id);
    const timer = setTimeout(resolve, 3_000, false);
    try { return await promise; } finally { clearTimeout(timer); }
  };
}

function usageReport(value) {
  const response = record(value);
  if (response.success === false) throw new Error(text(response.message, 400) || 'Kiro could not read plan usage.');
  return normalizeKiroPlanUsage(response.data ?? response);
}

function unavailableUsage() {
  return emptyPlanUsage('kiro', 'unavailable', 'This Kiro CLI does not expose plan usage to Cuppet. Check /usage in Kiro.');
}

function legacyArguments(args) {
  const result = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (/^--(?:agent-engine|auth-method|authMethod)$/.test(arg)) {
      index += 1;
      continue;
    }
    if (!/^--(?:agent-engine|auth-method|authMethod)=/.test(arg)) result.push(arg);
  }
  return [...result, '--agent-engine=v2'];
}

function createClient(launch) {
  return new AcpRpcChannel({ processHandle: new AcpProcess(launch), label: launch.label });
}
