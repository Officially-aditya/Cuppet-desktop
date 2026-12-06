import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_FILE_EVENTS = 1024;

export async function listSessionEditedFiles(dataDir, sessionId) {
  return (await readSessionEdits(dataDir, sessionId)).files;
}

/**
 * The session's journal as `{ files, undone }`: one event per path for applied mutations, and
 * one per path for mutations that were undone, so reviews can drop diffs that no longer apply.
 */
export async function readSessionEdits(dataDir, sessionId) {
  const id = String(sessionId ?? '').trim().slice(0, 256);
  if (!id) return { files: [], undone: [] };
  const path = join(dataDir, 'mutation-journal', `${hash(id)}.json`);
  let decoded;
  try { decoded = JSON.parse(await readFile(path, 'utf8')); }
  catch { return { files: [], undone: [] }; }
  if (!decoded || decoded.sessionId !== id || !Array.isArray(decoded.entries)) return { files: [], undone: [] };

  const events = [];
  const undone = [];
  for (const entry of decoded.entries) {
    if (!entry || (entry.state !== 'applied' && entry.state !== 'undone')) continue;
    const rawPaths = entry.kind === 'batch'
      ? (Array.isArray(entry.files) ? entry.files.map((file) => file?.path) : [])
      : entry.kind === 'file'
        ? [entry.path]
        : entry.kind === 'barrier' && Array.isArray(entry.paths)
          ? entry.paths
          : [];
    const seen = new Set();
    for (const raw of rawPaths) {
      const filePath = normalizeRelativePath(raw);
      if (!filePath || seen.has(filePath)) continue;
      seen.add(filePath);
      const common = {
        path: filePath,
        tool: String(entry.tool ?? 'edit').slice(0, 80),
        mutationId: typeof entry.id === 'string' ? entry.id.slice(0, 160) : null,
        executionId: typeof entry.executionId === 'string' ? entry.executionId.slice(0, 256) : null,
      };
      if (entry.state === 'undone') {
        undone.push({ ...common, undoneAt: Number.isFinite(entry.undoneAt) ? entry.undoneAt : Number.isFinite(entry.createdAt) ? entry.createdAt : 0 });
      } else {
        events.push({ ...common, kind: entry.kind, updatedAt: Number.isFinite(entry.createdAt) ? entry.createdAt : 0 });
      }
    }
  }

  return {
    files: events
      .sort((a, b) => a.updatedAt - b.updatedAt || a.path.localeCompare(b.path))
      .slice(-MAX_FILE_EVENTS)
      .map(({ path: filePath, tool, kind, updatedAt, mutationId, executionId }) => ({ path: filePath, tool, kind, updatedAt, mutationId, executionId })),
    undone: undone
      .sort((a, b) => a.undoneAt - b.undoneAt || a.path.localeCompare(b.path))
      .slice(-MAX_FILE_EVENTS),
  };
}

function normalizeRelativePath(value) {
  const path = String(value ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!path || path.startsWith('/') || path === '..' || path.startsWith('../') || path.includes('/../') || path.includes('\0')) return '';
  return path.slice(0, 1024);
}

function hash(value) {
  return createHash('sha256').update(Buffer.from(String(value), 'utf8')).digest('hex');
}
