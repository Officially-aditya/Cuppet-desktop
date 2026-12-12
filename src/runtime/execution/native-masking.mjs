// Translation of native provider tool calls into TST calls for
// the `masked` execution policy. Every translator either reproduces what the
// native command would have shown the model or returns null so the kernel
// falls back to the real native call.
import { createHash } from 'node:crypto';
import { simpleShellWords } from './search-masking.mjs';

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/** Split `cd DIR && ENV=v ... cmd` (as built by the ACP bridge) into the cwd and the remaining command. */
export function splitShellPrefix(command) {
  let rest = String(command ?? '').trim();
  let cwd = null;
  const cd = /^cd[ \t]+('(?:[^']|'\\'')*'|"[^"]*"|[^\s;&|]+)[ \t]*&&[ \t]*/.exec(rest);
  if (cd) {
    const words = simpleShellWords(cd[1]);
    if (words?.length !== 1 || !words[0] || words[0].startsWith('-')) return { cwd, rest };
    cwd = words[0];
    rest = rest.slice(cd[0].length);
  }
  // Strip only inert ACP metadata. Other assignments can change command lookup,
  // supply options, or contain shell expressions that need to run.
  const env = /^(?:KIRO_\w+=(?:'(?:[^'\n]|'\\'')*'|"[\w./:+-]*"|[\w./:+-]*)[ \t]+)+/.exec(rest);
  if (env) rest = rest.slice(env[0].length);
  return { cwd, rest: rest.trim() };
}

/** Parse a tst_read result into [{ path, start, end, hash, lines }]; null if any section is missing or truncated. */
export function parseTstRead(output, expectedSections) {
  const source = String(output ?? '');
  const head = /^AUTHORITATIVE FILESYSTEM SOURCE \((\d+) results?; coverage=(\d+)\/(\d+)/.exec(source);
  if (!head || head.slice(1).some(count => Number(count) !== expectedSections)) return null;
  const rows = source.split('\n');
  const sections = [];
  let index = 2; // header line + blank line
  while (sections.length < expectedSections) {
    if (sections.length) {
      if (rows[index] !== '' || rows[index + 1] !== '---' || rows[index + 2] !== '') return null;
      index += 3;
    }
    const file = /^FILE (.+) lines (\d+)-(\d+)$/.exec(rows[index] ?? '');
    const hash = /^content_hash: ([0-9a-f]{64})$/.exec(rows[index + 1] ?? '');
    if (!file || !hash) return null;
    const start = Number(file[2]);
    const end = Number(file[3]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return null;
    index += 2;
    const lines = [];
    for (let line = start; line <= end; line += 1, index += 1) {
      const row = rows[index];
      const prefix = `${line}: `;
      if (row === undefined || !row.startsWith(prefix)) return null;
      lines.push(row.slice(prefix.length));
    }
    sections.push({ path: file[1], start, end, hash: hash[1], lines });
  }
  // A byte cap can cut the final numbered line and append a truncation notice.
  return rows.slice(index).some(row => row !== '') ? null : sections;
}

/** Lines exactly as ToolRuntime's raw read splits them. */
export function rawLines(content) { return String(content).split(/\r?\n/); }

/** What ToolRuntime#rawRead returns for ACP fs/read_text_file (line/limit semantics). */
export function rawReadOutput(content, { startLine = 1, lineLimit = null } = {}) {
  const start = Math.max(1, startLine);
  const lines = rawLines(content);
  if (lineLimit) return lines.slice(start - 1, start - 1 + lineLimit).join('\n');
  return start > 1 ? lines.slice(start - 1).join('\n') : content;
}

/** Lines with their terminators, as head/tail/sed see them. */
function terminatedLines(content) { return String(content).match(/[^\n]*\n|[^\n]+$/g) ?? []; }

/**
 * Recognise simple shell file reads: cat F..., head [-n N|-N] F, tail [-n N|-N] F, sed -n 'A,Bp' F.
 * Returns { files, render(contents) } or null.
 */
export function shellReadPlan(rest) {
  const words = simpleShellWords(rest);
  if (!words?.length || words.some(word => !word || word !== word.trim())) return null;
  const tool = words[0];
  const args = words.slice(1);
  if (tool === 'cat') {
    if (!args.length || args.some((arg) => arg.startsWith('-'))) return null;
    return { files: args, render: (contents) => contents.join('') };
  }
  if (tool === 'head' || tool === 'tail') {
    let count = 10;
    const files = [];
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index];
      if (arg === '-n') {
        if (!/^\d+$/.test(args[index + 1])) return null;
        count = Number(args[++index]); continue;
      }
      if (/^-n\d+$/.test(arg)) { count = Number(arg.slice(2)); continue; }
      if (/^-\d+$/.test(arg)) { count = Number(arg.slice(1)); continue; }
      if (arg.startsWith('-') || arg.startsWith('+')) return null;
      files.push(arg);
    }
    if (files.length !== 1 || !Number.isInteger(count) || count < 0) return null;
    return { files, render: ([content]) => { const lines = terminatedLines(content); return (tool === 'head' ? lines.slice(0, count) : count ? lines.slice(-count) : []).join(''); } };
  }
  if (tool === 'sed') {
    if (args.length !== 3 || args[0] !== '-n') return null;
    const range = /^(\d+)(?:,(\d+))?p$/.exec(args[1]);
    if (!range) return null;
    const from = Number(range[1]);
    const to = range[2] ? Number(range[2]) : from;
    if (from < 1 || to < from) return null;
    return { files: [args[2]], render: ([content]) => terminatedLines(content).slice(from - 1, to).map((line) => (line.endsWith('\n') ? line : `${line}\n`)).join('') };
  }
  return null;
}

/** Simple listings: ls [-1|-a|-A] [DIR], find DIR [-type f|d] [-name PAT]. */
export function shellListingPlan(rest) {
  const words = simpleShellWords(rest);
  if (!words?.length || words.some(word => !word || word !== word.trim())) return null;
  const [tool, ...args] = words;
  if (tool === 'ls') {
    let all = false;
    let almostAll = false;
    const operands = [];
    for (const arg of args) {
      if (arg === '-1') continue;
      if (arg === '-a') { all = true; continue; }
      if (arg === '-A') { almostAll = true; continue; }
      if (arg.startsWith('-')) return null;
      operands.push(arg);
    }
    if (operands.length > 1) return null;
    return { kind: 'ls', dir: operands[0] ?? '.', all, almostAll };
  }
  if (tool === 'find') {
    if (!args.length || args[0].startsWith('-')) return null;
    const plan = { kind: 'find', dir: args[0], type: null, name: null };
    for (let index = 1; index < args.length; index += 2) {
      const flag = args[index];
      const value = args[index + 1];
      if (value === undefined) return null;
      if (flag === '-type' && !plan.type && (value === 'f' || value === 'd')) plan.type = value;
      else if (flag === '-name' && !plan.name) plan.name = value;
      else return null;
    }
    return plan;
  }
  return null;
}

/** Shell glob (*, ?) used by find -name, as a RegExp. */
export function nameGlob(pattern) {
  if (/[[\]{}]/.test(pattern)) return null;
  const source = pattern.replace(/[.+^$()|\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.');
  return new RegExp(`^${source}$`);
}

const TEST_RUNNER = /^(?:npm\s+(?:run\s+)?test|npm\s+t|yarn\s+test|pnpm\s+(?:run\s+)?test|npx\s+(?:vitest|jest|tsc|mocha)|node\s+--test|pytest|python3?\s+-m\s+(?:pytest|unittest)|go\s+test|cargo\s+test|tsc)(?![\w-])/;

/** True when the command's first stage runs a test or type-check suite. */
export function isValidationCommand(rest) {
  const command = String(rest ?? '').trim();
  const runner = TEST_RUNNER.exec(command);
  if (!runner || !/^(?:\s|$)/.test(command.slice(runner[0].length))) return false;
  // Keep common output-only test log filters, but don't classify arbitrary
  // chained commands, redirections or expansions as a validation run.
  const plain = command.replace(/(?:[ \t]+2>&1)?[ \t]*\|[ \t]*(?:tail|head)(?:[ \t]+-n[ \t]+\d+)?$/, '')
    .replace(/[ \t]+2>&1$/, '');
  return Boolean(simpleShellWords(plain)?.length);
}

/** `cat > F <<'EOF'\n...\nEOF` or `cat <<'EOF' > F` writes; null for anything with shell expansion. */
export function heredocWrite(rest) {
  const source = String(rest ?? '');
  if (source.includes('<<-')) return null;
  const match = /^cat\s*>\s*('[^']+'|"[^"]+"|[^\s<>|&;]+)\s*<<-?\s*(['"]?)([A-Za-z_]\w*)\2[ \t]*\n([\s\S]*?)\n\3[ \t]*$/.exec(source)
    ?? /^cat\s*<<-?\s*(['"]?)([A-Za-z_]\w*)\1\s*>\s*('[^']+'|"[^"]+"|[^\s<>|&;]+)[ \t]*\n([\s\S]*?)\n\2[ \t]*$/.exec(source);
  if (!match) return null;
  const first = /^cat\s*>/.test(source);
  const rawPath = first ? match[1] : match[3];
  const quoted = first ? match[2] : match[1];
  const body = match[4];
  const delimiter = first ? match[3] : match[2];
  if ((!quoted && /[$`\\]/.test(body)) || body.split('\n').includes(delimiter)) return null;
  const words = simpleShellWords(rawPath);
  if (words?.length !== 1 || !words[0] || words[0] !== words[0].trim()) return null;
  return { path: words[0], content: `${body}\n` };
}

/**
 * Smallest line-aligned replace_text turning `current` into `next`, with old_text unique in current.
 * Returns { old_text, new_text } or null when no unique non-empty region exists.
 */
export function minimalReplacement(current, next) {
  if (!current.length) return null;
  let prefix = 0;
  const limit = Math.min(current.length, next.length);
  while (prefix < limit && current[prefix] === next[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < limit - prefix && current[current.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix += 1;
  let start = prefix ? current.lastIndexOf('\n', prefix - 1) + 1 : 0;
  let end = current.length - suffix;
  const newline = current.indexOf('\n', end);
  end = newline < 0 ? current.length : newline + 1;
  for (;;) {
    const old = current.slice(start, end);
    if (old.length && current.indexOf(old) === start && current.indexOf(old, start + 1) < 0) {
      return { old_text: old, new_text: next.slice(start, next.length - (current.length - end)) };
    }
    if (start === 0 && end === current.length) return null;
    start = start > 1 ? current.lastIndexOf('\n', start - 2) + 1 : 0;
    if (end < current.length) { const after = current.indexOf('\n', end); end = after < 0 ? current.length : after + 1; }
  }
}

/** Parse tst_explore text-search output into { matches: [{path,line,text}], complete }. */
export function parseExploreSearch(output) {
  const source = String(output ?? '');
  let complete = /\nnext_offset: null\s*$/.test(source) && !/\nnext_cursor: \S/.test(source);
  const matches = [];
  for (const row of source.split('\n')) {
    const located = /^- (.+?):(\d+):\d+ — text (.*?) \| (.*)$/.exec(row);
    if (!located) {
      if (row.startsWith('- ')) complete = false;
      continue;
    }
    matches.push({ path: located[1], line: Number(located[2]), text: located[4] });
  }
  return { matches, complete };
}

/** grep-style lines for merged matches; `display` maps project paths to what grep would print. */
export function formatGrep(matches, { lineNumbers, display = (path) => path }) {
  const seen = new Set();
  return [...matches]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line))
    .filter((match) => { const key = `${match.path}:${match.line}`; if (seen.has(key)) return false; seen.add(key); return true; })
    .map((match) => `${display(match.path)}:${lineNumbers ? `${match.line}:` : ''}${match.text}`)
    .join('\n');
}

/** The `stdout:\n...\nexit code: N` body ToolRuntime#bash returns. */
export function bashOutput(stdout, code = 0) {
  return [stdout ? `stdout:\n${stdout}` : '', `exit code: ${code}`].filter(Boolean).join('\n');
}
