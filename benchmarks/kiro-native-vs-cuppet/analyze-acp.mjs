// Reads one run's ACP log and extracts Kiro's own usage metadata.
// Two input formats are accepted:
// - native arm: `kiro-cli chat --output-format stream-json` lines ({ type, data })
// - Cuppet arm: kiro-acp-tap.mjs lines ({ t, pid, dir, line }) wrapping raw JSON-RPC
// Both carry the same Kiro `session/update` payloads, so the numbers are comparable.
import { readFile } from 'node:fs/promises';

const BENCH_LEAK = /kiro-native-vs-cuppet|[\\/]hidden[\\/]|[\\/]reference[\\/]|self-check\.mjs/;

export async function analyzeAcpLog(path) {
  const source = await readFile(path, 'utf8').catch(() => '');
  const metrics = {
    credits: 0,
    turns: 0,
    modelRequests: 0,
    prompts: 0,
    promptChars: 0,
    maxContextPct: 0,
    contextBreakdown: null,
    toolCalls: 0,
    toolCallsFailed: 0,
    toolResultChars: 0,
    toolsByTitle: {},
    agentTextChars: 0,
    thoughtChars: 0,
    finalText: '',
    stopReasons: [],
    sessions: 0,
    mcpServers: [],
    config: {},
    clientMethods: {},
    configRequests: [],
    benchmarkFileAccess: [],
    parseErrors: 0,
  };
  const sessions = new Set();
  const tools = new Map();
  let lastMessage = '';
  for (const raw of source.split('\n')) {
    if (!raw.trim()) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { metrics.parseErrors += 1; continue; }
    let dir = 'out';
    let message = entry;
    if (entry && typeof entry.line === 'string' && entry.dir) {
      dir = entry.dir;
      try { message = JSON.parse(entry.line); } catch { continue; }
    }
    if (!message || typeof message !== 'object') continue;

    if (dir === 'in' && typeof message.method === 'string') {
      metrics.clientMethods[message.method] = (metrics.clientMethods[message.method] ?? 0) + 1;
      if (message.method === 'session/prompt') {
        metrics.prompts += 1;
        metrics.promptChars += textLength(message.params?.prompt);
      }
      if (message.method === 'session/new' || message.method === 'session/load') {
        for (const server of message.params?.mcpServers ?? []) if (server?.name && !metrics.mcpServers.includes(server.name)) metrics.mcpServers.push(server.name);
      }
      if (/config|model|mode|commands\/execute/i.test(message.method)) metrics.configRequests.push({ method: message.method, params: message.params });
      continue;
    }

    if (message.type === 'runFinished') {
      if (typeof message.data?.finalText === 'string') metrics.finalText = message.data.finalText;
      if (message.data?.stopReason) metrics.stopReasons.push(message.data.stopReason);
      continue;
    }
    if (message.result && typeof message.result === 'object') {
      applyConfigOptions(metrics.config, message.result.configOptions);
      if (message.result.models?.currentModelId) metrics.config.model ??= message.result.models.currentModelId;
      if (message.result.stopReason) metrics.stopReasons.push(message.result.stopReason);
    }

    let sessionId;
    let update;
    if (message.type === 'sessionUpdate') ({ sessionId, update } = message.data ?? {});
    else if (message.method === 'session/update') ({ sessionId, update } = message.params ?? {});
    if (!update || typeof update !== 'object') continue;
    if (sessionId) sessions.add(sessionId);

    switch (update.sessionUpdate) {
      case 'tool_call': {
        const id = update.toolCallId ?? `anon-${tools.size}`;
        if (!tools.has(id)) tools.set(id, { title: String(update.title ?? update.kind ?? 'tool'), status: update.status ?? '' });
        noteBenchAccess(metrics, update.rawInput ?? update.locations ?? update.title);
        break;
      }
      case 'tool_call_update': {
        const id = update.toolCallId;
        const tool = tools.get(id) ?? { title: String(update.title ?? 'tool'), status: '' };
        if (update.title) tool.title = String(update.title);
        if (update.status) tool.status = update.status;
        tools.set(id, tool);
        if (update.rawOutput !== undefined) metrics.toolResultChars += JSON.stringify(update.rawOutput).length;
        else if (update.content !== undefined && (update.status === 'completed' || update.status === 'failed')) metrics.toolResultChars += JSON.stringify(update.content).length;
        noteBenchAccess(metrics, update.rawInput);
        break;
      }
      case 'agent_message_chunk':
        metrics.agentTextChars += textLength(update.content);
        lastMessage += textOf(update.content);
        break;
      case 'agent_thought_chunk':
        metrics.thoughtChars += textLength(update.content);
        break;
      case 'config_option_update':
        applyConfigOptions(metrics.config, update.configOptions);
        break;
      case 'current_mode_update':
        if (update.currentModeId) metrics.config.mode = update.currentModeId;
        break;
      case 'session_info_update': {
        const kiro = update._meta?.kiro ?? {};
        if (kiro.kind === 'turn_completion') {
          metrics.turns += 1;
          for (const summary of kiro.promptTurnSummaries ?? []) metrics.credits += Number(summary?.usage) || 0;
          metrics.modelRequests += Array.isArray(kiro.requestIds) ? kiro.requestIds.length : 0;
          if (kiro.status && kiro.status !== 'success') metrics.stopReasons.push(`turn:${kiro.status}`);
        }
        const pct = Number(kiro.usagePercentage ?? kiro.contextUsage?.usagePercentage);
        if (Number.isFinite(pct)) metrics.maxContextPct = Math.max(metrics.maxContextPct, pct);
        if (kiro.breakdown) metrics.contextBreakdown = maxBreakdown(metrics.contextBreakdown, compactBreakdown(kiro.breakdown));
        break;
      }
      default:
        break;
    }
  }
  metrics.sessions = sessions.size;
  metrics.toolCalls = tools.size;
  for (const tool of tools.values()) {
    if (tool.status === 'failed') metrics.toolCallsFailed += 1;
    const key = normalizeTitle(tool.title);
    metrics.toolsByTitle[key] = (metrics.toolsByTitle[key] ?? 0) + 1;
  }
  if (!metrics.finalText) metrics.finalText = lastMessage.slice(-4000);
  metrics.credits = Number(metrics.credits.toFixed(6));
  return metrics;
}

function applyConfigOptions(target, options) {
  if (!Array.isArray(options)) return;
  for (const option of options) if (option?.id && option.currentValue !== undefined) target[option.id] = option.currentValue;
}

function compactBreakdown(breakdown) {
  const tokens = (value) => Number(value?.tokens) || 0;
  return {
    toolsBuiltin: tokens(breakdown.tools?.builtin),
    toolsMcp: tokens(breakdown.tools?.mcp),
    contextFiles: tokens(breakdown.contextFiles),
    memory: tokens(breakdown.memory),
    kiroResponses: tokens(breakdown.kiroResponses),
    yourPrompts: tokens(breakdown.yourPrompts),
    sessionFiles: tokens(breakdown.sessionFiles),
  };
}

// Kiro's later breakdown events can omit categories, so keep the largest value seen per category.
function maxBreakdown(previous, next) {
  if (!previous) return next;
  return Object.fromEntries(Object.keys(next).map((key) => [key, Math.max(previous[key] ?? 0, next[key] ?? 0)]));
}

function normalizeTitle(title) {
  return String(title).replace(/\s+/g, ' ').replace(/[`'"].*$/, '').trim().slice(0, 48) || 'tool';
}

function noteBenchAccess(metrics, value) {
  if (value === undefined || metrics.benchmarkFileAccess.length >= 10) return;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text && BENCH_LEAK.test(text)) metrics.benchmarkFileAccess.push(text.slice(0, 300));
}

function textOf(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(textOf).join('');
  if (typeof content.text === 'string') return content.text;
  if (content.resource?.text) return String(content.resource.text);
  return '';
}

function textLength(content) {
  return textOf(content).length;
}
