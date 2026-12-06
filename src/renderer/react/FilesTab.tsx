import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react';
import type { ProjectFilePreview, ProjectFileSearch } from '../types';
import { editedFileEvents, type EditedFileEvent } from './changes-model';
import { requestComposerInsert } from './composer-attach';
import { CheckIcon, CopyIcon } from './DiffViewerModal';
import {
  DIRECTORY_PAGE_SIZE,
  ancestorDirectories,
  appendDirectoryPage,
  changedPathSet,
  directoryRefreshLimit,
  flattenFileTree,
  formatFileSize,
  parentDirectory,
  previewLineCount,
  splitProjectPath,
  treeKeyAction,
  treeRowLabel,
  visibleDirectories,
  type DirectoryState,
  type FileTreeRow,
} from './files-model';
import { highlightFile, renderMarkdown } from './markdown';
import { openChatLink } from './project-links';

/** A request to show one path, for example from "Reveal in Files" or a chat file link. */
export type FilesReveal = { id: number; path: string; line?: number };

// Ids stay unique for the life of the window, so a remounted panel never reuses one.
let lastRevealId = 0;
export function createFilesReveal(path: string, line?: number): FilesReveal {
  lastRevealId += 1;
  return { id: lastRevealId, path, ...(line ? { line } : {}) };
}

type Props = {
  projectId: string;
  projectRoot?: string | null;
  sessionId?: string | null;
  composerTargetId?: string | null;
  running?: boolean;
  reveal?: FilesReveal | null;
};

type PreviewState = { path: string; data: ProjectFilePreview | null; loading: boolean; error: string | null };
type SearchState = { query: string; data: ProjectFileSearch | null; loading: boolean; error: string | null };
type PreviewViewMode = 'preview' | 'source';

// The tab unmounts when another tab is shown, so open folders, the selection and loaded
// listings are kept per project for when it comes back.
type ViewMemory = {
  expanded: Set<string>;
  selected: string | null;
  directories: Map<string, DirectoryState>;
  previewClosed?: boolean;
  treeRatio?: number;
  changedOnly?: boolean;
};
const viewMemory = new Map<string, ViewMemory>();
// The last reveal acted on per project, so remounting the tab does not undo a later selection.
const handledReveals = new Map<string, number>();

// File events arrive in bursts while an agent works.
const REFRESH_DEBOUNCE_MS = 300;
// Searching waits for a pause in typing.
const SEARCH_DEBOUNCE_MS = 150;
const EMPTY_EDITS: EditedFileEvent[] = [];
const DEFAULT_TREE_RATIO = 0.42;

/** Read-only browser for the project's files, with a preview of the selected file. */
export function FilesTab({ projectId, projectRoot = null, sessionId = null, composerTargetId = null, running = false, reveal = null }: Props) {
  const remembered = viewMemory.get(projectId);
  const [directories, setDirectories] = useState<Map<string, DirectoryState>>(() => remembered?.directories ?? new Map());
  const [expanded, setExpanded] = useState<Set<string>>(() => remembered?.expanded ?? new Set());
  const [selected, setSelected] = useState<string | null>(() => remembered?.selected ?? null);
  const [previewClosed, setPreviewClosed] = useState<boolean>(() => remembered?.previewClosed ?? false);
  const [treeRatio, setTreeRatio] = useState<number>(() => remembered?.treeRatio ?? DEFAULT_TREE_RATIO);
  const [changedOnly, setChangedOnly] = useState<boolean>(() => remembered?.changedOnly ?? false);
  const [highlightedLine, setHighlightedLine] = useState<number | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [previewNonce, setPreviewNonce] = useState(0);
  const [edits, setEdits] = useState<{ sessionId: string | null; events: EditedFileEvent[] }>({ sessionId: null, events: EMPTY_EDITS });
  const requests = useRef(new Map<string, number>());
  const sectionRef = useRef<HTMLElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const scrollTarget = useRef<string | null>(null);
  const focusAfterScroll = useRef(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const splitDrag = useRef<{ pointerId: number; startY: number; startRatio: number } | null>(null);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<SearchState | null>(null);
  const [activeResult, setActiveResult] = useState(0);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const directoriesRef = useRef(directories);
  directoriesRef.current = directories;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  useEffect(() => {
    viewMemory.set(projectId, { expanded, selected, directories, previewClosed, treeRatio, changedOnly });
  }, [changedOnly, directories, expanded, previewClosed, projectId, selected, treeRatio]);

  const loadDirectory = useCallback(async (path: string) => {
    const id = (requests.current.get(path) ?? 0) + 1;
    requests.current.set(path, id);
    // Pages loaded with "Show more" are reloaded too.
    const limit = directoryRefreshLimit(directoriesRef.current.get(path)?.listing);
    setDirectories((current) => withDirectory(current, path, { loading: true }));
    try {
      const listing = await window.cuppet.projects.listDirectory(projectId, path, { limit });
      if (requests.current.get(path) === id) setDirectories((current) => withDirectory(current, path, { listing, loading: false, error: null }));
    } catch (error) {
      if (requests.current.get(path) === id) setDirectories((current) => withDirectory(current, path, { loading: false, error: cleanError(error) }));
    }
  }, [projectId]);

  /** Adds the next page of a large folder. */
  const loadMore = useCallback(async (path: string) => {
    const listing = directoriesRef.current.get(path)?.listing;
    if (!listing?.truncated) return;
    const id = (requests.current.get(path) ?? 0) + 1;
    requests.current.set(path, id);
    setDirectories((current) => withDirectory(current, path, { loading: true }));
    try {
      const page = await window.cuppet.projects.listDirectory(projectId, path, { offset: listing.entries.length, limit: DIRECTORY_PAGE_SIZE });
      if (requests.current.get(path) !== id) return;
      const merged = appendDirectoryPage(directoriesRef.current.get(path)?.listing, page);
      // The folder changed since its first page, so it is listed again from the start.
      if (!merged) {
        void loadDirectory(path);
        return;
      }
      setDirectories((current) => withDirectory(current, path, { listing: merged, loading: false, error: null }));
    } catch (error) {
      if (requests.current.get(path) === id) setDirectories((current) => withDirectory(current, path, { loading: false, error: cleanError(error) }));
    }
  }, [loadDirectory, projectId]);

  const loadEdits = useCallback(async () => {
    if (!sessionId) {
      setEdits({ sessionId: null, events: EMPTY_EDITS });
      return;
    }
    try {
      const result = await window.cuppet.sessions.editedFiles(sessionId);
      setEdits({ sessionId, events: editedFileEvents(result) });
    } catch {
      // The markers are a hint; the tree works without them.
    }
  }, [sessionId]);

  /** Reloads the root and every open folder, the preview, and the changed-file markers. */
  const refresh = useCallback(() => {
    void loadDirectory('');
    for (const path of expandedRef.current) void loadDirectory(path);
    void loadEdits();
    setPreviewNonce((value) => value + 1);
  }, [loadDirectory, loadEdits]);

  useEffect(() => { refresh(); }, [refresh]);

  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) refresh();
    wasRunning.current = running;
  }, [refresh, running]);

  useEffect(() => {
    let timer: number | null = null;
    const schedule = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => { timer = null; refresh(); }, REFRESH_DEBOUNCE_MS);
    };
    const unsubscribe = window.cuppet.onEvent((event) => {
      if (!event || (sessionId && event.sessionId && event.sessionId !== sessionId)) return;
      const type = String(event.type ?? '');
      if (type.includes('tool') || type.includes('mutation') || type === 'message.completed') schedule();
    });
    // Files may change in other apps while Cuppet is in the background.
    window.addEventListener('focus', schedule);
    return () => {
      if (timer) window.clearTimeout(timer);
      unsubscribe?.();
      window.removeEventListener('focus', schedule);
    };
  }, [refresh, sessionId]);

  // Folders on screen are watched, so changes made anywhere show up without a refresh.
  useEffect(() => window.cuppet.projects.onFilesChanged?.((change) => {
    if (!change || change.projectId !== projectId || !Array.isArray(change.paths)) return;
    for (const path of change.paths) {
      if (directoriesRef.current.get(path)?.listing) void loadDirectory(path);
    }
    if (selectedRef.current && change.paths.includes(selectedRef.current)) setPreviewNonce((value) => value + 1);
  }), [loadDirectory, projectId]);

  const expand = useCallback((path: string) => {
    setExpanded((current) => current.has(path) ? current : new Set(current).add(path));
    const state = directoriesRef.current.get(path);
    if (!state?.listing && !state?.loading) void loadDirectory(path);
  }, [loadDirectory]);

  const collapse = useCallback((path: string) => {
    setExpanded((current) => {
      if (!current.has(path)) return current;
      const next = new Set(current);
      next.delete(path);
      return next;
    });
  }, []);

  /** Opens the folders above a path, selects it and scrolls to it. */
  const revealPath = useCallback((path: string, { focus = false, line }: { focus?: boolean; line?: number } = {}) => {
    const folders = ancestorDirectories(path);
    setExpanded((current) => {
      const next = new Set(current);
      for (const folder of folders) next.add(folder);
      return next;
    });
    for (const folder of folders) {
      const state = directoriesRef.current.get(folder);
      if (!state?.listing && !state?.loading) void loadDirectory(folder);
    }
    setSelected(path);
    setPreviewClosed(false);
    setHighlightedLine(line ?? null);
    scrollTarget.current = path;
    focusAfterScroll.current = focus;
  }, [loadDirectory]);

  // "Reveal in Files" / chat file link: open the folders above the path, select it and scroll to it.
  const revealId = reveal?.id ?? null;
  const revealTarget = reveal?.path ?? null;
  const revealLine = reveal?.line;
  useEffect(() => {
    if (revealId === null || !revealTarget || handledReveals.get(projectId) === revealId) return;
    handledReveals.set(projectId, revealId);
    revealPath(revealTarget, { line: revealLine });
  }, [projectId, revealId, revealLine, revealPath, revealTarget]);

  // Search the whole project by file name. The tree comes back when the search is cleared.
  useEffect(() => { setQuery(''); }, [projectId]);
  const searchText = query.trim();
  useEffect(() => {
    if (!searchText) {
      setSearch(null);
      return;
    }
    let cancelled = false;
    setSearch((current) => ({ query: searchText, data: current?.data ?? null, loading: true, error: null }));
    const timer = window.setTimeout(() => {
      window.cuppet.projects.searchFiles(projectId, searchText).then((data) => {
        if (cancelled) return;
        setSearch({ query: searchText, data, loading: false, error: null });
        setActiveResult(0);
      }, (error) => {
        if (!cancelled) setSearch({ query: searchText, data: null, loading: false, error: cleanError(error) });
      });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [projectId, searchText]);

  const results = searchText ? search?.data?.results ?? [] : [];
  const shownResult = Math.min(activeResult, Math.max(0, results.length - 1));
  useEffect(() => {
    resultsRef.current?.querySelector(`[data-result-index="${shownResult}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [shownResult]);

  const openResult = (path: string) => {
    setQuery('');
    revealPath(path, { focus: true });
  };

  const searchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (query) setQuery('');
      else searchInput.current?.blur();
      return;
    }
    if (!results.length) return;
    if (event.key === 'ArrowDown') setActiveResult(Math.min(results.length - 1, shownResult + 1));
    else if (event.key === 'ArrowUp') setActiveResult(Math.max(0, shownResult - 1));
    else if (event.key === 'Enter') openResult(results[shownResult].path);
    else return;
    event.preventDefault();
  };

  const currentEdits = edits.sessionId === sessionId ? edits.events : EMPTY_EDITS;
  const changed = useMemo(() => changedPathSet(currentEdits, projectRoot), [currentEdits, projectRoot]);
  const allRows = useMemo(() => flattenFileTree(directories, expanded, changed), [changed, directories, expanded]);
  const rows = useMemo(() => (changedOnly && changed.size > 0 ? allRows.filter((row) => row.changed) : allRows), [allRows, changed.size, changedOnly]);
  const selectedRow = allRows.find((row) => row.entry.path === selected) ?? null;
  // A revealed path may not be listed (yet, or at all); it is still previewed as a file.
  const selectedFile = !previewClosed && selected && (selectedRow ? selectedRow.entry.kind === 'file' : !isListedDirectory(directories, selected)) ? selected : null;

  useEffect(() => {
    const target = scrollTarget.current;
    if (!target || !rows.some((row) => row.entry.path === target)) return;
    scrollTarget.current = null;
    const row = treeRef.current?.querySelector<HTMLElement>(`[data-path="${cssEscape(target)}"]`);
    row?.scrollIntoView({ block: 'nearest' });
    if (focusAfterScroll.current) row?.focus();
    focusAfterScroll.current = false;
  }, [rows]);

  // Watch the folders on screen; stop when the tab closes.
  const watched = useMemo(() => visibleDirectories(allRows).join('\0'), [allRows]);
  useEffect(() => {
    void window.cuppet.projects.watchDirectories?.(projectId, watched.split('\0')).catch(() => undefined);
  }, [projectId, watched]);
  useEffect(() => () => {
    void window.cuppet.projects.watchDirectories?.(projectId, []).catch(() => undefined);
  }, [projectId]);

  useEffect(() => {
    if (!selectedFile) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    setPreview((current) => current?.path === selectedFile
      ? { ...current, loading: true }
      : { path: selectedFile, data: null, loading: true, error: null });
    window.cuppet.projects.readFile(projectId, selectedFile).then((data) => {
      if (!cancelled) setPreview({ path: selectedFile, data, loading: false, error: null });
    }, (error) => {
      if (!cancelled) setPreview({ path: selectedFile, data: null, loading: false, error: cleanError(error) });
    });
    return () => { cancelled = true; };
  }, [previewNonce, projectId, selectedFile]);

  const activate = (row: FileTreeRow) => {
    setSelected(row.entry.path);
    setHighlightedLine(null);
    if (row.entry.kind === 'directory') {
      if (row.expanded) collapse(row.entry.path);
      else expand(row.entry.path);
    } else {
      setPreviewClosed(false);
    }
  };

  const citeFile = useCallback((path: string, excerpt?: string) => {
    if (!composerTargetId) return;
    const text = excerpt ? `Regarding \`${path}\`:\n\`\`\`\n${excerpt}\n\`\`\`` : `@${path}`;
    requestComposerInsert(composerTargetId, text);
  }, [composerTargetId]);

  const focusRow = (path: string) => {
    treeRef.current?.querySelector<HTMLElement>(`[data-path="${cssEscape(path)}"]`)?.focus();
  };

  const treeKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === '/') {
      event.preventDefault();
      searchInput.current?.focus();
      searchInput.current?.select();
      return;
    }
    const action = treeKeyAction(rows, selectedRow?.entry.path ?? null, event.key);
    if (!action) return;
    event.preventDefault();
    if (action.type === 'select') {
      setSelected(action.path);
      setPreviewClosed(false);
      setHighlightedLine(null);
      focusRow(action.path);
    } else if (action.type === 'expand') expand(action.path);
    else if (action.type === 'collapse') collapse(action.path);
    else if (expanded.has(action.path)) collapse(action.path);
    else expand(action.path);
  };

  const splitPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    splitDrag.current = { pointerId: event.pointerId, startY: event.clientY, startRatio: treeRatio };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
  };

  const splitPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = splitDrag.current;
    const hostHeight = sectionRef.current?.clientHeight ?? 0;
    if (!current || current.pointerId !== event.pointerId || hostHeight < 200) return;
    const next = current.startRatio + (event.clientY - current.startY) / hostHeight;
    setTreeRatio(Math.min(0.75, Math.max(0.18, Number(next.toFixed(3)))));
  };

  const splitPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const current = splitDrag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    splitDrag.current = null;
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch {}
  };

  const root = directories.get('') ?? null;
  // With nothing selected, the first row takes keyboard focus.
  const focusable = selectedRow?.entry.path ?? rows[0]?.entry.path ?? null;
  const treeStyle = selectedFile ? { '--files-tree-height': `${Math.round(treeRatio * 100)}%` } as CSSProperties : undefined;

  return (
    <section ref={sectionRef} className="files-tab" aria-label="Files" style={treeStyle}>
      <header className="changes-toolbar">
        <span className="changes-title" title={root?.listing?.gitAware ? 'Dimmed entries are ignored by git' : undefined}>Files</span>
        {changed.size > 0 && (
          <button
            type="button"
            className={`files-filter-toggle${changedOnly ? ' active' : ''}`}
            aria-pressed={changedOnly}
            title="Show only files changed in this chat"
            onClick={() => setChangedOnly((current) => !current)}
          >
            <span className="files-filter-dot" aria-hidden="true" />
            Changed
          </button>
        )}
        <span className="changes-actions">
          <button type="button" className="changes-icon-button" aria-label="Collapse all folders" title="Collapse all folders" disabled={!expanded.size} onClick={() => setExpanded(new Set())}>
            <CollapseIcon />
          </button>
          <button type="button" className="changes-icon-button" aria-label="Refresh files" title="Refresh files" onClick={refresh}>
            <RefreshIcon />
          </button>
        </span>
      </header>

      <div className="files-search">
        <div className="files-search-box">
          <SearchIcon />
          <input
            ref={searchInput}
            type="search"
            className="files-search-input"
            placeholder="Search files by name (press /)"
            aria-label="Search files"
            role="combobox"
            aria-expanded={Boolean(searchText)}
            aria-controls="files-search-results"
            aria-activedescendant={results.length ? `files-search-result-${shownResult}` : undefined}
            aria-autocomplete="list"
            spellCheck={false}
            autoComplete="off"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={searchKey}
          />
          {query && (
            <button
              type="button"
              className="files-search-clear"
              aria-label="Clear search"
              title="Clear search"
              onClick={() => { setQuery(''); searchInput.current?.focus(); }}
            >
              <CloseSmallIcon />
            </button>
          )}
        </div>
      </div>

      {searchText ? (
        <div ref={resultsRef} id="files-search-results" className={`files-search-results${selectedFile ? ' with-preview' : ''}`} role="listbox" aria-label="Matching files">
          {search?.error ? (
            <p className="files-search-note error" role="alert">Could not search the project: {search.error}</p>
          ) : !search?.data ? (
            <p className="files-search-note">Searching…</p>
          ) : !results.length ? (
            <p className="files-search-note">{search.loading ? 'Searching…' : `No files match “${searchText}”.`}</p>
          ) : (
            results.map((result, index) => {
              const { dir } = splitProjectPath(result.path);
              return (
                <div
                  key={result.path}
                  id={`files-search-result-${index}`}
                  role="option"
                  aria-selected={index === shownResult}
                  data-result-index={index}
                  className={`files-search-result${index === shownResult ? ' active' : ''}`}
                  title={result.path}
                  // Keeps focus in the search box, so the keyboard still drives the list.
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveResult(index)}
                  onClick={() => openResult(result.path)}
                >
                  <span className="files-icon" aria-hidden="true"><FileIcon /></span>
                  <span className="files-name">{result.name}</span>
                  {dir && <span className="files-search-dir">{dir}</span>}
                </div>
              );
            })
          )}
          {search?.data?.truncated && results.length > 0 && (
            <p className="files-search-note">Showing the best {results.length} of {search.data.total} matches. Type more to narrow them down.</p>
          )}
        </div>
      ) : root?.error && !root.listing ? (
        <div className="changes-empty" role="alert">
          <p>Could not list the project folder.</p>
          <p className="changes-empty-hint">{root.error}</p>
        </div>
      ) : !root?.listing ? (
        <div className="changes-empty"><p>Loading files…</p></div>
      ) : !root.listing.entries.length ? (
        <div className="changes-empty"><p>This project folder is empty.</p></div>
      ) : !rows.length && changedOnly ? (
        <div className="changes-empty"><p>No changed files are visible in expanded folders.</p></div>
      ) : (
        <div
          ref={treeRef}
          className={`files-tree${selectedFile ? ' with-preview' : ''}`}
          role="tree"
          aria-label="Project files"
          onKeyDown={treeKey}
        >
          {rows.map((row) => (
            <TreeRow
              key={row.entry.path}
              row={row}
              selected={row.entry.path === selected}
              focusable={row.entry.path === focusable}
              onActivate={() => activate(row)}
              onOpen={() => { if (row.entry.kind === 'file') void window.cuppet.native.openProjectFile(projectId, row.entry.path).catch(() => undefined); }}
              onCite={composerTargetId && row.entry.kind === 'file' ? () => citeFile(row.entry.path) : undefined}
              onShowMore={() => void loadMore(row.entry.path)}
            />
          ))}
          {root.listing.truncated && !changedOnly && (
            <ShowMore listing={root.listing} loading={root.loading} depth={0} onShowMore={() => void loadMore('')} />
          )}
        </div>
      )}

      {selectedFile && (
        <>
          <div
            className="panel-split-resizer"
            role="separator"
            aria-label="Resize file tree and preview"
            aria-orientation="horizontal"
            tabIndex={0}
            onPointerDown={splitPointerDown}
            onPointerMove={splitPointerMove}
            onPointerUp={splitPointerEnd}
            onPointerCancel={splitPointerEnd}
            onDoubleClick={() => setTreeRatio(DEFAULT_TREE_RATIO)}
          />
          <FilePreviewPane
            projectId={projectId}
            path={selectedFile}
            preview={preview?.path === selectedFile ? preview : null}
            highlightedLine={highlightedLine}
            onClearHighlight={() => setHighlightedLine(null)}
            onCite={composerTargetId ? (excerpt) => citeFile(selectedFile, excerpt) : undefined}
            onClose={() => setPreviewClosed(true)}
          />
        </>
      )}
    </section>
  );
}

function TreeRow({ row, selected, focusable, onActivate, onOpen, onCite, onShowMore }: {
  row: FileTreeRow;
  selected: boolean;
  focusable: boolean;
  onActivate: () => void;
  onOpen: () => void;
  onCite?: () => void;
  onShowMore: () => void;
}) {
  const { entry, depth, expanded } = row;
  const directory = entry.kind === 'directory';
  const external = entry.kind === 'external';
  const state = row.state;
  const listing = state?.listing;
  const style = { '--files-depth': depth } as CSSProperties;
  return (
    <>
      <div
        role="treeitem"
        aria-label={treeRowLabel(row)}
        aria-level={depth + 1}
        aria-expanded={directory ? expanded : undefined}
        aria-selected={selected}
        aria-disabled={external || undefined}
        tabIndex={focusable ? 0 : -1}
        data-path={entry.path}
        className={`files-row${selected ? ' active' : ''}${row.ignored ? ' ignored' : ''}${external ? ' external' : ''}`}
        style={style}
        title={external ? `${entry.path} links outside the project` : entry.path}
        onClick={external ? undefined : onActivate}
        onDoubleClick={directory || external ? undefined : onOpen}
      >
        <span className="files-chevron" aria-hidden="true">{directory && <ChevronIcon open={expanded} />}</span>
        <span className="files-icon" aria-hidden="true">{directory ? <FolderIcon open={expanded} /> : <FileIcon />}</span>
        <span className="files-name">{entry.name}</span>
        {entry.symlink && <span className="changes-file-tag" title={external ? 'Symbolic link to a path outside the project' : 'Symbolic link'}>link</span>}
        {onCite && (
          <button
            type="button"
            className="files-row-action"
            aria-label={`Add ${entry.name} to chat`}
            title={`Add @${entry.path} to chat`}
            onClick={(event) => { event.stopPropagation(); onCite(); }}
          >
            <MentionIcon />
          </button>
        )}
        {row.changed && <span className="files-changed" title={directory ? 'Contains files changed in this chat' : 'Changed in this chat'} aria-label="changed in this chat" />}
        {directory && state?.loading && !listing && <span className="files-loading" aria-label="Loading" />}
      </div>
      {directory && expanded && state?.error && !listing && (
        <p className="files-row-note error" style={{ '--files-depth': depth + 1 } as CSSProperties} role="alert">{state.error}</p>
      )}
      {directory && expanded && listing && !listing.entries.length && (
        <p className="files-row-note" style={{ '--files-depth': depth + 1 } as CSSProperties}>Empty folder</p>
      )}
      {directory && expanded && listing?.truncated && (
        <ShowMore listing={listing} loading={Boolean(state?.loading)} depth={depth + 1} onShowMore={onShowMore} />
      )}
    </>
  );
}

/** The note under a folder with more entries than are shown, with a button for the next page. */
function ShowMore({ listing, loading, depth, onShowMore }: { listing: NonNullable<DirectoryState['listing']>; loading: boolean; depth: number; onShowMore: () => void }) {
  const next = Math.min(DIRECTORY_PAGE_SIZE, listing.total - listing.entries.length);
  return (
    <p className="files-row-note files-show-more" style={{ '--files-depth': depth } as CSSProperties}>
      Showing {listing.entries.length.toLocaleString()} of {listing.total.toLocaleString()} entries.{' '}
      {next > 0 && (
        <button type="button" className="files-show-more-button" disabled={loading} onClick={onShowMore}>
          {loading ? 'Loading…' : `Show ${next.toLocaleString()} more`}
        </button>
      )}
    </p>
  );
}

function isMarkdownPath(path: string): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(path);
}

function isSvgPath(path: string): boolean {
  return /\.svg$/i.test(path);
}

function FilePreviewPane({ projectId, path, preview, highlightedLine, onClearHighlight, onCite, onClose }: {
  projectId: string;
  path: string;
  preview: PreviewState | null;
  highlightedLine?: number | null;
  onClearHighlight?: () => void;
  onCite?: (excerpt?: string) => void;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [viewMode, setViewMode] = useState<PreviewViewMode>('preview');
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const [editor, setEditor] = useState<{ name: string; icon: string | null } | null>(null);
  const data = preview?.data ?? null;
  const supportsRichToggle = isMarkdownPath(path) || isSvgPath(path);

  useEffect(() => {
    setDimensions(null);
  }, [path, data?.imageDataUrl]);

  useEffect(() => {
    let cancelled = false;
    setEditor(null);
    const lookup = window.cuppet.native.projectFileEditor;
    if (lookup) void lookup(projectId, path).then((info) => { if (!cancelled) setEditor(info); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [path, projectId]);

  const copyPath = async () => {
    try {
      await window.cuppet.native.copyText(path);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  };

  const citeSelection = () => {
    if (!onCite) return;
    const selection = window.getSelection()?.toString().trim();
    onCite(selection || undefined);
  };

  return (
    <div className="files-preview" aria-label={`Preview of ${path}`}>
      <div className="changes-diff-header">
        <span className="changes-diff-path" title={path}>{path}</span>
        {dimensions && <span className="files-size">{dimensions.width}×{dimensions.height}</span>}
        {data && <span className="files-size">{formatFileSize(data.size)}</span>}
        {supportsRichToggle && (
          <div className="files-preview-mode-toggle" role="group" aria-label="Preview mode">
            <button
              type="button"
              className={`files-preview-mode-btn${viewMode === 'preview' ? ' active' : ''}`}
              aria-pressed={viewMode === 'preview'}
              onClick={() => setViewMode('preview')}
            >
              Preview
            </button>
            <button
              type="button"
              className={`files-preview-mode-btn${viewMode === 'source' ? ' active' : ''}`}
              aria-pressed={viewMode === 'source'}
              onClick={() => setViewMode('source')}
            >
              Source
            </button>
          </div>
        )}
        {(!supportsRichToggle || viewMode === 'source') && data && !data.binary && (
          <button
            type="button"
            className={`changes-icon-button${wrap ? ' active' : ''}`}
            aria-label="Toggle word wrap"
            aria-pressed={wrap}
            title={wrap ? 'Disable word wrap' : 'Enable word wrap'}
            onClick={() => setWrap((current) => !current)}
          >
            <WrapIcon />
          </button>
        )}
        {onCite && (
          <button
            type="button"
            className="changes-icon-button"
            aria-label="Add file to chat"
            title="Add to chat (uses selected text if any)"
            onClick={citeSelection}
          >
            <MentionIcon />
          </button>
        )}
        <button type="button" className="changes-icon-button" aria-label={`Open in ${editor?.name || 'editor'}`} title={`Open in ${editor?.name || 'default editor'}`} disabled={!data} onClick={() => void window.cuppet.native.openProjectFile(projectId, path).catch(() => undefined)}>
          {editor?.icon ? <img src={editor.icon} alt="" aria-hidden="true" /> : <CodeIcon />}
        </button>
        <button type="button" className={`changes-icon-button${copied ? ' copied' : ''}`} aria-label={copied ? 'Copied' : 'Copy path'} title={copied ? 'Copied' : 'Copy path'} onClick={() => void copyPath()}>
          {copied ? <CheckIcon /> : <CopyIcon />}
        </button>
        <button type="button" className="changes-icon-button" aria-label="Close preview" title="Close preview" onClick={onClose}>
          <CloseSmallIcon />
        </button>
      </div>
      {highlightedLine && (
        <div className="files-preview-highlight-banner">
          <span>Jumped to line {highlightedLine}</span>
          {onClearHighlight && (
            <button type="button" className="files-show-more-button" onClick={onClearHighlight}>Dismiss</button>
          )}
        </div>
      )}
      <FilePreviewBody
        preview={preview}
        path={path}
        projectId={projectId}
        wrap={wrap}
        viewMode={viewMode}
        highlightedLine={highlightedLine}
        onImageLoad={setDimensions}
      />
    </div>
  );
}

export function FilePreviewBody({
  preview,
  path,
  projectId = null,
  wrap = false,
  viewMode = 'preview',
  highlightedLine = null,
  onImageLoad,
}: {
  preview: PreviewState | null;
  path: string;
  projectId?: string | null;
  wrap?: boolean;
  viewMode?: PreviewViewMode;
  highlightedLine?: number | null;
  onImageLoad?: (size: { width: number; height: number }) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const data = preview?.data ?? null;
  const content = data && !data.binary ? data.content : '';
  const html = useMemo(() => content ? highlightFile(content, path) : null, [content, path]);
  const markdownHtml = useMemo(
    () => (viewMode === 'preview' && isMarkdownPath(path) && content ? renderMarkdown(content) : null),
    [content, path, viewMode],
  );
  const svgDataUrl = useMemo(() => {
    if (viewMode !== 'preview' || !isSvgPath(path) || !content) return null;
    try {
      const bytes = new TextEncoder().encode(content);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return `data:image/svg+xml;base64,${btoa(bin)}`;
    } catch {
      return null;
    }
  }, [content, path, viewMode]);
  const lineCount = useMemo(() => previewLineCount(content), [content]);
  const gutter = useMemo(() => {
    return Array.from({ length: lineCount }, (_, index) => index + 1).join('\n');
  }, [lineCount]);

  useEffect(() => {
    if (!highlightedLine || !scrollRef.current || !lineCount) return;
    const clamped = Math.max(1, Math.min(lineCount, highlightedLine));
    const ratio = (clamped - 1) / Math.max(1, lineCount);
    scrollRef.current.scrollTop = Math.max(0, ratio * scrollRef.current.scrollHeight - scrollRef.current.clientHeight * 0.35);
  }, [highlightedLine, lineCount, path]);

  if (!data) {
    if (preview?.error) return <div className="files-preview-message" role="alert">Could not read this file: {preview.error}</div>;
    return <div className="files-preview-message">Loading…</div>;
  }
  if (data.imageDataUrl) {
    return (
      <div className="files-preview-scroll files-preview-image-stage">
        <img
          className="files-preview-image"
          src={data.imageDataUrl}
          alt={path}
          onLoad={(event) => onImageLoad?.({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
        />
      </div>
    );
  }
  if (data.binary) {
    return (
      <div className="files-preview-message">
        {data.truncated
          ? `Image file (${formatFileSize(data.size)}) is too large to preview. Open it in another app to view it.`
          : `Binary file (${formatFileSize(data.size)}). Open it in another app to view it.`}
      </div>
    );
  }
  if (!content) return <div className="files-preview-message">Empty file</div>;

  if (svgDataUrl) {
    return (
      <div className="files-preview-scroll files-preview-image-stage">
        <img
          className="files-preview-image"
          src={svgDataUrl}
          alt={path}
          onLoad={(event) => onImageLoad?.({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
        />
      </div>
    );
  }

  if (markdownHtml !== null) {
    return (
      <div className="files-preview-scroll">
        {data.truncated && (
          <p className="files-preview-notice" role="note">This {formatFileSize(data.size)} file is too large to preview in full. Showing its first {lineCount} lines; open it in your editor to see the rest.</p>
        )}
        <div
          className="files-preview-markdown markdown-rendered"
          onClick={(event) => {
            if (openChatLink(projectId, event.target)) event.preventDefault();
          }}
          dangerouslySetInnerHTML={{ __html: markdownHtml }}
        />
      </div>
    );
  }

  return (
    <div ref={scrollRef} className="files-preview-scroll">
      {data.truncated && (
        <p className="files-preview-notice" role="note">This {formatFileSize(data.size)} file is too large to preview in full. Showing its first {lineCount} lines; open it in your editor to see the rest.</p>
      )}
      <div className={`files-preview-code${wrap ? ' wrapped' : ''}`}>
        <pre className="files-preview-gutter" aria-hidden="true">{gutter}</pre>
        {html !== null
          ? <pre className="files-preview-text"><code dangerouslySetInnerHTML={{ __html: html }} /></pre>
          : <pre className="files-preview-text"><code>{content}</code></pre>}
      </div>
    </div>
  );
}

function SearchIcon() {
  return (
    <svg className="files-search-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.3" />
      <path d="m10.5 10.5 3 3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function CloseSmallIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="m4.5 4.5 7 7m0-7-7 7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function MentionIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M10.5 8a2.5 2.5 0 1 1-1.2-2.14V9a1.4 1.4 0 0 0 2.8 0V8a4.5 4.5 0 1 0-1.9 3.67" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function WrapIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M2.5 4h11M2.5 8h8a2 2 0 0 1 0 4h-3m0 0 1.5-1.5M7.5 12 9 13.5M2.5 12h2.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function withDirectory(current: Map<string, DirectoryState>, path: string, patch: Partial<DirectoryState>) {
  const previous = current.get(path) ?? { listing: null, loading: false, error: null };
  const next = new Map(current);
  next.set(path, { ...previous, ...patch });
  return next;
}

function isListedDirectory(directories: Map<string, DirectoryState>, path: string) {
  if (directories.get(path)?.listing) return true;
  return Boolean(directories.get(parentDirectory(path))?.listing?.entries.some((entry) => entry.path === path && entry.kind === 'directory'));
}

function cssEscape(value: string) {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(value) : value.replace(/["\\]/g, '\\$&');
}

function cleanError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const text = message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '').trim();
  if (/ENOENT/.test(text)) return 'It no longer exists.';
  if (/EACCES|EPERM/.test(text)) return 'Permission denied.';
  return text || 'Unknown error';
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" className={open ? 'open' : undefined}>
      <path d="m6 4 4 4-4 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function FolderIcon({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 16 16" fill="none">
      {open
        ? <path d="M2 12.5V4a1 1 0 0 1 1-1h3l1.5 1.5H12a1 1 0 0 1 1 1V7M2 12.5 3.6 7.6a1 1 0 0 1 .95-.7H14a.6.6 0 0 1 .57.8l-1.4 4.3a1 1 0 0 1-.95.7H2Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
        : <path d="M2 4a1 1 0 0 1 1-1h3l1.5 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />}
    </svg>
  );
}

function FileIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none">
      <path d="M4 2h5l3 3v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
      <path d="M9 2v3h3" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
  );
}

function RefreshIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M13 8a5 5 0 1 1-1.46-3.54M13 3v2.5h-2.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CollapseIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="m5 3 3 3 3-3M5 13l3-3 3 3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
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
