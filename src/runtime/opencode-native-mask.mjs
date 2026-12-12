import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, matchesGlob, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderBatchDiffWithStats } from './tst-edit-batches.mjs';
import { applyCodexChunks, parseCodexPatch } from './execution/codex-patch.mjs';
import { minimalReplacement, parseExploreSearch, parseTstRead, sha256 } from './execution/native-masking.mjs';
import { literalAlternatives } from './execution/search-masking.mjs';

export const OPENCODE_NATIVE_TOOLS = Object.freeze(['read', 'grep', 'glob', 'edit', 'write', 'patch', 'shell']);
let sequence = 0;

// The plugin forwards OpenCode's original arguments. Only the trusted host supplies
// projectRoot and execute, so every operation goes through the session's kernel.
export async function executeOpenCodeNativeTool({ tool, args, projectRoot, execute, signal }) {
  try {
    if (!OPENCODE_NATIVE_TOOLS.includes(tool)) throw new Error('Unsupported OpenCode tool.');
    if (!projectRoot || typeof execute !== 'function') throw new Error('Cuppet workspace is unavailable.');
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid OpenCode tool arguments.');
    const root = resolve(projectRoot);
    const call = async (name, input) => {
      signal?.throwIfAborted();
      const result = await execute({ id: `opencode_mask_${++sequence}`, source: 'acp-host', name, arguments: JSON.stringify(input) });
      if (!result || typeof result.success !== 'boolean') throw new Error(`Cuppet could not execute ${name}.`);
      return result;
    };
    const path = (value) => projectPath(root, value);
    switch (tool) {
      case 'read': return await read(call, await path(args.path), args);
      case 'grep':
      case 'glob': return await search(call, root, await path(args.path ?? '.'), tool, args);
      case 'shell': {
        const location = await path(args.workdir ?? '.');
        if (!location.directory) throw new Error('Shell workdir must be a directory in the project.');
        const command = (location.relative ? `cd ${quote(location.absolute)} && ` : '') + required(args.command, 'command');
        if (args.background === true) {
          const result = await call('background_process', { action: 'start', command });
          return result.success ? shellResult(result, result.output, { status: 'running' }) : result;
        }
        const result = await call('bash', { command, timeout_ms: args.timeout || 120_000 });
        if (!result.success) return result;
        const { stdout, stderr, code } = shellStreams(result.output);
        if (code !== 0) throw new Error('Could not verify the shell exit status.');
        return shellResult(result, stdout + stderr, { status: 'completed', exit: code });
      }
      default: return await change(call, path, tool, args);
    }
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw error;
    return { success: false, output: error instanceof Error ? error.message : String(error) };
  }
}

function shellResult(result, output, status) {
  const metadata = { ...status, truncated: output.includes('… Results truncated') };
  return { ...result, output, nativeOutput: { output, ...metadata }, metadata };
}

// A failed command without either stream is reported as "Tool failed: exit code: N".
// Never turn a failure without a verified exit status into an empty search result.
function shellStreams(output) {
  const body = String(output).replace(/^Tool failed: /, '');
  const exit = /(?:^|\n)exit code: (-?\d+)\s*$/.exec(body);
  const streams = body.slice(0, exit?.index);
  const [stdout, stderr] = streams.startsWith('stderr:\n') ? ['', streams.slice(8)]
    : streams.replace(/^stdout:\n/, '').split(/\nstderr:\n(.*)$/s);
  return { stdout, stderr: stderr ?? '', code: Number(exit?.[1]) };
}

function required(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error(`${name} is required.`);
  return value;
}

// Check both the supplied path and the closest existing ancestor. In particular,
// never pass a symlink outside the project to a masked directory listing.
async function projectPath(root, value) {
  const raw = required(value, 'path');
  if (raw !== raw.trim() || /^(?:~|file:)/.test(raw)) throw new Error('Invalid workspace path.');
  const absolute = resolve(root, raw);
  const canonical = await realpath(root);
  const inside = (base, path) => {
    const rel = relative(base, path);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Path escapes the project workspace.');
    return rel.split(sep).join('/');
  };
  const rel = inside(root, absolute);
  let ancestor = absolute;
  while (true) {
    try {
      inside(canonical, await realpath(ancestor));
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' || ancestor === root) throw error;
      if (await lstat(ancestor).then(() => true, () => false)) throw new Error('Cannot use a dangling symlink.');
      ancestor = dirname(ancestor);
    }
  }
  const info = ancestor === absolute ? await stat(absolute) : null;
  if (info && !info.isFile() && !info.isDirectory()) throw new Error('Expected a file or directory.');
  return { absolute, relative: rel, exists: Boolean(info), directory: info?.isDirectory() };
}

function quote(value) {
  if (process.platform === 'win32') {
    if (/["%!\r\n]/.test(value)) throw new Error('Unsupported Windows shell argument.');
    return `"${value}"`;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function positive(value, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Offset and limit must be positive integers.');
  return value;
}

// TST text search accepts literals. Keep regex semantics (including unescaped
// dots) and hidden-file globs by using ripgrep inside Cuppet's sandbox when
// the index cannot represent the request. Never interpolate unquoted patterns.
async function ripgrep(call, root, location, tool, args, limit) {
  const options = tool === 'glob'
    ? ['--files', '--hidden', '--glob', quote(args.pattern)]
    : ['--json',
      ...(args.literal ? ['--fixed-strings'] : []), ...(args.caseSensitive === false ? ['--ignore-case'] : []),
      ...(args.include ? ['--glob', quote(args.include)] : []), '--regexp', quote(args.pattern)];
  const command = ['rg', ...options, '--', quote(location.absolute)].join(' ');
  const result = await call('bash', { command, timeout_ms: 30_000 });
  if (result.denied) return result;
  const { stdout, stderr, code } = shellStreams(result.output);
  if (!result.success && (code !== 1 || stderr || stdout)) return result;
  if (code !== 0 && code !== 1) throw new Error('Incomplete search command result.');
  const entries = [];
  for (const row of stdout.split(/\r?\n/).filter(Boolean)) {
    if (tool === 'glob') entries.push({ path: relative(root, row) });
    else {
      const { type, data } = JSON.parse(row);
      if (type !== 'match' || !data.path.text || !data.lines.text) continue;
      entries.push({ path: relative(root, data.path.text), line: data.line_number, text: data.lines.text.replace(/\r?\n$/, ''),
        offset: data.absolute_offset, submatches: data.submatches.map(({ match, start, end }) => ({ text: match.text, start, end })) });
    }
    if (entries.length > limit) break;
  }
  return searchResult(root, tool, entries, limit, entries.length > limit);
}

function searchResult(root, tool, entries, limit, truncated) {
  const shown = entries.slice(0, limit);
  const glob = tool === 'glob';
  const metadata = { [glob ? 'count' : 'matches']: shown.length, truncated };
  const nativeOutput = [];
  const result = output => ({ success: true, output, nativeOutput, metadata });
  if (!shown.length && !truncated) return result(glob ? 'No files found' : 'No matches found');
  const message = truncated ? `\n(Results are truncated: showing first ${shown.length} results. Narrow the path or pattern.)` : '';
  const grouped = new Map();
  for (const { path, line, text, offset = 0, submatches = [] } of shown) {
    const absolute = resolve(root, path);
    const entry = { path, type: 'file' };
    if (glob) { nativeOutput.push(entry); continue; }
    if (!grouped.has(absolute)) grouped.set(absolute, []);
    grouped.get(absolute).push(`  Line ${line}: ${text}`);
    nativeOutput.push({ entry, line, offset, text, submatches });
  }
  if (glob) return result(shown.map(item => resolve(root, item.path)).join('\n') + message);
  const body = [...grouped].map(([path, rows]) => [`${path}:`, ...rows].join('\n')).join('\n\n');
  return result(`Found ${shown.length} matches\n${body}${message}`);
}

async function search(call, root, location, tool, args) {
  if (!location.exists) throw new Error('Search path does not exist.');
  const glob = tool === 'glob';
  if (glob && !location.directory) throw new Error('Glob search requires a directory.');
  const limit = positive(args.limit, 100);
  const pattern = required(args.pattern, 'pattern');
  const filter = glob ? pattern : args.include;
  if (filter !== undefined) required(filter, 'include');
  const queries = glob ? [null] : literalAlternatives(pattern, { fixed: args.literal === true });
  if ((glob && args.hidden) || !queries) {
    return ripgrep(call, root, location, tool, args, limit);
  }
  const matches = new Map();
  const prefix = location.relative;
  let truncated = false;
  for (const query of queries) {
    const search = glob ? { mode: 'tree' } : { mode: 'search', search_mode: 'text', query, case_sensitive: args.caseSensitive !== false };
    let offset = 0;
    let cursor;
    for (let page = 0; page < 32; page += 1) {
      const result = await call('tst_explore', { ...search, ...(prefix ? { prefix } : {}), limit: 512, offset, cursor });
      if (!result.success) return result;
      const data = result.details?.page;
      const next = data ? String(data.next) : /^next_offset: (null|\d+)$/m.exec(result.output)?.[1];
      if (!next) throw new Error('Cuppet could not return complete search results.');
      const entries = data?.entries ?? (glob ? result.output.split('\n').filter((row) => row.startsWith('- ')).map((row) => ({ path: row.slice(2) }))
        : parseExploreSearch(result.output).matches);
      for (const match of entries) {
        const { path } = match;
        if (prefix && path !== prefix && !path.startsWith(`${prefix}/`)) continue;
        const within = location.directory && prefix ? path.slice(prefix.length + 1) : path;
        if (/(^|\/)\./.test(within)) continue;
        if (filter && !matchesGlob(within, filter.includes('/') ? filter : `**/${filter}`)) continue;
        const key = glob ? path : `${path}:${match.line}`;
        matches.set(key, match);
        if (matches.size > limit) break;
      }
      if (matches.size > limit) { truncated = true; break; }
      if (next === 'null') { if (data?.truncated) truncated = true; break; }
      if (Number(next) <= offset || page === 31) { truncated = true; break; }
      offset = Number(next);
      cursor = data ? data.cursor : /^next_cursor: (\S+)$/m.exec(result.output)?.[1];
    }
    if (truncated) break;
  }
  return searchResult(root, tool, [...matches.values()], limit, truncated);
}

async function read(call, file, args) {
  const start = positive(args.offset, 1);
  const limit = Math.min(positive(args.limit, 2000), 2000);
  if (file.directory) {
    const listing = await call('bash', { command: `ls -A ${quote(file.absolute)}` });
    if (!listing.success) return listing;
    const { stdout, code } = shellStreams(listing.output);
    if (code !== 0) throw new Error('Incomplete directory listing.');
    const rows = stdout.split('\n').filter(Boolean).slice(start - 1);
    const names = rows.slice(0, limit);
    const entries = await Promise.all(names.map(async name => ({
      path: [file.relative, name].filter(Boolean).join('/'),
      type: (await lstat(resolve(file.absolute, name))).isDirectory() ? 'directory' : 'file',
    })));
    return readPage(listing, file, start, names, rows.length > limit, { type: 'list-page', entries });
  }
  if (/\.(?:pdf|png|jpe?g|gif|webp|bmp|avif|ico)$/i.test(file.relative)) throw new Error('Cuppet can only read text files through this tool.');
  // A final empty split item may be the filesystem's trailing newline.
  // Read one more row to distinguish that from a blank line on the next page.
  const result = await call('workspace_read', { path: file.absolute, start_line: start, line_limit: limit + 2 });
  if (!result.success) return result;
  if (result.output.includes('\0')) throw new Error('Cannot read a binary file as text.');
  const rows = result.output.split('\n');
  if (rows.at(-1) === '') rows.pop();
  if (!rows.length && start > 1) throw new Error(`Offset ${start} is beyond the end of ${file.relative}.`);
  const lines = rows.slice(0, limit);
  const truncated = rows.length > limit;
  const mime = 'text/plain';
  const page = start === 1 && !truncated
    ? { type: 'file', uri: pathToFileURL(file.absolute).href, name: basename(file.absolute), content: result.output, encoding: 'utf8', mime }
    : { type: 'text-page', content: lines.join('\n'), offset: start, mime };
  return readPage(result, file, start, lines, truncated, page);
}

function readPage(result, file, start, lines, truncated, page) {
  const end = start + Math.max(0, lines.length - 1);
  const title = file.directory ? `directory ${file.relative || '.'}, entries` : `file ${file.relative}, lines`;
  const rows = file.directory ? lines : lines.map((line, i) => `${start + i}: ${line}`);
  const content = [`Read ${title} ${start}-${end}`, ...rows];
  if (truncated) content.push(`[Output truncated. Continue reading with offset: ${end + 1}]`);
  const nativeOutput = page.type === 'file' ? page : { ...page, truncated, ...(truncated ? { next: end + 1 } : {}) };
  return { ...result, output: content.join('\n'), nativeOutput, metadata: { truncated } };
}

// Resolve all hunks before preparing one batch. Neither a rejected call nor an
// unparseable result is permission to retry the operation with a raw write.
async function change(call, projectPath, tool, args) {
  const files = tool === 'patch' ? parseCodexPatch(args.patchText) : [{ kind: tool, path: args.path }];
  if (!files) throw new Error('Invalid patch. Check the *** Begin Patch / *** End Patch format.');
  const operations = [];
  const seen = new Set();
  const changed = [];
  const appliedFiles = [];
  let writeOutput;
  let emptyFile;
  let replacements = 0;
  for (const file of files) {
    if (file.moveTo || file.kind === 'delete') throw new Error('Cuppet patches support adding and updating files only.');
    const target = await projectPath(file.path);
    const path = target.relative;
    if (!path || target.directory || seen.has(path)) throw new Error(`Invalid or duplicate file in ${tool}: ${file.path}`);
    seen.add(path);
    if (file.kind === 'add' && target.exists) throw new Error(`File already exists: ${path}`);
    if (tool === 'write' && typeof args.content !== 'string') throw new Error('content is required.');
    if (tool === 'write') writeOutput = { operation: 'write', target: target.absolute, resource: path, existed: target.exists };
    if (!target.exists) {
      if (file.kind !== 'add' && tool !== 'write') throw new Error(`File not found: ${path}`);
      const content = file.content ?? args.content;
      operations.push({ op: 'create_file', path, content });
      changed.push({ path, before: '', after: content, exists: false });
      appliedFiles.push({ type: 'add', resource: path, target: target.absolute });
      continue;
    }
    const read = await call('tst_read', { path, start_line: 1, end_line: 1_048_577, max_bytes: 131_072 });
    if (!read.success) return read;
    const section = parseTstRead(read.output, 1)?.[0];
    if (!section || section.path !== path || section.start !== 1) throw new Error(`Incomplete read of ${path}. No changes applied.`);
    // tst_read normalizes CRLF and caps output. Recover only exact, complete text.
    const newline = sha256(section.lines.join('\n')) === section.hash ? '\n' : '\r\n';
    const before = section.lines.join(newline);
    if (sha256(before) !== section.hash || before.includes('\0')) throw new Error(`Could not reconstruct ${path} safely. No changes applied.`);
    const bom = before.startsWith('\uFEFF') ? '\uFEFF' : '';
    const source = before.slice(bom.length);
    let next;
    if (tool === 'edit') {
      if (!args.oldString || typeof args.oldString !== 'string' || typeof args.newString !== 'string' || args.newString === args.oldString) {
        throw new Error('edit requires a non-empty oldString and a different newString.');
      }
      const parts = source.split(args.oldString.replace(/\r?\n/g, newline));
      replacements = parts.length - 1;
      if (!replacements) throw new Error(`Could not find oldString in ${path}.`);
      if (replacements > 1 && args.replaceAll !== true) throw new Error(`Found ${replacements} matches for oldString. Add more context or set replaceAll to true.`);
      if (replacements * args.newString.length > 1_048_576) throw new Error('Edited file exceeds the workspace file size limit.');
      next = bom + parts.join(args.newString.replace(/\r?\n/g, newline));
    } else if (tool === 'patch') {
      const updated = applyCodexChunks(source.replaceAll('\r\n', '\n'), file.chunks);
      if (updated === null) throw new Error(`A patch hunk did not match ${path}. No changes applied.`);
      next = bom + updated.replaceAll('\n', newline);
    } else next = bom && !args.content.startsWith(bom) ? bom + args.content : args.content;
    if (next === before) continue;
    changed.push({ path, before, after: next, exists: true });
    appliedFiles.push({ type: 'update', resource: path, target: target.absolute });
    // replace_text requires a non-empty anchor. An existing empty file is the
    // one case handled by the kernel's permission-checked workspace writer.
    if (!before) {
      if (files.length !== 1) throw new Error('An empty file must be updated separately.');
      emptyFile = { path: target.absolute, content: next };
      continue;
    }
    const hunk = minimalReplacement(before, next);
    operations.push({ op: 'replace_text', path, ...(hunk ?? { old_text: before, new_text: next }), expected_hash: section.hash });
  }
  // OpenCode validates structured results even when the model receives only
  // the short content string. Construct them before committing any write.
  const diffs = writeOutput ? [] : renderBatchDiffWithStats(changed).rendered.map((diff, i) => ({
    file: diff.path, patch: diff.text, status: changed[i].exists ? 'modified' : 'added',
    additions: diff.added, deletions: diff.removed,
  }));
  const nativeOutput = writeOutput ?? (tool === 'patch' ? { applied: appliedFiles, files: diffs } : { files: diffs, replacements });
  const metadata = writeOutput ? undefined : { files: diffs };
  if (!changed.length) return { success: true, output: 'No changes required.', nativeOutput, metadata };
  const applied = emptyFile ? await call('workspace_write', emptyFile) : await applyBatch(call, operations);
  if (!applied.success) return applied;
  const [first] = changed;
  const output = tool === 'patch' ? ['Success. Updated the following files:', ...changed.map(f => `${f.exists ? 'M' : 'A'} ${f.path}`)].join('\n')
    : tool === 'edit' ? `Edited ${first.path} (${replacements} replacement${replacements === 1 ? '' : 's'})`
      : `${first.exists ? 'Wrote' : 'Created'} file successfully: ${first.path}`;
  return { ...applied, output, nativeOutput, metadata };
}

async function applyBatch(call, operations) {
  const prepared = await call('tst_edit_batch', { action: 'prepare', operations });
  if (!prepared.success) return prepared;
  const batchId = prepared.details?.batchId ?? /^batch_id: (\S+)$/m.exec(prepared.output)?.[1];
  if (!batchId) throw new Error('Cuppet did not return a prepared batch ID.');
  return call('tst_edit_batch', { action: 'apply', batch_id: batchId });
}
