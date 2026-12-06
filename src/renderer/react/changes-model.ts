import type { RuntimeEvent } from '../types';
import { mergeParsedFiles, parseDiff, type DiffFile, type ParsedFileDiff } from './diff-parse';
import { classifyTool } from './trace-summary';
import type { TurnDiff } from './turn-diff';

/** One entry from `sessions.editedFiles`, the runtime's per-session mutation journal. */
export type EditedFileEvent = {
  path: string;
  tool?: string;
  updatedAt?: number;
  kind?: string;
  mutationId?: string | null;
  executionId?: string | null;
};

/** A journaled edit that was undone, from the `undone` list of `sessions.editedFiles`. */
export type UndoneEditEvent = {
  path: string;
  undoneAt?: number;
  executionId?: string | null;
};

/** One turn's diffs, with when its last edit finished (unknown while one is still running). */
export type ChangeTurn = TurnDiff & { completedAt?: number };

export type ChangeEntry = ParsedFileDiff & {
  /** Tools that changed the file, as recorded by the mutation journal. */
  tools: string[];
  updatedAt: number;
  /** Changed by a shell command: the journal has the path but no diff of the content. */
  shell: boolean;
};

export type ChangesModel = {
  entries: ChangeEntry[];
  additions: number;
  deletions: number;
  /** A shell command changed files, so tracked edits may not be the whole story. */
  shellChanges: boolean;
  /** Entries the journal lists but for which no loaded turn has a diff. */
  missingDiffs: number;
};

/** A turn the user asked to inspect, from the "N files modified" card in the chat. */
export type ChangesFocus = TurnDiff & {
  id: number;
  sessionId: string;
  path?: string;
};

const SHELL_TOOLS = new Set(['bash', 'cuppet_execute', 'package_dmg']);

export function isShellEdit(event: Pick<EditedFileEvent, 'tool' | 'kind'>): boolean {
  return event.kind === 'barrier' || SHELL_TOOLS.has(String(event.tool ?? '').trim().toLowerCase());
}

/**
 * Makes trace paths comparable with journal paths, which are project-relative with forward slashes.
 * Windows roots (`C:\...` or `\\server\share`) are matched without regard to case, because tools
 * report the same folder as `C:\Work` and `c:\work`.
 */
export function normalizeChangePath(path: string, projectRoot?: string | null): string {
  let value = String(path ?? '').trim().replaceAll('\\', '/');
  const root = String(projectRoot ?? '').trim().replaceAll('\\', '/').replace(/\/+$/, '');
  const prefix = `${root}/`;
  const windowsRoot = /^(?:[A-Za-z]:\/|\/\/)/.test(prefix);
  if (root && (windowsRoot ? value.toLowerCase().startsWith(prefix.toLowerCase()) : value.startsWith(prefix))) value = value.slice(prefix.length);
  return value.replace(/^(\.\/)+/, '');
}

/** What a screen reader says for a changed file in the Changes tab. */
export function changeEntryLabel(entry: Pick<ChangeEntry, 'path' | 'oldPath' | 'status' | 'binary' | 'additions' | 'deletions' | 'shell'>): string {
  const parts = [entry.path, entry.oldPath ? `${entry.status} from ${entry.oldPath}` : entry.status];
  if (entry.binary) parts.push('binary');
  if (entry.additions) parts.push(`${entry.additions} ${entry.additions === 1 ? 'line' : 'lines'} added`);
  if (entry.deletions) parts.push(`${entry.deletions} ${entry.deletions === 1 ? 'line' : 'lines'} removed`);
  if (entry.shell) parts.push('changed by a shell command');
  return parts.join(', ');
}

/** Accepts the runtime's `{ files }` reply as well as a bare array. */
export function editedFileEvents(value: unknown): EditedFileEvent[] {
  const list = Array.isArray(value) ? value : value && typeof value === 'object' && Array.isArray((value as { files?: unknown }).files) ? (value as { files: unknown[] }).files : [];
  return list.filter((item): item is EditedFileEvent => Boolean(item) && typeof (item as EditedFileEvent).path === 'string' && Boolean((item as EditedFileEvent).path));
}

/** The `undone` list of the runtime's `sessions.editedFiles` reply. */
export function undoneEditEvents(value: unknown): UndoneEditEvent[] {
  const list = value && typeof value === 'object' && Array.isArray((value as { undone?: unknown }).undone) ? (value as { undone: unknown[] }).undone : [];
  return list.filter((item): item is UndoneEditEvent => Boolean(item) && typeof (item as UndoneEditEvent).path === 'string' && Boolean((item as UndoneEditEvent).path));
}

/**
 * Tool calls whose journaled edits were all undone. Their items are left out of the turn diffs.
 * A call that still has an applied edit is kept.
 */
export function undoneExecutionIds(edits: readonly EditedFileEvent[], undone: readonly UndoneEditEvent[]): Set<string> {
  const applied = new Set(edits.map((event) => event.executionId).filter(Boolean));
  const ids = new Set<string>();
  for (const event of undone) if (event.executionId && !applied.has(event.executionId)) ids.add(event.executionId);
  return ids;
}

/**
 * Tracks runtime events and reports a finished tool call that changed files, for the unread
 * marker on the Changes tab. Calls are remembered from their start, because the closing event
 * may not repeat the tool name or arguments.
 */
export function createFileChangeTracker(): (event: RuntimeEvent | null | undefined) => boolean {
  const calls = new Map<string, { tool: string; args: string }>();
  return (event) => {
    if (!event || event.type !== 'runtime.activity') return false;
    const activity = event.activity && typeof event.activity === 'object' ? event.activity as Record<string, unknown> : {};
    const type = String(activity.type ?? '');
    if (!type.startsWith('activity.tool.')) return false;
    const id = String(activity.executionId || activity.callId || '');
    const known = id ? calls.get(id) : undefined;
    const tool = String(activity.tool || known?.tool || '');
    const args = typeof activity.argumentsJson === 'string' && activity.argumentsJson !== '{}' ? activity.argumentsJson : known?.args ?? '';
    if (type !== 'activity.tool.closed') {
      if (id) {
        calls.set(id, { tool, args });
        if (calls.size > 500) calls.delete(calls.keys().next().value as string);
      }
      return false;
    }
    if (id) calls.delete(id);
    if (activity.status !== 'success') return false;
    // A TST batch changes files only when it is applied. Preparing one returns a diff but writes nothing.
    if (/(^|[_.:/-])tst_edit_batch$/i.test(tool)) return /"action"\s*:\s*"apply"/.test(args);
    const details = String(activity.details ?? '');
    if (details.includes('--- ') && details.includes('+++ ')) return true;
    const kind = classifyTool(tool);
    return kind === 'edit' || kind === 'write';
  };
}

const parsedTurns = new WeakMap<TurnDiff, ParsedFileDiff[]>();

function parseTurn(turn: TurnDiff): ParsedFileDiff[] {
  let parsed = parsedTurns.get(turn);
  if (!parsed) {
    parsed = parseDiff(turn.rawDiff, turn.files as DiffFile[]);
    parsedTurns.set(turn, parsed);
  }
  return parsed;
}

/**
 * Merges the diffs of the given turns, oldest first, with the journal's list of edited files.
 * Files the journal lists without a loaded diff still appear, with no lines.
 *
 * A path whose journaled edits were all undone is back where it started, so diffs for it from
 * turns that finished before the undo are left out. Diffs from later turns, and paths that
 * still have an applied edit, stay.
 */
export function buildChangesModel({ turns, edits = [], undone = [], projectRoot = null }: {
  turns: readonly ChangeTurn[];
  edits?: readonly EditedFileEvent[];
  undone?: readonly UndoneEditEvent[];
  projectRoot?: string | null;
}): ChangesModel {
  const map = new Map<string, ChangeEntry>();

  const applied = new Set(edits.map((event) => normalizeChangePath(event.path, projectRoot)));
  const reverted = new Map<string, number>();
  for (const event of undone) {
    const path = normalizeChangePath(event.path, projectRoot);
    if (!path || applied.has(path)) continue;
    reverted.set(path, Math.max(reverted.get(path) ?? 0, Number(event.undoneAt) || 0));
  }

  for (const turn of turns) {
    const finished = Number.isFinite(turn.completedAt) ? Number(turn.completedAt) : Number.POSITIVE_INFINITY;
    for (const file of parseTurn(turn)) {
      const path = normalizeChangePath(file.path, projectRoot);
      if (!path) continue;
      const undoneAt = reverted.get(path);
      if (undoneAt !== undefined && finished <= undoneAt) continue;
      const parsed = path === file.path ? file : { ...file, path };
      const existing = map.get(path);
      map.set(path, existing
        ? { ...mergeParsedFiles(existing, parsed), tools: existing.tools, updatedAt: existing.updatedAt, shell: existing.shell }
        : { ...parsed, tools: [], updatedAt: 0, shell: false });
    }
  }

  let shellChanges = false;
  for (const event of edits) {
    const path = normalizeChangePath(event.path, projectRoot);
    if (!path) continue;
    const shell = isShellEdit(event);
    if (shell) shellChanges = true;
    let entry = map.get(path);
    if (!entry) {
      entry = { path, status: 'modified', binary: false, lines: [], additions: 0, deletions: 0, raw: '', tools: [], updatedAt: 0, shell: false };
      map.set(path, entry);
    }
    const tool = String(event.tool ?? '').trim();
    if (tool && !entry.tools.includes(tool)) entry.tools.push(tool);
    entry.updatedAt = Math.max(entry.updatedAt, Number(event.updatedAt) || 0);
    if (shell) entry.shell = true;
  }

  const entries = [...map.values()].sort((a, b) => a.path.localeCompare(b.path));
  let additions = 0;
  let deletions = 0;
  let missingDiffs = 0;
  for (const entry of entries) {
    additions += entry.additions;
    deletions += entry.deletions;
    if (!entry.lines.length && !entry.binary) missingDiffs += 1;
  }
  return { entries, additions, deletions, shellChanges, missingDiffs };
}
