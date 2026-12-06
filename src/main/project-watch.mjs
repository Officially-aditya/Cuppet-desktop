// Live updates for the Files tab. The renderer says which folders it is showing; each one gets
// a non-recursive fs.watch, so only visible listings are watched and large trees such as
// node_modules cost nothing until they are opened. Changes are batched and sent as the
// project-relative paths of the folders (and direct children) that changed.
//
// On Windows, an open watch handle on a folder stops other programs from deleting or renaming
// it (EPERM/EBUSY), so `rm -rf dist` would fail while dist is expanded. There, one recursive
// watch on the project root covers every shown folder instead, and events for folders that are
// not shown are dropped. Folders reached through a link or junction still get their own watch.
import { watch as fsWatch } from 'node:fs';
import { relative, sep } from 'node:path';
import { isHiddenProjectEntry, normalizeProjectPath, resolveProjectDirectory } from './project-files.mjs';

/** Folders one project may watch at once. */
export const MAX_WATCHED_DIRECTORIES = 512;
const DEBOUNCE_MS = 200;
const MAX_PENDING_PATHS = 1000;
// Marks a folder covered by the project's recursive root watch rather than its own.
const COVERED = Object.freeze({ covered: true });

export function createProjectWatchers({ send = () => {}, watch = fsWatch, debounceMs = DEBOUNCE_MS, onChange = () => {}, platform = process.platform } = {}) {
  const recursive = platform === 'win32';
  // projectId -> { root, directories: Map<path, watcher | COVERED | null>, rootWatcher, pending: Set<path>, timer }
  const projects = new Map();

  function notify(projectId, entry, path) {
    if (projects.get(projectId) !== entry) return;
    if (entry.pending.size < MAX_PENDING_PATHS) entry.pending.add(path);
    if (entry.timer) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (projects.get(projectId) !== entry || !entry.pending.size) return;
      const paths = [...entry.pending];
      entry.pending.clear();
      try { onChange(entry.root); } catch {}
      try { send({ projectId, paths }); } catch {}
    }, debounceMs);
    entry.timer.unref?.();
  }

  function closeWatcher(watcher) {
    if (!watcher || watcher === COVERED) return;
    try { watcher.close(); } catch {}
  }

  function closeProject(projectId) {
    const entry = projects.get(projectId);
    if (!entry) return;
    projects.delete(projectId);
    if (entry.timer) clearTimeout(entry.timer);
    for (const watcher of entry.directories.values()) closeWatcher(watcher);
    entry.directories.clear();
    closeWatcher(entry.rootWatcher);
    entry.rootWatcher = null;
  }

  /** Starts the recursive root watch on Windows. False when it is unavailable. */
  function ensureRootWatcher(projectId, entry) {
    if (entry.rootWatcher) return true;
    let watcher;
    try {
      watcher = watch(entry.root, { persistent: false, recursive: true }, (_type, filename) => {
        if (projects.get(projectId) !== entry) return;
        if (!filename) {
          // The change list overflowed: every shown folder may have changed.
          for (const [path, value] of entry.directories) if (value === COVERED) notify(projectId, entry, path);
          return;
        }
        const name = String(filename).replaceAll('\\', '/');
        if (name.split('/').some(isHiddenProjectEntry)) return;
        const slash = name.lastIndexOf('/');
        const parent = slash < 0 ? '' : name.slice(0, slash);
        if (entry.directories.get(parent) !== COVERED) return;
        notify(projectId, entry, parent);
        notify(projectId, entry, name);
      });
    } catch {
      return false;
    }
    watcher.on?.('error', () => {
      closeWatcher(watcher);
      if (entry.rootWatcher !== watcher) return;
      entry.rootWatcher = null;
      // Covered folders are reported and forgotten, so the next listing watches them again.
      for (const [path, value] of [...entry.directories]) {
        if (value !== COVERED) continue;
        entry.directories.delete(path);
        notify(projectId, entry, path);
      }
    });
    entry.rootWatcher = watcher;
    return true;
  }

  /** True when `actual` is the folder at `path` below the root, not reached through a link. */
  function directlyBelowRoot(root, actual, path) {
    const child = relative(root, actual).split(sep).join('/');
    return child.toLowerCase() === path.toLowerCase();
  }

  async function watchDirectory(projectId, entry, path) {
    let actual;
    try { ({ actual } = await resolveProjectDirectory(entry.root, path)); }
    catch { if (entry.directories.get(path) === null) entry.directories.delete(path); return; }
    // The renderer may have moved on while the folder was resolved.
    if (projects.get(projectId) !== entry || entry.directories.get(path) !== null) return;
    if (recursive && directlyBelowRoot(entry.root, actual, path) && ensureRootWatcher(projectId, entry)) {
      entry.directories.set(path, COVERED);
      return;
    }
    let watcher;
    try {
      watcher = watch(actual, { persistent: false }, (_type, filename) => {
        const name = filename ? String(filename).replaceAll('\\', '/') : '';
        if (name && isHiddenProjectEntry(name.split('/')[0])) return;
        notify(projectId, entry, path);
        if (name && !name.includes('/')) notify(projectId, entry, path ? `${path}/${name}` : name);
      });
    } catch {
      entry.directories.delete(path);
      return;
    }
    watcher.on?.('error', () => {
      closeWatcher(watcher);
      if (entry.directories.get(path) === watcher) entry.directories.delete(path);
      // A folder that disappears is reported, so its parent is listed again.
      notify(projectId, entry, path);
    });
    entry.directories.set(path, watcher);
  }

  return {
    /** Watches exactly these folders of one project; an empty list stops watching it. */
    async set(projectId, root, paths = []) {
      const wanted = new Set();
      for (const value of Array.isArray(paths) ? paths.slice(0, MAX_WATCHED_DIRECTORIES) : []) {
        try { wanted.add(normalizeProjectPath(value)); } catch {}
      }
      let entry = projects.get(projectId);
      if (entry && entry.root !== root) {
        closeProject(projectId);
        entry = undefined;
      }
      if (!wanted.size || !root) {
        closeProject(projectId);
        return { watching: 0 };
      }
      if (!entry) {
        entry = { root, directories: new Map(), rootWatcher: null, pending: new Set(), timer: null };
        projects.set(projectId, entry);
      }
      for (const [path, watcher] of [...entry.directories]) {
        if (wanted.has(path)) continue;
        closeWatcher(watcher);
        entry.directories.delete(path);
      }
      const added = [];
      for (const path of wanted) {
        if (entry.directories.has(path)) continue;
        // Reserved while the folder is resolved, so a second call does not watch it twice.
        entry.directories.set(path, null);
        added.push(watchDirectory(projectId, entry, path));
      }
      await Promise.all(added);
      return { watching: projects.get(projectId) === entry ? [...entry.directories.values()].filter(Boolean).length : 0 };
    },

    stop(projectId) {
      closeProject(projectId);
    },

    closeAll() {
      for (const projectId of [...projects.keys()]) closeProject(projectId);
    },
  };
}
