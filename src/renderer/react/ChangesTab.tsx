import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react';
import type { ProjectGitDiff, Session } from '../types';
import { hydrateTranscript, orderedTranscriptItems, type TranscriptItem, type TranscriptState } from './chat-transcript';
import { clientTranscriptSnapshot, subscribeClientTranscript } from './client-transcript';
import { buildChangesModel, changeEntryLabel, editedFileEvents, normalizeChangePath, undoneEditEvents, undoneExecutionIds, type ChangeEntry, type ChangesModel, type ChangeTurn, type ChangesFocus, type EditedFileEvent, type UndoneEditEvent } from './changes-model';
import { requestComposerInsert } from './composer-attach';
import { diffTotals, parseDiff } from './diff-parse';
import { collectTurnDiff } from './turn-diff';
import {
  countDiffHunks,
  DiffCiteIcon,
  DiffFileBody,
  DiffStatusBadge,
  formatDiffCiteText,
  NextHunkIcon,
  PrevHunkIcon,
  scrollDiffHunk,
  SplitDiffIcon,
  type DiffViewMode,
} from './DiffFileBody';
import { CheckIcon, CopyIcon, DiffViewerModal } from './DiffViewerModal';

type Props = {
  session: Session | null;
  projectId: string | null;
  projectRoot?: string | null;
  composerTargetId?: string | null;
  active?: boolean;
  running?: boolean;
  panelWidth?: number;
  /** The turn picked from a "files modified" card in the chat, if any. */
  focus?: ChangesFocus | null;
  requestedPath?: { id: number; path: string } | null;
  onChangesCountChange?: (count: number) => void;
  /** Shows a changed file in the Files tab. */
  onRevealInFiles?: (path: string) => void;
  onToast?: (message: unknown) => void;
};

type Scope = 'chat' | 'turn' | 'git';
type GitScope = 'uncommitted' | 'branch';
type EditsState = { sessionId: string | null; events: EditedFileEvent[]; undone: UndoneEditEvent[]; error: string | null };
type GitState = { key: string; data: ProjectGitDiff | null; error: string | null };
type UndoState = { sessionId: string | null; available: boolean; path: string | null; tool: string | null; pending: boolean };
type ChangesMemoryEntry = {
  scope: Scope;
  gitScope: GitScope;
  viewMode: DiffViewMode;
  selectedPath: string | null;
  listRatio: number;
};

const changesMemory = new Map<string, ChangesMemoryEntry>();
const handledRequests = new Map<string, number>();

// Same debounce as the memory graph: tool, mutation and completion events arrive in bursts.
const REFRESH_DEBOUNCE_MS = 180;
const GIT_REFRESH_INTERVAL_MS = 2000;
const DEFAULT_LIST_RATIO = 0.36;
const EMPTY_EDITS: EditedFileEvent[] = [];
const EMPTY_UNDONE: UndoneEditEvent[] = [];
const EMPTY_TRANSCRIPT: TranscriptState = Object.freeze({}) as TranscriptState;
const NO_SUBSCRIPTION = () => () => {};
// Per transcript item list: the turn's diff, and which undone calls it was built without.
const turnDiffs = new WeakMap<TranscriptItem[], { skipped: string; diff: ChangeTurn }>();

function sameGitDiff(previous: ProjectGitDiff, next: ProjectGitDiff): boolean {
  return previous.available === next.available && previous.branch === next.branch && previous.baseBranch === next.baseBranch
    && previous.truncated === next.truncated && previous.error === next.error && previous.rawDiff === next.rawDiff
    && previous.files.length === next.files.length
    && previous.files.every((file, index) => file.path === next.files[index].path && file.status === next.files[index].status);
}

/** Read-only review of the files changed in the active chat, one turn, or git working tree. */
export function ChangesTab({
  session,
  projectId,
  projectRoot = null,
  composerTargetId = null,
  active = true,
  running = false,
  focus = null,
  requestedPath = null,
  onChangesCountChange,
  onRevealInFiles,
  onToast,
}: Props) {
  const sessionId = session?.id ?? null;
  const memoryKey = `${projectId ?? 'none'}:${sessionId ?? 'draft'}`;
  const remembered = changesMemory.get(memoryKey);

  const [edits, setEdits] = useState<EditsState>({ sessionId: null, events: EMPTY_EDITS, undone: EMPTY_UNDONE, error: null });
  const [undoState, setUndoState] = useState<UndoState>({ sessionId: null, available: false, path: null, tool: null, pending: false });
  const request = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++request.current;
    if (!sessionId) {
      setEdits({ sessionId: null, events: EMPTY_EDITS, undone: EMPTY_UNDONE, error: null });
      setUndoState({ sessionId: null, available: false, path: null, tool: null, pending: false });
      return;
    }
    try {
      const [result, undoStatus] = await Promise.all([
        window.cuppet.sessions.editedFiles(sessionId),
        window.cuppet.sessions?.undoStatus ? window.cuppet.sessions.undoStatus(sessionId).catch(() => null) : Promise.resolve(null),
      ]);
      if (id !== request.current) return;
      setEdits({ sessionId, events: editedFileEvents(result), undone: undoneEditEvents(result), error: null });
      const latest = undoStatus && typeof undoStatus === 'object' ? (undoStatus as { latest?: { path?: string; tool?: string } | null }).latest : null;
      setUndoState({
        sessionId,
        available: Boolean(undoStatus && typeof undoStatus === 'object' && (undoStatus as { available?: unknown }).available),
        path: typeof latest?.path === 'string' ? latest.path : null,
        tool: typeof latest?.tool === 'string' ? latest.tool : null,
        pending: false,
      });
    } catch (error) {
      if (id === request.current) {
        setEdits((current) => current.sessionId === sessionId
          ? { ...current, error: cleanError(error) }
          : { sessionId, events: EMPTY_EDITS, undone: EMPTY_UNDONE, error: cleanError(error) });
      }
    }
  }, [sessionId]);

  useEffect(() => { void refresh(); }, [refresh]);

  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) void refresh();
    wasRunning.current = running;
  }, [refresh, running]);

  useEffect(() => {
    if (!sessionId) return;
    let timer: number | null = null;
    const unsubscribe = window.cuppet.onEvent((event) => {
      if (!event || (event.sessionId && event.sessionId !== sessionId)) return;
      const type = String(event.type ?? '');
      if (!type.includes('tool') && !type.includes('mutation') && type !== 'message.completed') return;
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void refresh();
      }, REFRESH_DEBOUNCE_MS);
    });
    return () => {
      if (timer) window.clearTimeout(timer);
      unsubscribe?.();
    };
  }, [refresh, sessionId]);

  const transcript = useSessionTranscript(session);
  const messages = session?.messages;
  const currentEdits = edits.sessionId === sessionId ? edits.events : EMPTY_EDITS;
  const currentUndone = edits.sessionId === sessionId ? edits.undone : EMPTY_UNDONE;
  // Calls whose edits were all undone are left out, so their diffs stop showing.
  const skipped = useMemo(() => undoneExecutionIds(currentEdits, currentUndone), [currentEdits, currentUndone]);
  const turns = useMemo(() => {
    const result: ChangeTurn[] = [];
    const skippedKey = [...skipped].sort().join('\n');
    for (const message of messages ?? []) {
      if (message.role !== 'assistant') continue;
      const items = transcript[message.id]?.items;
      if (!items?.length) continue;
      const diff = turnDiffFor(items, skipped, skippedKey);
      if (diff.files.length || diff.rawDiff) result.push(diff);
    }
    return result;
  }, [messages, skipped, transcript]);

  const deferredTurns = useDeferredValue(turns);
  const deferredEdits = useDeferredValue(currentEdits);
  const deferredUndone = useDeferredValue(currentUndone);
  const chatModel = useMemo(
    () => buildChangesModel({ turns: deferredTurns, edits: deferredEdits, undone: deferredUndone, projectRoot }),
    [deferredTurns, deferredEdits, deferredUndone, projectRoot],
  );

  useEffect(() => {
    onChangesCountChange?.(chatModel.entries.length);
  }, [chatModel.entries.length, onChangesCountChange]);

  const activeFocus = focus && focus.sessionId === sessionId ? focus : null;
  const turnModel = useMemo(() => activeFocus ? buildChangesModel({ turns: [activeFocus], projectRoot }) : null, [activeFocus, projectRoot]);

  const [scope, setScope] = useState<Scope>(() => activeFocus ? 'turn' : (remembered?.scope ?? 'chat'));
  const [gitScope, setGitScope] = useState<GitScope>(() => remembered?.gitScope ?? 'uncommitted');
  const [viewMode, setViewMode] = useState<DiffViewMode>(() => remembered?.viewMode ?? 'unified');
  const [listRatio, setListRatio] = useState<number>(() => remembered?.listRatio ?? DEFAULT_LIST_RATIO);
  const [selectedPath, setSelectedPath] = useState<string | null>(() => focusPath(activeFocus, projectRoot) ?? remembered?.selectedPath ?? null);

  // Switching chats/projects or clicking another turn card updates the scope and target selection cleanly.
  const focusKey = `${memoryKey}:${activeFocus?.id ?? ''}`;
  const [seenFocusKey, setSeenFocusKey] = useState(focusKey);
  if (focusKey !== seenFocusKey) {
    setSeenFocusKey(focusKey);
    if (activeFocus) {
      setScope('turn');
      setSelectedPath(focusPath(activeFocus, projectRoot));
    } else {
      const nextMem = changesMemory.get(memoryKey);
      setScope(nextMem?.scope ?? 'chat');
      setGitScope(nextMem?.gitScope ?? 'uncommitted');
      setViewMode(nextMem?.viewMode ?? 'unified');
      setListRatio(nextMem?.listRatio ?? DEFAULT_LIST_RATIO);
      setSelectedPath(nextMem?.selectedPath ?? null);
    }
  }

  const effectiveScope: Scope = scope === 'turn' ? (turnModel ? 'turn' : 'chat') : scope === 'git' && projectId ? 'git' : 'chat';

  const gitKey = projectId && effectiveScope === 'git' ? `${projectId}:${gitScope}` : '';
  const [gitState, setGitState] = useState<GitState | null>(null);
  const gitRequest = useRef<{ key: string } | null>(null);

  const refreshGit = useCallback(async () => {
    if (!projectId || !gitKey || gitRequest.current?.key === gitKey) return;
    const request = { key: gitKey };
    gitRequest.current = request;
    try {
      const fn = window.cuppet.projects?.gitDiff;
      if (!fn) throw new Error('Git diff is not available in this window.');
      const data = await fn(projectId, { scope: gitScope });
      if (gitRequest.current === request) {
        setGitState((current) => current?.key === gitKey && current.data && sameGitDiff(current.data, data)
          ? current
          : { key: gitKey, data, error: null });
      }
    } catch (error) {
      if (gitRequest.current === request) {
        const message = cleanError(error);
        setGitState((current) => current?.key === gitKey && current.error === message
          ? current
          : { key: gitKey, data: null, error: message });
      }
    } finally {
      if (gitRequest.current === request) gitRequest.current = null;
    }
  }, [gitKey, gitScope, projectId]);

  useEffect(() => {
    if (!active || !projectId || !gitKey) return;
    let timer: number | null = null;
    const refreshVisible = () => {
      if (!document.hidden) void refreshGit();
    };
    const bump = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        refreshVisible();
      }, REFRESH_DEBOUNCE_MS);
    };
    const offFiles = window.cuppet.projects?.onFilesChanged?.((event) => {
      if (event?.projectId === projectId) bump();
    });
    const offEvent = window.cuppet.onEvent?.((event) => {
      if (!event || (sessionId && event.sessionId && event.sessionId !== sessionId)) return;
      const type = String(event.type ?? '');
      if (type.includes('mutation') || type === 'message.completed') bump();
    });
    // Git also changes when Files has no watchers, for example after a commit in another app.
    const poll = window.setInterval(refreshVisible, GIT_REFRESH_INTERVAL_MS);
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    refreshVisible();
    return () => {
      if (timer) window.clearTimeout(timer);
      window.clearInterval(poll);
      window.removeEventListener('focus', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
      offFiles?.();
      offEvent?.();
    };
  }, [active, gitKey, projectId, refreshGit, sessionId]);

  const currentGit = gitState?.key === gitKey ? gitState : null;
  const gitData = currentGit?.data ?? null;
  const gitError = currentGit?.error ?? gitData?.error
    ?? (gitData && !gitData.available ? 'Git repository details are not available for this folder.' : null);
  const gitModel = useMemo<ChangesModel>(() => {
    if (!gitData || !gitData.available) {
      return { entries: [], additions: 0, deletions: 0, shellChanges: false, missingDiffs: 0 };
    }
    const parsed = parseDiff(gitData.rawDiff, gitData.files.map((item) => ({ path: item.path, status: item.status })));
    const { additions, deletions } = diffTotals(parsed);
    return {
      entries: parsed.map((file) => ({ ...file, tools: [], updatedAt: 0, shell: false })),
      additions,
      deletions,
      shellChanges: false,
      missingDiffs: 0,
    };
  }, [gitData]);

  useEffect(() => {
    changesMemory.set(memoryKey, {
      scope: effectiveScope,
      gitScope,
      viewMode,
      selectedPath,
      listRatio,
    });
  }, [effectiveScope, gitScope, listRatio, memoryKey, selectedPath, viewMode]);

  useEffect(() => {
    if (!requestedPath?.id) return;
    if (handledRequests.get(memoryKey) === requestedPath.id) return;
    handledRequests.set(memoryKey, requestedPath.id);
    const norm = normalizeChangePath(requestedPath.path, projectRoot);
    if (!norm) return;
    setSelectedPath(norm);
    if (!chatModel.entries.some((entry) => entry.path === norm) && projectId) setScope('git');
    else setScope('chat');
  }, [chatModel.entries, memoryKey, projectId, projectRoot, requestedPath]);

  const model = effectiveScope === 'turn' && turnModel ? turnModel : effectiveScope === 'git' ? gitModel : chatModel;
  const selected = model.entries.find((entry) => entry.path === selectedPath) ?? model.entries[0] ?? null;

  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [editor, setEditor] = useState<{ name: string; icon: string | null } | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const diffHostRef = useRef<HTMLDivElement>(null);
  const splitDrag = useRef<{ pointerId: number; startY: number; startRatio: number } | null>(null);
  const selectedFilePath = selected?.path ?? null;

  useEffect(() => {
    let cancelled = false;
    setEditor(null);
    const lookup = window.cuppet.native.projectFileEditor;
    if (projectId && selectedFilePath && lookup) {
      void lookup(projectId, selectedFilePath).then((info) => {
        if (!cancelled) setEditor(info);
      }).catch(() => undefined);
    }
    return () => { cancelled = true; };
  }, [projectId, selectedFilePath]);

  const openInEditor = () => {
    if (!projectId || !selected || selected.status === 'deleted') return;
    void window.cuppet.native.openProjectFile(projectId, selected.path).catch(() => undefined);
  };

  const copyDiff = async () => {
    const text = selected?.raw || selected?.path;
    if (!text) return;
    try {
      await window.cuppet.native.copyText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  };

  const citeToChat = (snippet?: string, headerLabel?: string) => {
    if (!composerTargetId || !selected) return;
    const text = formatDiffCiteText(selected.path, snippet, headerLabel);
    const result = requestComposerInsert(composerTargetId, text);
    if (result === 'attached') {
      onToast?.(snippet ? `Added ${selected.path} hunk to chat` : `Added ${selected.path} to chat`);
    } else if (result === 'unavailable') {
      onToast?.('Open the chat composer to add context.');
    }
  };

  const undoLatestEdit = async () => {
    if (!sessionId || !window.cuppet.sessions?.undo || running || undoState.pending) return;
    setUndoState((current) => ({ ...current, pending: true }));
    try {
      const result = await window.cuppet.sessions.undo(sessionId) as { undone?: boolean; path?: string; paths?: string[]; reason?: string } | null;
      if (result?.undone) {
        const label = result.path || result.paths?.[0] || 'latest edit';
        onToast?.(`Undid edit to ${label}`);
      } else if (result?.reason) {
        onToast?.(result.reason);
      }
      await refresh();
      if (effectiveScope === 'git') void refreshGit();
    } catch (error) {
      setUndoState((current) => ({ ...current, pending: false }));
      onToast?.(cleanError(error));
    }
  };

  const listKey = (event: KeyboardEvent<HTMLUListElement>) => {
    if (!model.entries.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = Math.max(0, model.entries.findIndex((entry) => entry === selected));
    const last = model.entries.length - 1;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
      : event.key === 'ArrowDown' ? Math.min(last, index + 1) : Math.max(0, index - 1);
    const path = model.entries[next].path;
    setSelectedPath(path);
    listRef.current?.querySelector<HTMLButtonElement>(`[data-path="${cssEscape(path)}"]`)?.focus();
  };

  const splitPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    splitDrag.current = { pointerId: event.pointerId, startY: event.clientY, startRatio: listRatio };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
  };

  const splitPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = splitDrag.current;
    const hostHeight = sectionRef.current?.clientHeight ?? 0;
    if (!current || current.pointerId !== event.pointerId || hostHeight < 200) return;
    const next = current.startRatio + (event.clientY - current.startY) / hostHeight;
    setListRatio(Math.min(0.72, Math.max(0.18, Number(next.toFixed(3)))));
  };

  const splitPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const current = splitDrag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    splitDrag.current = null;
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch {}
  };

  const splitKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowUp') { event.preventDefault(); setListRatio((r) => Math.max(0.18, Number((r - 0.04).toFixed(3)))); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); setListRatio((r) => Math.min(0.72, Number((r + 0.04).toFixed(3)))); }
    else if (event.key === 'Home') { event.preventDefault(); setListRatio(DEFAULT_LIST_RATIO); }
  };

  const fileCount = model.entries.length;
  const hunkCount = countDiffHunks(selected);
  const canUndo = effectiveScope === 'chat' && undoState.sessionId === sessionId && undoState.available;
  const showScopeSwitcher = Boolean(turnModel || projectId);
  const listStyle = fileCount > 0 && selected ? { '--changes-list-height': `${Math.round(listRatio * 100)}%` } as CSSProperties : undefined;

  return (
    <section ref={sectionRef} className="changes-tab" aria-label="Changes" style={listStyle}>
      <header className="changes-toolbar">
        {showScopeSwitcher ? (
          <div className="changes-scope" role="group" aria-label="Show changes from">
            <button type="button" className={`changes-scope-button${effectiveScope === 'chat' ? ' active' : ''}`} aria-pressed={effectiveScope === 'chat'} onClick={() => setScope('chat')}>
              This chat
            </button>
            {turnModel && (
              <button type="button" className={`changes-scope-button${effectiveScope === 'turn' ? ' active' : ''}`} aria-pressed={effectiveScope === 'turn'} onClick={() => setScope('turn')}>
                Selected turn
              </button>
            )}
            {projectId && (
              <button type="button" className={`changes-scope-button${effectiveScope === 'git' ? ' active' : ''}`} aria-pressed={effectiveScope === 'git'} onClick={() => setScope('git')}>
                Git
              </button>
            )}
          </div>
        ) : (
          <span className="changes-title">This chat</span>
        )}
        <span className="changes-summary">
          <span>{fileCount} {fileCount === 1 ? 'file' : 'files'}</span>
          {model.additions > 0 && <span className="diff-stat-add">+{model.additions}</span>}
          {model.deletions > 0 && <span className="diff-stat-del">−{model.deletions}</span>}
        </span>
        <span className="changes-actions">
          {canUndo && (
            <button
              type="button"
              className="changes-icon-button"
              aria-label="Undo latest edit"
              title={undoState.path ? `Undo latest ${undoState.tool || 'edit'} (${undoState.path})` : 'Undo latest edit'}
              disabled={running || undoState.pending}
              onClick={() => void undoLatestEdit()}
            >
              <UndoIcon />
            </button>
          )}
          {(effectiveScope === 'chat' || effectiveScope === 'git') && (
            <button
              type="button"
              className="changes-icon-button"
              aria-label="Refresh changes"
              title="Refresh changes"
              onClick={() => void (effectiveScope === 'git' ? refreshGit() : refresh())}
            >
              <RefreshIcon />
            </button>
          )}
          <button type="button" className="changes-icon-button" aria-label="Open in diff viewer" title="Open in diff viewer" disabled={!fileCount} onClick={() => setExpanded(true)}>
            <ExpandIcon />
          </button>
        </span>
      </header>

      {effectiveScope === 'git' && (
        <div className="changes-git-subtoolbar">
          <div className="changes-scope" role="group" aria-label="Git diff range">
            <button
              type="button"
              className={`changes-scope-button${gitScope === 'uncommitted' ? ' active' : ''}`}
              aria-pressed={gitScope === 'uncommitted'}
              onClick={() => setGitScope('uncommitted')}
            >
              Uncommitted
            </button>
            <button
              type="button"
              className={`changes-scope-button${gitScope === 'branch' ? ' active' : ''}`}
              aria-pressed={gitScope === 'branch'}
              onClick={() => setGitScope('branch')}
            >
              {gitData?.baseBranch ? `Branch vs ${gitData.baseBranch}` : 'Branch'}
            </button>
          </div>
          {gitData?.branch && (
            <span className="changes-git-branch" title={`Current branch: ${gitData.branch}`}>
              {gitData.branch}
            </span>
          )}
        </div>
      )}

      {effectiveScope === 'chat' && chatModel.shellChanges && (
        <p className="changes-notice" role="note">
          <span>Shell commands changed files in this chat, so files may have changed outside tracked edits.</span>
          {projectId && (
            <button type="button" className="changes-notice-action" onClick={() => setScope('git')}>
              View Git diff
            </button>
          )}
        </p>
      )}
      {effectiveScope === 'chat' && session?.history?.hasMore && chatModel.missingDiffs > 0 && (
        <p className="changes-notice" role="note">
          Some diffs come from earlier messages that are not loaded. Show earlier messages in the chat to load them.
        </p>
      )}
      {effectiveScope === 'chat' && edits.sessionId === sessionId && edits.error && (
        <p className="changes-notice error" role="alert">Could not load this chat's edit history: {edits.error}</p>
      )}
      {effectiveScope === 'git' && gitError && (
        <p className="changes-notice error" role="alert">{gitError}</p>
      )}
      {effectiveScope === 'git' && gitData?.truncated && (
        <p className="changes-notice" role="note">
          Git diff is too large to show in full. Showing the first lines; open a file in your editor to inspect more.
        </p>
      )}

      {fileCount === 0 ? (
        effectiveScope === 'git' ? (
          !gitError && !gitData?.truncated && (
            <div className="changes-empty">
              {!gitData ? <p>Loading Git changes…</p> : (
                <>
                  <p>{gitScope === 'branch' ? `No branch changes relative to ${gitData.baseBranch}.` : 'Working tree is clean.'}</p>
                  <p className="changes-empty-hint">
                    {gitScope === 'branch' ? 'Commits and uncommitted edits ahead of the base branch appear here.' : 'Staged, unstaged, and untracked changes appear here.'}
                  </p>
                </>
              )}
            </div>
          )
        ) : (
          <div className="changes-empty">
            <p>{running ? 'No files changed yet in this run.' : 'No files changed in this chat yet.'}</p>
            <p className="changes-empty-hint">Files Cuppet edits appear here with their diffs.</p>
          </div>
        )
      ) : (
        <>
          <ul ref={listRef} className="changes-file-list" aria-label="Changed files" onKeyDown={listKey}>
            {model.entries.map((entry) => {
              const active = entry === selected;
              const { name, dir } = splitPath(entry.path);
              return (
                <li key={entry.path}>
                  <button
                    type="button"
                    className={`changes-file${active ? ' active' : ''}`}
                    aria-current={active ? 'true' : undefined}
                    aria-label={changeEntryLabel(entry)}
                    tabIndex={active ? 0 : -1}
                    data-path={entry.path}
                    title={entry.oldPath ? `${entry.oldPath} → ${entry.path}` : entry.path}
                    onClick={() => setSelectedPath(entry.path)}
                  >
                    <DiffStatusBadge file={entry} />
                    <span className="changes-file-name">{name}</span>
                    {dir && <span className="changes-file-dir">{dir}</span>}
                    {entry.shell && <span className="changes-file-tag" title="Changed by a shell command">shell</span>}
                    <span className="changes-file-stats">
                      {entry.additions > 0 && <span className="diff-stat-add">+{entry.additions}</span>}
                      {entry.deletions > 0 && <span className="diff-stat-del">−{entry.deletions}</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {selected && (
            <div
              className="panel-split-resizer"
              role="separator"
              aria-label="Resize changed files list"
              aria-orientation="horizontal"
              aria-valuemin={18}
              aria-valuemax={72}
              aria-valuenow={Math.round(listRatio * 100)}
              tabIndex={0}
              onPointerDown={splitPointerDown}
              onPointerMove={splitPointerMove}
              onPointerUp={splitPointerEnd}
              onPointerCancel={splitPointerEnd}
              onDoubleClick={() => setListRatio(DEFAULT_LIST_RATIO)}
              onKeyDown={splitKey}
            />
          )}
          {selected && (
            <div ref={diffHostRef} className="changes-diff">
              <div className="changes-diff-header">
                <span className="changes-diff-path" title={selected.path}>
                  {selected.oldPath ? `${selected.oldPath} → ${selected.path}` : selected.path}
                </span>
                {hunkCount > 1 && (
                  <>
                    <button type="button" className="changes-icon-button" aria-label="Previous hunk" title="Previous hunk" onClick={() => scrollDiffHunk(diffHostRef.current, -1)}>
                      <PrevHunkIcon />
                    </button>
                    <button type="button" className="changes-icon-button" aria-label="Next hunk" title="Next hunk" onClick={() => scrollDiffHunk(diffHostRef.current, 1)}>
                      <NextHunkIcon />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className={`changes-icon-button${viewMode === 'split' ? ' active' : ''}`}
                  aria-label="Toggle split diff"
                  aria-pressed={viewMode === 'split'}
                  title={viewMode === 'split' ? 'Switch to unified diff' : 'Switch to side-by-side split diff'}
                  onClick={() => setViewMode((current) => (current === 'split' ? 'unified' : 'split'))}
                >
                  <SplitDiffIcon />
                </button>
                {composerTargetId && (
                  <button
                    type="button"
                    className="changes-icon-button"
                    aria-label="Add file to chat"
                    title="Add file reference to chat"
                    onClick={() => citeToChat()}
                  >
                    <DiffCiteIcon />
                  </button>
                )}
                {onRevealInFiles && selected.status !== 'deleted' && isProjectRelative(selected.path) && (
                  <button type="button" className="changes-icon-button" aria-label="Reveal in Files" title="Reveal in Files" onClick={() => onRevealInFiles(selected.path)}>
                    <RevealIcon />
                  </button>
                )}
                {projectId && selected.status !== 'deleted' && (
                  <button type="button" className="changes-icon-button" aria-label={`Open in ${editor?.name || 'editor'}`} title={`Open in ${editor?.name || 'default editor'}`} onClick={openInEditor}>
                    {editor?.icon ? <img src={editor.icon} alt="" aria-hidden="true" /> : <CodeIcon />}
                  </button>
                )}
                <button type="button" className={`changes-icon-button${copied ? ' copied' : ''}`} aria-label={copied ? 'Copied' : 'Copy diff'} title={copied ? 'Copied' : 'Copy diff'} disabled={!selected.raw} onClick={() => void copyDiff()}>
                  {copied ? <CheckIcon /> : <CopyIcon />}
                </button>
              </div>
              <DiffFileBody
                file={selected}
                emptyDescription={emptyDescription(selected, effectiveScope)}
                viewMode={viewMode}
                onCiteHunk={composerTargetId ? citeToChat : undefined}
              />
            </div>
          )}
        </>
      )}

      {expanded && (
        <DiffViewerModal
          files={[]}
          parsedFiles={model.entries}
          initialPath={selected?.path ?? null}
          projectId={projectId}
          composerTargetId={composerTargetId}
          initialViewMode={viewMode}
          onToast={onToast}
          onClose={() => setExpanded(false)}
        />
      )}
    </section>
  );
}

/** The chat's transcript from the shared client store, or from its stored activities before the store has it. */
function useSessionTranscript(session: Session | null): TranscriptState {
  const sessionId = session?.id ?? null;
  const subscribe = useMemo(() => sessionId ? (listener: () => void) => subscribeClientTranscript(sessionId, listener) : NO_SUBSCRIPTION, [sessionId]);
  const getSnapshot = useMemo(() => () => sessionId ? clientTranscriptSnapshot(sessionId) : EMPTY_TRANSCRIPT, [sessionId]);
  const live = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const activities = session?.activities;
  const durable = useMemo(() => Object.keys(live).length ? null : hydrateTranscript(activities ?? []), [live, activities]);
  return durable ?? live;
}

function turnDiffFor(items: TranscriptItem[], skipped: ReadonlySet<string>, skippedKey: string): ChangeTurn {
  const cached = turnDiffs.get(items);
  if (cached && cached.skipped === skippedKey) return cached.diff;
  const ordered = orderedTranscriptItems(items);
  const kept = skipped.size ? ordered.filter((item) => !(item.type === 'tool' && skipped.has(item.id))) : ordered;
  const diff: ChangeTurn = { ...collectTurnDiff(kept), completedAt: lastToolActivityAt(kept) };
  turnDiffs.set(items, { skipped: skippedKey, diff });
  return diff;
}

/** When the turn's last tool call finished, or undefined while one is still running. */
function lastToolActivityAt(items: readonly TranscriptItem[]): number | undefined {
  let latest = 0;
  for (const item of items) {
    if (item.type !== 'tool') continue;
    if (item.status === 'running') return undefined;
    latest = Math.max(latest, Number(item.completedAt ?? item.startedAt) || 0);
  }
  return latest || undefined;
}

function focusPath(focus: ChangesFocus | null, projectRoot: string | null) {
  return focus?.path ? normalizeChangePath(focus.path, projectRoot) : null;
}

function emptyDescription(entry: ChangeEntry, scope: Scope): string | undefined {
  if (entry.shell) return 'A shell command changed this file. Cuppet records which files a command touched, not their contents. Open the file in your editor to see it.';
  if (scope === 'chat' && !entry.raw) return 'No diff for this file is loaded in the chat. Open the file in your editor to see its current contents.';
  if (scope === 'git' && !entry.raw) return 'No text diff is available for this Git entry (for example an empty or mode-only file change). Open the file in your editor to inspect it.';
  return undefined;
}

function splitPath(path: string) {
  const index = path.lastIndexOf('/');
  return index < 0 ? { name: path, dir: '' } : { name: path.slice(index + 1), dir: path.slice(0, index) };
}

/** Paths outside the project (absolute, or climbing out with `..`) have no place in the Files tree. */
function isProjectRelative(path: string) {
  return Boolean(path) && !path.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(path) && !path.split('/').includes('..');
}

function RevealIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M2 4a1 1 0 0 1 1-1h3l1.5 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
      <circle cx="8" cy="8.6" r="1.7" stroke="currentColor" strokeWidth="1.2" />
      <path d="m9.3 9.9 1.4 1.4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

function cssEscape(value: string) {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(value) : value.replace(/["\\]/g, '\\$&');
}

function cleanError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '').trim() || 'Unknown error';
}

function RefreshIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M13 8a5 5 0 1 1-1.46-3.54M13 3v2.5h-2.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ExpandIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function UndoIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M5 4 2.5 6.5 5 9" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M2.5 6.5h6.2a4 4 0 1 1 0 8H6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  );
}

function CodeIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M5.5 4 2 8l3.5 4M10.5 4l3.5 4-3.5 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
