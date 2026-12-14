import { lstat, readdir } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { shellSearchToExplore } from './search-masking.mjs';
import {
  bashOutput, formatGrep, heredocWrite, isValidationCommand, minimalReplacement, nameGlob, parseExploreSearch,
  parseTstRead, sha256, shellListingPlan, shellReadPlan, splitShellPrefix,
} from './native-masking.mjs';

const OPTIMIZED_TOOLS = new Set(['tst_explore', 'tst_read', 'tst_edit_batch', 'tst_validate']);
const SEMANTIC_TOOLS = new Set(['cuppet_plan', 'cuppet_memory_search', 'question', 'cuppet_execute', 'git_push', 'package_dmg']);
const RAW_TOOLS = new Set(['workspace_read', 'workspace_edit', 'workspace_write', 'bash']);
const RAW_MUTATION_TOOLS = new Set(['workspace_edit', 'workspace_write']);
const RAW_READ_TOOLS = new Set(['workspace_read']);
// `masked` is selected per call by JournaledToolRuntime. Native tools stay usable and are routed
// through TST (reads -> tst_read, writes -> tst_edit_batch hunks, grep/ls/find ->
// tst_explore, test commands -> tst_validate) instead of being blocked.
const EXECUTION_POLICIES = new Set(['optimized', 'raw-baseline', 'masked']);
let maskCallSequence = 0;
const maskCallId = (name) => `masked_${name}_${++maskCallSequence}`;
const MAX_FILE_LINES = 1_048_577; // Maximum possible lines in a 1 MiB UTF-8 file.

function deniedOrCancelled(value) {
  return value?.denied === true || value?.cancelled === true || value?.canceled === true
    || value?.name === 'PermissionDeniedError' || value?.name === 'AbortError'
    || ['EPERM', 'EACCES', 'ABORT_ERR', 'ERR_CANCELED'].includes(value?.code);
}

// Never walk a symlink when doing filesystem work outside the tool runtime,
// including a symlinked parent of a file that doesn't exist yet.
async function maskedPathInfo(root, path) {
  let current = resolve(root);
  if (!path) return lstat(current);
  let info;
  for (const part of path.split('/')) {
    if (!part || part === '.' || part === '..' || isAbsolute(part) || part.includes('\\')) {
      throw new Error('Invalid masked workspace path.');
    }
    current = join(current, part);
    try { info = await lstat(current); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (info.isSymbolicLink()) {
      throw Object.assign(new Error('Permission denied: ambiguous symlink path.'), { name: 'PermissionDeniedError' });
    }
  }
  return info;
}

// tst_read numbers lines and normalizes CRLF. Validate reconstructed full
// contents against its authoritative hash before using them as a write base.
function sectionContent(section) {
  if (!section || section.start !== 1) return null;
  for (const newline of ['\n', '\r\n']) {
    const content = section.lines.join(newline);
    if (sha256(content) === section.hash) return content;
  }
  return null;
}

/**
 * Transport-neutral execution policy boundary.
 *
 * Providers request Cuppet operations; this kernel controls which execution
 * surface is advertised and records/guards the path before delegating to
 * ToolRuntime. ACP, Codex and future transports all cross this same boundary.
 *
 * `raw-baseline` exists only for controlled benchmark harnesses. Product
 * sessions construct the default `optimized` policy and must never surface a
 * user preference that weakens optimized-first execution.
 */
export class ExecutionKernel {
  #emit;
  #now;
  #policy;
  #states = new Map();
  #masks = new Map();

  constructor({ emit = () => {}, now = () => Date.now(), benchmarkPolicy = 'optimized' } = {}) {
    if (!EXECUTION_POLICIES.has(benchmarkPolicy)) throw new TypeError(`Unknown execution benchmark policy: ${String(benchmarkPolicy)}`);
    this.#emit = typeof emit === 'function' ? emit : () => {};
    this.#now = typeof now === 'function' ? now : () => Date.now();
    this.#policy = benchmarkPolicy;
  }

  toolsForProvider(definitions, { sessionId = '', policy: requestedPolicy } = {}) {
    const state = this.#sessionState(sessionId);
    const rawBaseline = this.#policyFor(requestedPolicy) === 'raw-baseline';
    const source = (Array.isArray(definitions) ? definitions : []).map(rawBaseline ? cloneDefinition : providerFacingDefinition);
    const filtered = source.filter((definition) => {
      const name = toolName(definition);
      if (rawBaseline) return !OPTIMIZED_TOOLS.has(name) && name !== 'cuppet_execute';
      if (!state.rawMutationFallback && RAW_MUTATION_TOOLS.has(name)) return false;
      if (!state.rawReadFallback && RAW_READ_TOOLS.has(name)) return false;
      return name !== 'bash';
    });
    return [...filtered].sort((a, b) => toolPriority(toolName(a)) - toolPriority(toolName(b)));
  }

  /** A per-call policy (chosen per provider backend) overrides the constructor default. */
  #policyFor(requested) {
    return EXECUTION_POLICIES.has(requested) ? requested : this.#policy;
  }

  async execute(call, { sessionId = '', projectRoot = null, execute, policy: requestedPolicy } = {}) {
    const policy = this.#policyFor(requestedPolicy);
    if (typeof execute !== 'function') throw new TypeError('ExecutionKernel requires an execute callback.');
    const tool = text(call?.name) || 'unknown';
    const path = executionPathForTool(tool);
    const startedAt = this.#now();
    const state = this.#sessionState(sessionId);
    const rawBaseline = policy === 'raw-baseline';
    const masked = policy === 'masked';
    // Only the optimized policy blocks native paths; raw-baseline and masked let them run.
    const enforcing = policy === 'optimized';
    state.total += 1;
    state[path] = (state[path] ?? 0) + 1;
    this.#recordRequest(state, tool, call);

    // Managed ACP must use Cuppet's semantic command operation rather than the
    // protocol's native terminal path. The benchmark-only raw baseline keeps
    // the old mediated host path so we can measure the optimization delta.
    if (enforcing && call?.source === 'acp-host' && tool === 'bash') {
      state.blockedNativeShell += 1;
      return this.#blockedResult({
        sessionId,
        tool,
        path,
        reason: 'cuppet-execute-required',
        output: 'Cuppet command mediation required. Use the cuppet-runtime MCP tool cuppet_execute instead of the native ACP terminal.',
      });
    }

    // ACP v1 can request host filesystem operations directly. Do not let those
    // native calls silently bypass Cuppet's structured/bounded read and batch-edit
    // paths. Raw fallback unlocks only after the corresponding optimized tool fails.
    if (enforcing && call?.source === 'acp-host' && RAW_MUTATION_TOOLS.has(tool) && !state.rawMutationFallback) {
      state.blockedRawMutations += 1;
      return this.#blockedResult({
        sessionId,
        tool,
        path,
        reason: 'optimized-mutation-required',
        output: 'Cuppet optimized mutation path required. Use the cuppet-runtime MCP tool tst_edit_batch first; raw workspace mutation is enabled only if the optimized batch path fails.',
      });
    }
    if (enforcing && call?.source === 'acp-host' && RAW_READ_TOOLS.has(tool) && !state.rawReadFallback) {
      state.blockedRawReads += 1;
      return this.#blockedResult({
        sessionId,
        tool,
        path,
        reason: 'optimized-read-required',
        output: 'Cuppet optimized read path required. Use the cuppet-runtime MCP tools tst_explore/tst_read first; raw workspace reads are enabled only if the structured read path fails.',
      });
    }

    let executionCall = call;
    if (tool === 'cuppet_execute') {
      const command = commandFromCall(call);
      const bypass = shellWorkspaceBypass(command);
      if (enforcing && bypass === 'mutation' && !state.rawMutationFallback) {
        state.blockedShellMutations += 1;
        return this.#blockedResult({
          sessionId,
          tool,
          path,
          reason: 'optimized-mutation-required',
          output: 'Direct source mutation through shell is blocked while Cuppet batched editing is available. Use tst_edit_batch first; shell mutation becomes eligible only after the optimized mutation path fails.',
        });
      }
      if (enforcing && bypass === 'read' && !state.rawReadFallback) {
        state.blockedShellReads += 1;
        return this.#blockedResult({
          sessionId,
          tool,
          path,
          reason: 'optimized-read-required',
          output: 'Direct source inspection through shell is blocked while Cuppet structured retrieval is available. Use tst_explore/tst_read first; shell file inspection becomes eligible only after the structured read path fails.',
        });
      }
      executionCall = { ...call, name: 'bash', source: 'cuppet-execute' };
    }

    let maskedRoute = null;
    let denial = null;
    let dispatched = false;
    if (masked) {
      maskedRoute = this.#maskedRouteFor(call, tool, {
        projectRoot, state, mask: this.#maskState(sessionId),
        execute: async nested => {
          call.nativeSignal?.throwIfAborted();
          // Once an operation with side effects has started, retrying via a raw
          // command could run it twice, even on a malformed or truncated reply.
          if (nested.name === 'tst_validate' || (nested.name === 'tst_edit_batch' && callArguments(nested).action === 'apply')) dispatched = true;
          const result = await execute(call.nativeSignal ? { ...nested, nativeSignal: call.nativeSignal } : nested);
          call.nativeSignal?.throwIfAborted();
          if (deniedOrCancelled(result)) denial = result;
          return result;
        },
      });
    }

    state.executed += 1;
    state[executedPathKey(path)] += 1;
    this.#safeEmit({
      type: 'execution.kernel.started',
      sessionId: String(sessionId || ''),
      tool,
      path,
      policy,
      projectBound: Boolean(projectRoot),
      startedAt,
      sequence: state.total,
    });

    try {
      call?.nativeSignal?.throwIfAborted();
      let result = null;
      if (maskedRoute) {
        // Only an explicit unsupported translation can fall back. Thrown errors
        // (including permission callbacks and aborts) must reach the caller.
        result = await maskedRoute();
        call.nativeSignal?.throwIfAborted();
        result = denial ?? result;
        if (!result && dispatched) throw new Error('Cuppet could not verify the native tool result. The operation was not repeated.');
        if (!result) state.maskFallbacks += 1;
      }
      result ??= await execute(executionCall);
      if (masked && tool === 'tst_edit_batch' && result?.success === true && callArguments(call).action === 'apply') {
        for (const changed of resultPaths(result)) {
          const written = relativeInside(projectRoot, changed);
          if (written) this.#maskState(sessionId).edited.add(written);
        }
      }
      if (masked && call?.source === 'acp-host' && tool === 'workspace_write' && result?.success === true) {
        const written = relativeInside(projectRoot, callArguments(call).path);
        if (written) this.#maskState(sessionId).edited.add(written);
      }
      const durationMs = Math.max(0, this.#now() - startedAt);
      const success = result?.success === true;
      // A human rejection or a policy denial (plan mode, protected path) is a decision, not a broken optimized path: it must not unlock raw tools.
      if (!rawBaseline && !success && !deniedOrCancelled(result) && !call?.nativeSignal?.aborted) {
        if (tool === 'tst_edit_batch') this.#enableFallback(sessionId, state, 'rawMutationFallback', 'raw-mutation', 'optimized-batch-failed');
        if (tool === 'tst_read') this.#enableFallback(sessionId, state, 'rawReadFallback', 'raw-read', 'optimized-read-failed');
      }
      this.#recordOutcome(state, { path, result, success, durationMs });
      this.#safeEmit({
        type: 'execution.kernel.completed',
        sessionId: String(sessionId || ''),
        tool,
        path,
        policy,
        success,
        durationMs,
        outputBytes: outputBytes(result),
        pathsTouched: resultPaths(result).length,
        mutation: result?.mutation === true,
      });
      return result;
    } catch (error) {
      const durationMs = Math.max(0, this.#now() - startedAt);
      if (!rawBaseline && !deniedOrCancelled(error) && !call?.nativeSignal?.aborted) {
        if (tool === 'tst_edit_batch') this.#enableFallback(sessionId, state, 'rawMutationFallback', 'raw-mutation', 'optimized-batch-error');
        if (tool === 'tst_read') this.#enableFallback(sessionId, state, 'rawReadFallback', 'raw-read', 'optimized-read-error');
      }
      this.#recordOutcome(state, { path, result: null, success: false, durationMs });
      this.#safeEmit({
        type: 'execution.kernel.completed',
        sessionId: String(sessionId || ''),
        tool,
        path,
        policy,
        success: false,
        durationMs,
        outputBytes: 0,
        pathsTouched: 0,
        mutation: false,
        error: cleanError(error),
      });
      throw error;
    }
  }

  snapshot(sessionId) {
    const state = this.#states.get(String(sessionId || ''));
    const value = state ? { ...state, toolCallsByName: { ...state.toolCallsByName } } : emptyState(this.#policy);
    return Object.freeze({ ...value, toolCallsByName: Object.freeze({ ...value.toolCallsByName }) });
  }

  forget(sessionId) {
    this.#masks.delete(String(sessionId || ''));
    return this.#states.delete(String(sessionId || ''));
  }

  #maskState(sessionId) {
    const id = String(sessionId || '');
    let mask = this.#masks.get(id);
    if (!mask) {
      // Last content_hash seen per path (feeds expected_hash) and the paths edited this session (feeds tst_validate).
      mask = { hashes: new Map(), edited: new Set() };
      this.#masks.set(id, mask);
    }
    return mask;
  }

  #sessionState(sessionId) {
    const id = String(sessionId || '');
    let state = this.#states.get(id);
    if (!state) {
      state = emptyState(this.#policy);
      this.#states.set(id, state);
    }
    return state;
  }

  #recordRequest(state, tool, call) {
    state.toolCallsByName[tool] = (state.toolCallsByName[tool] ?? 0) + 1;
    const args = callArguments(call);
    if (tool === 'tst_read') {
      const targets = (text(args.path) ? 1 : 0) + array(args.reads).length + array(args.targets).length;
      state.batchReadTargets += targets;
      state.maxBatchReadTargets = Math.max(state.maxBatchReadTargets, targets);
    }
    if (tool === 'tst_edit_batch') {
      const operations = array(args.operations).length;
      state.batchEditOperations += operations;
      state.maxBatchEditOperations = Math.max(state.maxBatchEditOperations, operations);
    }
  }

  #recordOutcome(state, { path, result, success, durationMs }) {
    state.completed += 1;
    state.durationMs += durationMs;
    state.outputBytes += outputBytes(result);
    state.pathsTouched += resultPaths(result).length;
    if (result?.mutation === true) state.mutations += 1;
    const validation = record(result?.validation);
    if (Object.keys(validation).length) {
      state.validationAttempts += 1;
      if (validation.success === true) state.validationSuccesses += 1;
      else if (validation.success === false) state.validationFailures += 1;
    }
    if (success) {
      state.successes += 1;
      state[successPathKey(path)] += 1;
    } else {
      state.failures += 1;
      state[failurePathKey(path)] += 1;
    }
  }

  /** masked policy: pick the TST translation for a native call, or null to run it natively. */
  #maskedRouteFor(call, tool, ctx) {
    const native = call?.source === 'acp-host';
    if (!ctx.projectRoot) return null;
    if (native && tool === 'workspace_read') return () => this.#maskedRead(callArguments(call), ctx);
    if (native && tool === 'workspace_write') {
      const args = callArguments(call);
      return () => this.#maskedWrite(relativeInside(ctx.projectRoot, args.path), args.content, ctx, 'maskedWrites');
    }
    if (!((native && tool === 'bash') || tool === 'cuppet_execute')) return null;
    const command = commandFromCall(call);
    const { cwd, rest } = splitShellPrefix(command);
    const root = resolve(ctx.projectRoot);
    const base = cwd ? resolve(root, cwd) : root;
    const basePath = relativeInside(root, base);
    if (basePath === null || (cwd && cwd !== cwd.trim())) return null;
    const inDirectory = run => async () => {
      if (cwd && !(await maskedPathInfo(root, basePath))?.isDirectory()) return null;
      return run();
    };
    const toRelative = (value) => value === text(value) ? relativeInside(root, resolve(base, value)) : null;
    const searches = shellSearchToExplore(rest, { toRelative });
    if (searches) return inDirectory(() => this.#maskedSearch(searches, { ...ctx, base }));
    const read = shellReadPlan(rest);
    if (read) return inDirectory(() => this.#maskedShellRead(read, toRelative, ctx));
    const listing = shellListingPlan(rest);
    if (listing) return inDirectory(() => this.#maskedListing(listing, toRelative, ctx));
    const heredoc = heredocWrite(rest);
    if (heredoc) {
      return inDirectory(async () => {
        const written = await this.#maskedWrite(toRelative(heredoc.path), heredoc.content, ctx, 'maskedShellWrites');
        return written?.success === true ? { ...written, output: bashOutput('', 0) } : written;
      });
    }
    if (isValidationCommand(rest)) return inDirectory(() => this.#maskedValidate(command, ctx, callArguments(call).timeout_ms));
    const bypass = shellWorkspaceBypass(rest);
    if (bypass === 'read') ctx.state.unmaskedShellReads += 1;
    if (bypass === 'mutation') ctx.state.unmaskedShellMutations += 1;
    return null;
  }

  /** tst_read the given ranges; returns parsed sections in request order or null. */
  async #tstRead(reads, { execute }) {
    if (!reads.length || reads.length > 12) return null;
    const result = await execute({ id: maskCallId('tst_read'), source: 'masked', name: 'tst_read', arguments: JSON.stringify({ reads, max_bytes: 131072 }) });
    if (result?.success !== true) return null;
    const sections = parseTstRead(result.output, reads.length);
    if (!sections || sections.some((section, index) => section.path !== reads[index].path
      || section.start !== reads[index].start_line || section.end > reads[index].end_line)) return null;
    return sections;
  }

  /** masked policy: ACP fs/read_text_file served by tst_read; the model gets the exact bytes a raw read returns. */
  async #maskedRead(args, ctx) {
    const path = relativeInside(ctx.projectRoot, args.path);
    if (!path || !(await maskedPathInfo(ctx.projectRoot, path))?.isFile()) return null;
    const startLine = Number.isInteger(args.start_line) ? Math.max(1, args.start_line) : 1;
    const lineLimit = Number.isInteger(args.line_limit) ? Math.max(1, Math.min(20_000, args.line_limit)) : null;
    const endLine = lineLimit ? startLine + lineLimit - 1 : MAX_FILE_LINES;
    const sections = await this.#tstRead([{ path, start_line: startLine, end_line: endLine }], ctx);
    if (!sections) return null;
    const served = startLine === 1 && !lineLimit ? sectionContent(sections[0]) : sections[0].lines.join('\n');
    if (served === null) return null;
    ctx.mask.hashes.set(path, sections[0].hash);
    ctx.state.maskedReads += 1;
    return { success: true, output: served, contentItems: [], paths: [path], mutation: false, validation: null };
  }

  /** masked policy: cat/head/tail/sed -n served by tst_read, printed exactly as the command would. */
  async #maskedShellRead(plan, toRelative, ctx) {
    const paths = plan.files.map(toRelative);
    if (paths.length > 12 || paths.some((path) => !path)) return null;
    for (const path of paths) if (!(await maskedPathInfo(ctx.projectRoot, path))?.isFile()) return null;
    const sections = await this.#tstRead(paths.map(path => ({ path, start_line: 1, end_line: MAX_FILE_LINES })), ctx);
    if (!sections) return null;
    const contents = sections.map(sectionContent);
    if (contents.includes(null)) return null;
    for (const [index, section] of sections.entries()) {
      ctx.mask.hashes.set(paths[index], section.hash);
    }
    ctx.state.maskedShellReads += 1;
    return { success: true, output: bashOutput(plan.render(contents)), contentItems: [], paths, mutation: false, validation: null };
  }

  /**
   * tst_explore for a masked call. ToolRuntime answers a query repeated within one graph revision with
   * "already returned earlier" instead of results; the model never saw the earlier masked result, so
   * vary the page size (which does not change the matches) to get a fresh answer.
   */
  async #exploreFresh(args, { execute }) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const result = await execute({ id: maskCallId('tst_explore'), source: 'masked', name: 'tst_explore', arguments: JSON.stringify({ ...args, limit: args.limit - attempt }) });
      if (result?.success !== true) return null;
      if (!String(result.output ?? '').includes('result was already returned earlier in this session')) return result;
    }
    return null;
  }

  /** All indexed file paths under prefix from tst_explore tree, or null. */
  async #tstTree(prefix, ctx) {
    const files = [];
    let offset = 0;
    for (let page = 0; page < 8; page += 1) {
      const result = await this.#exploreFresh({ mode: 'tree', ...(prefix ? { prefix } : {}), limit: 512, offset }, ctx);
      if (!result) return null;
      const output = String(result.output ?? '');
      for (const row of output.split('\n')) if (row.startsWith('- ')) files.push(row.slice(2));
      const next = /\nnext_offset: (\S+)\s*$/.exec(output)?.[1];
      if (!next) return null;
      if (next === 'null') return files;
      offset = Number(next);
      if (!Number.isInteger(offset)) return null;
    }
    return null;
  }

  /**
   * masked policy: ls / find answered from tst_explore tree. TST only indexes source files, so entries it
   * does not know are filled from the filesystem (counted in maskedListingFsFill).
   */
  async #maskedListing(plan, toRelative, ctx) {
    const dir = toRelative(plan.dir);
    if (dir === null) return null;
    const root = resolve(ctx.projectRoot);
    const absolute = join(root, dir);
    if (!(await maskedPathInfo(root, dir))?.isDirectory()) return null;
    const indexed = await this.#tstTree(dir, ctx);
    if (!indexed || !(await maskedPathInfo(root, dir))?.isDirectory()) return null;
    const under = indexed.map((path) => (dir ? path.slice(dir.length + 1) : path)).filter(Boolean);
    const known = new Set();
    for (const path of under) {
      const parts = path.split('/');
      for (let depth = 1; depth <= parts.length; depth += 1) known.add(parts.slice(0, depth).join('/'));
    }
    let lines;
    let filled = 0;
    if (plan.kind === 'ls') {
      const names = (await readdir(absolute)).filter((name) => plan.all || plan.almostAll || !name.startsWith('.')).sort();
      filled = names.filter((name) => !known.has(name)).length;
      lines = [...(plan.all ? ['.', '..'] : []), ...names];
    } else {
      const pattern = plan.name ? nameGlob(plan.name) : null;
      if (plan.name && !pattern) return null;
      const shown = plan.dir.replace(/\/+$/, '') || '/';
      const entries = [];
      const walk = async (relativeDir) => {
        const items = (await readdir(join(absolute, relativeDir), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
        for (const item of items) {
          if (item.isDirectory() && (item.name === '.git' || item.name === 'node_modules')) return false;
          const path = relativeDir ? `${relativeDir}/${item.name}` : item.name;
          entries.push({ path, name: item.name, directory: item.isDirectory(), file: item.isFile() });
          if (entries.length > 5000 || (item.isDirectory() && !await walk(path))) return false;
        }
        return true;
      };
      if (!await walk('')) return null;
      const matches = (entry) => (!plan.type || (plan.type === 'd' ? entry.directory : entry.file)) && (!pattern || pattern.test(entry.name));
      const self = { path: '', name: shown.split('/').pop(), directory: true };
      const selected = [self, ...entries].filter(matches);
      filled = selected.filter((entry) => entry.path && !known.has(entry.path)).length;
      lines = selected.map((entry) => (entry.path ? `${shown === '/' ? '' : shown}/${entry.path}` : shown));
    }
    ctx.state.maskedListings += 1;
    ctx.state.maskedListingFsFill += filled;
    return { success: true, output: bashOutput(lines.length ? `${lines.join('\n')}\n` : ''), contentItems: [], paths: [], mutation: false, validation: null };
  }

  /** masked policy: test/type-check commands run through tst_validate, scoped to files edited this session. */
  async #maskedValidate(command, ctx, timeout = 30_000) {
    const root = resolve(ctx.projectRoot);
    const paths = [];
    for (const path of ctx.mask.edited) {
      if ((await maskedPathInfo(root, path))?.isFile()) paths.push(path);
    }
    const result = await ctx.execute({ id: maskCallId('tst_validate'), source: 'masked', name: 'tst_validate', arguments: JSON.stringify({ commands: [command], paths: paths.slice(0, 64), timeout_ms: timeout }) });
    if (result?.success !== true) return result;
    const output = String(result.output ?? '');
    const marker = `\n$ ${command}\n`;
    const at = output.indexOf(marker);
    if (at < 0) return null;
    const body = output.slice(at + marker.length);
    const code = Number(/exit code: (-?\d+)\s*$/.exec(body)?.[1]);
    if (!Number.isInteger(code)) return null;
    ctx.state.maskedValidations += 1;
    if (code === 0 && (result.validation?.success === false || /^passed: false$/m.test(output.slice(0, at)))) {
      return { ...result, success: false };
    }
    // Same shape ToolRuntime#bash gives the bridge: a non-zero exit is a failed tool call.
    return { success: code === 0, output: code === 0 ? body : `Tool failed: ${body}`, contentItems: [], paths: [], mutation: false, validation: result.validation ?? null };
  }

  /** masked policy: answer a plain shell grep/rg from tst_explore text search, printed in grep's format. */
  async #maskedSearch(searches, ctx) {
    const { state, projectRoot, base } = ctx;
    const root = resolve(projectRoot);
    // A single file operand suppresses the filename prefix. Only translate directories.
    const prefix = searches[0].prefix ?? '';
    if (!(await maskedPathInfo(root, prefix))?.isDirectory()) return null;
    const matches = [];
    for (const args of searches) {
      const result = await this.#exploreFresh(args, ctx);
      if (!result) return null;
      const parsed = parseExploreSearch(result.output);
      if (!parsed.complete) return null; // a truncated page would hide matches grep prints
      for (const match of parsed.matches) {
        if (!match.path || relativeInside(root, match.path) !== match.path || (prefix && !match.path.startsWith(`${prefix}/`))) return null;
        matches.push(match);
      }
    }
    // TST locates the match; grep prints the whole line, so take it untrimmed from the file.
    const ranges = new Map();
    for (const { path, line } of matches) {
      const range = ranges.get(path) ?? { path, start_line: line, end_line: line };
      range.start_line = Math.min(range.start_line, line);
      range.end_line = Math.max(range.end_line, line);
      ranges.set(path, range);
    }
    if (ranges.size > 12) return null;
    for (const path of ranges.keys()) if (!(await maskedPathInfo(root, path))?.isFile()) return null;
    const sections = matches.length ? await this.#tstRead([...ranges.values()], ctx) : [];
    if (!sections) return null;
    const files = new Map(sections.map(section => [section.path, section]));
    for (const match of matches) {
      const section = files.get(match.path);
      const line = section.lines[match.line - section.start];
      if (line === undefined || !line.includes(match.text.trim())) return null;
      match.text = line;
    }
    state.maskedSearches += 1;
    if (!matches.length) return { success: false, output: 'Tool failed: exit code: 1', contentItems: [], paths: [], mutation: false, validation: null };
    const operand = text(searches.pathOperands?.[0]);
    const display = (path) => {
      const absolute = join(root, path);
      if (operand && isAbsolute(operand)) return absolute;
      const shown = relative(base, absolute).split(sep).join('/');
      return operand === '.' || operand.startsWith('./') ? `./${shown}` : shown;
    };
    return { success: true, output: bashOutput(`${formatGrep(matches, { lineNumbers: searches.lineNumbers, display })}\n`), contentItems: [], paths: [], mutation: false, validation: null };
  }

  /**
   * masked policy: a native whole-file write applied as the smallest unique tst_edit_batch replace_text,
   * conflict-checked against the hash of the last masked read. null falls back to the raw write.
   */
  async #maskedWrite(path, content, ctx, counter) {
    const { projectRoot, execute, state, mask } = ctx;
    if (!path || typeof content !== 'string') return null;
    const info = await maskedPathInfo(projectRoot, path);
    let operation = null;
    if (!info) operation = { op: 'create_file', path, content };
    else {
      if (!info.isFile()) return null;
      const sections = await this.#tstRead([{ path, start_line: 1, end_line: MAX_FILE_LINES }], ctx);
      const current = sectionContent(sections?.[0]);
      if (current === null) return null;
      if (current === content) return { success: true, output: `${path} unchanged.`, contentItems: [], paths: [], mutation: false, validation: null };
      const hunk = minimalReplacement(current, content);
      if (!hunk) return null;
      operation = { op: 'replace_text', path, ...hunk, expected_hash: mask.hashes.get(path) ?? sections[0].hash };
    }
    const prepared = await execute({ id: maskCallId('tst_prepare'), source: 'masked', name: 'tst_edit_batch', arguments: JSON.stringify({ action: 'prepare', operations: [operation] }) });
    if (prepared?.success === false) return prepared;
    const batchId = text(prepared?.details?.batchId) || /^batch_id: (\S+)$/m.exec(String(prepared?.output ?? ''))?.[1];
    if (prepared?.success !== true || !batchId) throw new Error('Cuppet could not verify the prepared edit batch.');
    const applied = await execute({ id: maskCallId('tst_apply'), source: 'masked', name: 'tst_edit_batch', arguments: JSON.stringify({ action: 'apply', batch_id: batchId }) });
    if (applied?.success !== true) return applied;
    const verified = await this.#tstRead([{ path, start_line: 1, end_line: 1 }], ctx);
    if (!verified || verified[0].hash !== sha256(content)) return null;
    mask.hashes.set(path, verified[0].hash);
    mask.edited.add(path);
    state[counter] += 1;
    return { ...applied, output: `Wrote ${Buffer.byteLength(content)} bytes to ${path}.` };
  }

  #blockedResult({ sessionId, tool, path, reason, output }) {
    this.#safeEmit({
      type: 'execution.kernel.blocked',
      sessionId: String(sessionId || ''),
      tool,
      path,
      policy: this.#policy,
      reason,
    });
    return { success: false, output, contentItems: [], paths: [], mutation: false, validation: null };
  }

  #enableFallback(sessionId, state, key, scope, reason) {
    if (state[key]) return;
    state[key] = true;
    state.fallbackUnlocks += 1;
    this.#safeEmit({
      type: 'execution.kernel.fallback-enabled',
      sessionId: String(sessionId || ''),
      scope,
      reason,
    });
  }

  #safeEmit(event) {
    try { this.#emit(event); } catch {}
  }
}

export function executionPathForTool(value) {
  const tool = text(value);
  if (OPTIMIZED_TOOLS.has(tool)) return 'optimized';
  if (SEMANTIC_TOOLS.has(tool) || tool.startsWith('browser_') || tool.startsWith('cuppet_browser_') || tool.startsWith('cuppet_desktop_')) return 'semantic';
  if (RAW_TOOLS.has(tool)) return 'raw-fallback';
  return 'provider-extension';
}

function providerFacingDefinition(definition) {
  if (toolName(definition) !== 'bash') return cloneDefinition(definition);
  const fn = record(definition?.function);
  return {
    ...definition,
    function: {
      ...fn,
      name: 'cuppet_execute',
      description: 'Run finite project commands for setup, packages, builds, Git and other tooling. Use tst_explore for source search/file listing, tst_read for file contents, and tst_edit_batch for edits or new files. Use tst_validate for post-edit checks so results are tied to the changed files. Use background_process for servers and watchers.',
    },
  };
}

function cloneDefinition(definition) {
  const source = record(definition);
  return { ...source, ...(source.function && typeof source.function === 'object' ? { function: { ...source.function } } : {}) };
}

function shellWorkspaceBypass(command) {
  const source = String(command ?? '').trim();
  if (!source) return null;
  if (looksLikeShellMutation(source)) return 'mutation';
  if (looksLikeShellRead(source)) return 'read';
  return null;
}

// File-descriptor plumbing (2>&1, >&2) and /dev/null sinks are not workspace writes; quoted text ("a > b") is not a redirection.
function withoutBenignRedirects(source) {
  return source.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""').replace(/\d*>&(?:\d+|-)|\d*>>?\s*\/dev\/null\b/g, ' ');
}
// A command word only counts as a command, not as a fragment of an argument (patch-package, rm-old, src/mv.js).
const COMMAND_WORD_BEFORE = '(?<![\\w.=-])';
const COMMAND_WORD_AFTER = '(?![\\w.-])';
const MUTATING_WORDS = new RegExp(`${COMMAND_WORD_BEFORE}(?:rm|rmdir|unlink|mv|cp|touch|truncate|tee|patch)${COMMAND_WORD_AFTER}`, 'i');
const FIRST_STAGE_READERS = new RegExp(`${COMMAND_WORD_BEFORE}(?:cat|head|tail|less|more|grep|rg|ripgrep|find|fd|tree|awk)${COMMAND_WORD_AFTER}`, 'i');
// Later pipeline stages that merely filter stdin (`npm test | tail`) do not read source files; stages that fetch files do.
const PIPE_CONSUMER_READERS = new RegExp(`${COMMAND_WORD_BEFORE}(?:cat|rg|ripgrep|find|fd|tree|xargs)${COMMAND_WORD_AFTER}`, 'i');
function looksLikeShellMutation(source) {
  if (/(^|[^<])>{1,2}(?!>)/.test(withoutBenignRedirects(source))) return true;
  if (MUTATING_WORDS.test(source)) return true;
  if (/\bsed\b[^\n;&|]*\s-i(?:\s|$)/i.test(source) || /\bperl\b[^\n;&|]*\s-(?:p?i|i?p)\b/i.test(source)) return true;
  if (/\bgit\s+(?:checkout|switch|restore|reset|clean|apply|am|merge|rebase|cherry-pick|rm|mv)\b/i.test(source)) return true;
  if (/\b(?:python\d*|node|ruby|perl)\b[^\n;&|]*(?:-c|-e)\b[^\n;&|]*(?:write|append|unlink|rename|mkdir|rmdir|remove|open\s*\()/i.test(source)) return true;
  return false;
}

function looksLikeShellRead(source) {
  for (const statement of source.split(/&&|\|\||;|\n/)) {
    const stages = statement.split(/(?<!\|)\|(?!\|)/);
    for (let index = 0; index < stages.length; index += 1) {
      if ((index === 0 ? FIRST_STAGE_READERS : PIPE_CONSUMER_READERS).test(stages[index])) return true;
      if (index === 0 && /(?<![\w.=-])sed(?![\w.-])(?![^\n;&|]*\s-i(?:\s|$))/i.test(stages[index])) return true;
    }
  }
  if (/\bgit\s+(?:grep|show|diff|blame)\b/i.test(source)) return true;
  if (/\b(?:python\d*|node|ruby|perl)\b[^\n;&|]*(?:-c|-e)\b[^\n;&|]*(?:readFile|read_to_string|File\.read|open\s*\()/i.test(source)) return true;
  return false;
}

function commandFromCall(call) {
  return text(callArguments(call).command);
}

/** Project-relative path for an absolute or relative path inside projectRoot, '' for the root, null when outside. */
function relativeInside(projectRoot, value) {
  const raw = text(value);
  if (!projectRoot) return null;
  const root = resolve(projectRoot);
  const target = raw ? (isAbsolute(raw) ? resolve(raw) : resolve(root, raw)) : root;
  const within = relative(root, target);
  if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) return null;
  return within.split(sep).join('/');
}

function callArguments(call) {
  try {
    const parsed = JSON.parse(typeof call?.arguments === 'string' ? call.arguments : '{}');
    return record(parsed);
  } catch { return {}; }
}

function toolPriority(name) {
  const path = executionPathForTool(name);
  if (path === 'optimized') return 0;
  if (path === 'semantic') return 1;
  if (path === 'provider-extension') return 2;
  return 3;
}
function toolName(definition) { return text(definition?.function?.name ?? definition?.name); }
function executedPathKey(path) {
  if (path === 'optimized') return 'optimizedExecuted';
  if (path === 'semantic') return 'semanticExecuted';
  if (path === 'raw-fallback') return 'rawFallbackExecuted';
  return 'providerExtensionExecuted';
}
function successPathKey(path) {
  if (path === 'optimized') return 'optimizedSuccesses';
  if (path === 'semantic') return 'semanticSuccesses';
  if (path === 'raw-fallback') return 'rawFallbackSuccesses';
  return 'providerExtensionSuccesses';
}
function failurePathKey(path) {
  if (path === 'optimized') return 'optimizedFailures';
  if (path === 'semantic') return 'semanticFailures';
  if (path === 'raw-fallback') return 'rawFallbackFailures';
  return 'providerExtensionFailures';
}
function resultPaths(result) { return Array.isArray(result?.paths) ? result.paths : []; }
function outputBytes(result) { return Buffer.byteLength(typeof result?.output === 'string' ? result.output : '', 'utf8'); }
function emptyState(policy = 'optimized') {
  return {
    policy,
    total: 0,
    optimized: 0,
    semantic: 0,
    'raw-fallback': 0,
    'provider-extension': 0,
    executed: 0,
    completed: 0,
    successes: 0,
    failures: 0,
    optimizedExecuted: 0,
    semanticExecuted: 0,
    rawFallbackExecuted: 0,
    providerExtensionExecuted: 0,
    optimizedSuccesses: 0,
    semanticSuccesses: 0,
    rawFallbackSuccesses: 0,
    providerExtensionSuccesses: 0,
    optimizedFailures: 0,
    semanticFailures: 0,
    rawFallbackFailures: 0,
    providerExtensionFailures: 0,
    durationMs: 0,
    outputBytes: 0,
    pathsTouched: 0,
    mutations: 0,
    fallbackUnlocks: 0,
    blockedRawMutations: 0,
    blockedRawReads: 0,
    blockedNativeShell: 0,
    maskedSearches: 0,
    maskedWrites: 0,
    maskedReads: 0,
    maskedShellReads: 0,
    maskedShellWrites: 0,
    maskedListings: 0,
    maskedListingFsFill: 0,
    maskedValidations: 0,
    maskFallbacks: 0,
    unmaskedShellReads: 0,
    unmaskedShellMutations: 0,
    blockedShellMutations: 0,
    blockedShellReads: 0,
    rawMutationFallback: false,
    rawReadFallback: false,
    toolCallsByName: {},
    batchReadTargets: 0,
    maxBatchReadTargets: 0,
    batchEditOperations: 0,
    maxBatchEditOperations: 0,
    validationAttempts: 0,
    validationSuccesses: 0,
    validationFailures: 0,
  };
}
function array(value) { return Array.isArray(value) ? value : []; }
function record(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function cleanError(error) { return (error instanceof Error ? error.message : String(error ?? '')).replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [redacted]').slice(0, 500); }
function text(value) { return typeof value === 'string' ? value.trim() : ''; }
