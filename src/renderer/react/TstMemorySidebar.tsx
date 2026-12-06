import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

// Mirrors appearance.ts so VM-based unit tests can load this module standalone.
const APPEARANCE_CHANGED_EVENT = 'cuppet:appearance-changed';

type EditedFile = {
  path: string;
  tool?: string;
  updatedAt?: number;
  mutationId?: string | null;
  executionId?: string | null;
};

type MemoryRecordItem = {
  id?: string;
  key: string;
  value: string;
  scope?: 'session' | 'project' | 'global' | string;
  pinned?: boolean;
  stale?: boolean;
  verified?: boolean;
  createdAt?: number;
  file_hashes?: Record<string, string>;
};

type Pe3Summary = {
  enabled?: boolean;
  reason?: string;
  agents?: unknown[];
  stats?: { localizationHits?: number; localizationQueries?: number };
};

type GraphStats = {
  files?: number;
  modules?: number;
  symbols?: number;
  edges?: number;
  progress?: { discovered?: number; indexed?: number; skipped?: number; complete?: boolean };
};

type MemoryGraphSnapshot = {
  available?: boolean;
  reason?: string;
  root?: string;
  graph?: GraphStats;
  files?: string[];
  editedFiles?: EditedFile[];
};

type GraphNode = {
  id: string;
  path: string;
  label: string;
  kind: 'file' | 'group';
  x: number;
  y: number;
  childCount?: number;
  expanded?: boolean;
  editedAt: number;
  tool?: string;
};

type GraphEdge = { from: string; to: string };

type Props = {
  sessionId: string | null;
  projectName?: string | null;
  composerTargetId?: string | null;
  running?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** `embedded` fills a host container such as the workspace panel, which owns closing. */
  variant?: 'floating' | 'embedded';
  onRevealInFiles?: (path: string) => void;
  onOpenInChanges?: (path: string) => void;
  onToast?: (message: unknown) => void;
};

const MAX_GRAPH_FILES = 180;
const ACTIVE_EDIT_MS = 12_000;
const MIN_GRAPH_ZOOM = 0.2;
const MAX_GRAPH_ZOOM = 8.0;
const NODE_CLICK_RADIUS = 13;
const DRAG_THRESHOLD = 5;
const ROOT_NODE_PATH = '__cuppet_root__';
const GRAPH_COLUMN_GAP = 172;
const GRAPH_ROW_GAP = 30;
const GRAPH_LABEL_WIDTH = 148;

export function TstMemorySidebar({
  sessionId,
  projectName,
  composerTargetId = null,
  running = false,
  open: openProp,
  onOpenChange,
  variant = 'floating',
  onRevealInFiles,
  onOpenInChanges,
  onToast,
}: Props) {
  const embedded = variant === 'embedded';
  const [snapshot, setSnapshot] = useState<MemoryGraphSnapshot | null>(null);
  const [memories, setMemories] = useState<{ available: boolean; records: MemoryRecordItem[]; reason?: string }>({ available: true, records: [] });
  const [pe3, setPe3] = useState<Pe3Summary | null>(null);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = openProp ?? uncontrolledOpen;
  const setOpen = useCallback((value: boolean | ((current: boolean) => boolean)) => {
    const next = typeof value === 'function' ? value(openProp ?? uncontrolledOpen) : value;
    if (onOpenChange) onOpenChange(next);
    else setUncontrolledOpen(next);
  }, [onOpenChange, openProp, uncontrolledOpen]);
  const [loading, setLoading] = useState(false);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [subView, setSubView] = useState<'memories' | 'index'>('memories');
  const [showGraphMap, setShowGraphMap] = useState(false);
  const [memorySearch, setMemorySearch] = useState('');
  const [composerOpen, setComposerOpen] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [newValue, setNewValue] = useState('');
  const [newScope, setNewScope] = useState<'project' | 'session' | 'global'>('project');
  const [newPinned, setNewPinned] = useState(false);
  const [savingMemory, setSavingMemory] = useState(false);

  const refresh = useCallback(async (quiet = false) => {
    if (!sessionId) {
      setSnapshot(null);
      setMemories({ available: true, records: [] });
      setPe3(null);
      return;
    }
    if (!quiet) setLoading(true);
    try {
      const [graph, queryRes, pe3Res] = await Promise.all([
        window.cuppet.cognitive.memoryGraph(sessionId).catch((error: unknown) => ({ available: false, reason: cleanError(error), files: [], editedFiles: [] })),
        embedded && window.cuppet.cognitive?.memoryQuery
          ? window.cuppet.cognitive.memoryQuery(sessionId, { query: '', limit: 60 }).catch((error: unknown) => ({ available: false, records: [], reason: cleanError(error) }))
          : Promise.resolve({ available: true, records: [] }),
        embedded && window.cuppet.pe3?.status
          ? window.cuppet.pe3.status(sessionId).catch(() => null)
          : Promise.resolve(null),
      ]);
      setSnapshot(graph && typeof graph === 'object' ? graph : { available: false, reason: 'TST graph returned an invalid snapshot', files: [], editedFiles: [] });
      if (embedded && queryRes && typeof queryRes === 'object') {
        const list = Array.isArray((queryRes as { records?: unknown[] }).records) ? (queryRes as { records: MemoryRecordItem[] }).records : [];
        setMemories({
          available: (queryRes as { available?: boolean }).available !== false,
          records: list.filter((item) => item && typeof item.key === 'string'),
          reason: typeof (queryRes as { reason?: unknown }).reason === 'string' ? (queryRes as { reason: string }).reason : undefined,
        });
      }
      if (embedded && pe3Res && typeof pe3Res === 'object') {
        setPe3(pe3Res as Pe3Summary);
      }
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [embedded, sessionId]);

  useEffect(() => {
    if (!open) return;
    setSelectedPath(null);
    void refresh();
  }, [open, refresh]);

  useEffect(() => {
    if (!sessionId || !open) return;
    const interval = window.setInterval(() => void refresh(true), running ? 2200 : 8000);
    return () => window.clearInterval(interval);
  }, [open, refresh, running, sessionId]);

  useEffect(() => {
    if (!sessionId || !open) return;
    let timer: number | null = null;
    const unsubscribe = window.cuppet.onEvent((event: any) => {
      if (!event || (event.sessionId && event.sessionId !== sessionId)) return;
      const type = String(event.type ?? '');
      if (!type.includes('tool') && !type.includes('mutation') && !type.includes('graph') && !type.includes('memory') && type !== 'message.completed') return;
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => void refresh(true), 180);
    });
    return () => {
      if (timer) window.clearTimeout(timer);
      unsubscribe?.();
    };
  }, [open, refresh, sessionId]);

  const saveMemory = async (event: React.FormEvent) => {
    event.preventDefault();
    const key = newKey.trim();
    const value = newValue.trim();
    if (!sessionId || !key || !value || savingMemory) return;
    setSavingMemory(true);
    try {
      await window.cuppet.commands.execute(sessionId, {
        id: 'cuppet.memory.remember',
        input: { key, value, scope: newScope, pinned: newPinned },
      });
      setNewKey('');
      setNewValue('');
      setNewPinned(false);
      setComposerOpen(false);
      onToast?.(`Saved memory "${key}"`);
      await refresh(true);
    } catch (error) {
      onToast?.(cleanError(error));
    } finally {
      setSavingMemory(false);
    }
  };

  const forgetMemory = async (key: string) => {
    if (!sessionId || !key) return;
    try {
      await window.cuppet.commands.execute(sessionId, { id: 'cuppet.memory.forget', input: { key } });
      onToast?.(`Removed memory "${key}"`);
      await refresh(true);
    } catch (error) {
      onToast?.(cleanError(error));
    }
  };

  const citeMemory = (item: MemoryRecordItem) => {
    if (!composerTargetId || typeof window === 'undefined' || typeof CustomEvent !== 'function') return;
    const detail = { sessionId: composerTargetId, attachments: [], text: `Memory (${item.key}):\n${item.value}`, result: 'unavailable' };
    window.dispatchEvent(new CustomEvent('cuppet:composer-attach', { detail }));
    if (detail.result === 'attached') onToast?.(`Added memory "${item.key}" to chat`);
    else if (detail.result === 'unavailable') onToast?.('Open the chat composer to add context.');
  };

  if (!open) return null;
  if (!embedded && !sessionId) return null;

  const files = Array.isArray(snapshot?.files) ? snapshot!.files! : [];
  const edits = Array.isArray(snapshot?.editedFiles) ? snapshot!.editedFiles! : [];
  const recent = [...edits].sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0)).slice(0, 5);
  const selected = selectedPath && selectedPath !== ROOT_NODE_PATH ? edits.find((item) => normalizePath(item.path) === normalizePath(selectedPath)) : null;
  const indexing = snapshot?.graph?.progress;
  const searchNeedle = memorySearch.trim().toLowerCase();
  const filteredMemories = searchNeedle
    ? memories.records.filter((item) => item.key.toLowerCase().includes(searchNeedle) || item.value.toLowerCase().includes(searchNeedle))
    : memories.records;

  if (embedded) {
    return (
      <aside className="memory-sidebar memory-sidebar-embedded" aria-label="Memory">
        {!sessionId ? (
          <div className="memory-graph-empty">
            <MemoryIcon />
            <strong>Start a chat to access Memory</strong>
            <span>Saved project conventions, session notes, and indexed semantic context will appear here once a chat session exists.</span>
          </div>
        ) : (
          <>
            <div className="memory-panel-toolbar">
              <div className="memory-segmented" role="tablist" aria-label="Memory views">
                <button
                  type="button"
                  role="tab"
                  aria-selected={subView === 'memories'}
                  className={`memory-segmented-btn${subView === 'memories' ? ' active' : ''}`}
                  onClick={() => setSubView('memories')}
                >
                  Memories
                  {memories.records.length > 0 && <span className="memory-pill-count">{memories.records.length}</span>}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={subView === 'index'}
                  className={`memory-segmented-btn${subView === 'index' ? ' active' : ''}`}
                  onClick={() => setSubView('index')}
                >
                  Semantic index
                </button>
              </div>
              <div className="memory-toolbar-right">
                {subView === 'memories' && (
                  <button
                    type="button"
                    className={`memory-add-btn${composerOpen ? ' active' : ''}`}
                    aria-expanded={composerOpen}
                    onClick={() => setComposerOpen((v) => !v)}
                  >
                    + Remember
                  </button>
                )}
                <button
                  type="button"
                  className="changes-icon-button"
                  title="Refresh memory"
                  aria-label="Refresh memory"
                  onClick={() => void refresh()}
                >
                  <RefreshIcon spinning={loading} />
                </button>
              </div>
            </div>

            {subView === 'memories' ? (
              <div className="memory-panel-scroll">
                {composerOpen && (
                  <form className="memory-compose-card" onSubmit={(event) => void saveMemory(event)}>
                    <input
                      type="text"
                      className="memory-compose-input"
                      placeholder="Memory key (e.g. build-command, style-guide)"
                      value={newKey}
                      maxLength={240}
                      onChange={(e) => setNewKey(e.target.value)}
                      required
                    />
                    <textarea
                      className="memory-compose-textarea"
                      placeholder="What should Cuppet remember for this project or chat?"
                      rows={3}
                      value={newValue}
                      maxLength={4000}
                      onChange={(e) => setNewValue(e.target.value)}
                      required
                    />
                    <div className="memory-compose-footer">
                      <div className="memory-segmented" role="group" aria-label="Memory scope">
                        {(['project', 'session', 'global'] as const).map((scopeOption) => (
                          <button
                            key={scopeOption}
                            type="button"
                            className={`memory-segmented-btn${newScope === scopeOption ? ' active' : ''}`}
                            aria-pressed={newScope === scopeOption}
                            onClick={() => setNewScope(scopeOption)}
                          >
                            {scopeOption === 'session' ? 'Chat' : scopeOption === 'project' ? 'Project' : 'Global'}
                          </button>
                        ))}
                      </div>
                      <label className="memory-pin-toggle">
                        <input type="checkbox" checked={newPinned} onChange={(e) => setNewPinned(e.target.checked)} />
                        <span>Pin</span>
                      </label>
                      <button type="submit" className="memory-save-btn" disabled={savingMemory || !newKey.trim() || !newValue.trim()}>
                        {savingMemory ? 'Saving…' : 'Save'}
                      </button>
                    </div>
                  </form>
                )}

                <div className="memory-filter-bar">
                  <input
                    type="search"
                    className="memory-filter-input"
                    placeholder="Filter saved memories…"
                    aria-label="Filter saved memories"
                    value={memorySearch}
                    onChange={(e) => setMemorySearch(e.target.value)}
                  />
                </div>

                {!memories.available && memories.reason && (
                  <div className="memory-inline-notice">{memories.reason}</div>
                )}

                {filteredMemories.length > 0 ? (
                  <div className="memory-cards">
                    {filteredMemories.map((record, index) => {
                      const refPaths = Object.keys(record.file_hashes ?? {});
                      const scopeLabel = record.scope === 'session' ? 'Chat' : record.scope === 'global' ? 'Global' : 'Project';
                      return (
                        <article key={record.id ?? `${record.key}:${index}`} className={`memory-card${record.pinned ? ' pinned' : ''}${record.stale ? ' stale' : ''}`}>
                          <div className="memory-card-top">
                            <span className="memory-card-key" title={record.key}>{record.key}</span>
                            <span className="memory-card-badges">
                              <span className="memory-scope-badge">{scopeLabel}</span>
                              {record.pinned && <span className="memory-scope-badge accent">Pinned</span>}
                              {record.stale && <span className="memory-scope-badge warn">Stale</span>}
                            </span>
                          </div>
                          <p className="memory-card-value">{record.value}</p>
                          <div className="memory-card-actions">
                            {refPaths.slice(0, 2).map((refPath) => (
                              onRevealInFiles ? (
                                <button key={refPath} type="button" className="memory-card-chip" onClick={() => onRevealInFiles(normalizePath(refPath))}>
                                  {leafName(refPath)}
                                </button>
                              ) : null
                            ))}
                            <span className="memory-card-spacer" />
                            {composerTargetId && (
                              <button type="button" className="memory-card-action" onClick={() => citeMemory(record)}>
                                Add to chat
                              </button>
                            )}
                            <button type="button" className="memory-card-action danger" onClick={() => void forgetMemory(record.key)}>
                              Forget
                            </button>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                ) : (
                  <div className="memory-empty-state">
                    <MemoryIcon />
                    <strong>{searchNeedle ? 'No matching memories' : 'No saved memories yet'}</strong>
                    <span>
                      {searchNeedle
                        ? 'Try a different filter or clear search.'
                        : 'Save conventions, architecture notes, or use /remember in chat. Files belong in the Files tab; Memory tracks durable context.'}
                    </span>
                    {!searchNeedle && !composerOpen && (
                      <button type="button" className="memory-save-btn" onClick={() => setComposerOpen(true)}>
                        Remember a project note
                      </button>
                    )}
                  </div>
                )}

                {recent.length > 0 && (
                  <section className="memory-activity-section memory-embedded-activity">
                    <div className="memory-section-heading">
                      <span>Recent session mutations</span>
                      {running ? <span className="memory-live"><i /> live</span> : null}
                    </div>
                    <div className="memory-activity-list">
                      {recent.map((item, index) => (
                        <button
                          type="button"
                          key={`${item.mutationId ?? item.path}:${index}`}
                          className="memory-activity-item"
                          onClick={() => onOpenInChanges ? onOpenInChanges(normalizePath(item.path)) : onRevealInFiles?.(normalizePath(item.path))}
                        >
                          <span className="memory-activity-pulse" />
                          <span className="memory-activity-copy">
                            <strong title={item.path}>{leafName(item.path)}</strong>
                            <small>{humanTool(item.tool || 'edit')} · {relativeTime(item.updatedAt ?? 0)}</small>
                          </span>
                        </button>
                      ))}
                    </div>
                  </section>
                )}
              </div>
            ) : (
              <div className="memory-panel-scroll">
                <div className="memory-metric-grid">
                  <div className="memory-metric-card">
                    <span className="memory-metric-label">Indexed files</span>
                    <strong className="memory-metric-value">{snapshot?.graph?.files ?? files.length}</strong>
                  </div>
                  <div className="memory-metric-card">
                    <span className="memory-metric-label">Symbols</span>
                    <strong className="memory-metric-value">{snapshot?.graph?.symbols ?? 0}</strong>
                  </div>
                  <div className="memory-metric-card">
                    <span className="memory-metric-label">Modules</span>
                    <strong className="memory-metric-value">{snapshot?.graph?.modules ?? 0}</strong>
                  </div>
                  <div className="memory-metric-card">
                    <span className="memory-metric-label">Edges</span>
                    <strong className="memory-metric-value">{snapshot?.graph?.edges ?? 0}</strong>
                  </div>
                </div>

                <div className="memory-status-card">
                  <div className="memory-status-row">
                    <span>Indexer state</span>
                    <span className={`memory-scope-badge ${indexing?.complete ? 'ready' : 'accent'}`}>
                      {indexing?.complete ? 'Indexed' : snapshot?.available === false ? 'Unavailable' : 'Indexing'}
                    </span>
                  </div>
                  {pe3 && (
                    <div className="memory-status-row">
                      <span>Context router (PE3)</span>
                      <span className="memory-status-meta">
                        {pe3.enabled === false
                          ? (pe3.reason || 'Disabled')
                          : `${Array.isArray(pe3.agents) ? pe3.agents.length : 1} agents · ${pe3.stats?.localizationHits ?? 0} semantic hits`}
                      </span>
                    </div>
                  )}
                  <div className="memory-status-actions">
                    <button
                      type="button"
                      className="memory-card-action"
                      onClick={() => setShowGraphMap((v) => !v)}
                    >
                      {showGraphMap ? 'Hide structure canvas' : 'Show structure canvas'}
                    </button>
                  </div>
                </div>

                {showGraphMap && (
                  <div className="memory-graph-stage memory-graph-stage-inline">
                    {files.length || edits.length ? (
                      <MemoryGraphCanvas
                        files={files.length > 0 ? files : edits.map((e) => e.path)}
                        edits={edits}
                        selectedPath={selectedPath}
                        onSelect={setSelectedPath}
                        onOpenFile={onRevealInFiles}
                      />
                    ) : (
                      <div className="memory-graph-empty">
                        <span>No indexed nodes loaded yet.</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </aside>
    );
  }

  return (
    <aside className="memory-sidebar" aria-label="TST memory graph">
      <header className="memory-sidebar-header">
        <div className="memory-sidebar-title-wrap">
          <div className="memory-sidebar-icon"><MemoryIcon /></div>
          <div>
            <div className="memory-sidebar-title">TST memory</div>
            <div className="memory-sidebar-subtitle">{projectName || 'Project graph'}</div>
          </div>
        </div>
        <div className="memory-sidebar-actions">
          <button type="button" className="memory-icon-button" title="Refresh memory graph" aria-label="Refresh memory graph" onClick={() => void refresh()}>
            <RefreshIcon spinning={loading} />
          </button>
          <button type="button" className="memory-icon-button" title="Hide memory sidebar" aria-label="Hide memory sidebar" onClick={() => setOpen(false)}>
            <CloseIcon />
          </button>
        </div>
      </header>

      <div className="memory-sidebar-stats" aria-label="Memory graph status">
        <span><strong>{snapshot?.graph?.files ?? files.length}</strong> files</span>
        <span><strong>{snapshot?.graph?.symbols ?? 0}</strong> symbols</span>
        <span className={indexing?.complete ? 'ready' : 'indexing'}>{indexing?.complete ? 'Indexed' : 'Indexing'}</span>
        {embedded && (
          <button
            type="button"
            className="changes-icon-button memory-embedded-refresh"
            title="Refresh memory graph"
            aria-label="Refresh memory graph"
            onClick={() => void refresh()}
          >
            <RefreshIcon spinning={loading} />
          </button>
        )}
      </div>

      <div className="memory-graph-stage">
        {!embedded && (
          <button
            type="button"
            className="memory-floating-close-button"
            aria-label="Close project graph"
            title="Close project graph"
            onClick={() => setOpen(false)}
          >
            ×
          </button>
        )}
        {snapshot?.available === false && !edits.length ? (
          <div className="memory-graph-empty">
            <MemoryIcon />
            <strong>TST graph unavailable</strong>
            <span>{snapshot.reason || 'Open a project-bound chat to visualize memory.'}</span>
            {!embedded && <button type="button" className="memory-dismiss-btn" onClick={() => setOpen(false)}>Close graph</button>}
          </div>
        ) : files.length || edits.length ? (
          <MemoryGraphCanvas
            files={files.length > 0 ? files : edits.map((e) => e.path)}
            edits={edits}
            selectedPath={selectedPath}
            onSelect={setSelectedPath}
            onOpenFile={onRevealInFiles}
          />
        ) : (
          <div className="memory-graph-empty">
            <MemoryIcon />
            <strong>{loading ? 'Loading project memory…' : 'Building project memory…'}</strong>
            <span>Nodes appear as TST indexes files and Cuppet touches the workspace.</span>
            {!embedded && <button type="button" className="memory-dismiss-btn" onClick={() => setOpen(false)}>Close graph</button>}
          </div>
        )}
        <div className="memory-graph-legend" aria-hidden="true">
          <span><i className="memory-dot file" />file</span>
          <span><i className="memory-dot edited" />edited</span>
          <span><i className="memory-dot group" />folder</span>
        </div>
      </div>

      {selectedPath && (
        <div className="memory-node-inspector">
          <div className="memory-inspector-header">
            <div className="memory-inspector-label">Selected node</div>
            {selectedPath !== ROOT_NODE_PATH && (onRevealInFiles || (selected && onOpenInChanges)) && (
              <div className="memory-inspector-actions">
                {onRevealInFiles && (
                  <button
                    type="button"
                    className="memory-inspector-action"
                    onClick={() => onRevealInFiles(normalizePath(selectedPath))}
                  >
                    Open in Files
                  </button>
                )}
                {selected && onOpenInChanges && (
                  <button
                    type="button"
                    className="memory-inspector-action"
                    onClick={() => onOpenInChanges(normalizePath(selectedPath))}
                  >
                    Changes
                  </button>
                )}
              </div>
            )}
          </div>
          <strong title={displayGraphPath(selectedPath)}>{displayGraphPath(selectedPath)}</strong>
          <div className="memory-inspector-meta">
            {selected?.updatedAt ? <span>Edited {relativeTime(selected.updatedAt)}</span> : <span>Indexed by TST</span>}
            {selected?.tool ? <span>{humanTool(selected.tool)}</span> : null}
          </div>
        </div>
      )}

      <section className="memory-activity-section">
        <div className="memory-section-heading">
          <span>Workspace activity</span>
          {running ? <span className="memory-live"><i /> live</span> : null}
        </div>
        {recent.length ? (
          <div className="memory-activity-list">
            {recent.map((item, index) => (
              <button type="button" key={`${item.mutationId ?? item.path}:${index}`} className="memory-activity-item" onClick={() => setSelectedPath(item.path)}>
                <span className="memory-activity-pulse" />
                <span className="memory-activity-copy">
                  <strong title={item.path}>{leafName(item.path)}</strong>
                  <small>{humanTool(item.tool || 'edit')} · {relativeTime(item.updatedAt ?? 0)}</small>
                </span>
              </button>
            ))}
          </div>
        ) : (
          <div className="memory-activity-empty">No file mutations in this chat yet.</div>
        )}
      </section>
    </aside>
  );
}

type GraphTheme = {
  light: boolean;
  edge: string;
  edgeHighlight: string;
  edgeDrag: string;
  nodeFile: string;
  nodeGroup: string;
  nodeRoot: string;
  nodeActive: string;
  nodeSelected: string;
  label: string;
  labelActive: string;
  labelSelected: string;
  ringSelected: string;
  ringHover: string;
  tooltipBg: string;
  tooltipBorder: string;
  tooltipText: string;
};

function readGraphTheme(): GraphTheme {
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const light = root?.dataset?.theme === 'light';
  const styles = root && typeof getComputedStyle === 'function' ? getComputedStyle(root) : null;
  const val = (name: string, fallback: string) => styles?.getPropertyValue(name).trim() || fallback;
  const accent = val('--accent', light ? '#2256ab' : '#91baff');
  const text = val('--text', light ? '#1d2b3f' : '#edf1f7');
  const textSecondary = val('--text-secondary', light ? '#3e5068' : '#c4cedc');
  const muted = val('--muted', light ? '#526174' : '#a6b2c4');
  const panel = val('--panel', light ? '#ffffff' : '#24262b');
  const line = val('--line', light ? '#c4ccd8' : '#454e5c');
  return {
    light,
    edge: light ? 'rgba(82, 97, 116, .32)' : 'rgba(145, 161, 190, .24)',
    edgeHighlight: accent,
    edgeDrag: accent,
    nodeFile: muted,
    nodeGroup: textSecondary,
    nodeRoot: text,
    nodeActive: accent,
    nodeSelected: text,
    label: textSecondary,
    labelActive: accent,
    labelSelected: text,
    ringSelected: text,
    ringHover: accent,
    tooltipBg: panel,
    tooltipBorder: line,
    tooltipText: text,
  };
}

function MemoryGraphCanvas({ files, edits, selectedPath, onSelect, onOpenFile }: { files: string[]; edits: EditedFile[]; selectedPath: string | null; onSelect: (path: string | null) => void; onOpenFile?: (path: string) => void }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [expandedPaths, setExpandedPaths] = useState(() => new Set([ROOT_NODE_PATH]));
  const scene = useMemo(() => buildScene(files, edits, expandedPaths), [files, edits, expandedPaths]);
  const sceneRef = useRef(scene);
  const selectedRef = useRef(selectedPath);
  const themeRef = useRef<GraphTheme>(readGraphTheme());
  const zoomRef = useRef(1);
  const [zoomDisplay, setZoomDisplay] = useState(100);
  const panRef = useRef({ x: 0, y: 0 });
  const customPositionsRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const draggedNodeRef = useRef<GraphNode | null>(null);
  const hoveredNodeIdRef = useRef<string | null>(null);
  const pointerRef = useRef<{
    x: number;
    y: number;
    startX: number;
    startY: number;
    dragging: boolean;
    moved: boolean;
    mode: 'node' | 'pan';
    node: GraphNode | null;
  }>({
    x: 0,
    y: 0,
    startX: 0,
    startY: 0,
    dragging: false,
    moved: false,
    mode: 'pan',
    node: null,
  });
  const projectedRef = useRef<Array<{ node: GraphNode; x: number; y: number; r: number; labelWidth: number }>>([]);

  useEffect(() => {
    for (const node of scene.nodes) {
      const custom = customPositionsRef.current.get(node.id);
      if (custom) {
        node.x = custom.x;
        node.y = custom.y;
      }
    }
    sceneRef.current = scene;
  }, [scene]);

  useEffect(() => {
    selectedRef.current = selectedPath;
    if (!selectedPath) return;
    setExpandedPaths((current) => {
      const next = new Set(current);
      for (const path of graphTracePaths(selectedPath)) {
        if (path !== selectedPath) next.add(path);
      }
      return next.size === current.size ? current : next;
    });
  }, [selectedPath]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext('2d');
    if (!context) return;
    let frame = 0;
    let width = 1;
    let height = 1;
    let dpr = 1;

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = Math.max(1, rect.width);
      height = Math.max(1, rect.height);
      const pxWidth = Math.round(width * dpr);
      const pxHeight = Math.round(height * dpr);
      if (canvas.width !== pxWidth || canvas.height !== pxHeight) {
        canvas.width = pxWidth;
        canvas.height = pxHeight;
      }
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    const syncTheme = () => { themeRef.current = readGraphTheme(); };
    syncTheme();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    const themeObserver = new MutationObserver(syncTheme);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    window.addEventListener(APPEARANCE_CHANGED_EVENT, syncTheme);
    resize();

    const render = (now: number) => {
      drawScene(
        context,
        width,
        height,
        sceneRef.current,
        zoomRef.current,
        panRef.current,
        selectedRef.current,
        draggedNodeRef.current?.id ?? null,
        hoveredNodeIdRef.current,
        projectedRef,
        now,
        themeRef.current,
      );
      frame = requestAnimationFrame(render);
    };
    frame = requestAnimationFrame(render);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      themeObserver.disconnect();
      window.removeEventListener(APPEARANCE_CHANGED_EVENT, syncTheme);
    };
  }, []);

  const pointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;

    let hit: { node: GraphNode; x: number; y: number; r: number; labelWidth: number } | null = null;
    let bestDistance = Infinity;
    for (const item of [...projectedRef.current].reverse()) {
      const distance = Math.hypot(item.x - px, item.y - py);
      const hitRadius = Math.max(NODE_CLICK_RADIUS, item.r + 8);
      const onLabel = item.labelWidth > 0 && px >= item.x + 10 && px <= item.x + 10 + item.labelWidth && Math.abs(py - item.y) <= 9;
      if ((distance <= hitRadius || onLabel) && distance < bestDistance) {
        hit = item;
        bestDistance = distance;
      }
    }

    pointerRef.current = {
      x: event.clientX,
      y: event.clientY,
      startX: event.clientX,
      startY: event.clientY,
      dragging: true,
      moved: false,
      mode: hit ? 'node' : 'pan',
      node: hit ? hit.node : null,
    };

    draggedNodeRef.current = hit ? hit.node : null;
    canvas.style.cursor = 'grabbing';
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
  };

  const pointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    if (!pointerRef.current.dragging) {
      const rect = canvas.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      let hovering = false;
      let hoveredNode: GraphNode | null = null;
      for (const item of [...projectedRef.current].reverse()) {
        const distance = Math.hypot(item.x - px, item.y - py);
        const onLabel = item.labelWidth > 0 && px >= item.x + 10 && px <= item.x + 10 + item.labelWidth && Math.abs(py - item.y) <= 9;
        if (distance <= Math.max(NODE_CLICK_RADIUS, item.r + 7) || onLabel) {
          hovering = true;
          hoveredNode = item.node;
          break;
        }
      }
      hoveredNodeIdRef.current = hoveredNode ? hoveredNode.id : null;
      canvas.style.cursor = hovering ? 'grab' : 'default';
      return;
    }

    canvas.style.cursor = 'grabbing';
    const dx = event.clientX - pointerRef.current.x;
    const dy = event.clientY - pointerRef.current.y;
    const totalDistance = Math.hypot(event.clientX - pointerRef.current.startX, event.clientY - pointerRef.current.startY);

    if (!pointerRef.current.moved && totalDistance <= DRAG_THRESHOLD) {
      return;
    }
    pointerRef.current.moved = true;

    if (pointerRef.current.mode === 'node' && draggedNodeRef.current) {
      const node = draggedNodeRef.current;
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(1, rect.width);
      const height = Math.max(1, rect.height);
      const view = getGraphView(sceneRef.current, width, height, zoomRef.current, panRef.current);
      node.x += dx / view.scale;
      node.y += dy / view.scale;
      customPositionsRef.current.set(node.id, { x: node.x, y: node.y });
    } else if (pointerRef.current.mode === 'pan') {
      panRef.current.x += dx;
      panRef.current.y += dy;
    }

    pointerRef.current.x = event.clientX;
    pointerRef.current.y = event.clientY;
  };

  const pointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (canvas) canvas.style.cursor = 'default';

    if (!pointerRef.current.moved) {
      const rect = event.currentTarget.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      let hit: { node: GraphNode; x: number; y: number; r: number; labelWidth: number } | null = null;
      let bestDistance = Infinity;
      for (const item of [...projectedRef.current].reverse()) {
        const distance = Math.hypot(item.x - x, item.y - y);
        const hitRadius = Math.max(NODE_CLICK_RADIUS, item.r + 7);
        const onLabel = item.labelWidth > 0 && x >= item.x + 10 && x <= item.x + 10 + item.labelWidth && Math.abs(y - item.y) <= 9;
        if ((distance <= hitRadius || onLabel) && distance < bestDistance) {
          hit = item;
          bestDistance = distance;
        }
      }
      if (hit?.node.kind === 'group' && hit.node.childCount) {
        const path = hit.node.path;
        setExpandedPaths((current) => {
          const next = new Set(current);
          if (next.has(path)) next.delete(path);
          else next.add(path);
          return next;
        });
      }
      onSelect(hit?.node.path ?? null);
    } else if (pointerRef.current.mode === 'node' && draggedNodeRef.current) {
      onSelect(draggedNodeRef.current.path);
    }

    pointerRef.current.dragging = false;
    pointerRef.current.node = null;
    draggedNodeRef.current = null;
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch {}
  };

  const wheel = (event: React.WheelEvent<HTMLCanvasElement>) => {
    event.preventDefault();
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const mouseX = event.clientX - rect.left;
    const mouseY = event.clientY - rect.top;
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);

    const deltaUnit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1;
    const delta = event.deltaY * deltaUnit;
    const oldZoom = zoomRef.current;
    const next = oldZoom * Math.exp(-delta * 0.0016);
    const newZoom = Math.max(MIN_GRAPH_ZOOM, Math.min(MAX_GRAPH_ZOOM, next));

    if (Math.abs(newZoom - oldZoom) > 0.001) {
      const currentView = getGraphView(sceneRef.current, width, height, oldZoom, panRef.current);
      const nextView = getGraphView(sceneRef.current, width, height, newZoom, { x: 0, y: 0 });
      const zoomRatio = newZoom / oldZoom;
      panRef.current.x = mouseX - nextView.x - (mouseX - currentView.x) * zoomRatio;
      panRef.current.y = mouseY - nextView.y - (mouseY - currentView.y) * zoomRatio;
      zoomRef.current = newZoom;
      setZoomDisplay(Math.round(newZoom * 100));
    }
  };

  const zoomIn = () => {
    const oldZoom = zoomRef.current;
    const newZoom = Math.min(MAX_GRAPH_ZOOM, Number((oldZoom * 1.35).toFixed(2)));
    zoomRef.current = newZoom;
    setZoomDisplay(Math.round(newZoom * 100));
  };

  const zoomOut = () => {
    const oldZoom = zoomRef.current;
    const newZoom = Math.max(MIN_GRAPH_ZOOM, Number((oldZoom / 1.35).toFixed(2)));
    zoomRef.current = newZoom;
    setZoomDisplay(Math.round(newZoom * 100));
  };

  const resetView = () => {
    zoomRef.current = 1;
    panRef.current = { x: 0, y: 0 };
    setZoomDisplay(100);
  };

  const resetLayout = () => {
    customPositionsRef.current.clear();
    const freshScene = buildScene(files, edits, expandedPaths);
    sceneRef.current = freshScene;
    resetView();
  };

  return (
    <>
      <canvas
        ref={canvasRef}
        className="memory-graph-canvas"
        aria-label="Project tree. Click folders to expand or collapse; drag to pan and scroll to zoom."
        onContextMenu={(e) => e.preventDefault()}
        onDoubleClick={(event) => {
          if (!onOpenFile) return;
          const rect = event.currentTarget.getBoundingClientRect();
          const px = event.clientX - rect.left;
          const py = event.clientY - rect.top;
          for (const item of [...projectedRef.current].reverse()) {
            const distance = Math.hypot(item.x - px, item.y - py);
            const onLabel = item.labelWidth > 0 && px >= item.x + 10 && px <= item.x + 10 + item.labelWidth && Math.abs(py - item.y) <= 9;
            if ((distance <= Math.max(NODE_CLICK_RADIUS, item.r + 7) || onLabel) && item.node.kind === 'file') {
              onOpenFile(normalizePath(item.node.path));
              break;
            }
          }
        }}
        onWheel={wheel}
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerUp}
        onPointerCancel={() => {
          pointerRef.current.dragging = false;
          draggedNodeRef.current = null;
          if (canvasRef.current) canvasRef.current.style.cursor = 'default';
        }}
      />
      <div className="memory-graph-controls" aria-label="Graph navigation controls">
        <button
          type="button"
          className="memory-graph-control-btn"
          title="Zoom in (+)"
          aria-label="Zoom in"
          onClick={zoomIn}
        >+</button>
        <span className="memory-graph-zoom-label" title="Current zoom level">{zoomDisplay}%</span>
        <button
          type="button"
          className="memory-graph-control-btn"
          title="Zoom out (−)"
          aria-label="Zoom out"
          onClick={zoomOut}
        >−</button>
        <button
          type="button"
          className="memory-graph-control-btn"
          title="Reset tree view"
          aria-label="Reset view"
          onClick={resetView}
        >⊙</button>
        <button
          type="button"
          className="memory-graph-control-btn"
          title="Reset node positions"
          aria-label="Reset node positions"
          onClick={resetLayout}
        >↺</button>
      </div>
    </>
  );
}

function buildScene(filesInput: string[], edits: EditedFile[], expandedPaths = new Set([ROOT_NODE_PATH])) {
  const editByPath = new Map(edits.map((item) => [normalizePath(item.path), item]));
  const uniqueFiles = [...new Set([...filesInput, ...edits.map((item) => item.path)].map(normalizePath).filter(Boolean))];
  const prioritized = uniqueFiles
    .map((path) => ({ path, editedAt: Number(editByPath.get(path)?.updatedAt ?? 0) }))
    .sort((a, b) => b.editedAt - a.editedAt || a.path.localeCompare(b.path))
    .slice(0, MAX_GRAPH_FILES);
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const folderPaths = new Set<string>();

  for (const { path } of prioritized) {
    const segments = pathSegments(path);
    for (let depth = 1; depth < segments.length; depth += 1) {
      folderPaths.add(segments.slice(0, depth).join('/'));
    }
  }

  const root: GraphNode = { id: `group:${ROOT_NODE_PATH}`, path: ROOT_NODE_PATH, label: 'root', kind: 'group', x: 0, y: 0, editedAt: 0 };
  nodes.push(root);

  const sortedFolders = [...folderPaths].sort((a, b) => pathSegments(a).length - pathSegments(b).length || a.localeCompare(b));
  for (const folderPath of sortedFolders) {
    const segments = pathSegments(folderPath);
    nodes.push({
      id: `group:${folderPath}`,
      path: folderPath,
      label: segments.at(-1) || folderPath,
      kind: 'group',
      x: 0,
      y: 0,
      editedAt: 0,
    });
    const parentPath = segments.slice(0, -1).join('/');
    edges.push({ from: parentPath ? `group:${parentPath}` : root.id, to: `group:${folderPath}` });
  }

  for (const { path } of prioritized) {
    const edit = editByPath.get(path);
    const segments = pathSegments(path);
    const parentPath = segments.slice(0, -1).join('/');
    nodes.push({
      id: `file:${path}`,
      path,
      label: leafName(path),
      kind: 'file',
      x: 0,
      y: 0,
      editedAt: Number(edit?.updatedAt ?? 0),
      tool: edit?.tool,
    });
    edges.push({ from: parentPath ? `group:${parentPath}` : root.id, to: `file:${path}` });
  }

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map<string, GraphNode[]>();
  for (const edge of edges) {
    const child = byId.get(edge.to)!;
    const siblings = children.get(edge.from) ?? [];
    siblings.push(child);
    children.set(edge.from, siblings);
  }
  for (const siblings of children.values()) {
    siblings.sort((a, b) => Number(b.kind === 'group') - Number(a.kind === 'group') || a.label.localeCompare(b.label));
  }

  const visibleNodes: GraphNode[] = [];
  const visibleEdges: GraphEdge[] = [];
  let row = 0;
  let maxDepth = 0;
  const layout = (node: GraphNode, depth: number) => {
    const descendants = children.get(node.id) ?? [];
    node.x = depth * GRAPH_COLUMN_GAP;
    maxDepth = Math.max(maxDepth, depth);
    visibleNodes.push(node);
    if (node.kind === 'group') {
      node.childCount = descendants.length;
      node.expanded = expandedPaths.has(node.path);
    }
    if (descendants.length && node.expanded) {
      for (const child of descendants) {
        visibleEdges.push({ from: node.id, to: child.id });
        layout(child, depth + 1);
      }
      node.y = (descendants[0].y + descendants[descendants.length - 1].y) / 2;
    } else {
      node.y = row++ * GRAPH_ROW_GAP;
    }
  };
  layout(root, 0);

  return {
    nodes: visibleNodes,
    edges: visibleEdges,
    width: maxDepth * GRAPH_COLUMN_GAP + GRAPH_LABEL_WIDTH,
    height: Math.max(0, row - 1) * GRAPH_ROW_GAP,
  };
}

function drawScene(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  scene: ReturnType<typeof buildScene>,
  zoom: number,
  pan: { x: number; y: number },
  selectedPath: string | null,
  draggedNodeId: string | null,
  hoveredNodeId: string | null,
  projectedRef: React.MutableRefObject<Array<{ node: GraphNode; x: number; y: number; r: number; labelWidth: number }>>,
  now: number,
  theme: GraphTheme = readGraphTheme(),
) {
  context.clearRect(0, 0, width, height);
  const view = getGraphView(scene, width, height, zoom, pan);
  const font = `500 ${Math.max(9, Math.min(13, 11 * Math.sqrt(zoom)))}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  context.font = font;
  const projected = scene.nodes.map((node) => {
    let label = node.kind === 'group' && node.childCount ? `${node.expanded ? '−' : '+'} ${node.label}` : node.label;
    const maxLabelWidth = Math.max(16, GRAPH_COLUMN_GAP * view.scale - 26);
    if (view.scale < 0.45) label = '';
    else if (context.measureText(label).width > maxLabelWidth) {
      while (label.length > 1 && context.measureText(`${label}…`).width > maxLabelWidth) label = label.slice(0, -1);
      label += '…';
    }
    return { node, x: view.x + node.x * view.scale, y: view.y + node.y * view.scale, label, labelWidth: context.measureText(label).width };
  });
  const byId = new Map(projected.map((item) => [item.node.id, item]));
  const selectedTrace = selectedPath ? graphTracePaths(selectedPath) : null;

  for (const edge of scene.edges) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to) continue;
    const highlighted = Boolean(selectedTrace?.has(from.node.path) && selectedTrace?.has(to.node.path));
    const isDraggedEdge = Boolean(draggedNodeId && (from.node.id === draggedNodeId || to.node.id === draggedNodeId));
    context.beginPath();
    const startX = from.x + (from.labelWidth ? from.labelWidth + 14 : 7);
    const elbowX = startX + (to.x - startX) * 0.5;
    context.moveTo(startX, from.y);
    context.lineTo(elbowX, from.y);
    context.lineTo(elbowX, to.y);
    context.lineTo(to.x, to.y);
    context.strokeStyle = isDraggedEdge
      ? theme.edgeDrag
      : highlighted
        ? theme.edgeHighlight
        : theme.edge;
    context.lineWidth = isDraggedEdge ? 1.6 : highlighted ? 1.35 : 0.85;
    context.stroke();
  }

  const clickTargets: Array<{ node: GraphNode; x: number; y: number; r: number; labelWidth: number }> = [];
  for (const item of projected) {
    const { node, x, y, label, labelWidth } = item;
    const selected = node.path === selectedPath;
    const isDragged = draggedNodeId === node.id;
    const isHovered = hoveredNodeId === node.id;
    const age = node.editedAt ? Math.max(0, Date.now() - node.editedAt) : Infinity;
    const active = age < ACTIVE_EDIT_MS;
    const baseRadius = node.path === ROOT_NODE_PATH ? 5.2 : node.kind === 'group' ? 4.2 : active ? 4.8 : 2.6;
    const zoomScale = Math.min(2.2, Math.max(0.35, Math.sqrt(view.scale)));
    const radius = baseRadius * zoomScale;

    if (active) {
      const wave = 0.5 + 0.5 * Math.sin(now * 0.006 + hashNumber(node.path));
      const glow = context.createRadialGradient(x, y, radius * 0.3, x, y, radius * (3.3 + wave));
      glow.addColorStop(0, theme.light ? 'rgba(34, 86, 171, .38)' : 'rgba(111, 209, 255, .65)');
      glow.addColorStop(1, theme.light ? 'rgba(34, 86, 171, 0)' : 'rgba(111, 209, 255, 0)');
      context.fillStyle = glow;
      context.beginPath();
      context.arc(x, y, radius * (3.3 + wave), 0, Math.PI * 2);
      context.fill();
    }
    if (isDragged) {
      context.strokeStyle = theme.nodeActive;
      context.lineWidth = 1.8;
      context.setLineDash([3, 2]);
      context.beginPath();
      context.arc(x, y, radius + 6, 0, Math.PI * 2);
      context.stroke();
      context.setLineDash([]);
    } else if (selected) {
      context.strokeStyle = theme.ringSelected;
      context.lineWidth = 1.2;
      context.beginPath();
      context.arc(x, y, radius + 5, 0, Math.PI * 2);
      context.stroke();
    } else if (isHovered) {
      context.strokeStyle = theme.ringHover;
      context.lineWidth = 1.0;
      context.beginPath();
      context.arc(x, y, radius + 4, 0, Math.PI * 2);
      context.stroke();
    }

    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fillStyle = node.kind === 'group'
      ? selected || isDragged
        ? theme.nodeSelected
        : node.path === ROOT_NODE_PATH
          ? theme.nodeRoot
          : theme.nodeGroup
      : active
        ? theme.nodeActive
        : selected || isDragged
          ? theme.nodeSelected
          : theme.nodeFile;
    context.fill();
    clickTargets.push({ node, x, y, r: radius, labelWidth });

    if (label) {
      context.font = font;
      context.fillStyle = selected || isHovered ? theme.labelSelected : active ? theme.labelActive : theme.label;
      context.fillText(label, x + 10, y + 3);
    }

    if (selected || isDragged || isHovered) {
      context.font = '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      const text = displayGraphPath(node.path);
      const metrics = context.measureText(text);
      const boxX = Math.min(width - metrics.width - 18, Math.max(8, x + 10));
      const boxY = Math.max(18, y - 17);
      context.fillStyle = theme.tooltipBg;
      roundedRect(context, boxX - 5, boxY - 12, metrics.width + 10, 20, 5);
      context.fill();
      context.strokeStyle = theme.tooltipBorder;
      context.lineWidth = 1;
      context.stroke();
      context.fillStyle = isDragged ? theme.nodeActive : theme.tooltipText;
      context.fillText(text, boxX, boxY + 2);
    }
  }
  projectedRef.current = clickTargets;
}

function getGraphView(scene: ReturnType<typeof buildScene>, width: number, height: number, zoom: number, pan: { x: number; y: number }) {
  const fit = Math.max(0.5, Math.min(1, Math.max(1, width - 48) / scene.width, Math.max(1, height - 76) / (scene.height + GRAPH_ROW_GAP)));
  const scale = fit * zoom;
  return { x: 24 + pan.x, y: height / 2 - 4 - scene.height * scale / 2 + pan.y, scale };
}

function roundedRect(context: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number) {
  const r = Math.min(radius, width / 2, height / 2);
  context.beginPath();
  context.moveTo(x + r, y);
  context.arcTo(x + width, y, x + width, y + height, r);
  context.arcTo(x + width, y + height, x, y + height, r);
  context.arcTo(x, y + height, x, y, r);
  context.arcTo(x, y, x + width, y, r);
  context.closePath();
}

function normalizePath(value: unknown) { return String(value ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, ''); }
function pathSegments(path: string) { return normalizePath(path).split('/').filter(Boolean); }
function leafName(path: string) { return pathSegments(path).at(-1) || normalizePath(path); }
function displayGraphPath(path: string) { return path === ROOT_NODE_PATH ? 'root' : `root/${normalizePath(path)}`; }
function graphTracePaths(path: string) {
  const trace = new Set<string>([ROOT_NODE_PATH]);
  if (path === ROOT_NODE_PATH) return trace;
  const segments = pathSegments(path);
  for (let depth = 1; depth <= segments.length; depth += 1) trace.add(segments.slice(0, depth).join('/'));
  return trace;
}
function hashNumber(value: string) { let hash = 2166136261; for (let index = 0; index < value.length; index += 1) { hash ^= value.charCodeAt(index); hash = Math.imul(hash, 16777619); } return hash >>> 0; }
function relativeTime(value: number) { const delta = Date.now() - Number(value || 0); if (!value) return 'recently'; if (delta < 5_000) return 'just now'; if (delta < 60_000) return `${Math.max(1, Math.floor(delta / 1000))}s ago`; if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`; return `${Math.floor(delta / 3_600_000)}h ago`; }
function humanTool(value: string) { return value.replace(/^cuppet_/, '').replace(/^tst_/, 'TST ').replace(/^workspace_/, '').replaceAll('_', ' ').replace(/\b\w/g, (match) => match.toUpperCase()); }
function cleanError(error: unknown) { return error instanceof Error ? error.message : String(error ?? 'TST graph unavailable'); }

function MemoryIcon() { return <svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="2.15" fill="currentColor"/><circle cx="4" cy="6" r="1.3" fill="currentColor"/><circle cx="15.5" cy="4.5" r="1.3" fill="currentColor"/><circle cx="15.5" cy="15.5" r="1.3" fill="currentColor"/><circle cx="4.5" cy="14.5" r="1.3" fill="currentColor"/><path d="m5.1 6.8 3.1 2M11.7 8.4l2.8-2.9M11.8 11.4l2.7 2.9M8.2 11.3l-2.7 2.4" stroke="currentColor" strokeWidth="1.05" strokeLinecap="round"/></svg>; }
function RefreshIcon({ spinning }: { spinning: boolean }) { return <svg className={spinning ? 'spin' : ''} viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M14.4 7.1A5.8 5.8 0 1 0 14 11.8M14.4 3.9v3.3h-3.3" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round"/></svg>; }
function CloseIcon() { return <svg viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="m5.3 5.3 7.4 7.4m0-7.4-7.4 7.4" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round"/></svg>; }
