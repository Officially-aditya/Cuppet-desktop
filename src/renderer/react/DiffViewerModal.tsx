import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useModalBehavior } from './use-modal-behavior';
import { requestComposerInsert } from './composer-attach';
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
import { diffTotals, parseDiff, type DiffFile, type ParsedFileDiff } from './diff-parse';

export type { DiffFile } from './diff-parse';

type Props = {
  files: DiffFile[];
  rawDiff?: string;
  /** Already parsed files, as the Changes tab has them; `files` and `rawDiff` are then ignored. */
  parsedFiles?: ParsedFileDiff[];
  /** The file to show first. */
  initialPath?: string | null;
  projectId?: string | null;
  composerTargetId?: string | null;
  initialViewMode?: DiffViewMode;
  onToast?: (message: unknown) => void;
  onClose: () => void;
};

export function DiffViewerModal({
  files,
  rawDiff = '',
  parsedFiles: providedFiles,
  initialPath = null,
  projectId,
  composerTargetId = null,
  initialViewMode = 'unified',
  onToast,
  onClose,
}: Props) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLElement>(null);
  useModalBehavior(dialogRef, onClose);
  const parsedFiles = useMemo(() => providedFiles ?? parseDiff(rawDiff, files), [providedFiles, rawDiff, files]);
  const [selectedIndex, setSelectedIndex] = useState(() => Math.max(0, initialPath ? parsedFiles.findIndex((file) => file.path === initialPath) : 0));
  const [viewMode, setViewMode] = useState<DiffViewMode>(initialViewMode);
  const [copied, setCopied] = useState(false);
  const [editor, setEditor] = useState<{ name: string; icon: string | null } | null>(null);

  const activeFile: ParsedFileDiff | null = parsedFiles[selectedIndex] ?? parsedFiles[0] ?? null;
  const hunkCount = countDiffHunks(activeFile);

  const { additions: totalAdditions, deletions: totalDeletions } = useMemo(() => diffTotals(parsedFiles), [parsedFiles]);

  const citeToChat = (snippet?: string, headerLabel?: string) => {
    if (!composerTargetId || !activeFile) return;
    const text = formatDiffCiteText(activeFile.path, snippet, headerLabel);
    const result = requestComposerInsert(composerTargetId, text);
    if (result === 'attached') {
      onToast?.(snippet ? `Added ${activeFile.path} hunk to chat` : `Added ${activeFile.path} to chat`);
    } else if (result === 'unavailable') {
      onToast?.('Open the chat composer to add context.');
    }
  };

  useEffect(() => {
    let cancelled = false;
    setEditor(null);
    const lookup = window.cuppet.native.projectFileEditor;
    if (projectId && activeFile?.path && lookup) {
      void lookup(projectId, activeFile.path).then((info) => {
        if (!cancelled) setEditor(info);
      }).catch(() => undefined);
    }
    return () => { cancelled = true; };
  }, [projectId, activeFile?.path]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !dialogRef.current?.contains(document.activeElement) || document.querySelector('dialog[open]')) return;
      if (event.key === 'ArrowDown' || event.key === 'j') {
        if (parsedFiles.length > 1) {
          event.preventDefault();
          setSelectedIndex((current) => (current + 1) % parsedFiles.length);
        }
        return;
      }
      if (event.key === 'ArrowUp' || event.key === 'k') {
        if (parsedFiles.length > 1) {
          event.preventDefault();
          setSelectedIndex((current) => (current - 1 + parsedFiles.length) % parsedFiles.length);
        }
        return;
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, parsedFiles.length]);

  const copyDiff = useCallback(async () => {
    const text = activeFile?.raw || rawDiff || files.map((file) => file.path).join('\n');
    if (!text) return;
    try {
      await window.cuppet.native.copyText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  }, [activeFile, files, rawDiff]);

  const openInEditor = useCallback(() => {
    if (!activeFile?.path || !projectId) return;
    void (window.cuppet.native as any).openProjectFile(projectId, activeFile.path).catch(() => undefined);
  }, [activeFile, projectId]);

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="diff-modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Code changes diff viewer"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="diff-modal-header">
          <div className="diff-modal-title-group">
            <h2 className="diff-modal-title">Code changes</h2>
            <div className="diff-stats-badge" title="Total line changes">
              <span>{parsedFiles.length} {parsedFiles.length === 1 ? 'file' : 'files'}</span>
              {totalAdditions > 0 && <span className="diff-stat-add">+{totalAdditions}</span>}
              {totalDeletions > 0 && <span className="diff-stat-del">−{totalDeletions}</span>}
            </div>
          </div>

          <div className="diff-modal-actions">
            {hunkCount > 1 && (
              <>
                <button
                  type="button"
                  className="diff-action-button"
                  title="Previous hunk"
                  aria-label="Previous hunk"
                  onClick={() => scrollDiffHunk(paneRef.current, -1)}
                >
                  <PrevHunkIcon />
                </button>
                <button
                  type="button"
                  className="diff-action-button"
                  title="Next hunk"
                  aria-label="Next hunk"
                  onClick={() => scrollDiffHunk(paneRef.current, 1)}
                >
                  <NextHunkIcon />
                </button>
              </>
            )}
            <button
              type="button"
              className={`diff-action-button${viewMode === 'split' ? ' active' : ''}`}
              title={viewMode === 'split' ? 'Switch to unified diff' : 'Switch to side-by-side split diff'}
              aria-label="Toggle split diff"
              aria-pressed={viewMode === 'split'}
              onClick={() => setViewMode((current) => (current === 'split' ? 'unified' : 'split'))}
            >
              <SplitDiffIcon />
            </button>
            {composerTargetId && activeFile && (
              <button
                type="button"
                className="diff-action-button"
                title="Add file reference to chat"
                aria-label="Add file to chat"
                onClick={() => citeToChat()}
              >
                <DiffCiteIcon />
              </button>
            )}
            {projectId && activeFile && (
              <button
                type="button"
                className="diff-action-button"
                title={`Open in ${editor?.name || 'default editor'}`}
                aria-label="Open in editor"
                onClick={openInEditor}
              >
                {editor?.icon ? <img src={editor.icon} alt="" aria-hidden="true" /> : <CodeIcon />}
              </button>
            )}
            <button
              type="button"
              className={`diff-action-button${copied ? ' copied' : ''}`}
              title={copied ? 'Copied!' : 'Copy diff to clipboard'}
              aria-label={copied ? 'Copied!' : 'Copy diff'}
              onClick={() => void copyDiff()}
            >
              <span className="copy-icon-wrapper" aria-hidden="true">
                {copied ? <CheckIcon /> : <CopyIcon />}
              </span>
            </button>
            <button
              type="button"
              className="diff-action-button"
              title="Close diff viewer"
              aria-label="Close diff viewer"
              onClick={onClose}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </div>
        </header>

        <div className="diff-modal-body">
          <aside className="diff-files-sidebar" aria-label="Changed files">
            <div className="diff-files-sidebar-title">Files changed</div>
            {parsedFiles.map((file, index) => (
              <button
                key={file.path}
                type="button"
                className={`diff-file-item${file === activeFile ? ' active' : ''}`}
                aria-current={file === activeFile ? 'true' : undefined}
                onClick={() => setSelectedIndex(index)}
              >
                <DiffStatusBadge file={file} />
                <span className="diff-file-name" title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>
                  {file.path}
                </span>
              </button>
            ))}
          </aside>

          <section ref={paneRef} className="diff-content-pane">
            {activeFile ? (
              <div className="diff-file-panel" key={activeFile.path}>
                <div className="diff-file-header">
                  <span className="diff-file-heading">
                    <DiffStatusBadge file={activeFile} />
                    <span className="diff-file-path">{activeFile.oldPath ? `${activeFile.oldPath} → ${activeFile.path}` : activeFile.path}</span>
                  </span>
                  <div className="diff-stats-badge">
                    {activeFile.additions > 0 && <span className="diff-stat-add">+{activeFile.additions}</span>}
                    {activeFile.deletions > 0 && <span className="diff-stat-del">−{activeFile.deletions}</span>}
                  </div>
                </div>

                <DiffFileBody file={activeFile} viewMode={viewMode} onCiteHunk={composerTargetId ? citeToChat : undefined} />
              </div>
            ) : (
              <div className="diff-empty-state">
                <span>Select a file to view changes.</span>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

function CodeIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M5.5 4 2 8l3.5 4M10.5 4l3.5 4-3.5 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function CopyIcon({ className = 'copy-icon-svg copy' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true" width="14" height="14">
      <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
      <path d="M3.5 10.5H3a1.5 1.5 0 0 1-1.5-1.5V3.5A1.5 1.5 0 0 1 3 2h5.5A1.5 1.5 0 0 1 10 3.5v.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

export function CheckIcon({ className = 'copy-icon-svg check' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true" width="14" height="14">
      <path d="M3.5 8.5 6.5 11.5 12.5 4.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
