// Benchmark-only (masked policy): serve Codex's native tools through Cuppet/TST.
// Codex keeps its own exec_command and apply_patch. A documented PreToolUse hook
// (codex-mask-hook.mjs) forwards each call here; Cuppet runs it through the
// execution kernel's masked routes (tst_read / tst_explore / tst_validate /
// tst_edit_batch, else Cuppet's own shell) and rewrites the native call so it
// only replays the result: Bash becomes `cat <output>; exit <code>`, and a patch
// becomes an identity patch that rewrites the already-applied bytes, so Codex
// prints its usual "Success. Updated the following files" text.
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyCodexChunks, identityPatch, parseCodexPatch } from './execution/codex-patch.mjs';

// Codex runs the hook as a separate process, so in a packaged app it must use the asar-unpacked copy.
const HOOK_SCRIPT = unpackedPath(fileURLToPath(new URL('./codex-mask-hook.mjs', import.meta.url)));
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;

export class CodexNativeMask {
  #root;
  #dir;
  #socketPath;
  #token;
  #server;
  #execute = null;
  #sequence = 0;
  // strict (product default): a call Cuppet cannot serve is denied with a reason instead of
  // running natively, so nothing bypasses Cuppet's permissions, plan mode or undo journal.
  #strict = false;
  stats = emptyStats();

  static async create({ projectRoot, strict = false }) {
    const mask = new CodexNativeMask(projectRoot);
    mask.#strict = strict === true;
    await mask.#listen();
    return mask;
  }

  constructor(projectRoot) { this.#root = resolve(projectRoot); }

  get env() { return { CUPPET_CODEX_MASK_SOCKET: this.#socketPath, CUPPET_CODEX_MASK_TOKEN: this.#token, ...(this.#strict ? { CUPPET_CODEX_MASK_STRICT: '1' } : {}) }; }

  setExecutor(execute) { this.#execute = typeof execute === 'function' ? execute : null; }

  /** Session-scoped hook definition for thread/start config. */
  hooksConfig() {
    const node = process.versions.electron ? `ELECTRON_RUN_AS_NODE=1 ${shellQuote(process.execPath)}` : shellQuote(process.execPath);
    return { PreToolUse: [{ matcher: '^(Bash|apply_patch)$', hooks: [{ type: 'command', command: `${node} ${shellQuote(HOOK_SCRIPT)}`, timeout: 600 }] }] };
  }

  /** True when a Codex commandExecution is the replay of a result Cuppet already produced. */
  isReplay(command) { return typeof command === 'string' && command.includes(this.#dir); }

  observeItem(item) {
    if (item?.type === 'commandExecution') {
      if (this.isReplay(item.command)) this.stats.replayedCommands += 1;
      else this.stats.nativeCommands += 1;
    } else if (item?.type === 'fileChange') this.stats.codexFileChangeItems += 1;
    else if (item?.type === 'mcpToolCall') this.stats.mcpToolCalls += 1;
  }

  async close() {
    await new Promise((done) => (this.#server ? this.#server.close(() => done()) : done()));
    if (this.#dir) await rm(this.#dir, { recursive: true, force: true }).catch(() => undefined);
  }

  async #listen() {
    this.#dir = await mkdtemp(join(tmpdir(), 'cuppet-cmask-'));
    this.#socketPath = join(this.#dir, 's.sock');
    this.#token = randomBytes(24).toString('hex');
    this.#server = createServer({ allowHalfOpen: true }, (socket) => {
      let raw = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => { raw += chunk; if (raw.length > MAX_REQUEST_BYTES) socket.destroy(); });
      socket.on('error', () => undefined);
      socket.on('end', () => {
        void this.#reply(raw).then((output) => socket.end(`${JSON.stringify({ output })}\n`), () => socket.end('{"output":null}\n'));
      });
    });
    await new Promise((done, fail) => { this.#server.once('error', fail); this.#server.listen(this.#socketPath, done); });
  }

  async #reply(raw) {
    let request;
    try { request = JSON.parse(raw); } catch { this.stats.hookErrors += 1; return this.#fallback('Cuppet could not run this tool call. Retry it.'); }
    if (request?.token !== this.#token) { this.stats.hookErrors += 1; return this.#fallback('Cuppet could not run this tool call. Retry it.'); }
    const event = request.event ?? {};
    if (event.hook_event_name !== 'PreToolUse') return null;
    if (!this.#execute) return this.#fallback('Cuppet is not ready to run this tool call. Retry it.');
    try {
      if (event.tool_name === 'Bash') return await this.#bash(event.tool_input ?? {});
      if (event.tool_name === 'apply_patch') return await this.#patch(event.tool_input ?? {});
    } catch {
      this.stats.hookErrors += 1;
      return this.#fallback('Cuppet could not run this tool call. Retry it.');
    }
    return null;
  }

  /** Benchmark mode lets Codex run the call itself; strict mode denies it with a reason the model sees. */
  #fallback(reason) {
    return this.#strict ? deny(reason) : null;
  }

  #call(name, args) {
    this.#sequence += 1;
    return this.#execute({ id: `codex_mask_${this.#sequence}`, source: 'acp-host', name, arguments: JSON.stringify(args) });
  }

  async #bash(input) {
    const command = String(input.command ?? '');
    if (!command.trim()) return null;
    const workdir = typeof input.workdir === 'string' && input.workdir.trim() ? resolve(this.#root, input.workdir) : this.#root;
    if (inside(this.#root, workdir) === null) { this.stats.bashOutsideProject += 1; return this.#fallback('Commands must run inside the project folder.'); }
    // Cuppet runs the command exactly once; whatever happens, Codex only replays the result.
    // Models chain reads with && / ;. Each step runs separately so reads, searches and tests in a
    // chain reach their TST routes, with the shell's own sequencing rules.
    const steps = splitCommandChain(command);
    let stdout = '';
    let stderr = '';
    let code = 0;
    if (!steps) ({ stdout, stderr, code } = await this.#runOne(command, workdir));
    else {
      this.stats.chainsSplit += 1;
      let cwd = workdir;
      for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index];
        if (index > 0 && step.op === '&&' && code !== 0) {
          // Skip to the next `;` step: a failed && chain still continues after a `;`.
          continue;
        }
        const cd = /^cd\s+(\S+)$/.exec(step.command);
        const target = cd ? resolve(cwd, unquoteWord(cd[1])) : null;
        if (cd && target && inside(this.#root, target) !== null && await isDirectory(target)) { cwd = target; code = 0; continue; }
        if (cd) {
          // Anything unusual about a cd (missing dir, ~, -, outside the project): run the rest as one shell command.
          const rest = steps.slice(index).map((item, offset) => (offset ? `${item.op} ${item.command}` : item.command)).join(' ');
          const run = await this.#runOne(rest, cwd);
          stdout += run.stdout + run.stderr;
          code = run.code;
          break;
        }
        const run = await this.#runOne(step.command, cwd);
        // Codex shows one merged output stream; keep each step's output in order.
        stdout += run.stdout + run.stderr;
        code = run.code;
      }
    }
    const id = ++this.#sequence;
    const out = join(this.#dir, `${id}.out`);
    const err = join(this.#dir, `${id}.err`);
    await writeFile(out, stdout);
    await writeFile(err, stderr);
    this.stats.bashServed += 1;
    return allow(`cat ${shellQuote(out)}; cat ${shellQuote(err)} >&2; exit ${code}`);
  }

  async #runOne(command, cwd) {
    const full = cwd !== this.#root ? `cd ${shellQuote(cwd)} && ${command}` : command;
    let result;
    try { result = await this.#call('bash', { command: full, timeout_ms: 120_000 }); }
    catch (error) { result = { success: false, output: error instanceof Error ? error.message : String(error) }; }
    const parsed = parseBashResult(result?.output);
    if (this.stats.commands.length < 200) this.stats.commands.push({ command: full.slice(0, 300), code: parsed.code });
    return parsed;
  }

  async #patch(input) {
    const files = parseCodexPatch(input.command);
    if (!files) { this.stats.patchNative += 1; return this.#fallback('apply_patch failed: the patch could not be parsed. Check the *** Begin Patch / *** End Patch format and retry.'); }
    // Plan every file first, as Codex does: if any hunk would fail, Codex applies nothing and reports its own error.
    const plans = new Map();
    const seen = new Set();
    for (const file of files) {
      if (file.kind === 'delete' || file.moveTo) {
        if (this.#strict) return this.#fallback(`apply_patch cannot delete or move ${file.path} here. Use a shell command (rm or mv) instead.`);
        continue;
      }
      const rel = inside(this.#root, resolve(this.#root, file.path));
      if (!rel || seen.has(rel)) { this.stats.patchNative += 1; return this.#fallback(`apply_patch failed: ${file.path} is outside the project or appears twice in one patch.`); }
      seen.add(rel);
      if (file.kind === 'add') { plans.set(file, { rel, content: file.content }); continue; }
      const read = await this.#call('workspace_read', { path: join(this.#root, rel) }).catch(() => null);
      if (read?.success !== true) { this.stats.patchNative += 1; return this.#fallback(`apply_patch failed: could not read ${file.path}.`); }
      this.stats.patchReads += 1;
      const next = applyCodexChunks(String(read.output ?? ''), file.chunks);
      if (next === null || next === '') { this.stats.patchNative += 1; return this.#fallback(`apply_patch failed: a hunk did not match the current contents of ${file.path}. Re-read the file and retry.`); }
      plans.set(file, { rel, content: next });
    }
    const applied = new Map();
    const failed = [];
    for (const [file, plan] of plans) {
      const written = await this.#call('workspace_write', { path: join(this.#root, plan.rel), content: plan.content }).catch(() => null);
      if (written?.success === true) { applied.set(file, plan.content); this.stats.patchFilesWritten += 1; }
      else { this.stats.patchFileWriteFailures += 1; failed.push(`${file.path}: ${String(written?.output ?? 'write failed').split('\n')[0].slice(0, 300)}`); }
    }
    this.stats.patchNativeSections += files.length - applied.size;
    if (this.#strict && failed.length) {
      const done = [...applied.keys()].map((file) => file.path);
      return deny(`apply_patch was not fully applied.${done.length ? ` Updated: ${done.join(', ')}.` : ''} Failed: ${failed.join('; ')}`);
    }
    if (!applied.size) { this.stats.patchNative += 1; return null; }
    this.stats.patchServed += 1;
    return allow(identityPatch(files, applied));
  }
}

/**
 * Split a top-level `a && b ; c` chain into [{ command, op }] (op joins a step to the one before it).
 * null when the command is a single step or uses anything whose meaning splitting would change:
 * ||, background &, subshells, groups, substitutions, heredocs, or steps that change shell state.
 */
export function splitCommandChain(command) {
  const source = String(command ?? '');
  const steps = [];
  let current = '';
  let quote = null;
  let pendingOp = null;
  const push = (nextOp) => {
    const step = current.trim();
    current = '';
    if (!step) return nextOp === ';' && pendingOp !== '&&';
    steps.push({ command: step, op: pendingOp });
    pendingOp = nextOp;
    return true;
  };
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      else if (char === '\\' && quote === '"') { current += next ?? ''; index += 1; }
      continue;
    }
    if (char === "'" || char === '"') { quote = char; current += char; continue; }
    if (char === '\\') { current += char + (next ?? ''); index += 1; continue; }
    if (char === '`' || (char === '$' && next === '(') || char === '(' || char === ')') return null;
    if (char === '<' && next === '<') return null;
    if ((char === '{' && /\s/.test(next ?? ' ')) || (char === '}' && /\s/.test(source[index - 1] ?? ' '))) return null;
    if (char === '&') {
      if (next === '&') { if (!push('&&')) return null; index += 1; continue; }
      if (source[index - 1] === '>' || next === '>') { current += char; continue; }
      return null;
    }
    if (char === '|') { if (next === '|') return null; current += char; continue; }
    if (char === ';' || char === '\n') { if (!push(';')) return null; continue; }
    current += char;
  }
  if (quote) return null;
  if (current.trim()) push(null);
  else if (pendingOp === '&&') return null;
  if (steps.length < 2) return null;
  if (steps.some(({ command: step }) => /^(?:export|set|unset|source|\.|alias|unalias|function|exit|return|exec|trap|shopt|setopt|pushd|popd|for|while|until|if|then|elif|else|fi|do|done|case|esac|select|time|!)(?:\s|$)/.test(step) || /^[A-Za-z_]\w*=\S*$/.test(step))) return null;
  return steps;
}

/** Split ToolRuntime#bash output (`stdout:\n…\nstderr:\n…\nexit code: N`, possibly behind an error prefix). */
export function parseBashResult(output) {
  let body = String(output ?? '');
  const exit = /(?:^|\n)exit code: (-?\d+)\s*$/.exec(body);
  if (!exit) return { stdout: '', stderr: withNewline(body), code: 1 };
  const start = body.slice(0, exit.index).search(/stdout:\n|stderr:\n/);
  body = body.slice(start < 0 ? exit.index : start, exit.index);
  let stdout = '';
  let stderr = '';
  if (body.startsWith('stdout:\n')) {
    const rest = body.slice('stdout:\n'.length);
    const split = rest.indexOf('\nstderr:\n');
    stdout = split < 0 ? rest : rest.slice(0, split);
    stderr = split < 0 ? '' : rest.slice(split + '\nstderr:\n'.length);
  } else if (body.startsWith('stderr:\n')) stderr = body.slice('stderr:\n'.length);
  else stdout = body;
  return { stdout: withNewline(stdout), stderr: withNewline(stderr), code: exitStatus(Number(exit[1])) };
}

/** A shell `exit` status: 0-255, anything else reported as a generic failure. */
function exitStatus(code) {
  return Number.isInteger(code) && code >= 0 && code <= 255 ? code : 1;
}

function allow(command) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { command } } };
}

function deny(reason) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

function emptyStats() {
  return {
    bashServed: 0, bashOutsideProject: 0,
    patchServed: 0, patchNative: 0, patchReads: 0, patchFilesWritten: 0, patchFileWriteFailures: 0, patchNativeSections: 0,
    hookErrors: 0, replayedCommands: 0, nativeCommands: 0, codexFileChangeItems: 0, mcpToolCalls: 0,
    commands: [], chainsSplit: 0,
  };
}

function withNewline(value) { return value && !value.endsWith('\n') ? `${value}\n` : value; }
function unquoteWord(word) {
  if (/^'[^']*'$/.test(word) || /^"[^"$`\\]*"$/.test(word)) return word.slice(1, -1);
  return /^[^~\-$`'"\\*?[]/.test(word) && !/[$`'"\\*?[]/.test(word) ? word : '\0';
}
async function isDirectory(path) {
  if (path.includes('\0')) return false;
  try { return (await stat(path)).isDirectory(); } catch { return false; }
}
function inside(root, target) {
  const within = relative(root, target);
  if (within === '' ) return '';
  if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) return null;
  return within;
}
function shellQuote(value) { return `'${String(value).replaceAll("'", "'\\''")}'`; }
function unpackedPath(path) {
  const marker = `${sep}app.asar${sep}`;
  return path.includes(marker) ? path.replace(marker, `${sep}app.asar.unpacked${sep}`) : path;
}
