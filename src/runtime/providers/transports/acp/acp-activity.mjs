import { providerActivity } from '../../activity.mjs';
import { redactCredentials } from '../../../credential-sanitization.mjs';

const TERMINAL_STATUSES = new Set(['completed', 'complete', 'failed', 'error', 'cancelled', 'canceled']);
const FAILED_STATUSES = new Set(['failed', 'error']);
const CANCELLED_STATUSES = new Set(['cancelled', 'canceled']);

export class AcpActivityNormalizer {
  #toolStates = new Map();

  normalize(update) {
    const source = record(update);
    const kind = normalizeName(source.sessionUpdate ?? source.type ?? source.kind);
    const meta = record(source._meta);
    const kiro = record(meta.kiro);
    if (kind === 'session_info_update') {
      const contextUsage = kiroContextUsage(kiro);
      if (contextUsage) return providerActivity('activity.usage', { contextUsage });
      const compaction = kiroCompaction(kiro);
      if (compaction) return compaction;
      if (!Object.prototype.hasOwnProperty.call(meta, 'opencode/retry')) return null;
      const retry = record(meta['opencode/retry']);
      const attempt = Number(retry.attempt);
      if (!Number.isInteger(attempt) || attempt < 1) return null;
      const error = record(retry.error);
      const detail = redactCredentials(error.message).slice(0, 300);
      return providerActivity('activity.warning', {
        code: 'provider_retry', attempt, detail,
        message: `OpenCode is retrying the request (attempt ${attempt}).${detail ? ` ${detail}` : ''}`,
      });
    }
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      // Kiro forwards child streams on the parent session ID. The subagent tool update carries its result.
      if (text(kiro.agentSubtaskId)) return null;
      const value = contentText(source.content);
      const type = kind === 'agent_message_chunk' ? 'activity.text.delta' : 'activity.reasoning.delta';
      return value ? providerActivity(type, { text: value }) : null;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') return this.#tool(source);
    if (kind === 'plan' || kind === 'plan_update' || kind === 'plan_updated') {
      const value = contentText(source.content ?? source.plan);
      return value ? providerActivity('activity.plan.updated', { text: value }) : null;
    }
    return null;
  }

  #tool(source) {
    const callId = text(source.toolCallId || source.tool_call_id || source.id);
    if (!callId) return null;
    const status = normalizeName(source.status);
    const previous = this.#toolStates.get(callId);
    let tool = previous?.tool || text(source.title) || text(source.kind) || 'agent-tool';
    if (tool.startsWith('cuppet-runtime_')) tool = tool.slice('cuppet-runtime_'.length);
    const label = text(source.title) || tool;
    const rawInput = source.rawInput ?? source.raw_input ?? source.input;
    const argumentsJson = boundedJson(rawInput && Object.keys(record(rawInput)).length ? rawInput : (previous?.argumentsJson ? JSON.parse(previous.argumentsJson) : rawInput ?? {}), 20_000);
    const details = boundedDetail(source.content ?? source.rawOutput ?? source.raw_output ?? source.output, 8_000);
    const base = { callId, tool, label, ...(argumentsJson ? { argumentsJson } : {}), ...(details ? { details } : {}) };

    if (TERMINAL_STATUSES.has(status)) {
      this.#toolStates.delete(callId);
      return providerActivity('activity.tool.closed', {
        ...base,
        status: CANCELLED_STATUSES.has(status) ? 'cancelled' : FAILED_STATUSES.has(status) ? 'error' : 'success',
      });
    }

    const type = previous ? 'activity.tool.updated' : 'activity.tool.opened';
    this.#toolStates.set(callId, { tool, status, argumentsJson });
    return providerActivity(type, base);
  }
}

function kiroCompaction(meta) {
  if (meta.replay === true || text(meta.agentSubtaskId)) return null;
  switch (meta.kind) {
    case 'summarization_started':
      return providerActivity('activity.status', { code: 'context_compaction_started', message: 'Compacting context…' });
    case 'summarization_completed':
      return providerActivity('activity.status', { code: 'context_compaction_finished', message: 'Context compacted' });
    case 'summarization_failed':
      return providerActivity('activity.status', {
        code: 'context_compaction_finished',
        message: meta.reason === 'canceled' ? 'Context compaction cancelled' : 'Context compaction failed',
      });
    default:
      return null;
  }
}

function kiroContextUsage(meta) {
  if (meta.kind === 'context_usage') {
    const usedPercent = contextPercent(meta.usagePercentage ?? record(meta.contextUsage).usagePercentage);
    return usedPercent === null ? null : { usedPercent };
  }
  if (meta.kind !== 'turn_completion') return null;
  const window = record(record(meta.contextBreakdown).window);
  if (!Number.isSafeInteger(window.sizeTokens) || window.sizeTokens <= 0) return null;
  return { usedPercent: contextPercent(window.usagePercentage), windowTokens: window.sizeTokens };
}

function contextPercent(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function contentText(value) { if (typeof value === 'string') return value; if (Array.isArray(value)) return value.map(contentText).join(''); return typeof value?.text === 'string' ? value.text : ''; }
function boundedDetail(value, limit) { const raw = extractDetailText(value); return tail(raw.trim(), limit); }
function extractDetailText(value) {
  if (typeof value === 'string') return value;
  if (!value) return '';
  if (Array.isArray(value)) {
    const texts = value.map((item) => {
      if (typeof item === 'string') return item;
      if (item?.content) return extractDetailText(item.content);
      if (typeof item?.text === 'string') return item.text;
      return safeJson(item);
    }).filter(Boolean);
    return texts.join('\n');
  }
  if (typeof value === 'object') {
    if (value.content) return extractDetailText(value.content);
    if (typeof value.text === 'string') return value.text;
  }
  return safeJson(value);
}
function boundedJson(value, limit) { return tail(safeJson(value && typeof value === 'object' ? value : { value: String(value ?? '') }), limit); }
function safeJson(value) { try { return JSON.stringify(value); } catch { return ''; } }
function tail(value, limit) { if (!value) return ''; return value.length <= limit ? value : `[Earlier output truncated by Cuppet]\n${value.slice(-limit)}`; }
function normalizeName(value) { return String(value ?? '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[ -]+/g, '_').toLowerCase(); }
function text(value) { return typeof value === 'string' ? value.trim() : ''; }
function record(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
