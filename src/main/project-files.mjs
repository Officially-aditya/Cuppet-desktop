// Read-only project browsing for the workspace panel's Files tab. Every path is resolved
// against the project root with realpath, so `..` segments and symlinks cannot reach
// anything outside the project.
import { execFile, spawn } from 'node:child_process';
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveProjectFileDetails } from './project-file-path.mjs';

/** Entries returned for one directory page; the Files tab asks for the next page with `offset`. */
export const DIRECTORY_ENTRY_LIMIT = 2000;
/** Most entries one request may ask for, so a refresh can reload every page already shown. */
export const DIRECTORY_ENTRY_MAX = 20_000;
/** Bytes of a text file sent to the preview. */
export const FILE_PREVIEW_BYTES = 256 * 1024;
/** Bytes of an image file sent as a data URL preview. */
export const IMAGE_PREVIEW_BYTES = 2 * 1024 * 1024;
/** Maximum bytes of git diff text returned to the Changes tab. */
export const GIT_DIFF_MAX_BYTES = 1536 * 1024;
/** Results returned by a file search. */
export const FILE_SEARCH_LIMIT = 100;
const FILE_INDEX_MAX = 100_000;
const FILE_INDEX_MAX_DIRECTORIES = 20_000;
const FILE_INDEX_TTL_MS = 10_000;
const GIT_LIST_TIMEOUT_MS = 5000;
const GIT_LIST_MAX_BYTES = 64 * 1024 * 1024;
const MAX_QUERY_LENGTH = 200;
const BINARY_SNIFF_BYTES = 8000;
const GIT_TIMEOUT_MS = 3000;
const PREVIEW_IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};
// Never useful to browse, and `.git` can be very large. Thumbs.db and desktop.ini are the files
// Windows Explorer writes into folders, as .DS_Store is for Finder. Compared without case,
// because NTFS and APFS treat `.GIT` as `.git`.
const HIDDEN_NAMES = new Set(['.git', '.ds_store', 'thumbs.db', 'desktop.ini']);
// Skipped when searching a folder that is not a git work tree.
const UNSEARCHED_DIRECTORIES = new Set(['node_modules']);

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Entries the Files tab never shows, such as `.git`. */
export function isHiddenProjectEntry(name) {
  return HIDDEN_NAMES.has(String(name).toLowerCase());
}

/**
 * Normalises a renderer path to a project-relative POSIX path. '' is the project root.
 * Absolute, UNC and drive paths are refused, including drive-relative ones such as `C:foo`,
 * which Windows resolves against that drive's current folder. On Windows a `:` inside a name
 * would address an NTFS alternate data stream (`notes.txt:hidden`), so it is refused there too.
 */
export function normalizeProjectPath(value, { platform = process.platform } = {}) {
  const path = typeof value === 'string' ? value.replaceAll('\\', '/') : '';
  if (path.includes('\0') || path.length > 8192) throw new Error('Invalid project path.');
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) throw new Error('Path escapes the project workspace.');
  const parts = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') throw new Error('Path escapes the project workspace.');
    if (platform === 'win32' && part.includes(':')) throw new Error('Invalid project path.');
    parts.push(part);
  }
  return parts.join('/');
}

function inside(root, actual) {
  const child = relative(root, actual);
  return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}

export async function resolveProjectDirectory(root, value) {
  const path = normalizeProjectPath(value);
  const actual = await realpath(resolve(root, path));
  if (!inside(root, actual)) throw new Error('Path escapes the project workspace.');
  if (!(await stat(actual)).isDirectory()) throw new Error('Not a folder: ' + (path || '.'));
  return { actual, path };
}

async function entryKind(root, absolute, dirent) {
  if (dirent.isDirectory()) return 'directory';
  if (dirent.isFile()) return 'file';
  if (!dirent.isSymbolicLink()) return null;
  // A link is browsable only when its target stays inside the project.
  try {
    const target = await realpath(absolute);
    if (!inside(root, target)) return 'external';
    const info = await stat(target);
    return info.isDirectory() ? 'directory' : info.isFile() ? 'file' : null;
  } catch {
    return 'external';
  }
}

/**
 * Lists one project directory: folders first, then files, in natural name order.
 * Returns the page of `limit` entries starting at `offset`; `truncated` means more follow.
 */
export async function listProjectDirectory(root, value, { gitIgnored = gitIgnoredPaths, offset = 0, limit = DIRECTORY_ENTRY_LIMIT } = {}) {
  const start = boundedInteger(offset, 0, Number.MAX_SAFE_INTEGER, 0);
  const count = boundedInteger(limit, 1, DIRECTORY_ENTRY_MAX, DIRECTORY_ENTRY_LIMIT);
  const { actual, path } = await resolveProjectDirectory(root, value);
  const dirents = (await readdir(actual, { withFileTypes: true })).filter((dirent) => !isHiddenProjectEntry(dirent.name));
  const entries = [];
  for (const dirent of dirents) {
    const kind = await entryKind(root, join(actual, dirent.name), dirent);
    if (!kind) continue;
    const entry = { name: dirent.name, path: path ? `${path}/${dirent.name}` : dirent.name, kind };
    if (dirent.isSymbolicLink()) entry.symlink = true;
    entries.push(entry);
  }
  entries.sort((a, b) => (a.kind === 'directory' ? 0 : 1) - (b.kind === 'directory' ? 0 : 1) || collator.compare(a.name, b.name));
  const total = entries.length;
  const shown = entries.slice(start, start + count);
  const gitPath = (entry) => entry.kind === 'directory' ? `${entry.path}/` : entry.path;
  const ignored = await Promise.resolve(gitIgnored(root, shown.map(gitPath))).catch(() => null);
  if (ignored) {
    for (const entry of shown) if (ignored.has(gitPath(entry))) entry.ignored = true;
  }
  return { path, entries: shown, offset: start, total, truncated: start + shown.length < total, gitAware: Boolean(ignored) };
}

function boundedInteger(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

/** The leading part of a text file, an image data URL, or a binary marker. */
export async function readProjectFilePreview(root, value, { maxBytes = FILE_PREVIEW_BYTES, maxImageBytes = IMAGE_PREVIEW_BYTES } = {}) {
  const path = normalizeProjectPath(value);
  if (!path) throw new Error('A file path is required.');
  const { actual } = await resolveProjectFileDetails(root, path);
  const info = await stat(actual);
  const imageMime = PREVIEW_IMAGE_MIME[extname(path).toLowerCase()] ?? null;
  if (imageMime) {
    const base = { path, size: info.size, modifiedAt: info.mtimeMs, truncated: info.size > maxImageBytes, binary: true };
    if (info.size > maxImageBytes) return { ...base, content: '' };
    const buffer = Buffer.alloc(info.size);
    const handle = await open(actual, 'r');
    let bytes = 0;
    try {
      while (bytes < info.size) {
        const { bytesRead } = await handle.read(buffer, bytes, info.size - bytes, bytes);
        if (!bytesRead) break;
        bytes += bytesRead;
      }
    } finally {
      await handle.close();
    }
    const imageDataUrl = `data:${imageMime};base64,${buffer.subarray(0, bytes).toString('base64')}`;
    return { ...base, content: '', imageDataUrl };
  }

  const length = Math.min(info.size, maxBytes);
  const buffer = Buffer.alloc(length);
  const handle = await open(actual, 'r');
  let bytes = 0;
  try {
    while (bytes < length) {
      const { bytesRead } = await handle.read(buffer, bytes, length - bytes, bytes);
      if (!bytesRead) break;
      bytes += bytesRead;
    }
  } finally {
    await handle.close();
  }
  const data = buffer.subarray(0, bytes);
  const base = { path, size: info.size, modifiedAt: info.mtimeMs, truncated: info.size > bytes };
  // Windows PowerShell 5 writes UTF-16 with a byte order mark, which is full of zero bytes but is text.
  const utf16 = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : null;
  if (!utf16 && data.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return { ...base, binary: true, content: '' };
  let content = new TextDecoder(utf16 ?? 'utf-8').decode(data);
  // Windows line endings are shown as plain line breaks, so the text lines up with the line numbers.
  content = content.replace(/\r\n?/g, '\n');
  // A cut-off preview ends at the last full line, so no half character or half line is shown.
  if (base.truncated) {
    const end = content.lastIndexOf('\n');
    if (end > 0) content = content.slice(0, end + 1);
  }
  return { ...base, binary: false, content };
}

/**
 * The subset of `paths` that git ignores, or null when the folder is not a git work tree or git is
 * unavailable. Directory paths end with '/', which is how git matches directory-only patterns.
 */
export function gitIgnoredPaths(root, paths) {
  if (!paths.length) return Promise.resolve(new Set());
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn('git', ['check-ignore', '-z', '--stdin'], { cwd: root, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      resolvePromise(null);
      return;
    }
    const chunks = [];
    const timer = setTimeout(() => child.kill(), GIT_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.on('error', () => { clearTimeout(timer); resolvePromise(null); });
    child.on('close', (code) => {
      clearTimeout(timer);
      // 0: some paths are ignored, 1: none are, anything else: not a repository or git failed.
      if (code !== 0 && code !== 1) return resolvePromise(null);
      resolvePromise(new Set(Buffer.concat(chunks).toString('utf8').split('\0').filter(Boolean)));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(paths.join('\0') + '\0');
  });
}

// File lists per project root, reused for a few seconds so typing a search does not list the project on every key.
const fileIndexes = new Map();

/** Forgets the cached file list of one root, or of every root. */
export function invalidateProjectFileIndex(root = null) {
  if (root) fileIndexes.delete(root);
  else fileIndexes.clear();
}

function projectFileIndex(root, listFiles) {
  const cached = fileIndexes.get(root);
  if (cached && Date.now() - cached.at < FILE_INDEX_TTL_MS) return cached.promise;
  const promise = Promise.resolve()
    .then(() => listFiles(root))
    .catch(() => null)
    .then(async (files) => files ? { files, gitAware: true } : { files: await walkProjectFiles(root), gitAware: false });
  fileIndexes.set(root, { at: Date.now(), promise });
  promise.catch(() => fileIndexes.delete(root));
  return promise;
}

/**
 * Every file git knows about or would add (tracked plus untracked, minus ignored), relative to
 * `root`, or null when `root` is not in a git work tree or git is unavailable.
 */
export function gitListedFiles(root) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      resolvePromise(null);
      return;
    }
    const chunks = [];
    let bytes = 0;
    const timer = setTimeout(() => child.kill(), GIT_LIST_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > GIT_LIST_MAX_BYTES) child.kill();
      else chunks.push(chunk);
    });
    child.on('error', () => { clearTimeout(timer); resolvePromise(null); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || bytes > GIT_LIST_MAX_BYTES) return resolvePromise(null);
      const files = new Set();
      for (const path of Buffer.concat(chunks).toString('utf8').split('\0')) {
        if (!path || files.size >= FILE_INDEX_MAX) continue;
        if (path.split('/').some((part) => isHiddenProjectEntry(part))) continue;
        files.add(path);
      }
      resolvePromise([...files]);
    });
  });
}

/** Files under `root` for folders that are not git work trees. Skips `.git` and `node_modules`, and does not follow links. */
export async function walkProjectFiles(root) {
  const files = [];
  const queue = [''];
  let directories = 0;
  while (queue.length && files.length < FILE_INDEX_MAX && directories < FILE_INDEX_MAX_DIRECTORIES) {
    const path = queue.shift();
    directories += 1;
    let dirents;
    try { dirents = await readdir(join(root, path), { withFileTypes: true }); } catch { continue; }
    for (const dirent of dirents) {
      if (isHiddenProjectEntry(dirent.name)) continue;
      const child = path ? `${path}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        if (!UNSEARCHED_DIRECTORIES.has(dirent.name)) queue.push(child);
      } else if (dirent.isFile() || dirent.isSymbolicLink()) {
        files.push(child);
        if (files.length >= FILE_INDEX_MAX) break;
      }
    }
  }
  return files;
}

/** Lower-case search terms from what was typed; every term has to match. */
export function fileSearchTerms(query) {
  return String(query ?? '').slice(0, MAX_QUERY_LENGTH).replaceAll('\\', '/').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
}

/**
 * How well a project path matches the terms, or -1 when it does not. A term in the file name
 * scores highest (more at its start, most for the whole name), then a term anywhere in the path,
 * then its letters in order with gaps. Shorter paths win ties.
 */
export function scoreProjectPath(path, terms) {
  const lower = String(path).toLowerCase();
  const name = lower.slice(lower.lastIndexOf('/') + 1);
  let score = 0;
  for (const term of terms) {
    const inName = name.indexOf(term);
    if (inName >= 0) {
      score += 100 - Math.min(50, inName) + (inName === 0 ? 50 : 0) + (name === term || name.startsWith(`${term}.`) ? 100 : 0);
      continue;
    }
    const inPath = lower.indexOf(term);
    if (inPath >= 0) {
      score += 50 - Math.min(40, inPath / 4);
      continue;
    }
    if (term.length < 2) return -1;
    const gaps = subsequenceGaps(lower, term);
    if (gaps < 0) return -1;
    score += Math.max(1, 30 - gaps);
  }
  return score - lower.length / 100;
}

function subsequenceGaps(text, term) {
  let index = -1;
  let gaps = 0;
  for (const character of term) {
    const next = text.indexOf(character, index + 1);
    if (next < 0) return -1;
    if (index >= 0) gaps += next - index - 1;
    index = next;
  }
  return gaps;
}

/**
 * Files in the project whose path matches `query`, best first. Paths come from git when the
 * project is a work tree (so ignored files are left out), otherwise from walking the folder.
 */
export async function searchProjectFiles(root, query, { limit = FILE_SEARCH_LIMIT, listFiles = gitListedFiles } = {}) {
  const text = String(query ?? '').trim().slice(0, MAX_QUERY_LENGTH);
  const terms = fileSearchTerms(text);
  if (!terms.length) return { query: text, results: [], total: 0, truncated: false, gitAware: false };
  const { files, gitAware } = await projectFileIndex(root, listFiles);
  const scored = [];
  for (const path of files) {
    const score = scoreProjectPath(path, terms);
    if (score >= 0) scored.push({ path, score });
  }
  scored.sort((a, b) => b.score - a.score || collator.compare(a.path, b.path));
  const max = boundedInteger(limit, 1, 500, FILE_SEARCH_LIMIT);
  const results = [];
  // Tracked files deleted since the last commit are still listed by git, so the shown results are checked.
  for (const { path } of scored.slice(0, max)) {
    try {
      await lstat(join(root, path));
      results.push({ path, name: path.slice(path.lastIndexOf('/') + 1) });
    } catch {}
  }
  return { query: text, results, total: scored.length, truncated: scored.length > max, gitAware };
}

function execGit(root, args, { maxBuffer = GIT_DIFF_MAX_BYTES * 2 } = {}) {
  return new Promise((resolvePromise) => {
    try {
      execFile('git', ['--no-optional-locks', '-c', 'core.quotePath=false', ...args], {
        cwd: root,
        timeout: GIT_LIST_TIMEOUT_MS,
        maxBuffer,
        encoding: 'buffer',
        windowsHide: true,
      }, (error, stdout) => {
        const output = stdout ?? Buffer.alloc(0);
        resolvePromise({
          ok: !error,
          stdout: output,
          truncated: error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && output.length === maxBuffer,
        });
      });
    } catch {
      resolvePromise({ ok: false, stdout: Buffer.alloc(0), truncated: false });
    }
  });
}

function parsePorcelainStatus(output) {
  const entries = [];
  const tokens = String(output ?? '').split('\0');
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const path = token.slice(3);
    if (!path) continue;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      index += 1;
    }
    const untracked = x === '?' && y === '?';
    const deleted = x === 'D' || y === 'D';
    const added = untracked || x === 'A';
    entries.push({ path, status: deleted ? 'deleted' : added ? 'added' : (x === 'R' || y === 'R') ? 'renamed' : 'modified', untracked });
  }
  return entries;
}

async function resolveDefaultBaseBranch(root, currentBranch) {
  const symbolic = await execGit(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  const candidate = symbolic.ok ? symbolic.stdout.toString('utf8').trim() : '';
  if (candidate) {
    const verify = await execGit(root, ['rev-parse', '--verify', candidate]);
    if (verify.ok) return candidate;
  }
  for (const name of ['main', 'master', 'origin/main', 'origin/master']) {
    if (name === currentBranch) continue;
    const verify = await execGit(root, ['rev-parse', '--verify', name]);
    if (verify.ok) return name;
  }
  return '';
}

function syntheticNewFileDiff(path, preview) {
  if (preview.binary) {
    return `diff --git a/${path} b/${path}\nnew file mode 100644\nBinary files /dev/null and b/${path} differ`;
  }
  const text = preview.truncated ? preview.content.slice(0, preview.content.lastIndexOf('\n') + 1) : preview.content;
  if (!text) {
    return `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}`;
  }
  const lines = text.split('\n');
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  return `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}`;
}

function parseDiffNameStatus(stdout) {
  const tokens = String(stdout ?? '').split('\0');
  const entries = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const statusRaw = tokens[index];
    if (!statusRaw) continue;
    const code = statusRaw[0];
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[index + 1];
      const nextPath = tokens[index + 2];
      index += 2;
      if (nextPath) entries.push({ path: nextPath, status: code === 'R' ? 'renamed' : 'added', ...(oldPath ? {} : {}) });
      continue;
    }
    const path = tokens[index + 1];
    index += 1;
    if (!path) continue;
    entries.push({ path, status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified' });
  }
  return entries;
}

/**
 * Git diff for a project worktree: either uncommitted working-tree changes (`uncommitted`)
 * or branch changes relative to the default base branch (`branch`).
 */
export async function readProjectGitDiff(root, options = {}) {
  const canonicalRoot = await realpath(root).catch(() => root);
  const scope = options?.scope === 'branch' ? 'branch' : 'uncommitted';
  const insideTree = await execGit(canonicalRoot, ['rev-parse', '--is-inside-work-tree']);
  if (!insideTree.ok || insideTree.stdout.toString('utf8').trim() !== 'true') {
    return { available: false, scope, branch: '', baseBranch: '', rawDiff: '', files: [], truncated: false, error: 'Not a git repository.' };
  }

  const branchRes = await execGit(canonicalRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = branchRes.ok ? branchRes.stdout.toString('utf8').trim() : '';
  const hasHead = (await execGit(canonicalRoot, ['rev-parse', '--verify', 'HEAD'])).ok;

  let baseBranch = '';
  let truncated = false;
  let error = null;
  let files = [];
  const chunks = [];
  let bytes = 0;
  let patchFilled = false;

  function appendPatch(patch, overflow = false) {
    if (!patch.length) return;
    if (patchFilled) {
      truncated = true;
      return;
    }
    const remaining = GIT_DIFF_MAX_BYTES - bytes;
    if (overflow || patch.length > remaining) {
      truncated = true;
      patchFilled = true;
      // Slice bytes before decoding. Only keep complete lines from the last chunk.
      const limit = Math.min(remaining, patch.length);
      const newline = limit > 0 ? patch.lastIndexOf(0x0a, limit - 1) : -1;
      patch = patch.subarray(0, newline + 1);
    }
    chunks.push(patch);
    bytes += patch.length;
  }

  const gitPatch = (...args) => execGit(canonicalRoot, ['diff', '--no-ext-diff', '--no-color', '-M', ...args], { maxBuffer: GIT_DIFF_MAX_BYTES });
  const addGitPatch = (result) => {
    if (result.ok || result.truncated) appendPatch(result.stdout, result.truncated);
    else error ??= 'Git could not read the patch.';
  };

  if (scope === 'branch') {
    baseBranch = hasHead ? await resolveDefaultBaseBranch(canonicalRoot, branch) : '';
    if (!baseBranch) {
      error = hasHead ? 'No base branch (main or master) was found to compare against.' : 'This repository has no commits to compare.';
    } else {
      const mergeBaseRes = await execGit(canonicalRoot, ['merge-base', 'HEAD', baseBranch]);
      const target = mergeBaseRes.ok ? mergeBaseRes.stdout.toString('utf8').trim() : baseBranch;
      const [diffRes, nameStatusRes] = await Promise.all([
        gitPatch(target),
        execGit(canonicalRoot, ['diff', '--name-status', '-z', '-M', target], { maxBuffer: GIT_LIST_MAX_BYTES }),
      ]);
      addGitPatch(diffRes);
      if (nameStatusRes.ok) files = parseDiffNameStatus(nameStatusRes.stdout);
      else error ??= 'Git could not list changed files.';
    }
  } else {
    const [patches, statusRes] = await Promise.all([
      hasHead ? Promise.all([gitPatch('HEAD')]) : Promise.all([gitPatch('--cached'), gitPatch()]),
      execGit(canonicalRoot, ['status', '--porcelain=v1', '-z', '-uall'], { maxBuffer: GIT_LIST_MAX_BYTES }),
    ]);
    patches.forEach(addGitPatch);
    if (!statusRes.ok) error ??= 'Git could not list changed files.';
    const statusEntries = statusRes.ok ? parsePorcelainStatus(statusRes.stdout) : [];
    const seen = new Set();
    for (const entry of statusEntries) {
      if (seen.has(entry.path)) continue;
      seen.add(entry.path);
      files.push({ path: entry.path, status: entry.status });
      if (!entry.untracked) continue;
      if (patchFilled || bytes === GIT_DIFF_MAX_BYTES) {
        truncated = true;
        continue;
      }
      try {
        const preview = await readProjectFilePreview(canonicalRoot, entry.path, { maxBytes: 64 * 1024, maxImageBytes: 0 });
        if (preview.truncated && !preview.binary) truncated = true;
        appendPatch(Buffer.from(syntheticNewFileDiff(entry.path, preview) + '\n'));
      } catch {
        error ??= 'Some untracked files could not be previewed.';
      }
    }
  }

  return { available: true, scope, branch, baseBranch, rawDiff: Buffer.concat(chunks, bytes).toString('utf8'), files, truncated, error };
}
