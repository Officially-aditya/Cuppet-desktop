import type { ProjectDirectoryEntry, ProjectDirectoryListing } from '../types';
import { normalizeChangePath, type EditedFileEvent } from './changes-model';

/** Entries asked for per page; "Show more" loads the next page of a large folder. */
export const DIRECTORY_PAGE_SIZE = 2000;
/** Most entries a refresh reloads at once, so pages already shown stay shown. */
export const DIRECTORY_REFRESH_MAX = 20_000;
/** Folders watched for changes at once. */
export const MAX_WATCHED_DIRECTORIES = 512;

/** A directory's load state in the Files tab. `listing` stays while a refresh is in flight. */
export type DirectoryState = {
  listing: ProjectDirectoryListing | null;
  loading: boolean;
  error: string | null;
};

export type FileTreeRow = {
  entry: ProjectDirectoryEntry;
  depth: number;
  expanded: boolean;
  /** Ignored by git itself or through an ignored ancestor. */
  ignored: boolean;
  /** Changed in the active chat, or a folder that contains such a file. */
  changed: boolean;
  state: DirectoryState | null;
};

/** What a screen reader says for a tree row; open or closed comes from aria-expanded. */
export function treeRowLabel(row: Pick<FileTreeRow, 'entry' | 'changed' | 'ignored'>): string {
  const parts = [row.entry.name];
  if (row.entry.kind === 'directory') parts.push('folder');
  if (row.entry.kind === 'external') parts.push('links outside the project');
  if (row.changed) parts.push(row.entry.kind === 'directory' ? 'contains changes from this chat' : 'changed in this chat');
  if (row.ignored) parts.push('ignored by git');
  return parts.join(', ');
}

/** Folders that must be open for `path` to be visible: 'a/b/c.ts' gives ['a', 'a/b']. */
export function ancestorDirectories(path: string): string[] {
  const parts = path.split('/').filter(Boolean);
  const result: string[] = [];
  for (let index = 1; index < parts.length; index++) result.push(parts.slice(0, index).join('/'));
  return result;
}

export function parentDirectory(path: string): string {
  const index = path.lastIndexOf('/');
  return index < 0 ? '' : path.slice(0, index);
}

/** Paths changed in the chat, plus every folder above them, so collapsed folders can show a marker. */
export function changedPathSet(events: EditedFileEvent[], projectRoot?: string | null): Set<string> {
  const set = new Set<string>();
  for (const event of events) {
    const path = normalizeChangePath(event.path, projectRoot);
    if (!path || path.startsWith('/') || path.split('/').includes('..')) continue;
    set.add(path);
    for (const folder of ancestorDirectories(path)) set.add(folder);
  }
  return set;
}

/** The visible rows of the tree, depth first, given which folders are open. */
export function flattenFileTree(
  directories: ReadonlyMap<string, DirectoryState>,
  expanded: ReadonlySet<string>,
  changed: ReadonlySet<string> = new Set(),
): FileTreeRow[] {
  const rows: FileTreeRow[] = [];
  const visit = (path: string, depth: number, ignoredParent: boolean) => {
    const listing = directories.get(path)?.listing;
    if (!listing) return;
    for (const entry of listing.entries) {
      const isOpen = entry.kind === 'directory' && expanded.has(entry.path);
      const ignored = ignoredParent || Boolean(entry.ignored);
      rows.push({
        entry,
        depth,
        expanded: isOpen,
        ignored,
        changed: changed.has(entry.path),
        state: entry.kind === 'directory' ? directories.get(entry.path) ?? null : null,
      });
      if (isOpen) visit(entry.path, depth + 1, ignored);
    }
  };
  visit('', 0, false);
  return rows;
}

export type TreeKeyResult =
  | { type: 'select'; path: string }
  | { type: 'expand'; path: string }
  | { type: 'collapse'; path: string }
  | { type: 'toggle'; path: string }
  | null;

/** What a key press does in the tree, following the WAI-ARIA tree pattern. */
export function treeKeyAction(rows: FileTreeRow[], current: string | null, key: string): TreeKeyResult {
  if (!rows.length) return null;
  const index = rows.findIndex((row) => row.entry.path === current);
  const row = index >= 0 ? rows[index] : null;
  const at = (next: number) => ({ type: 'select' as const, path: rows[Math.max(0, Math.min(rows.length - 1, next))].entry.path });
  switch (key) {
    case 'ArrowDown': return at(index < 0 ? 0 : index + 1);
    case 'ArrowUp': return at(index < 0 ? 0 : index - 1);
    case 'Home': return at(0);
    case 'End': return at(rows.length - 1);
    case 'ArrowRight':
      if (!row || row.entry.kind !== 'directory') return null;
      if (!row.expanded) return { type: 'expand', path: row.entry.path };
      // An open folder moves to its first child, if it has one.
      return rows[index + 1]?.depth === row.depth + 1 ? at(index + 1) : null;
    case 'ArrowLeft': {
      if (!row) return null;
      if (row.entry.kind === 'directory' && row.expanded) return { type: 'collapse', path: row.entry.path };
      const parent = parentDirectory(row.entry.path);
      return parent ? { type: 'select', path: parent } : null;
    }
    case 'Enter':
    case ' ':
      if (!row) return null;
      return row.entry.kind === 'directory' ? { type: 'toggle', path: row.entry.path } : { type: 'select', path: row.entry.path };
    default: return null;
  }
}

/**
 * Adds the next page of a folder to what is shown. Returns null when the page does not start
 * where the shown entries end, for example because the folder changed; reload it instead.
 */
export function appendDirectoryPage(listing: ProjectDirectoryListing | null | undefined, page: ProjectDirectoryListing): ProjectDirectoryListing | null {
  if (!listing || (page.offset ?? 0) !== listing.entries.length) return null;
  const seen = new Set(listing.entries.map((entry) => entry.path));
  return { ...page, offset: 0, entries: [...listing.entries, ...page.entries.filter((entry) => !seen.has(entry.path))] };
}

/** How many entries a refresh asks for, so pages loaded with "Show more" stay. */
export function directoryRefreshLimit(listing: ProjectDirectoryListing | null | undefined): number {
  return Math.min(DIRECTORY_REFRESH_MAX, Math.max(DIRECTORY_PAGE_SIZE, listing?.entries.length ?? 0));
}

/** Folders whose listings are on screen: the root and every open folder that is visible. */
export function visibleDirectories(rows: readonly FileTreeRow[]): string[] {
  const paths = [''];
  for (const row of rows) if (row.entry.kind === 'directory' && row.expanded) paths.push(row.entry.path);
  return paths.slice(0, MAX_WATCHED_DIRECTORIES);
}

/** `src/app/main.ts` as `{ name: 'main.ts', dir: 'src/app' }`. */
export function splitProjectPath(path: string): { name: string; dir: string } {
  const index = path.lastIndexOf('/');
  return index < 0 ? { name: path, dir: '' } : { name: path.slice(index + 1), dir: path.slice(0, index) };
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** Line count of preview text; a trailing newline does not start another line. */
export function previewLineCount(content: string): number {
  if (!content) return 0;
  const count = content.split('\n').length;
  return content.endsWith('\n') ? count - 1 : count;
}
