// Aggregate results.jsonl into per-arm, per-task and paired comparisons.
import { readFile, writeFile } from 'node:fs/promises';

export async function summarize(resultsPath, { jsonPath, markdownPath } = {}) {
  const records = (await readFile(resultsPath, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const arms = [...new Set(records.map((record) => record.arm))];
  const tasks = [...new Set(records.map((record) => record.taskId))];
  const byArm = Object.fromEntries(arms.map((arm) => [arm, armStats(records.filter((record) => record.arm === arm))]));
  const byTask = Object.fromEntries(tasks.map((taskId) => [taskId, Object.fromEntries(arms.map((arm) => [arm, armStats(records.filter((record) => record.arm === arm && record.taskId === taskId))]))]));

  const pairs = [];
  // Pair the first two arms that ran: native vs cuppet, or cuppet vs cuppet-masked.
  const [baseArm, otherArm] = arms.includes('native') ? ['native', arms.find((arm) => arm !== 'native') ?? 'cuppet'] : ['cuppet', 'cuppet-masked'];
  for (const record of records.filter((item) => item.arm === baseArm)) {
    const partner = records.find((item) => item.arm === otherArm && item.taskId === record.taskId && item.rep === record.rep);
    if (partner) pairs.push({ taskId: record.taskId, rep: record.rep, native: record, cuppet: partner });
  }
  const creditRatios = pairs.filter((pair) => pair.native.metrics.credits > 0 && pair.cuppet.metrics.credits > 0).map((pair) => pair.cuppet.metrics.credits / pair.native.metrics.credits);
  const cuppetOnly = pairs.filter((pair) => pair.cuppet.passed && !pair.native.passed).length;
  const nativeOnly = pairs.filter((pair) => pair.native.passed && !pair.cuppet.passed).length;
  const moreCredits = pairs.filter((pair) => pair.cuppet.metrics.credits > pair.native.metrics.credits).length;
  const paired = {
    baseArm,
    otherArm,
    pairs: pairs.length,
    cuppetUsedMoreCredits: moreCredits,
    creditRatioMedian: median(creditRatios),
    creditRatioGeomean: geomean(creditRatios),
    correctness: {
      bothPass: pairs.filter((pair) => pair.cuppet.passed && pair.native.passed).length,
      bothFail: pairs.filter((pair) => !pair.cuppet.passed && !pair.native.passed).length,
      cuppetOnly,
      nativeOnly,
      signTestTwoSidedP: signTest(cuppetOnly, nativeOnly),
    },
    creditsSignTestTwoSidedP: signTest(moreCredits, pairs.length - moreCredits),
  };
  const summary = { generatedAt: new Date().toISOString(), runs: records.length, model: records[0]?.model, effort: records[0]?.effort, byArm, byTask, paired };
  if (jsonPath) await writeFile(jsonPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  if (markdownPath) await writeFile(markdownPath, markdown(summary, arms, tasks), 'utf8');
  return summary;
}

function armStats(records) {
  const values = (pick) => records.map(pick).filter((value) => Number.isFinite(value));
  const passed = records.filter((record) => record.passed);
  const totalCredits = sum(values((record) => record.metrics.credits));
  return {
    runs: records.length,
    passed: passed.length,
    passRate: records.length ? passed.length / records.length : null,
    falseDone: records.filter((record) => !record.passed && record.claimedSuccess).length,
    creditsTotal: round(totalCredits),
    creditsMean: round(mean(values((record) => record.metrics.credits))),
    creditsMedian: round(median(values((record) => record.metrics.credits))),
    creditsPerPass: passed.length ? round(totalCredits / passed.length) : null,
    wallSecondsMedian: round(median(values((record) => record.wallMs / 1000)), 1),
    modelRequestsMean: round(mean(values((record) => record.metrics.modelRequests)), 2),
    toolCallsMean: round(mean(values((record) => record.metrics.toolCalls)), 2),
    toolResultCharsMean: Math.round(mean(values((record) => record.metrics.toolResultChars)) || 0),
    maxContextPctMean: round(mean(values((record) => record.metrics.maxContextPct)), 3),
    promptCharsMean: Math.round(mean(values((record) => record.metrics.promptChars)) || 0),
    promptsMean: round(mean(values((record) => record.metrics.prompts)), 2),
    contextTokensMean: meanBreakdown(records.map((record) => record.metrics.contextBreakdown).filter(Boolean)),
    runsWithBenchmarkFileAccess: records.filter((record) => record.metrics.benchmarkFileAccess?.length).length,
    errors: records.filter((record) => record.error).length,
  };
}

function meanBreakdown(items) {
  if (!items.length) return null;
  const keys = Object.keys(items[0]);
  return Object.fromEntries(keys.map((key) => [key, Math.round(mean(items.map((item) => item[key] ?? 0)))]));
}

function markdown(summary, arms, tasks) {
  const lines = [`# Kiro native vs Kiro in Cuppet`, '', `Model: ${summary.model}, effort: ${summary.effort}, runs: ${summary.runs}`, ''];
  lines.push('| metric | ' + arms.join(' | ') + ' |', '|---|' + arms.map(() => '---').join('|') + '|');
  const row = (label, pick) => lines.push(`| ${label} | ${arms.map((arm) => format(pick(summary.byArm[arm]))).join(' | ')} |`);
  row('pass rate', (stats) => stats.passRate === null ? null : `${stats.passed}/${stats.runs} (${Math.round(stats.passRate * 100)}%)`);
  row('false "done" (claimed success, failed verify)', (stats) => stats.falseDone);
  row('credits total', (stats) => stats.creditsTotal);
  row('credits mean / run', (stats) => stats.creditsMean);
  row('credits median / run', (stats) => stats.creditsMedian);
  row('credits per passing run', (stats) => stats.creditsPerPass);
  row('model requests mean', (stats) => stats.modelRequestsMean);
  row('tool calls mean', (stats) => stats.toolCallsMean);
  row('tool result chars mean', (stats) => stats.toolResultCharsMean);
  row('peak context % mean', (stats) => stats.maxContextPctMean);
  row('prompt chars sent mean', (stats) => stats.promptCharsMean);
  row('wall seconds median', (stats) => stats.wallSecondsMedian);
  row('context tokens: builtin tools', (stats) => stats.contextTokensMean?.toolsBuiltin);
  row('context tokens: MCP tools', (stats) => stats.contextTokensMean?.toolsMcp);
  row('context tokens: prompts', (stats) => stats.contextTokensMean?.yourPrompts);
  row('context tokens: Kiro responses', (stats) => stats.contextTokensMean?.kiroResponses);
  row('context tokens: context files', (stats) => stats.contextTokensMean?.contextFiles);
  row('runs touching benchmark files', (stats) => stats.runsWithBenchmarkFileAccess);
  row('runner errors', (stats) => stats.errors);
  lines.push('', '## Per task (passed/runs, median credits)', '', '| task | ' + arms.join(' | ') + ' |', '|---|' + arms.map(() => '---').join('|') + '|');
  for (const taskId of tasks) lines.push(`| ${taskId} | ${arms.map((arm) => { const stats = summary.byTask[taskId][arm]; return `${stats.passed}/${stats.runs}, ${format(stats.creditsMedian)}`; }).join(' | ')} |`);
  const paired = summary.paired;
  lines.push('', `## Paired (same task, same repetition): ${paired.otherArm} vs ${paired.baseArm}`, '',
    `- pairs: ${paired.pairs}`,
    `- ${paired.otherArm} used more credits in ${paired.cuppetUsedMoreCredits}/${paired.pairs} pairs (sign test p=${format(paired.creditsSignTestTwoSidedP)})`,
    `- credit ratio ${paired.otherArm}/${paired.baseArm}: median ${format(paired.creditRatioMedian)}, geometric mean ${format(paired.creditRatioGeomean)}`,
    `- correctness: both pass ${paired.correctness.bothPass}, both fail ${paired.correctness.bothFail}, only ${paired.otherArm} passed ${paired.correctness.cuppetOnly}, only ${paired.baseArm} passed ${paired.correctness.nativeOnly} (sign test p=${format(paired.correctness.signTestTwoSidedP)})`,
    '');
  return `${lines.join('\n')}\n`;
}

function signTest(a, b) {
  const n = a + b;
  if (!n) return null;
  const k = Math.min(a, b);
  let tail = 0;
  for (let i = 0; i <= k; i += 1) tail += binomial(n, i) / 2 ** n;
  return round(Math.min(1, 2 * tail), 4);
}
function binomial(n, k) { let result = 1; for (let i = 1; i <= k; i += 1) result = result * (n - k + i) / i; return result; }
function sum(values) { return values.reduce((total, value) => total + value, 0); }
function mean(values) { return values.length ? sum(values) / values.length : null; }
function median(values) { if (!values.length) return null; const sorted = [...values].sort((a, b) => a - b); const mid = Math.floor(sorted.length / 2); return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2; }
function geomean(values) { return values.length ? Math.exp(mean(values.map(Math.log))) : null; }
function round(value, digits = 4) { return value === null || value === undefined || !Number.isFinite(value) ? null : Number(value.toFixed(digits)); }
function format(value) { return value === null || value === undefined ? '–' : String(value); }

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const [resultsPath, jsonPath, markdownPath] = process.argv.slice(2);
  const summary = await summarize(resultsPath, { jsonPath, markdownPath });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}
