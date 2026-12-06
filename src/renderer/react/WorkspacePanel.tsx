import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react';
import type { Session } from '../types';
import { BrowserTab, type BrowserNavigateRequest } from './BrowserTab';
import { ChangesTab } from './ChangesTab';
import { createFileChangeTracker, editedFileEvents, type ChangesFocus } from './changes-model';
import { FilesTab, createFilesReveal, type FilesReveal } from './FilesTab';
import { TstMemorySidebar } from './TstMemorySidebar';
import {
  WORKSPACE_PANEL_DEFAULT_WIDTH,
  WORKSPACE_PANEL_MIN_WIDTH,
  adjacentWorkspacePanelTab,
  availableWorkspacePanelTabs,
  clampWorkspacePanelWidth,
  workspacePanelMaxWidth,
  workspacePanelReservedWidth,
  type WorkspacePanelState,
  type WorkspacePanelTab,
  type WorkspacePanelView,
} from './workspace-panel-state';
import { workspacePanelAriaShortcut, workspacePanelShortcutLabel } from './workspace-panel-commands';

type Props = {
  state: WorkspacePanelState;
  session: Session | null;
  projectId: string;
  projectName?: string | null;
  projectRoot?: string | null;
  running?: boolean;
  sidebarCollapsed?: boolean;
  composerTargetId?: string | null;
  changesFocus?: ChangesFocus | null;
  filesRevealRequest?: FilesReveal | null;
  browserNavigateRequest?: BrowserNavigateRequest | null;
  onBrowserNavigateHandled?: (id: number) => void;
  onSelectView: (view: WorkspacePanelView) => void;
  onCloseTab: (tab: WorkspacePanelTab) => void;
  onWidthChange: (width: number) => void;
  onClose: () => void;
  onToast?: (message: unknown) => void;
};

const KEYBOARD_RESIZE_STEP = 16;

type HubStats = {
  editedCount: number;
  gitChangedCount: number;
  gitBranch: string;
  memoryCount: number;
  pinnedMemoryCount: number;
};

export function WorkspacePanel({
  state,
  session,
  projectId,
  projectName,
  projectRoot,
  running = false,
  sidebarCollapsed = false,
  composerTargetId = null,
  changesFocus = null,
  filesRevealRequest = null,
  browserNavigateRequest = null,
  onBrowserNavigateHandled,
  onSelectView,
  onCloseTab,
  onWidthChange,
  onClose,
  onToast,
}: Props) {
  const sessionId = session?.id ?? null;
  const reservedWidth = workspacePanelReservedWidth(sidebarCollapsed);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [width, setWidth] = useState(state.width);
  const drag = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const tabRefs = useRef(new Map<WorkspacePanelTab, HTMLButtonElement>());
  const tabs = availableWorkspacePanelTabs();
  const openTabs = useMemo(
    () => state.openTabs.map((id) => tabs.find((item) => item.id === id)).filter((item): item is (typeof tabs)[number] => Boolean(item)),
    [state.openTabs, tabs],
  );
  const isMac = window.cuppet.native.platform === 'darwin';
  const currentMaxWidth = workspacePanelMaxWidth(viewportWidth, reservedWidth);
  const maxWidth = () => workspacePanelMaxWidth(window.innerWidth, reservedWidth);

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => { if (!drag.current) setWidth(state.width); }, [state.width]);
  useEffect(() => () => document.body.classList.remove('workspace-panel-resizing'), []);

  // "Reveal in Files" from Changes or Memory opens the Files tab on that path.
  const [localReveal, setLocalReveal] = useState<FilesReveal | null>(null);
  const revealInFiles = useCallback((path: string, line?: number) => {
    setLocalReveal(createFilesReveal(path, line));
    onSelectView('files');
  }, [onSelectView]);
  const effectiveReveal = filesRevealRequest && (!localReveal || filesRevealRequest.id > localReveal.id)
    ? filesRevealRequest
    : localReveal;

  const [changesRequestedPath, setChangesRequestedPath] = useState<{ id: number; path: string } | null>(null);
  const changesPathCounter = useRef(0);
  const openInChanges = useCallback((path: string) => {
    changesPathCounter.current += 1;
    setChangesRequestedPath({ id: changesPathCounter.current, path });
    onSelectView('changes');
  }, [onSelectView]);

  // Tracks unread edits while Changes is not the visible view, plus lightweight stats for the Hub list.
  const [changesUnread, setChangesUnread] = useState(false);
  const [changesCount, setChangesCount] = useState(0);
  const [hubStats, setHubStats] = useState<HubStats>({ editedCount: 0, gitChangedCount: 0, gitBranch: '', memoryCount: 0, pinnedMemoryCount: 0 });
  const activeViewRef = useRef(state.view);
  activeViewRef.current = state.view;
  useEffect(() => { if (state.view === 'changes') setChangesUnread(false); }, [state.view]);
  useEffect(() => {
    setChangesUnread(false);
    setChangesCount(0);
    if (!sessionId) return;
    const changed = createFileChangeTracker();
    return window.cuppet.onEvent?.((event) => {
      if (!event || event.sessionId !== sessionId) return;
      if (changed(event) && activeViewRef.current !== 'changes') setChangesUnread(true);
    });
  }, [sessionId]);

  useEffect(() => {
    if (state.view !== 'home') return;
    let cancelled = false;
    const loadSummary = async () => {
      const [editsRes, gitRes, memoryRes] = await Promise.all([
        sessionId ? window.cuppet.sessions?.editedFiles?.(sessionId).catch(() => null) : Promise.resolve(null),
        window.cuppet.projects?.gitDiff?.(projectId, { scope: 'uncommitted' }).catch(() => null),
        sessionId ? window.cuppet.cognitive?.memoryQuery?.(sessionId, { query: '', limit: 50 }).catch(() => null) : Promise.resolve(null),
      ]);
      if (cancelled) return;
      const editedPaths = new Set(editedFileEvents(editsRes).map((item) => item.path));
      const records = Array.isArray((memoryRes as { records?: unknown[] } | null)?.records)
        ? (memoryRes as { records: Array<{ pinned?: boolean }> }).records
        : [];
      setHubStats({
        editedCount: editedPaths.size,
        gitChangedCount: gitRes && gitRes.available ? gitRes.files.length : 0,
        gitBranch: gitRes && gitRes.available ? gitRes.branch : '',
        memoryCount: records.length,
        pinnedMemoryCount: records.filter((item) => Boolean(item?.pinned)).length,
      });
    };
    void loadSummary();
    return () => { cancelled = true; };
  }, [projectId, running, sessionId, state.view]);

  const commitWidth = (next: number) => {
    const clamped = clampWorkspacePanelWidth(next, maxWidth());
    setWidth(clamped);
    onWidthChange(clamped);
  };

  const pointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: width };
    document.body.classList.add('workspace-panel-resizing');
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
  };

  const pointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    setWidth(clampWorkspacePanelWidth(current.startWidth + current.startX - event.clientX, maxWidth()));
  };

  const pointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    document.body.classList.remove('workspace-panel-resizing');
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch {}
    commitWidth(current.startWidth + current.startX - event.clientX);
  };

  const resizeKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') commitWidth(width + KEYBOARD_RESIZE_STEP);
    else if (event.key === 'ArrowRight') commitWidth(width - KEYBOARD_RESIZE_STEP);
    else if (event.key === 'Home') commitWidth(WORKSPACE_PANEL_MIN_WIDTH);
    else if (event.key === 'End') commitWidth(maxWidth());
    else return;
    event.preventDefault();
  };

  const openIds = useMemo(() => openTabs.map((item) => item.id), [openTabs]);
  const tabKey = (event: KeyboardEvent<HTMLButtonElement>, current: WorkspacePanelTab | null) => {
    if (!openIds.length) return;
    const first = openIds[0];
    const last = openIds[openIds.length - 1];
    let next: WorkspacePanelTab | null = null;
    if (event.key === 'ArrowRight') next = current ? adjacentWorkspacePanelTab(current, 1, openIds) : first;
    else if (event.key === 'ArrowLeft') next = current ? adjacentWorkspacePanelTab(current, -1, openIds) : last;
    else if (event.key === 'Home') next = first;
    else if (event.key === 'End') next = last;
    if (!next) return;
    event.preventDefault();
    onSelectView(next);
    tabRefs.current.get(next)?.focus();
  };

  const effectiveWidth = clampWorkspacePanelWidth(width, currentMaxWidth);
  const panelStyle = {
    width: effectiveWidth,
    '--wp-width': `${effectiveWidth}px`,
    '--workspace-panel-reserved': `${reservedWidth}px`,
  } as CSSProperties;

  const displayChangesCount = Math.max(changesCount, hubStats.editedCount);
  const homeItems: Array<{
    id: WorkspacePanelTab;
    title: string;
    count?: number;
    unread?: boolean;
  }> = [
    { id: 'files', title: 'Files' },
    {
      id: 'changes',
      title: 'Changes',
      count: displayChangesCount > 0 ? displayChangesCount : hubStats.gitChangedCount > 0 ? hubStats.gitChangedCount : undefined,
      unread: changesUnread,
    },
    { id: 'browser', title: 'Browser' },
    {
      id: 'memory',
      title: 'Memory',
      count: hubStats.memoryCount > 0 ? hubStats.memoryCount : undefined,
    },
  ];

  return (
    <aside className="workspace-panel" aria-label="Workspace panel" style={panelStyle}>
      <div
        className="workspace-panel-resizer"
        role="separator"
        aria-label="Resize workspace panel"
        aria-orientation="vertical"
        aria-valuemin={WORKSPACE_PANEL_MIN_WIDTH}
        aria-valuemax={currentMaxWidth}
        aria-valuenow={effectiveWidth}
        tabIndex={0}
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerEnd}
        onPointerCancel={pointerEnd}
        onDoubleClick={() => commitWidth(WORKSPACE_PANEL_DEFAULT_WIDTH)}
        onKeyDown={resizeKey}
      />
      <header className="workspace-panel-header">
        {openTabs.length === 0 ? (
          <div className="workspace-panel-titlebar">
            <span className="workspace-panel-heading">Workspace</span>
          </div>
        ) : (
          <div className="workspace-panel-tabs" role="tablist" aria-label="Open workspace tabs">
            <button
              type="button"
              className={`workspace-panel-home-btn${state.view === 'home' ? ' active' : ''}`}
              aria-label="All workspace tools"
              aria-pressed={state.view === 'home'}
              title="Workspace tools list"
              onClick={() => onSelectView('home')}
              onKeyDown={(event) => tabKey(event, null)}
            >
              <HomeGridIcon />
            </button>
            {openTabs.map((tab) => {
              const selected = tab.id === state.view;
              const showDot = tab.id === 'changes' && changesUnread && !selected;
              const showCount = tab.id === 'changes' && changesCount > 0;
              return (
                <div key={tab.id} className={`workspace-panel-tab-group${selected ? ' active' : ''}`}>
                  <button
                    ref={(element) => { if (element) tabRefs.current.set(tab.id, element); else tabRefs.current.delete(tab.id); }}
                    type="button"
                    role="tab"
                    id={`workspace-panel-tab-${tab.id}`}
                    className={`workspace-panel-tab${selected ? ' active' : ''}`}
                    aria-selected={selected}
                    aria-controls="workspace-panel-body"
                    aria-label={showDot ? `${tab.label}, new changes` : showCount ? `${tab.label}, ${changesCount} ${changesCount === 1 ? 'file' : 'files'}` : tab.label}
                    aria-keyshortcuts={workspacePanelAriaShortcut({ type: 'tab', tab: tab.id }, isMac)}
                    title={`${tab.label} (${workspacePanelShortcutLabel({ type: 'tab', tab: tab.id }, isMac)})`}
                    tabIndex={selected || (state.view === 'home' && tab.id === openTabs[0]?.id) ? 0 : -1}
                    onClick={() => onSelectView(tab.id)}
                    onKeyDown={(event) => tabKey(event, tab.id)}
                  >
                    <TabIcon tab={tab.id} />
                    <span>{tab.label}</span>
                    {showCount && <span className="workspace-panel-tab-count" aria-hidden="true">{changesCount}</span>}
                    {showDot && (
                      <span className="workspace-panel-tab-dot" aria-hidden="true" title="Files changed since you last looked" />
                    )}
                  </button>
                  <button
                    type="button"
                    className="workspace-panel-tab-close"
                    aria-label={`Close ${tab.label} tab`}
                    title={`Close ${tab.label}`}
                    onClick={() => onCloseTab(tab.id)}
                  >
                    <svg viewBox="0 0 14 14" fill="none" aria-hidden="true">
                      <path d="m4 4 6 6m0-6-6 6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
                    </svg>
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <button
          type="button"
          className="workspace-panel-close"
          aria-label="Close workspace panel"
          aria-keyshortcuts={workspacePanelAriaShortcut({ type: 'toggle' }, isMac)}
          title={`Close workspace panel (${workspacePanelShortcutLabel({ type: 'toggle' }, isMac)})`}
          onClick={onClose}
        >
          <svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m4.5 4.5 7 7m0-7-7 7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
        </button>
      </header>
      <div className="workspace-panel-body" id="workspace-panel-body" role={state.view === 'home' ? 'region' : 'tabpanel'} aria-labelledby={state.view === 'home' ? undefined : `workspace-panel-tab-${state.view}`} aria-label={state.view === 'home' ? 'Workspace tools' : undefined}>
        {state.view === 'home' && (
          <div className="workspace-home">
            <div className="workspace-home-header">
              <span>{projectName || 'Workspace'}</span>
              {hubStats.gitBranch && <span className="workspace-home-branch">{hubStats.gitBranch}</span>}
            </div>
            <nav className="workspace-home-list" aria-label="Workspace tools list">
              {homeItems.map((item) => {
                const isOpen = openIds.includes(item.id);
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`workspace-nav-item${isOpen ? ' is-open' : ''}`}
                    title={`${item.title} (${workspacePanelShortcutLabel({ type: 'tab', tab: item.id }, isMac)})`}
                    onClick={() => onSelectView(item.id)}
                  >
                    <TabIcon tab={item.id} />
                    <span className="workspace-nav-label">{item.title}</span>
                    {item.unread && <span className="workspace-panel-tab-dot" aria-hidden="true" />}
                    {item.count !== undefined && <span className="workspace-nav-count">{item.count}</span>}
                  </button>
                );
              })}
            </nav>
          </div>
        )}

        {openIds.includes('files') && (
          <div className="workspace-panel-pane" hidden={state.view !== 'files'}>
            <FilesTab
              projectId={projectId}
              projectRoot={projectRoot}
              sessionId={sessionId}
              composerTargetId={composerTargetId}
              running={running}
              reveal={effectiveReveal}
            />
          </div>
        )}

        {openIds.includes('changes') && (
          <div className="workspace-panel-pane" hidden={state.view !== 'changes'}>
            <ChangesTab
              session={session}
              projectId={projectId}
              projectRoot={projectRoot}
              composerTargetId={composerTargetId}
              active={state.view === 'changes'}
              running={running}
              panelWidth={effectiveWidth}
              focus={changesFocus}
              requestedPath={changesRequestedPath}
              onChangesCountChange={setChangesCount}
              onRevealInFiles={(path) => revealInFiles(path)}
              onToast={onToast}
            />
          </div>
        )}

        {openIds.includes('browser') && (
          <div className="workspace-panel-pane" hidden={state.view !== 'browser'}>
            <BrowserTab
              projectId={projectId}
              sessionId={composerTargetId}
              active={state.view === 'browser'}
              navigateRequest={browserNavigateRequest}
              onNavigateRequestHandled={onBrowserNavigateHandled}
            />
          </div>
        )}

        {openIds.includes('memory') && (
          <div className="workspace-panel-pane" hidden={state.view !== 'memory'}>
            <TstMemorySidebar
              variant="embedded"
              sessionId={sessionId}
              projectName={projectName}
              composerTargetId={composerTargetId}
              running={running}
              open={state.view === 'memory'}
              onOpenChange={(open) => { if (!open) onClose(); }}
              onRevealInFiles={(path) => revealInFiles(path)}
              onOpenInChanges={openInChanges}
              onToast={onToast}
            />
          </div>
        )}
      </div>
    </aside>
  );
}

function HomeGridIcon() {
  return (
    <svg className="workspace-panel-tab-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1.2" stroke="currentColor" strokeWidth="1.25" />
      <rect x="9" y="2.5" width="4.5" height="4.5" rx="1.2" stroke="currentColor" strokeWidth="1.25" />
      <rect x="2.5" y="9" width="4.5" height="4.5" rx="1.2" stroke="currentColor" strokeWidth="1.25" />
      <rect x="9" y="9" width="4.5" height="4.5" rx="1.2" stroke="currentColor" strokeWidth="1.25" />
    </svg>
  );
}

function TabIcon({ tab }: { tab: WorkspacePanelTab }) {
  if (tab === 'files') {
    return (
      <svg className="workspace-panel-tab-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M2 4a1 1 0 0 1 1-1h3l1.4 1.4H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4Z" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
      </svg>
    );
  }
  if (tab === 'changes') {
    return (
      <svg className="workspace-panel-tab-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M5 3v10M3 5h4M5 13a1.5 1.5 0 1 0 0-3M11 6a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM11 6v3.5a2.5 2.5 0 0 1-2.5 2.5H6.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (tab === 'browser') {
    return (
      <svg className="workspace-panel-tab-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.25" />
        <path d="M2.8 6.3h10.4M2.8 9.7h10.4M8 2.5a8.5 8.5 0 0 1 0 11M8 2.5a8.5 8.5 0 0 0 0 11" stroke="currentColor" strokeWidth="1.15" />
      </svg>
    );
  }
  return (
    <svg className="workspace-panel-tab-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="1.8" fill="currentColor" />
      <circle cx="3.3" cy="4.8" r="1.1" fill="currentColor" />
      <circle cx="12.6" cy="3.8" r="1.1" fill="currentColor" />
      <circle cx="12.6" cy="12.2" r="1.1" fill="currentColor" />
      <circle cx="3.6" cy="11.8" r="1.1" fill="currentColor" />
      <path d="m4.2 5.4 2.5 1.7M9.3 6.8l2.4-2.2M9.4 9.1l2.3 2.3M6.6 9.1l-2.2 2" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
    </svg>
  );
}
