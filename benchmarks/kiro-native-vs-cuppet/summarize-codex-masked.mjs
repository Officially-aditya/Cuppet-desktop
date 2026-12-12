#!/usr/bin/env node
// Summarise a run-codex-masked-vs-cuppet.mjs results.jsonl: pass rate, token totals, paired
// masked/current ratios with a two-sided sign test, and how many native calls went through TST.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const resultsPath = process.argv[2];
if (!resultsPath) throw new Error('usage: summarize-codex-masked.mjs <results.jsonl>');
const runs = (await readFile(resultsPath, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
const arms = ['cuppet', 'cuppet-masked'];
const tokens = (run) => {
  const u = run.usage ?? {};
  const input = Number(u.inputTokens) || 0;
  const cached = Number(u.cachedInputTokens) || 0;
  const output = Number(u.outputTokens) || 0;
  return { total: Number(u.totalTokens) || input + output, input, cached, uncached: input - cached, output, reasoning: Number(u.reasoningTokens) || 0 };
};
const sum = (list, pick) => list.reduce((total, item) => total + pick(item), 0);
const median = (values) => { const sorted = [...values].sort((a, b) => a - b); const mid = sorted.length >> 1; return sorted.length ? (sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2) : NaN; };
const signTest = (wins, n) => { if (!n) return 1; let p = 0; const k = Math.min(wins, n - wins); for (let i = 0; i <= k; i += 1) p += binom(n, i); return Math.min(1, 2 * p / 2 ** n); };
function binom(n, k) { let r = 1; for (let i = 1; i <= k; i += 1) r = r * (n - k + i) / i; return r; }
const fmt = (n) => Math.round(n).toLocaleString('en-US');

const lines = [`# Codex in Cuppet: current tools vs native tools masked to TST`, '', `Source: ${resultsPath}`, ''];
lines.push('| | Current Cuppet | Masked |', '|---|---|---|');
const byArm = Object.fromEntries(arms.map((arm) => [arm, runs.filter((run) => run.arm === arm)]));
const row = (label, pick) => lines.push(`| ${label} | ${arms.map((arm) => pick(byArm[arm])).join(' | ')} |`);
row('Passed (hidden tests)', (list) => `${list.filter((run) => run.passed).length}/${list.length}`);
row('Total tokens', (list) => fmt(sum(list, (run) => tokens(run).total)));
row('Uncached input tokens', (list) => fmt(sum(list, (run) => tokens(run).uncached)));
row('Cached input tokens', (list) => fmt(sum(list, (run) => tokens(run).cached)));
row('Output tokens (incl. reasoning)', (list) => fmt(sum(list, (run) => tokens(run).output)));
row('Median total tokens per run', (list) => fmt(median(list.map((run) => tokens(run).total))));
row('Median wall time per run', (list) => `${Math.round(median(list.map((run) => run.wallMs)) / 1000)} s`);
row('Cuppet tool calls (mean)', (list) => (sum(list, (run) => run.execution?.toolCalls ?? 0) / Math.max(1, list.length)).toFixed(1));
row('Tool output bytes to model, Cuppet tools (mean)', (list) => fmt(sum(list, (run) => run.execution?.contextBytesReturned ?? 0) / Math.max(1, list.length)));

const pairs = [];
for (const run of byArm['cuppet-masked']) {
  const other = byArm.cuppet.find((item) => item.taskId === run.taskId && item.rep === run.rep);
  if (other) pairs.push({ task: run.taskId, rep: run.rep, masked: run, current: other });
}
lines.push('', `## Paired (${pairs.length} pairs, same task, rep and reset fixture)`, '', '| task | rep | current total | masked total | ratio | current pass | masked pass |', '|---|---|---|---|---|---|---|');
for (const pair of pairs) {
  const a = tokens(pair.current).total;
  const b = tokens(pair.masked).total;
  lines.push(`| ${pair.task} | ${pair.rep} | ${fmt(a)} | ${fmt(b)} | ${(b / a).toFixed(2)} | ${pair.current.passed ? 'yes' : 'no'} | ${pair.masked.passed ? 'yes' : 'no'} |`);
}
for (const [label, pick] of [['total tokens', (run) => tokens(run).total], ['uncached input', (run) => tokens(run).uncached], ['output tokens', (run) => tokens(run).output], ['wall time', (run) => run.wallMs]]) {
  const ratios = pairs.map((pair) => pick(pair.masked) / pick(pair.current)).filter(Number.isFinite);
  const cheaper = pairs.filter((pair) => pick(pair.masked) < pick(pair.current)).length;
  lines.push('', `- ${label}: median masked/current ratio ${median(ratios).toFixed(2)}; masked lower in ${cheaper}/${pairs.length} pairs (sign test p=${signTest(cheaper, pairs.length).toFixed(3)})`);
}
const onlyMasked = pairs.filter((pair) => pair.masked.passed && !pair.current.passed).length;
const onlyCurrent = pairs.filter((pair) => !pair.masked.passed && pair.current.passed).length;
lines.push(`- pass discordance: only masked passed ${onlyMasked}, only current passed ${onlyCurrent} (sign test p=${signTest(onlyMasked, onlyMasked + onlyCurrent).toFixed(3)})`);

const masked = byArm['cuppet-masked'];
const k = (key) => sum(masked, (run) => run.execution?.[key] ?? 0);
const m = (key) => sum(masked, (run) => run.mask?.[key] ?? 0);
lines.push('', '## Masked arm: what went through TST', '', '| Native call | Routed to | Count |', '|---|---|---|');
lines.push(`| exec_command (hooked) | Cuppet, per chain step | ${m('bashServed')} calls, ${m('chainsSplit')} chains split |`);
lines.push(`| cat/head/tail/sed -n | tst_read | ${k('maskedShellReads')} |`);
lines.push(`| grep/rg | tst_explore | ${k('maskedSearches')} |`);
lines.push(`| ls/find | tst_explore tree | ${k('maskedListings')} |`);
lines.push(`| test commands | tst_validate | ${k('maskedValidations')} |`);
lines.push(`| apply_patch | tst_read + tst_edit_batch, then identity replay | ${m('patchServed')} patches, ${m('patchFilesWritten')} files (${k('maskedWrites')} via tst_edit_batch) |`);
lines.push(`| apply_patch left to Codex | native | ${m('patchNative')} |`);
lines.push(`| shell reads Cuppet ran as plain shell | not TST | ${k('unmaskedShellReads')} |`);
lines.push(`| TST route failed, raw fallback | Cuppet raw | ${k('maskFallbacks')} |`);
lines.push(`| Codex commands not replayed (hook bypassed) | native | ${m('nativeCommands')} |`);
lines.push(`| hook errors | | ${m('hookErrors')} |`);
const markdown = `${lines.join('\n')}\n`;
await writeFile(join(dirname(resultsPath), 'comparison.md'), markdown);
process.stdout.write(markdown);
