// Shared Codex and OpenCode patch parsing and application, following the
// semantics of codex-rs/apply-patch (seek_sequence with exact, trailing-space,
// trimmed and punctuation-normalised passes). Used by the masked policy so a
// native apply_patch can be performed through tst_edit_batch first.

/** Parse a patch into [{ kind, path, moveTo, content, chunks, section }]; null when it is not a patch we can reproduce. */
export function parseCodexPatch(input) {
  let lines = String(input ?? '').replace(/\r\n/g, '\n').trim().split('\n');
  // Lenient heredoc wrapper, as Codex accepts: <<'EOF' ... EOF
  if (/^<<['"]?\w+['"]?$/.test(lines[0] ?? '') && lines.length > 2) lines = lines.slice(1, -1);
  if (lines[0]?.trim() !== '*** Begin Patch' || lines.at(-1)?.trim() !== '*** End Patch') return null;
  const body = lines.slice(1, -1);
  const files = [];
  let index = 0;
  while (index < body.length) {
    const start = index;
    const header = body[index];
    let match;
    if ((match = /^\*\*\* Add File: (.+)$/.exec(header))) {
      index += 1;
      const added = [];
      while (index < body.length && body[index].startsWith('+')) { added.push(body[index].slice(1)); index += 1; }
      files.push({ kind: 'add', path: match[1].trim(), content: added.map((line) => `${line}\n`).join(''), section: body.slice(start, index) });
      continue;
    }
    if ((match = /^\*\*\* Delete File: (.+)$/.exec(header))) {
      index += 1;
      files.push({ kind: 'delete', path: match[1].trim(), section: body.slice(start, index) });
      continue;
    }
    if ((match = /^\*\*\* Update File: (.+)$/.exec(header))) {
      index += 1;
      let moveTo = null;
      const moved = /^\*\*\* Move to: (.+)$/.exec(body[index] ?? '');
      if (moved) { moveTo = moved[1].trim(); index += 1; }
      const chunks = [];
      let chunk = null;
      while (index < body.length && !/^\*\*\* (?:Add|Delete|Update) File: /.test(body[index])) {
        const line = body[index];
        if (line.startsWith('@@')) {
          const context = line === '@@' ? null : /^@@ (.*)$/.exec(line)?.[1] ?? null;
          if (line !== '@@' && context === null) return null;
          chunk = { context, old: [], new: [], eof: false };
          chunks.push(chunk);
        } else if (line === '*** End of File') {
          if (!chunk) return null;
          chunk.eof = true;
          chunk = null;
        } else {
          if (!chunk) {
            // Codex lets the first chunk omit its @@ header.
            if (chunks.length) return null;
            chunk = { context: null, old: [], new: [], eof: false };
            chunks.push(chunk);
          }
          const tag = line[0];
          const text = line.slice(1);
          if (line === '') { chunk.old.push(''); chunk.new.push(''); }
          else if (tag === ' ') { chunk.old.push(text); chunk.new.push(text); }
          else if (tag === '-') chunk.old.push(text);
          else if (tag === '+') chunk.new.push(text);
          else return null;
        }
        index += 1;
      }
      if (!chunks.length || chunks.some((item) => !item.old.length && !item.new.length)) return null;
      files.push({ kind: 'update', path: match[1].trim(), moveTo, chunks, section: body.slice(start, index) });
      continue;
    }
    if (header.trim() === '') { index += 1; continue; }
    return null;
  }
  return files.length ? files : null;
}

const PUNCTUATION = new Map([...'\u2010\u2011\u2012\u2013\u2014\u2015\u2212'].map((c) => [c, '-']).concat([...'\u2018\u2019\u201A\u201B'].map((c) => [c, "'"]), [...'\u201C\u201D\u201E\u201F'].map((c) => [c, '"']), [...'\u00A0\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u202F\u205F\u3000'].map((c) => [c, ' '])));
const normalise = (line) => [...line.trim()].map((c) => PUNCTUATION.get(c) ?? c).join('');

export function seekSequence(lines, pattern, start, eof) {
  if (!pattern.length) return start;
  if (pattern.length > lines.length) return null;
  const from = eof ? lines.length - pattern.length : start;
  const passes = [(a, b) => a === b, (a, b) => a.trimEnd() === b.trimEnd(), (a, b) => a.trim() === b.trim(), (a, b) => normalise(a) === normalise(b)];
  for (const same of passes) {
    for (let at = from; at <= lines.length - pattern.length; at += 1) {
      if (pattern.every((line, offset) => same(lines[at + offset], line))) return at;
    }
  }
  return null;
}

/** New file content after applying update chunks to `content`, or null if a chunk does not match. */
export function applyCodexChunks(content, chunks) {
  const lines = String(content).split('\n');
  if (lines.at(-1) === '') lines.pop();
  const replacements = [];
  let lineIndex = 0;
  for (const chunk of chunks) {
    if (chunk.context !== null) {
      const at = seekSequence(lines, [chunk.context], lineIndex, false);
      if (at === null) return null;
      lineIndex = at + 1;
    }
    if (!chunk.old.length) {
      replacements.push([lines.at(-1) === '' ? lines.length - 1 : lines.length, 0, chunk.new]);
      continue;
    }
    let pattern = chunk.old;
    let next = chunk.new;
    let at = seekSequence(lines, pattern, lineIndex, chunk.eof);
    if (at === null && pattern.at(-1) === '') {
      pattern = pattern.slice(0, -1);
      if (next.at(-1) === '') next = next.slice(0, -1);
      at = seekSequence(lines, pattern, lineIndex, chunk.eof);
    }
    if (at === null) return null;
    replacements.push([at, pattern.length, next]);
    lineIndex = at + pattern.length;
  }
  replacements.sort((a, b) => a[0] - b[0]);
  for (const [at, length, next] of replacements.reverse()) lines.splice(at, length, ...next);
  if (lines.at(-1) !== '') lines.push('');
  return lines.join('\n');
}

/**
 * A patch that rewrites each already-applied file with its current bytes, so Codex's own apply_patch
 * reports the same per-file result (A/M) without changing anything. Untouched sections pass through.
 */
export function identityPatch(files, applied) {
  const out = ['*** Begin Patch'];
  for (const file of files) {
    const content = applied.get(file);
    if (content === undefined) { out.push(...file.section); continue; }
    if (file.kind === 'add') { out.push(`*** Add File: ${file.path}`, ...content.split('\n').slice(0, -1).map((line) => `+${line}`)); continue; }
    const first = content.split('\n')[0];
    out.push(`*** Update File: ${file.path}`, '@@', `-${first}`, `+${first}`);
  }
  out.push('*** End Patch');
  return out.join('\n');
}
