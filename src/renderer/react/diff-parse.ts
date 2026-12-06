// Pure unified-diff parsing shared by the diff modal and the workspace panel's Changes tab.
// It has no imports so tests can load it directly under `node --test`.

export type DiffStatus = 'modified' | 'added' | 'deleted' | 'renamed';

/** A file reported by a turn, optionally with its own diff text. */
export type DiffFile = {
  path: string;
  status?: DiffStatus;
  diff?: string;
};

export type ParsedDiffLine = {
  type: 'add' | 'del' | 'ctx' | 'hunk';
  oldNum?: number;
  newNum?: number;
  text: string;
};

export type ParsedFileDiff = {
  path: string;
  /** Set when the file was renamed; the path it had before. */
  oldPath?: string;
  status: DiffStatus;
  binary: boolean;
  lines: ParsedDiffLine[];
  additions: number;
  deletions: number;
  raw: string;
};

const DEV_NULL = '/dev/null';

/**
 * Parses unified diff text (plain `---`/`+++` sections or `git diff` output) into one entry per file,
 * then adds files from `fileList` that the diff text did not cover.
 */
export function parseDiff(rawDiff: string, fileList: readonly DiffFile[] = []): ParsedFileDiff[] {
  const fileMap = new Map<string, ParsedFileDiff>();
  const raw = String(rawDiff ?? '').trim();

  if (raw) {
    for (const section of splitSections(raw)) {
      const parsed = parseSection(section);
      if (!parsed) continue;
      const existing = fileMap.get(parsed.path);
      fileMap.set(parsed.path, existing ? mergeParsedFiles(existing, parsed) : parsed);
    }
  }

  for (const item of fileList) {
    if (!item?.path) continue;
    const existing = fileMap.get(item.path);
    if (!existing) {
      if (item.diff) {
        const sub = parseDiff(item.diff);
        if (sub.length > 0 && (sub[0].lines.length > 0 || sub[0].binary)) {
          fileMap.set(item.path, { ...sub[0], path: item.path, status: item.status || sub[0].status });
          continue;
        }
      }
      fileMap.set(item.path, {
        path: item.path,
        status: item.status || 'modified',
        binary: false,
        lines: [],
        additions: 0,
        deletions: 0,
        raw: item.diff || '',
      });
    } else if (item.status && item.status !== 'modified' && existing.status === 'modified' && existing.lines.length === 0) {
      existing.status = item.status;
    }
  }

  return Array.from(fileMap.values());
}

/** Combines two diffs of the same file, in order, as when one file is edited in several steps. */
export function mergeParsedFiles(first: ParsedFileDiff, next: ParsedFileDiff): ParsedFileDiff {
  const oldPath = first.oldPath || next.oldPath;
  return {
    path: next.path || first.path,
    ...(oldPath ? { oldPath } : {}),
    status: mergeStatus(first.status, next.status),
    binary: first.binary || next.binary,
    lines: [...first.lines, ...next.lines],
    additions: first.additions + next.additions,
    deletions: first.deletions + next.deletions,
    raw: first.raw && next.raw ? `${first.raw}\n${next.raw}` : first.raw || next.raw,
  };
}

function mergeStatus(first: DiffStatus, next: DiffStatus): DiffStatus {
  if (next === 'deleted') return 'deleted';
  if (first === 'added') return 'added';
  if (first === 'deleted') return next === 'added' ? 'modified' : next;
  if (first === 'renamed' || next === 'renamed') return 'renamed';
  return next === 'added' ? 'added' : first;
}

export function diffTotals(files: readonly Pick<ParsedFileDiff, 'additions' | 'deletions'>[]) {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { additions, deletions };
}

export function diffStatusLetter(status: DiffStatus): string {
  return status === 'added' ? 'A' : status === 'deleted' ? 'D' : status === 'renamed' ? 'R' : 'M';
}

/** Returns hunk header text worth showing, or null for synthetic headers that carry no information. */
export function formatHunkText(text: string): string | null {
  if (!text) return null;
  const match = text.match(/^@@\s*-(?:\d+)(?:,\d+)?\s*\+(?:\d+)(?:,\d+)?\s*@@(?:\s*(.+))?$/);
  if (match) return text;
  // Tool-made headers such as "@@ edit @@" or "@@ -1 +1 @@" say nothing useful.
  const clean = text.replace(/^@@\s*|\s*@@$/g, '').trim();
  if (!clean || clean === '-1 +1' || clean === 'edit' || clean === 'apply' || clean === 'checked whole-file projection' || /^-?\d+.*$/.test(clean)) {
    return null;
  }
  return clean;
}

// A section starts at `diff --git`, or at a `---` line directly followed by `+++`. Requiring the
// `+++` partner keeps a deleted line such as "-- note" (written "--- note") inside its hunk.
function splitSections(raw: string): string[][] {
  const lines = raw.split(/\r?\n/);
  const sections: string[][] = [];
  let current: string[] = [];
  let gitHeaderOpen = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const gitHeader = line.startsWith('diff --git ');
    const fileHeader = line.startsWith('--- ') && (lines[index + 1] ?? '').startsWith('+++ ');
    if (gitHeader || (fileHeader && !gitHeaderOpen)) {
      if (current.length) sections.push(current);
      current = [];
      gitHeaderOpen = gitHeader;
    } else if (fileHeader || line.startsWith('@@')) {
      gitHeaderOpen = false;
    }
    current.push(line);
  }
  if (current.length) sections.push(current);
  return sections;
}

function parseSection(lines: readonly string[]): ParsedFileDiff | null {
  let gitOld = '';
  let gitNew = '';
  let oldPath = '';
  let newPath = '';
  let renameFrom = '';
  let renameTo = '';
  let modeStatus: DiffStatus | null = null;
  let binary = false;
  let inHunk = false;
  const parsedLines: ParsedDiffLine[] = [];
  let oldNum = 0;
  let newNum = 0;
  let additions = 0;
  let deletions = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!inHunk) {
      if (line.startsWith('diff --git ')) {
        [gitOld, gitNew] = gitHeaderPaths(line.slice('diff --git '.length));
        continue;
      }
      if (line.startsWith('--- ') && (lines[index + 1] ?? '').startsWith('+++ ')) {
        oldPath = headerPath(line.slice(4));
        newPath = headerPath(lines[index + 1].slice(4));
        index += 1;
        continue;
      }
      if (line.startsWith('new file mode')) { modeStatus = 'added'; continue; }
      if (line.startsWith('deleted file mode')) { modeStatus = 'deleted'; continue; }
      if (line.startsWith('rename from ')) { renameFrom = unquote(line.slice('rename from '.length)); continue; }
      if (line.startsWith('rename to ')) { renameTo = unquote(line.slice('rename to '.length)); continue; }
      if (line === 'GIT binary patch') { binary = true; continue; }
      const binaryMatch = line.match(/^Binary files (.+) and (.+) differ$/);
      if (binaryMatch) {
        binary = true;
        oldPath ||= headerPath(binaryMatch[1]);
        newPath ||= headerPath(binaryMatch[2]);
        continue;
      }
    }
    if (binary) continue;
    if (line.startsWith('@@')) {
      const match = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (match) {
        oldNum = parseInt(match[1], 10);
        newNum = parseInt(match[2], 10);
      } else {
        if (oldNum === 0) oldNum = 1;
        if (newNum === 0) newNum = 1;
      }
      inHunk = true;
      parsedLines.push({ type: 'hunk', text: line });
    } else if (line.startsWith('+')) {
      additions += 1;
      parsedLines.push({ type: 'add', newNum: newNum++, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      deletions += 1;
      parsedLines.push({ type: 'del', oldNum: oldNum++, text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      parsedLines.push({ type: 'ctx', oldNum: oldNum++, newNum: newNum++, text: line.slice(1) });
    }
  }

  const before = renameFrom || oldPath || gitOld;
  const after = renameTo || newPath || gitNew;
  const path = after && after !== DEV_NULL ? after : before && before !== DEV_NULL ? before : '';
  if (!path) return null;

  let status: DiffStatus;
  if (modeStatus) status = modeStatus;
  else if (before === DEV_NULL) status = 'added';
  else if (after === DEV_NULL) status = 'deleted';
  else if (before && after && before !== after) status = 'renamed';
  else status = 'modified';

  return {
    path,
    ...(status === 'renamed' ? { oldPath: before } : {}),
    status,
    binary,
    lines: parsedLines,
    additions,
    deletions,
    raw: lines.join('\n'),
  };
}

function headerPath(value: string): string {
  // Drop a trailing tab-separated timestamp, then quotes and the a/ or b/ prefix.
  const path = unquote(value.split('\t')[0].trim());
  if (path === DEV_NULL) return DEV_NULL;
  return path.replace(/^[ab]\//, '');
}

function gitHeaderPaths(value: string): [string, string] {
  const quoted = value.match(/^"([^"]+)" "([^"]+)"$/);
  if (quoted) return [headerPath(quoted[1]), headerPath(quoted[2])];
  const split = value.indexOf(' b/');
  if (value.startsWith('a/') && split > 0) return [value.slice(2, split), value.slice(split + 3)];
  return ['', ''];
}

function unquote(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 1 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
}
