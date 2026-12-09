#!/usr/bin/env node
// Compares the size of tool output the model received in native Kiro vs Kiro inside Cuppet,
// using the ACP logs of a SWE-bench run. Size = characters of text in the tool result content.
// Usage: node analyze-tool-output.mjs <logs-dir> [--json]
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
if (!dir) { console.error('usage: analyze-tool-output.mjs <logs-dir> [--json]'); process.exit(2); }

function updates(file) {
  const out = [];
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!l) continue;
    try {
      const o = JSON.parse(l);
      const u = o.line ? JSON.parse(o.line).params?.update : o.data?.update;
      if (u) out.push(u);
    } catch { /* skip */ }
  }
  return out;
}

function textOf(u) {
  if (Array.isArray(u.content)) {
    let s = '';
    for (const c of u.content) s += c?.content?.text ?? c?.text ?? (c?.type === 'diff' ? (c.newText ?? '') : '');
    if (s) return s;
  }
  const r = u.rawOutput;
  if (typeof r === 'string') return r;
  if (r?.message) return String(r.message);
  if (r?.response) return String(r.response);
  return r == null ? '' : JSON.stringify(r);
}

function classify(title, ri, kind) {
  const tool = ri?.tool_id ? ri.tool_id.split('::').pop() : null;
  const t = title || '';
  if (tool === 'tst_read' || /\/tst_read$/.test(t)) return 'read:tst_read';
  if (tool === 'tst_explore' || /\/tst_explore$/.test(t)) return 'search:tst_explore';
  if (tool === 'tst_edit_batch' || /\/tst_edit_batch$/.test(t)) return 'edit:tst_edit_batch';
  if (tool === 'tst_validate' || /\/tst_validate$/.test(t)) return 'shell:tst_validate';
  if (tool === 'cuppet_execute' || /\/cuppet_execute$/.test(t)) return 'shell:cuppet_execute';
  if (tool) return 'other:' + tool;
  if (t === 'Tool Load') return 'overhead:tool_load';
  if (t === 'Tool Call') return 'overhead:tool_call_wrapper';
  if (t === 'Read File' || t === 'read_file') return 'read:native_read';
  if (t === 'Grep Search') return 'search:native_grep';
  if (t === 'File Search') return 'search:native_file_search';
  if (t === 'List Directory') return 'search:native_list_dir';
  if (/^(Replace in File|Write File|Append|Delete File)/.test(t) || kind === 'edit') return 'edit:native_edit';
  if (kind === 'execute') return 'shell:native_shell';
  if (kind === 'read') return 'read:native_read';
  if (kind === 'search') return 'search:native_search';
  return 'other:' + t.slice(0, 40);
}

function readPath(ri) {
  const a = ri?.arguments ?? ri ?? {};
  return a.path ?? a.file ?? a.target ?? null;
}

const files = fs.readdirSync(dir).filter((f) => /\.(native|cuppet)\.acp\.jsonl$/.test(f));
const stats = { native: {}, cuppet: {} };
const reads = { native: new Map(), cuppet: new Map() }; // task|relpath -> {calls, chars}
const tstEmpty = { explore: 0, exploreTotal: 0, byMode: {}, samples: [] };
const editByAction = {};
const readWrap = {};
const tstReadSamples = [];

for (const f of files) {
  const [, task, arm] = f.match(/^(.*)\.(native|cuppet)\.acp\.jsonl$/);
  const calls = new Map();
  for (const u of updates(path.join(dir, f))) {
    if (u.sessionUpdate === 'tool_call') {
      calls.set(u.toolCallId, { title: u.title, ri: u.rawInput, kind: u.kind });
      continue;
    }
    if (u.sessionUpdate !== 'tool_call_update' || !u.status || u.status === 'in_progress') continue;
    const c = calls.get(u.toolCallId) ?? { title: u.title, ri: u.rawInput, kind: u.kind };
    if (c.done) continue;
    c.done = true;
    if (!c.ri && u.rawInput) c.ri = u.rawInput;
    const cat = classify(c.title || u.title, c.ri, c.kind);
    const text = textOf(u);
    const failed = u.status === 'failed';
    const s = (stats[arm][cat] ??= { calls: 0, failed: 0, chars: 0, okChars: 0, max: 0 });
    s.calls++; s.chars += text.length; s.max = Math.max(s.max, text.length);
    if (failed) s.failed++; else s.okChars += text.length;
    if (cat === 'search:tst_explore' && !failed) {
      tstEmpty.exploreTotal++;
      const a = c.ri?.arguments ?? c.ri ?? {};
      const mode = a.mode ?? '?';
      tstEmpty.byMode[mode] ??= { total: 0, empty: 0 };
      tstEmpty.byMode[mode].total++;
      if (/: 0 of 0\b|No (matches|results)|(?<!\d)0 matches|\bresults: 0\b|\(0 results/i.test(text)) {
        tstEmpty.explore++;
        tstEmpty.byMode[mode].empty++;
        if (tstEmpty.samples.length < 6) tstEmpty.samples.push({ task, args: a, out: text.slice(0, 300) });
      }
    }
    if (cat === 'edit:tst_edit_batch') {
      const a = c.ri?.arguments ?? c.ri ?? {};
      const act = a.action ?? '?';
      const e = (editByAction[act] ??= { calls: 0, failed: 0, chars: 0 });
      e.calls++; e.chars += text.length; if (failed) e.failed++;
    }
    if (cat.startsWith('read:') && !failed) {
      // Payload = file text only; wrapper = headers, hashes, line-number prefixes, XML tags.
      const payload = text
        .split('\n')
        .filter((l) => !/^(AUTHORITATIVE FILESYSTEM SOURCE|FILE .* lines \d+-\d+|content_hash: |<file name=|<content>$|<\/content>|<\/file>)/.test(l))
        .map((l) => l.replace(/^\s*\d+: ?/, ''))
        .join('\n').length;
      const w = (readWrap[cat] ??= { chars: 0, payload: 0 });
      w.chars += text.length; w.payload += Math.min(payload, text.length);
    }
    if (cat.startsWith('read:') && !failed) {
      const p = readPath(c.ri);
      if (p) {
        const rel = String(p).replace(/^.*\/work\/[^/]+\//, '');
        const key = task + '|' + rel;
        const r = reads[arm].get(key) ?? { calls: 0, chars: 0 };
        r.calls++; r.chars += text.length;
        reads[arm].set(key, r);
      }
      if (cat === 'read:tst_read' && tstReadSamples.length < 3) tstReadSamples.push({ args: c.ri?.arguments, head: text.slice(0, 600) });
    }
  }
}

function sumBy(arm, prefix) {
  let calls = 0, failed = 0, chars = 0, okChars = 0;
  for (const [k, v] of Object.entries(stats[arm])) if (k.startsWith(prefix)) { calls += v.calls; failed += v.failed; chars += v.chars; okChars += v.okChars; }
  return { calls, failed, chars, okChars, perOkCall: calls - failed ? Math.round(okChars / (calls - failed)) : 0 };
}

// Files read in both arms of the same task
const both = [];
for (const [k, n] of reads.native) { const c = reads.cuppet.get(k); if (c) both.push({ k, n, c }); }
const agg = both.reduce((a, x) => ({ nCalls: a.nCalls + x.n.calls, nChars: a.nChars + x.n.chars, cCalls: a.cCalls + x.c.calls, cChars: a.cChars + x.c.chars }), { nCalls: 0, nChars: 0, cCalls: 0, cChars: 0 });
const ratios = both.map((x) => x.c.chars / Math.max(1, x.n.chars)).sort((a, b) => a - b);
const median = ratios.length ? ratios[Math.floor(ratios.length / 2)] : null;

const report = {
  files: files.length,
  byCategory: stats,
  totals: Object.fromEntries(['native', 'cuppet'].map((a) => [a, Object.fromEntries(['read:', 'search:', 'edit:', 'shell:', 'overhead:', 'other:', ''].map((p) => [p || 'all', sumBy(a, p)]))])),
  sameFileReads: { pairs: both.length, ...agg, medianCuppetToNativeCharRatio: median },
  tstExplore: tstEmpty,
  tstEditByAction: editByAction,
  readWrapperOverhead: readWrap,
  tstReadSamples,
};

if (process.argv.includes('--json')) { console.log(JSON.stringify(report, null, 2)); process.exit(0); }

for (const arm of ['native', 'cuppet']) {
  console.log(`\n## ${arm}`);
  for (const [k, v] of Object.entries(stats[arm]).sort((a, b) => b[1].chars - a[1].chars))
    console.log(`${k.padEnd(34)} calls=${String(v.calls).padStart(4)} failed=${String(v.failed).padStart(3)} chars=${String(v.chars).padStart(8)} perOkCall=${v.calls - v.failed ? Math.round(v.okChars / (v.calls - v.failed)) : 0} max=${v.max}`);
}
console.log('\n## totals'); console.log(JSON.stringify(report.totals, null, 1));
console.log('\n## same file read in both arms (same task)'); console.log(JSON.stringify(report.sameFileReads));
console.log('\n## tst_explore empty results'); console.log(JSON.stringify(tstEmpty, null, 1));
console.log('\n## tst_edit_batch by action'); console.log(JSON.stringify(editByAction));
console.log('\n## read wrapper overhead (chars vs file payload)'); console.log(JSON.stringify(readWrap));
