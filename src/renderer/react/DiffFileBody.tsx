import { useMemo } from 'react';
import { diffStatusLetter, formatHunkText, type ParsedDiffLine, type ParsedFileDiff } from './diff-parse';
import { highlightCodeLines } from './markdown';

export type DiffViewMode = 'unified' | 'split';

type Props = {
  file: ParsedFileDiff;
  /** Replaces the default explanation shown when the file has no diff lines. */
  emptyDescription?: string;
  viewMode?: DiffViewMode;
  onCiteHunk?: (snippet: string, headerLabel?: string) => void;
};

type HunkGroup = {
  header: string | null;
  headerRaw: string;
  lines: Array<{ line: ParsedDiffLine; index: number }>;
};

type SplitPair = {
  oldLine: { line: ParsedDiffLine; index: number } | null;
  newLine: { line: ParsedDiffLine; index: number } | null;
};

/** The line-by-line body of one file's diff, shared by the diff modal and the Changes tab. */
export function DiffFileBody({ file, emptyDescription, viewMode = 'unified', onCiteHunk }: Props) {
  const highlightedByIndex = useMemo(() => highlightDiffFileLines(file), [file]);
  const hunks = useMemo(() => groupDiffHunks(file.lines), [file.lines]);

  if (file.binary) {
    return (
      <DiffEmptyState
        title="Binary file"
        description="Binary files have no text diff. Open the file in your editor to see it."
      />
    );
  }
  if (file.lines.length === 0) {
    return (
      <DiffEmptyState
        title={file.status === 'added' ? 'New file created' : file.status === 'deleted' ? 'File deleted' : file.status === 'renamed' ? 'File renamed' : 'File modified'}
        description={emptyDescription ?? (file.raw
          ? 'Detailed unified diff lines were not formatted, but raw content is shown below.'
          : 'This file was modified in this turn. You can open it in your code editor to view the full file.')}
        raw={file.raw}
      />
    );
  }

  return (
    <div className={`diff-lines-container${viewMode === 'split' ? ' diff-split-mode' : ''}`}>
      {hunks.map((hunk, hunkIdx) => {
        const snippet = onCiteHunk ? buildHunkSnippet(hunk) : '';
        return (
          <div key={hunkIdx} className="diff-hunk-block">
            {hunk.header !== null ? (
              <div className="diff-line hunk diff-hunk-anchor" data-diff-hunk={hunkIdx}>
                <div className="diff-line-gutter" aria-hidden="true" />
                <span className="diff-line-sign" aria-hidden="true">⋯</span>
                <span className="diff-line-text diff-hunk-content">
                  <span className="diff-hunk-label">{hunk.header}</span>
                  {onCiteHunk && snippet && (
                    <button
                      type="button"
                      className="diff-hunk-cite"
                      title="Add this diff hunk to chat"
                      onClick={() => onCiteHunk(snippet, hunk.header || undefined)}
                    >
                      Add to chat
                    </button>
                  )}
                </span>
              </div>
            ) : onCiteHunk && snippet ? (
              <div className="diff-line hunk diff-hunk-anchor" data-diff-hunk={hunkIdx}>
                <div className="diff-line-gutter" aria-hidden="true" />
                <span className="diff-line-sign" aria-hidden="true">⋯</span>
                <span className="diff-line-text diff-hunk-content">
                  <span className="diff-hunk-label">Changes</span>
                  <button
                    type="button"
                    className="diff-hunk-cite"
                    title="Add this diff hunk to chat"
                    onClick={() => onCiteHunk(snippet)}
                  >
                    Add to chat
                  </button>
                </span>
              </div>
            ) : null}

            {viewMode === 'split' ? (
              <div className="diff-split-rows">
                {pairSplitLines(hunk.lines).map((pair, pairIdx) => (
                  <div key={pairIdx} className="diff-split-row">
                    <SplitCell side="old" entry={pair.oldLine} highlighted={pair.oldLine ? highlightedByIndex.get(pair.oldLine.index) : undefined} />
                    <SplitCell side="new" entry={pair.newLine} highlighted={pair.newLine ? highlightedByIndex.get(pair.newLine.index) : undefined} />
                  </div>
                ))}
              </div>
            ) : (
              hunk.lines.map(({ line, index }) => {
                const html = highlightedByIndex.get(index);
                return (
                  <div key={index} className={`diff-line ${line.type}`}>
                    <div className="diff-line-gutter" aria-hidden="true">
                      <span className="diff-line-num-old">{line.oldNum ?? ''}</span>
                      <span className="diff-line-num-new">{line.newNum ?? ''}</span>
                    </div>
                    <span className="diff-line-sign" aria-hidden="true">
                      {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ''}
                    </span>
                    {html !== undefined
                      ? <span className="diff-line-text" dangerouslySetInnerHTML={{ __html: html }} />
                      : <span className="diff-line-text">{line.text}</span>}
                  </div>
                );
              })
            )}
          </div>
        );
      })}
    </div>
  );
}

function SplitCell({ side, entry, highlighted }: {
  side: 'old' | 'new';
  entry: { line: ParsedDiffLine; index: number } | null;
  highlighted?: string;
}) {
  if (!entry) {
    return <div className="diff-split-cell empty"><span className="diff-split-num" aria-hidden="true" /><span className="diff-split-sign" aria-hidden="true" /><span className="diff-line-text" /></div>;
  }
  const { line } = entry;
  const num = side === 'old' ? line.oldNum : line.newNum;
  const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : '';
  return (
    <div className={`diff-split-cell ${line.type}`}>
      <span className="diff-split-num" aria-hidden="true">{num ?? ''}</span>
      <span className="diff-split-sign" aria-hidden="true">{sign}</span>
      {highlighted !== undefined
        ? <span className="diff-line-text" dangerouslySetInnerHTML={{ __html: highlighted }} />
        : <span className="diff-line-text">{line.text}</span>}
    </div>
  );
}

function highlightDiffFileLines(file: ParsedFileDiff): Map<number, string> {
  const map = new Map<number, string>();
  const oldIndices: number[] = [];
  const oldTexts: string[] = [];
  const newIndices: number[] = [];
  const newTexts: string[] = [];

  file.lines.forEach((line, index) => {
    if (line.type === 'hunk') return;
    if (line.type === 'del' || line.type === 'ctx') {
      oldIndices.push(index);
      oldTexts.push(line.text);
    }
    if (line.type === 'add' || line.type === 'ctx') {
      newIndices.push(index);
      newTexts.push(line.text);
    }
  });

  const oldHtml = highlightCodeLines(oldTexts, file.oldPath || file.path);
  if (oldHtml) oldIndices.forEach((lineIdx, idx) => map.set(lineIdx, oldHtml[idx]));

  const newHtml = highlightCodeLines(newTexts, file.path);
  if (newHtml) newIndices.forEach((lineIdx, idx) => map.set(lineIdx, newHtml[idx]));

  return map;
}

function groupDiffHunks(lines: readonly ParsedDiffLine[]): HunkGroup[] {
  const hunks: HunkGroup[] = [];
  let current: HunkGroup | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.type === 'hunk') {
      current = { header: formatHunkText(line.text), headerRaw: line.text, lines: [] };
      hunks.push(current);
      continue;
    }
    if (!current) {
      current = { header: null, headerRaw: '', lines: [] };
      hunks.push(current);
    }
    current.lines.push({ line, index });
  }
  return hunks;
}

function pairSplitLines(entries: readonly { line: ParsedDiffLine; index: number }[]): SplitPair[] {
  const rows: SplitPair[] = [];
  let i = 0;
  while (i < entries.length) {
    const item = entries[i];
    if (item.line.type === 'ctx') {
      rows.push({ oldLine: item, newLine: item });
      i += 1;
      continue;
    }
    const dels: Array<{ line: ParsedDiffLine; index: number }> = [];
    const adds: Array<{ line: ParsedDiffLine; index: number }> = [];
    while (i < entries.length && entries[i].line.type === 'del') { dels.push(entries[i]); i += 1; }
    while (i < entries.length && entries[i].line.type === 'add') { adds.push(entries[i]); i += 1; }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k += 1) {
      rows.push({ oldLine: dels[k] ?? null, newLine: adds[k] ?? null });
    }
  }
  return rows;
}

function buildHunkSnippet(hunk: HunkGroup): string {
  const body = hunk.lines
    .slice(0, 80)
    .map(({ line }) => `${line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}${line.text}`)
    .join('\n');
  if (!body) return '';
  return hunk.headerRaw ? `${hunk.headerRaw}\n${body}` : body;
}

export function DiffStatusBadge({ file }: { file: Pick<ParsedFileDiff, 'status' | 'oldPath'> }) {
  const label = file.status === 'renamed' && file.oldPath ? `Renamed from ${file.oldPath}` : file.status;
  return (
    <span className={`diff-file-status-badge ${file.status}`} title={label}>
      {diffStatusLetter(file.status)}
    </span>
  );
}

/** Counts hunk headers in a parsed file diff. */
export function countDiffHunks(file: Pick<ParsedFileDiff, 'lines'> | null | undefined): number {
  if (!file) return 0;
  let count = 0;
  for (const line of file.lines) {
    if (line.type === 'hunk') count += 1;
  }
  return count;
}

/** Scrolls the next or previous `.diff-hunk-anchor` inside a diff scroll container into view. */
export function scrollDiffHunk(container: HTMLElement | null, delta: -1 | 1): void {
  if (!container) return;
  const anchors = Array.from(container.querySelectorAll<HTMLElement>('.diff-hunk-anchor'));
  if (!anchors.length) return;
  const hostRect = container.getBoundingClientRect();
  let targetIndex = delta > 0 ? 0 : anchors.length - 1;
  if (delta > 0) {
    const nextIdx = anchors.findIndex((el) => el.getBoundingClientRect().top > hostRect.top + 8);
    targetIndex = nextIdx >= 0 ? nextIdx : 0;
  } else {
    for (let i = anchors.length - 1; i >= 0; i -= 1) {
      if (anchors[i].getBoundingClientRect().top < hostRect.top - 4) {
        targetIndex = i;
        break;
      }
    }
  }
  anchors[targetIndex].scrollIntoView({ block: 'start', behavior: 'smooth' });
}

/** Formats a file reference + optional diff hunk into Markdown for chat insertion. */
export function formatDiffCiteText(path: string, snippet?: string, headerLabel?: string): string {
  const cleanPath = String(path ?? '').trim();
  if (!snippet) return `Regarding \`${cleanPath}\`:`;
  const heading = headerLabel ? ` (${headerLabel})` : '';
  return `Regarding \`${cleanPath}\`${heading}:\n\`\`\`diff\n${snippet}\n\`\`\``;
}

export function SplitDiffIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.25" />
      <path d="M8 2.5v11" stroke="currentColor" strokeWidth="1.25" />
    </svg>
  );
}

export function PrevHunkIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="m4.5 9.8 3.5-3.6 3.5 3.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function NextHunkIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="m4.5 6.2 3.5 3.6 3.5-3.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function DiffCiteIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="2.2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M10.2 8v1.1a1.7 1.7 0 0 0 3.3.4A5.5 5.5 0 1 0 10.7 13" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function DiffEmptyState({ title, description, raw }: { title: string; description: string; raw?: string }) {
  return (
    <div className="diff-empty-state">
      <div className="diff-empty-copy">
        <div className="diff-empty-title">{title}</div>
        <p className="diff-empty-description">{description}</p>
        {raw && (
          <div className="diff-raw-content">
            <pre>{raw}</pre>
          </div>
        )}
      </div>
    </div>
  );
}
