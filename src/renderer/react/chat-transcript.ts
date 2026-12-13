import type { MessageActivity, RuntimeEvent } from '../types';
import type { ProviderContextUsage } from '../../shared/runtime-contracts';

const MAX_ITEMS_PER_MESSAGE = 120;
// Edit and write calls are kept past the item limit, up to this many, so the Changes tab and
// the diff modal still have every diff of a long turn. Older reads, searches and thoughts go first.
const MAX_EDIT_ITEMS_PER_MESSAGE = 400;
// Other items kept when a turn has more edits than the item limit, so the latest activity still shows.
const MIN_OTHER_ITEMS_PER_MESSAGE = 40;

export type TranscriptReasoning = {
  id: string;
  type: 'reasoning';
  text: string;
  sequence: number;
  endSequence?: number;
  kind?: 'commentary';
  startedAt?: number;
  completedAt?: number;
};

export type TranscriptTool = {
  id: string;
  type: 'tool';
  status: 'running' | 'complete' | 'error';
  tool: string;
  argumentsJson: string;
  details?: string;
  sequence: number;
  startedAt?: number;
  completedAt?: number;
  /** The provider and execution adapter can report the same tool with different call ids. */
  providerCallId?: string;
  executionCallId?: string;
  /** The runtime's tool execution id, when the call ran through Cuppet's tool runtime. */
  executionId?: string;
  /** Browser screenshots the runtime stored for this call, loaded with sessions.toolImage. */
  imageCount?: number;
  /** The result can arrive several events after the tool first appeared in the trace. */
  imageSequence?: number;
};

export type TranscriptStatus = { id: string; type: 'status'; text: string; sequence: number; code?: string };
export type TranscriptItem = TranscriptReasoning | TranscriptTool | TranscriptStatus;
export type ContextUsage = ProviderContextUsage & { sequence: number };
export type ContextCompaction = { text: string; pending: boolean; sequence: number };
export type TranscriptMessageState = {
  items: TranscriptItem[];
  preview: string;
  content?: string;
  completedAt?: number;
  contextUsage?: ContextUsage;
  compaction?: ContextCompaction;
};
export type TranscriptState = Record<string, TranscriptMessageState>;

export function hydrateTranscript(rows: MessageActivity[] = []): TranscriptState {
  let state: TranscriptState = {};
  for (const row of rows.slice().sort(compareActivityRows)) {
    state = reduceTranscriptEvent(state, {
      type: 'runtime.activity',
      messageId: row.messageId,
      source: row.source,
      sequence: row.sequence,
      createdAt: row.createdAt,
      activity: row.activity,
    });
  }
  return state;
}

export function mergeTranscriptState(live: TranscriptState, durable: TranscriptState): TranscriptState {
  const next: TranscriptState = { ...live };
  for (const [messageId, persisted] of Object.entries(durable)) {
    const current = live[messageId];
    if (!current) {
      next[messageId] = persisted;
      continue;
    }
    const byId = new Map<string, TranscriptItem>();
    // A window that joined mid-call can know just the execution id. History may
    // instead use the earlier provider event as the same tool's row id.
    const executions = new Map<string, TranscriptTool>();
    for (const item of persisted.items) {
      byId.set(item.id, item);
      if (item.type === 'tool' && item.executionId) executions.set(item.executionId, item);
    }
    for (const item of current.items) {
      const durableItem = byId.get(item.id) ?? (item.type === 'tool' && item.executionId ? executions.get(item.executionId) : undefined);
      if (!durableItem) {
        byId.set(item.id, item);
        continue;
      }
      if (item.type === 'reasoning' && durableItem.type === 'reasoning') {
        const liveEnd = item.endSequence ?? item.sequence;
        const durableEnd = durableItem.endSequence ?? durableItem.sequence;
        const latest = liveEnd > durableEnd || item.text.length > durableItem.text.length ? item : durableItem;
        byId.set(item.id, { ...latest, completedAt: latest.completedAt ?? item.completedAt ?? durableItem.completedAt });
      } else if (item.type === 'tool' && durableItem.type === 'tool') {
        if (item.status !== 'running' && durableItem.status === 'running') {
          byId.set(durableItem.id, { ...durableItem, ...item, id: durableItem.id, sequence: durableItem.sequence });
        }
      }
    }
    const liveUsage = current.contextUsage;
    const durableUsage = persisted.contextUsage;
    const contextUsage = liveUsage && (!durableUsage || liveUsage.sequence >= durableUsage.sequence)
      ? mergeContextUsage(durableUsage, liveUsage)
      : durableUsage && mergeContextUsage(liveUsage, durableUsage);
    const compaction = (persisted.compaction?.sequence ?? -1) > (current.compaction?.sequence ?? -1)
      ? persisted.compaction : current.compaction;
    next[messageId] = {
      ...current,
      items: current.completedAt
        ? completeReasoning(boundItems(orderedTranscriptItems([...byId.values()])), current.completedAt)
        : boundItems(orderedTranscriptItems([...byId.values()])),
      preview: current.preview,
      ...(contextUsage ? { contextUsage } : {}),
      ...(compaction ? { compaction } : {}),
    };
  }
  return next;
}

export function reduceTranscriptEvent(state: TranscriptState, event: RuntimeEvent): TranscriptState {
  if (!event || typeof event !== 'object') return state;
  const messageId = text(event.messageId);
  if (!messageId) return state;
  const createdAt = Number(event.createdAt) || Date.now();

  if (event.type === 'message.preview') {
    return updateMessageState(state, messageId, (current) => {
      if (current.completedAt) return current;
      let content = typeof event.content === 'string' ? event.content : current.preview;
      if (typeof event.delta === 'string' && Number.isSafeInteger(event.seq)) {
        const end = Number(event.seq);
        const start = end - event.delta.length;
        if (start < 0 || end <= content.length || start > content.length) return current;
        content += event.delta.slice(content.length - start);
      }
      const items = content ? completeReasoning(current.items, createdAt) : current.items;
      if (current.preview === content && items === current.items) return current;
      return { ...current, items, preview: content };
    });
  }

  if (event.type === 'message.delta') {
    return updateMessageState(state, messageId, (current) => {
      if (current.completedAt) return current;
      const snapshot = typeof event.content === 'string' ? event.content : current.content;
      if (snapshot === undefined || typeof event.delta !== 'string' || !Number.isSafeInteger(event.seq)) {
        const items = completeReasoning(current.items, createdAt);
        return current.preview || items !== current.items ? { ...current, items, preview: '' } : current;
      }
      const content = (current.content?.length ?? 0) > snapshot.length ? current.content! : snapshot;
      const end = Number(event.seq), start = end - event.delta.length;
      if (start < 0 || start > content.length) return current;
      const next = end > content.length ? content + event.delta.slice(content.length - start) : content;
      const items = completeReasoning(current.items, createdAt);
      return current.preview || items !== current.items || current.content !== next ? { ...current, items, preview: '', content: next } : current;
    });
  }

  if (event.type === 'message.completed') {
    return updateMessageState(state, messageId, (current) => {
      const completedAt = Number(event.message?.updatedAt) || createdAt;
      const items = completeReasoning(current.items, completedAt);
      if (!current.preview && current.content === undefined && current.completedAt === completedAt && items === current.items) return current;
      const { content: _content, ...rest } = current;
      return { ...rest, items, preview: '', completedAt };
    });
  }

  if (event.type !== 'runtime.activity') return state;
  const activity = record(event.activity);
  const activityType = text(activity.type);
  if (!activityType) return state;
  const sequence = finiteSequence(event.sequence);

  if (event.source === 'provider' && activityType === 'activity.text.delta') {
    return updateMessageState(state, messageId, (current) => {
      const items = completeReasoning(current.items, createdAt);
      return items === current.items ? current : { ...current, items };
    });
  }

  if (event.source === 'provider' && activityType === 'activity.warning'
    && (activity.code === 'provider_retry' || activity.code === 'provider_turn_limit')) {
    const message = text(activity.message);
    if (!message) return state;
    return updateMessageState(state, messageId, (current) => {
      const resolvedSequence = sequence ?? nextSequence(current.items);
      const id = `status-${resolvedSequence}`;
      if (current.items.some((item) => item.id === id)) return current;
      return { ...current, items: boundItems([...current.items, { id, type: 'status', text: message, sequence: resolvedSequence, code: activity.code }]) };
    });
  }

  if (event.source === 'provider' && activityType === 'activity.status'
    && (activity.code === 'context_compaction_started' || activity.code === 'context_compaction_finished')) {
    const message = text(activity.message);
    if (!message) return state;
    return updateMessageState(state, messageId, (current) => {
      const previousSequence = current.compaction?.sequence ?? -1;
      const nextSequence = sequence ?? previousSequence + 1;
      if (nextSequence <= previousSequence) return current;
      return { ...current, compaction: { text: message, pending: activity.code === 'context_compaction_started', sequence: nextSequence } };
    });
  }

  if (event.source === 'provider' && activityType === 'activity.usage') {
    const usage = contextUsageReading(activity.contextUsage);
    if (!usage) return state;
    return updateMessageState(state, messageId, (current) => {
      const previous = current.contextUsage;
      const usageSequence = sequence ?? (previous?.sequence ?? -1) + 1;
      if (previous && usageSequence < previous.sequence) return current;
      return { ...current, contextUsage: mergeContextUsage(previous, { ...usage, sequence: usageSequence }) };
    });
  }

  if (event.source === 'provider' && activityType === 'activity.reasoning.delta') {
    let segment = typeof activity.text === 'string' ? activity.text : '';
    if (!segment) return state;
    if (activity.kind === 'commentary' && segment.includes('<relevant_file_ranking>')) {
      // Older Kiro chats stored context-gatherer results as parent commentary.
      segment = segment.replace(/<result>\s*<answer>[\s\S]*?<\/answer>\s*<search_summary>[\s\S]*?<\/search_summary>\s*<relevant_files>[\s\S]*?<\/relevant_file_ranking>\s*<\/result>/g, '');
      if (!segment.trim()) return state;
    }
    return updateMessageState(state, messageId, (current) => {
      const items = appendReasoning(current.items, segment, sequence, {
        startedAt: Number(activity.startedAt) || createdAt,
        ...(Number(activity.completedAt) > 0 ? { completedAt: Number(activity.completedAt) } : {}),
        ...(activity.kind === 'commentary' ? { kind: 'commentary' as const } : {}),
      });
      return items === current.items ? current : { ...current, items };
    });
  }

  if ((event.source === 'execution' && activityType.startsWith('activity.tool.')) || (event.source === 'provider' && activityType.startsWith('activity.tool.'))) {
    const source = event.source;
    return updateMessageState(state, messageId, (current) => ({
      ...current,
      items: updateTool(completeReasoning(current.items, createdAt), activity, source, sequence, createdAt),
    }));
  }

  return state;
}

function mergeContextUsage(previous: ContextUsage | undefined, latest: ContextUsage): ContextUsage {
  if (previous && 'usedPercent' in previous && 'usedPercent' in latest) {
    return { ...previous, ...latest, usedPercent: latest.usedPercent ?? previous.usedPercent };
  }
  return latest;
}

function contextUsageReading(value: unknown): ProviderContextUsage | null {
  const { usedTokens, windowTokens, usedPercent, estimated } = record(value);
  const hasWindow = Number.isFinite(windowTokens) && windowTokens > 0;
  if (hasWindow && Number.isFinite(usedTokens) && usedTokens >= 0) {
    return { usedTokens, windowTokens, ...(estimated === true ? { estimated: true } : {}) };
  }
  if (Number.isFinite(usedPercent) && usedPercent >= 0) {
    return { usedPercent, ...(hasWindow ? { windowTokens } : {}) };
  }
  return hasWindow && usedPercent === null ? { usedPercent, windowTokens } : null;
}

export function orderedTranscriptItems(items: TranscriptItem[] = []) {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => compareSequence(a.item.sequence, b.item.sequence) || a.index - b.index)
    .map(({ item }) => item);
}

function appendReasoning(items: TranscriptItem[], segment: string, sequence: number | null, timing: Pick<TranscriptReasoning, 'kind' | 'startedAt' | 'completedAt'>): TranscriptItem[] {
  const ordered = orderedTranscriptItems(items);
  const last = ordered.at(-1);
  if (last?.type === 'reasoning' && last.kind === timing.kind && !last.completedAt && reasoningCanMerge(last, sequence)) {
    const textValue = sequence === null ? mergeReasoningText(last.text, segment)
      : sequence <= (last.endSequence ?? last.sequence) ? last.text : last.text + segment;
    if (textValue === last.text) return items;
    return boundItems(items.map((item) => item.id === last.id && item.type === 'reasoning' ? {
      ...item,
      text: textValue,
      endSequence: sequence ?? item.endSequence ?? item.sequence,
      ...(timing.completedAt ? { completedAt: timing.completedAt } : {}),
    } : item));
  }
  const resolvedSequence = sequence ?? nextSequence(items);
  return boundItems([
    ...completeReasoning(items, timing.startedAt ?? Date.now()),
    {
      id: `reason-${resolvedSequence}-${items.length}`,
      type: 'reasoning',
      text: segment,
      sequence: resolvedSequence,
      endSequence: resolvedSequence,
      ...timing,
    },
  ]);
}

function completeReasoning(items: TranscriptItem[], completedAt: number): TranscriptItem[] {
  if (!items.some((item) => item.type === 'reasoning' && !item.completedAt)) return items;
  return items.map((item) => item.type === 'reasoning' && !item.completedAt
    ? { ...item, completedAt: Math.max(item.startedAt ?? completedAt, completedAt) }
    : item);
}

function reasoningCanMerge(last: TranscriptReasoning, sequence: number | null) {
  if (sequence === null) return true;
  const end = finiteSequence(last.endSequence) ?? finiteSequence(last.sequence);
  return end === null || sequence >= end;
}

function updateTool(items: TranscriptItem[], activity: Record<string, any>, source: 'execution' | 'provider', sequence: number | null, createdAt: number): TranscriptItem[] {
  const callId = text(activity.callId);
  const executionId = text(activity.executionId);
  const toolName = text(activity.tool);
  const sourceKey = source === 'execution' ? 'executionCallId' : 'providerCallId';
  // Match the runtime result first. Parallel calls can share a tool name and start in a
  // different order. Only pair by name when bridging two different event sources.
  let existingIndex = executionId ? items.findIndex(item => item.type === 'tool' && item.executionId === executionId) : -1;
  if (existingIndex < 0 && callId) {
    existingIndex = items.findIndex(item => item.type === 'tool' &&
      (!executionId || !item.executionId) &&
      (item.id === callId || item.providerCallId === callId || item.executionCallId === callId));
  }
  if (existingIndex < 0 && toolName !== 'cuppet_subagent') {
    existingIndex = items.findIndex(item => item.type === 'tool' && item.status === 'running' &&
      item.tool === toolName && !item[sourceKey] && !(source === 'execution' && item.executionId));
  }
  const existing = existingIndex >= 0 ? items[existingIndex] as TranscriptTool : null;
  const tool = toolName || existing?.tool || 'agent-tool';
  const argumentsJson = typeof activity.argumentsJson === 'string' && activity.argumentsJson !== '{}'
    ? activity.argumentsJson
    : existing?.argumentsJson ?? (typeof activity.argumentsJson === 'string' ? activity.argumentsJson : '{}');
  const closed = activity.type === 'activity.tool.closed';
  const status: TranscriptTool['status'] = closed ? (activity.status === 'success' ? 'complete' : 'error') : 'running';
  const patch: TranscriptTool = {
    id: existing?.id ?? (executionId || callId || `tool-${sequence ?? nextSequence(items)}`),
    type: 'tool',
    status,
    tool,
    argumentsJson,
    sequence: existing?.sequence ?? sequence ?? nextSequence(items),
    startedAt: existing?.startedAt ?? (Number(activity.startedAt) || createdAt),
    ...(closed ? { completedAt: Number(activity.completedAt) || createdAt } : {}),
    ...(typeof activity.details === 'string' && activity.details ? { details: activity.details } : existing?.details ? { details: existing.details } : {}),
    ...(existing?.providerCallId ? { providerCallId: existing.providerCallId } : {}),
    ...(existing?.executionCallId ? { executionCallId: existing.executionCallId } : {}),
    ...(callId ? { [sourceKey]: callId } : {}),
    ...(executionId || existing?.executionId ? { executionId: executionId || existing?.executionId } : {}),
    ...(Number.isSafeInteger(activity.imageCount) && activity.imageCount > 0
      ? { imageCount: Math.min(activity.imageCount, 8), imageSequence: sequence ?? nextSequence(items) }
      : existing?.imageCount ? { imageCount: existing.imageCount, imageSequence: existing.imageSequence } : {}),
  };
  if (existingIndex < 0) return boundItems([...items, patch]);
  const next = [...items];
  next[existingIndex] = patch;
  return boundItems(next);
}

function updateMessageState(state: TranscriptState, messageId: string, updater: (value: TranscriptMessageState) => TranscriptMessageState) {
  const current = state[messageId] ?? { items: [], preview: '' };
  const next = updater(current);
  if (next === current) return state;
  return { ...state, [messageId]: next };
}

function boundItems(items: TranscriptItem[]) {
  if (items.length <= MAX_ITEMS_PER_MESSAGE) return items;
  const ordered = orderedTranscriptItems(items);
  const edits = ordered.filter(isEditItem);
  if (!edits.length) return ordered.slice(-MAX_ITEMS_PER_MESSAGE);
  const keptEdits = new Set(edits.slice(-MAX_EDIT_ITEMS_PER_MESSAGE));
  const others = ordered.filter((item) => !isEditItem(item));
  const room = Math.max(MIN_OTHER_ITEMS_PER_MESSAGE, MAX_ITEMS_PER_MESSAGE - keptEdits.size);
  const keptOthers = new Set(others.slice(-room));
  return ordered.filter((item) => keptEdits.has(item) || keptOthers.has(item));
}

/** A tool call that may have changed a file, so its diff must survive the item limit. */
function isEditItem(item: TranscriptItem) {
  if (item.type !== 'tool' || item.status === 'error') return false;
  return isEditToolName(item.tool) || Boolean(item.details?.includes('--- ') && item.details.includes('+++ '));
}

// The edit and write kinds of classifyTool in trace-summary.ts. Kept here because this module
// is also loaded directly by Node in tests, where it cannot import other renderer modules.
function isEditToolName(toolName: string) {
  const name = toolName.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split(/[.:/]/).at(-1) ?? '';
  if (/(^|[_-])read($|[_-])/.test(name) || /search|grep|find|explore|locate|glob/.test(name)) return false;
  return /(^|[_-])(edit|patch|diff|write|create)($|[_-])/.test(name);
}

function mergeReasoningText(previous: string, incoming: string) {
  if (!previous) return incoming;
  if (!incoming) return previous;
  if (incoming.startsWith(previous)) return incoming;
  return `${previous}${incoming}`;
}

function nextSequence(items: TranscriptItem[]) {
  let max = -1;
  for (let index = 0; index < items.length; index += 1) {
    const sequence = finiteSequence(items[index]?.sequence);
    const item = items[index];
    max = Math.max(max, sequence ?? index, item.type === 'tool' ? item.imageSequence ?? -1 : -1);
  }
  return max + 1;
}

function compareActivityRows(left: MessageActivity, right: MessageActivity) {
  const messageCompare = text(left.messageId).localeCompare(text(right.messageId));
  if (messageCompare) return messageCompare;
  const sequenceCompare = compareSequence(left.sequence, right.sequence);
  if (sequenceCompare) return sequenceCompare;
  return Number(left.createdAt ?? 0) - Number(right.createdAt ?? 0);
}

function compareSequence(left: unknown, right: unknown) {
  const a = finiteSequence(left);
  const b = finiteSequence(right);
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

function finiteSequence(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function record(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

export function formatWorkedDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    return `${totalMinutes}m ${totalSeconds % 60}s`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  return `${totalHours}h ${totalMinutes % 60}m`;
}
