import { parseDiff, type DiffFile } from './diff-parse';
import { classifyTool, parseToolArguments, toolTargets } from './trace-summary';

/** The parts of a transcript trace item that diff extraction reads. */
export type TurnDiffItem = {
  type: string;
  tool?: string;
  argumentsJson?: string;
  details?: string;
  status?: string;
};

export type TurnDiff = { files: DiffFile[]; rawDiff: string };

export const EMPTY_TURN_DIFF: TurnDiff = Object.freeze({ files: [], rawDiff: '' }) as TurnDiff;

/**
 * Collects the files one assistant turn edited and the diff text for them. Tool output that
 * already contains a unified diff is used as is; otherwise a diff is rebuilt from the edit arguments.
 */
export function collectTurnDiff(trace: readonly TurnDiffItem[]): TurnDiff {
  const filesMap = new Map<string, DiffFile>();
  let diffAccumulator = '';
  const append = (chunk: string) => { diffAccumulator += (diffAccumulator ? '\n' : '') + chunk; };

  for (const item of trace) {
    if (item.type !== 'tool' || !item.tool) continue;
    // A failed call did not change the file, so it is not a change to review.
    if (item.status === 'error') continue;
    const normalized = item.tool.toLowerCase();
    // MCP clients can prefix tool names (for example `mcp_<server>_tst_edit_batch`).
    const tool = /(^|[_.:/-])tst_edit_batch$/.test(normalized) ? 'tst_edit_batch' : item.tool;
    const kind = classifyTool(tool);
    // The prepare call only previews the diff that the apply call will report.
    if (tool === 'tst_edit_batch' && item.details?.startsWith('TST EDIT BATCH PREPARED')) continue;
    const itemDiff = item.details && item.details.includes('--- ') && item.details.includes('+++ ') ? item.details : '';
    const isEdit = kind === 'edit' || kind === 'write' || Boolean(itemDiff);
    if (!isEdit) continue;

    const args = parseToolArguments(item.argumentsJson ?? '');
    const targets = toolTargets(tool, args);
    for (const target of targets) {
      if (!filesMap.has(target)) filesMap.set(target, { path: target, status: kind === 'write' ? 'added' : 'modified' });
    }

    if (itemDiff) {
      append(itemDiff);
      // Masked native writes carry no arguments. Use the viewer's path and status for each file.
      if (!targets.length) {
        for (const { path, status, raw } of parseDiff(itemDiff)) {
          const file = filesMap.get(path);
          if (!file) filesMap.set(path, { path, status, diff: raw });
          else if (!file.diff) file.diff = raw;
        }
      }
      for (const target of targets) {
        const file = filesMap.get(target);
        if (file && !file.diff) file.diff = itemDiff;
      }
    } else if (tool === 'tst_edit_batch') {
      const operations = Array.isArray(args.operations) ? args.operations : [];
      for (const op of operations) {
        const path = String(op?.target?.path || op?.path || '');
        if (!path) continue;
        if (op?.op === 'create_file') {
          const chunk = newFileChunk(path, String(op?.content ?? ''));
          append(chunk);
          const file = filesMap.get(path);
          if (file) {
            if (!file.diff) file.diff = chunk;
            file.status = 'added';
          }
          continue;
        }
        const expected = String(op?.target?.expected_source || op?.expected_source || op?.old_text || op?.oldText || '');
        const next = String(op?.content || op?.source || op?.new_source || op?.new_text || op?.newText || '');
        if (expected || next) {
          const chunk = replacementChunk(path, expected, next);
          append(chunk);
          const file = filesMap.get(path);
          if (file && !file.diff) file.diff = chunk;
        }
      }
    } else if (normalized === 'workspace_edit' || /(^|[_-])edit($|[_-])/.test(normalized)) {
      const path = String(args.path || targets[0] || '');
      const oldText = String(args.old_text ?? args.oldText ?? '');
      const newText = String(args.new_text ?? args.newText ?? '');
      if (path && (oldText || newText)) {
        const chunk = replacementChunk(path, oldText, newText);
        append(chunk);
        const file = filesMap.get(path);
        if (file) file.diff = chunk;
      }
    } else if (normalized === 'workspace_write' || /(^|[_-])write($|[_-])/.test(normalized)) {
      const path = String(args.path || targets[0] || '');
      if (path) {
        const chunk = newFileChunk(path, String(args.content ?? ''));
        append(chunk);
        const file = filesMap.get(path);
        if (file) {
          file.diff = chunk;
          file.status = 'added';
        }
      }
    }
  }

  return { files: Array.from(filesMap.values()), rawDiff: diffAccumulator };
}

function replacementChunk(path: string, oldText: string, newText: string) {
  const oldList = oldText ? oldText.split('\n') : [];
  const newList = newText ? newText.split('\n') : [];
  const oldLines = oldList.map((line) => `-${line}`).join('\n');
  const newLines = newList.map((line) => `+${line}`).join('\n');
  return `--- a/${path}\n+++ b/${path}\n@@ -1,${oldList.length} +1,${newList.length} @@\n${oldLines}${oldLines && newLines ? '\n' : ''}${newLines}`;
}

function newFileChunk(path: string, content: string) {
  const lines = content.split('\n');
  return `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}`;
}
