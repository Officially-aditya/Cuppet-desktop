#!/usr/bin/env node
// Compare arms recorded in different result files, paired by task + rep.
// usage: compare-arms.mjs LABEL=results.jsonl:arm [LABEL=results.jsonl:arm ...]
// The first argument is the baseline that the others are paired against.
import { readFileSync } from 'node:fs';

const arms = process.argv.slice(2).map((spec) => {
  const [label, rest] = spec.split('=');
  const at = rest.lastIndexOf(':');
  const file = rest.slice(0, at);
  const arm = rest.slice(at + 1);
  const runs = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((run) => run.arm === arm);
  return { label, runs: new Map(runs.map((run) => [`${run.taskId}.r${run.rep}`, run])) };
});
if (arms.length < 2) throw new Error('need at least two LABEL=file:arm specs');

const keys = [...arms[0].runs.keys()].filter((key) => arms.every((arm) => arm.runs.has(key))).sort();
const sum = (values) => values.reduce((total, value) => total + value, 0);
const median = (values) => { const sorted = [...values].sort((a, b) => a - b); const mid = Math.floor(sorted.length / 2); return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2; };
const mean = (values) => sum(values) / values.length;
const signTest = (wins, n) => { let p = 0; const k = Math.min(wins, n - wins); for (let i = 0; i <= k; i += 1) p += choose(n, i); return Math.min(1, (2 * p) / 2 ** n); };
function choose(n, k) { let value = 1; for (let i = 1; i <= k; i += 1) value = (value * (n - k + i)) / i; return value; }

const rows = [
  ['passed', (runs) => `${runs.filter((run) => run.passed).length}/${runs.length}`],
  ['credits, total', (runs) => sum(runs.map((run) => run.metrics.credits)).toFixed(2)],
  ['credits, median per run', (runs) => median(runs.map((run) => run.metrics.credits)).toFixed(2)],
  ['model requests, mean', (runs) => mean(runs.map((run) => run.metrics.modelRequests)).toFixed(1)],
  ['tool calls, mean', (runs) => mean(runs.map((run) => run.metrics.toolCalls)).toFixed(1)],
  ['tool output chars, mean', (runs) => Math.round(mean(runs.map((run) => run.metrics.toolResultChars))).toLocaleString('en-US')],
  ['peak context %, mean', (runs) => mean(runs.map((run) => run.metrics.maxContextPct)).toFixed(1)],
  ['wall time s, median', (runs) => Math.round(median(runs.map((run) => run.wallMs)) / 1000)],
];
const columns = arms.map((arm) => keys.map((key) => arm.runs.get(key)));
const out = [];
out.push(`Paired runs: ${keys.length} (${keys.join(', ')})`, '');
out.push(`| | ${arms.map((arm) => arm.label).join(' | ')} |`, `|---|${arms.map(() => '---').join('|')}|`);
for (const [name, fn] of rows) out.push(`| ${name} | ${columns.map((runs) => fn(runs)).join(' | ')} |`);

out.push('');
for (const [index, arm] of arms.entries()) {
  if (!index) continue;
  const ratios = keys.map((key) => arm.runs.get(key).metrics.credits / arms[0].runs.get(key).metrics.credits);
  const cheaper = ratios.filter((ratio) => ratio < 1).length;
  out.push(`${arm.label} vs ${arms[0].label}: median credit ratio ${median(ratios).toFixed(2)}, cheaper in ${cheaper}/${ratios.length} pairs (sign test p=${signTest(cheaper, ratios.length).toFixed(3)})`);
}
if (arms.length > 2) {
  const [, second, third] = arms;
  const ratios = keys.map((key) => third.runs.get(key).metrics.credits / second.runs.get(key).metrics.credits);
  const cheaper = ratios.filter((ratio) => ratio < 1).length;
  out.push(`${third.label} vs ${second.label}: median credit ratio ${median(ratios).toFixed(2)}, cheaper in ${cheaper}/${ratios.length} pairs (sign test p=${signTest(cheaper, ratios.length).toFixed(3)})`);
}

out.push('', 'Per pair, credits:', '', `| run | ${arms.map((arm) => arm.label).join(' | ')} |`, `|---|${arms.map(() => '---').join('|')}|`);
for (const key of keys) out.push(`| ${key} | ${arms.map((arm) => { const run = arm.runs.get(key); return `${run.metrics.credits.toFixed(2)}${run.passed ? '' : ' FAIL'}`; }).join(' | ')} |`);

const MASK_FIELDS = ['maskedReads', 'maskedShellReads', 'maskedWrites', 'maskedShellWrites', 'maskedSearches', 'maskedListings', 'maskedListingFsFill', 'maskedValidations', 'maskFallbacks', 'unmaskedShellReads', 'unmaskedShellMutations', 'rawReads', 'shellCalls'];
const IN_PROCESS = ['List Directory', 'File Search', 'Grep Search'];
out.push('', 'Routing (totals over paired runs):', '', `| counter | ${arms.map((arm) => arm.label).join(' | ')} |`, `|---|${arms.map(() => '---').join('|')}|`);
for (const field of MASK_FIELDS) out.push(`| ${field} | ${columns.map((runs) => sum(runs.map((run) => Number(run.cuppet?.execution?.[field] ?? 0)))).join(' | ')} |`);
for (const title of IN_PROCESS) out.push(`| Kiro in-process "${title}" (never reaches Cuppet) | ${columns.map((runs) => sum(runs.map((run) => Number(run.metrics.toolsByTitle?.[title] ?? 0)))).join(' | ')} |`);
console.log(out.join('\n'));
