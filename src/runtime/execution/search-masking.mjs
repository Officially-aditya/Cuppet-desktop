// Translate plain native searches into equivalent tst_explore requests.

export function isMaskedBenchmark(env = process.env) {
  return env.CUPPET_PROVIDER_BENCHMARK === '1' && env.CUPPET_EXECUTION_BENCHMARK_POLICY === 'masked';
}

// OpenCode additionally requires a successful v2 plugin handshake before switching policies.
export const NATIVE_MASKING_BACKENDS = Object.freeze(['kiro', 'codex', 'opencode']);

/**
 * Whether native-tool masking applies to a provider backend. Benchmark runs keep their
 * explicit policy. CUPPET_NATIVE_MASKING=0 disables the product default.
 */
export function nativeMaskingFor(backendId, env = process.env) {
  if (env.CUPPET_PROVIDER_BENCHMARK === '1') return isMaskedBenchmark(env);
  if (env.CUPPET_NATIVE_MASKING === '0') return false;
  return NATIVE_MASKING_BACKENDS.includes(String(backendId ?? '').trim().toLowerCase());
}

/**
 * Split a search pattern into literal alternatives, or return null when the
 * pattern needs real regex semantics TST text search cannot reproduce.
 */
export function literalAlternatives(pattern, { fixed = false, basic = false } = {}) {
  const source = String(pattern ?? '');
  if (!source || /[\r\n\0]/.test(source) || source.length > 512) return null;
  if (fixed) return [source];
  const parts = [];
  let current = '';
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '\\') {
      const next = source[index + 1];
      if (next === undefined) return null;
      index += 1;
      if (basic && next === '|') { parts.push(current); current = ''; continue; }
      if (/[A-Za-z0-9]/.test(next) || (basic && /[+?(){}<>]/.test(next))) return null;
      current += next;
      continue;
    }
    if (char === '|' && !basic) { parts.push(current); current = ''; continue; }
    if (/[.*+?[\](){}^$]/.test(char)) return null;
    current += char;
  }
  parts.push(current);
  const unique = [...new Set(parts)];
  return unique.length <= 6 && unique.every((part) => part.length >= 2) ? unique : null;
}

/** Tokenize a simple shell command; returns null if it uses pipes, redirects, substitution or chaining. */
export function simpleShellWords(command) {
  const source = String(command ?? '').trim();
  if (/[\r\n\0]/.test(source)) return null;
  const words = [];
  let current = '';
  let started = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === "'") {
      const end = source.indexOf("'", index + 1);
      if (end < 0) return null;
      current += source.slice(index + 1, end); started = true; index = end; continue;
    }
    if (char === '"') {
      let value = '';
      let closed = false;
      for (index += 1; index < source.length; index += 1) {
        const inner = source[index];
        if (inner === '\\' && /["\\$`]/.test(source[index + 1] ?? '')) { value += source[index + 1]; index += 1; continue; }
        if (inner === '"') { closed = true; break; }
        if (inner === '$' || inner === '`') return null;
        value += inner;
      }
      if (!closed) return null;
      current += value; started = true; continue;
    }
    if (char === '\\') {
      if (index + 1 === source.length) return null;
      current += source[++index]; started = true; continue;
    }
    if (/\s/.test(char)) { if (started) { words.push(current); current = ''; started = false; } continue; }
    if (/[|&;<>`$()*?[\]{}]/.test(char) || (!started && /[#~]/.test(char))) return null;
    current += char; started = true;
  }
  if (started) words.push(current);
  return words;
}

/**
 * Translate `grep -rn PATTERN [path]` / `rg PATTERN [path]` into tst_explore
 * argument objects, or null when the command is not a plain search.
 */
export function shellSearchToExplore(command, { toRelative = (value) => value } = {}) {
  const words = simpleShellWords(command);
  // Agents prefix commands with environment assignments (Kiro sends KIRO_*=... over ACP).
  while (words?.length && /^KIRO_\w+=/.test(words[0])) words.shift();
  if (!words?.length) return null;
  const tool = words[0];
  if (tool !== 'grep' && tool !== 'rg') return null;
  let caseSensitive = true;
  let fixed = false;
  let extended = tool === 'rg';
  let recursive = tool === 'rg';
  let lineNumbers = false;
  const operands = [];
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index];
    if (word === '--') { operands.push(...words.slice(index + 1)); break; }
    if (word.startsWith('--')) {
      const name = word.slice(2);
      if (name === 'color=never' || name === 'with-filename' || (tool === 'rg' && name === 'no-heading')) continue;
      if (tool === 'grep' && name === 'recursive') { recursive = true; continue; }
      if (name === 'line-number') { lineNumbers = true; continue; }
      if (name === 'ignore-case') { caseSensitive = false; continue; }
      if (name === 'fixed-strings') { fixed = true; continue; }
      if (tool === 'grep' && name === 'extended-regexp' && !fixed) { extended = true; continue; }
      return null;
    }
    if (word.startsWith('-') && word.length > 1) {
      for (const flag of word.slice(1)) {
        if (flag === 'n') lineNumbers = true;
        else if (flag === 'i') caseSensitive = false;
        else if (flag === 'F') fixed = true;
        else if (tool === 'grep' && flag === 'E') extended = true;
        else if (tool === 'grep' && flag === 'r') recursive = true;
        else if (flag !== 'H') return null;
      }
      continue;
    }
    operands.push(word);
  }
  if (!recursive || !operands.length || operands.length > 2 || (tool === 'grep' && extended && fixed)) return null;
  if (operands[1] === '-' || operands[1] === '') return null;
  const alternatives = literalAlternatives(operands[0], { fixed, basic: !extended });
  if (!alternatives) return null;
  const prefix = toRelative(operands[1] ?? '.');
  if (prefix === null) return null;
  const searches = exploreSearches(alternatives, { prefix, caseSensitive });
  // Kernel needs these to print the result the way grep/rg would.
  return Object.assign(searches, { lineNumbers, pathOperands: operands.slice(1) });
}

export function exploreSearches(alternatives, { prefix = '', caseSensitive = true } = {}) {
  const cleanPrefix = String(prefix ?? '').replace(/^\.(?:\/|$)/, '').replace(/\/+$/, '');
  return alternatives.map((query) => ({
    mode: 'search',
    search_mode: 'text',
    query,
    ...(cleanPrefix ? { prefix: cleanPrefix } : {}),
    ...(caseSensitive ? {} : { case_sensitive: false }),
    limit: 100,
  }));
}
