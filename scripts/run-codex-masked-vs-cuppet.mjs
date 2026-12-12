#!/usr/bin/env node
// Codex inside Cuppet (current tools) vs Codex inside Cuppet with native tools masked to TST.
// Same model/effort, same reset fixture, hidden acceptance tests. One run at a time; each
// result is appended to results.jsonl as soon as it is graded, and a rerun skips recorded runs.
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resetWorkDir } from '../benchmarks/kiro-native-vs-cuppet/reset.mjs';
import { verifyTask } from '../benchmarks/kiro-native-vs-cuppet/verify.mjs';

const flags = parseFlags(process.argv.slice(2));
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const benchDir = join(repoRoot, 'benchmarks', 'kiro-native-vs-cuppet');
const outDir = resolve(String(flags['out-dir'] ?? join(repoRoot, '.benchmark-results', 'codex-masked', new Date().toISOString().replace(/[:.]/g, '-'))));
const workDir = join(outDir, 'work');
const model = String(flags.model ?? 'gpt-6-luna');
const effort = String(flags.effort ?? 'max');
const reps = Number(flags.reps ?? 2);
const arms = String(flags.arms ?? 'cuppet,cuppet-masked').split(',').map((arm) => arm.trim()).filter(Boolean);
const runTimeoutMs = Number(flags['run-timeout-ms'] ?? 40 * 60_000);
const manifest = JSON.parse(await readFile(join(benchDir, 'tasks.json'), 'utf8'));
const wanted = String(flags.tasks ?? 'csv-quoted,currency,semver,cron,expr').split(',');
const tasks = wanted.map((id) => manifest.tasks.find((task) => task.id === id) ?? fail(`unknown task ${id}`));
const resultsPath = join(outDir, 'results.jsonl');
for (const arm of arms) if (!['cuppet', 'cuppet-masked'].includes(arm)) fail(`unknown arm ${arm}`);

await mkdir(join(outDir, 'logs'), { recursive: true });
const done = new Set((await readFile(resultsPath, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line).runId));
const codexVersion = spawnSync('codex', ['--version'], { encoding: 'utf8' }).stdout.trim();
await writeFile(join(outDir, 'run-config.json'), `${JSON.stringify({ model, effort, reps, arms, tasks: wanted, codexVersion, node: process.version, startedAt: new Date().toISOString(), cuppetCommit: git(['rev-parse', 'HEAD']), cuppetDirty: git(['status', '--porcelain']).length > 0 }, null, 2)}\n`);
log(`out: ${outDir}`);
log(`model=${model} effort=${effort} reps=${reps} arms=${arms.join(',')} tasks=${wanted.join(',')} ${codexVersion}`);

for (let rep = 1; rep <= reps; rep += 1) {
  for (const [taskIndex, task] of tasks.entries()) {
    // Alternate which arm goes first so service drift does not favour one arm.
    const order = (rep + taskIndex) % 2 === 0 ? [...arms] : [...arms].reverse();
    for (const [position, arm] of order.entries()) {
      const runId = `${task.id}.r${rep}.${arm}`;
      if (done.has(runId)) { log(`${runId} already recorded; skipping`); continue; }
      await resetWorkDir(workDir, task.id);
      const recordPath = join(outDir, 'logs', `${runId}.record.jsonl`);
      const statsPath = join(outDir, 'logs', `${runId}.mask-stats.jsonl`);
      await rm(recordPath, { force: true });
      await rm(statsPath, { force: true });
      const started = Date.now();
      const run = await runCuppet({ task, arm, runId, recordPath, statsPath });
      const wallMs = Date.now() - started;
      const verification = await verifyTask(task.id, workDir);
      const cuppet = await lastJson(recordPath);
      const mask = arm === 'cuppet-masked' ? await lastJson(statsPath) : null;
      const usage = cuppet?.metrics ?? null;
      const record = {
        runId, taskId: task.id, rep, arm, position, model, effort, wallMs,
        passed: verification.passed,
        checks: verification.checks,
        exitCode: run.code,
        ...(run.timedOut ? { error: 'run timed out' } : cuppet?.error ? { error: String(cuppet.error).slice(0, 2000) } : cuppet ? {} : { error: `runner exited ${run.code} without a record` }),
        usage,
        execution: cuppet?.metrics ?? null,
        correctnessReported: cuppet?.correctness ?? null,
        mask,
        changedFiles: changedFiles(workDir),
      };
      await appendFile(resultsPath, `${JSON.stringify(record)}\n`, 'utf8');
      const tokens = usageTotals(usage);
      log(`${runId.padEnd(30)} ${record.passed ? 'PASS' : 'FAIL'} total=${tokens.total} input=${tokens.input} cached=${tokens.cached} output=${tokens.output} reasoning=${tokens.reasoning} wall=${Math.round(wallMs / 1000)}s${mask ? ` mask=${JSON.stringify(compactMask(mask))}` : ''}${record.error ? ` error=${record.error.slice(0, 200)}` : ''}`);
    }
  }
  log(tally(await readResults()));
}
log(`done: ${resultsPath}`);

async function runCuppet({ task, arm, runId, recordPath, statsPath }) {
  const args = [
    join(repoRoot, 'scripts', 'run-provider-benchmark.mjs'),
    '--task-id', task.id,
    '--project', workDir,
    '--prompt', task.prompt,
    '--provider-id', 'codex',
    '--model', model,
    '--effort', effort,
    '--policy', arm === 'cuppet-masked' ? 'masked' : 'optimized',
    '--turn-timeout-ms', String(runTimeoutMs - 60_000),
    '--output', recordPath,
  ];
  const env = { ...process.env, ...(arm === 'cuppet-masked' ? { CUPPET_CODEX_MASK_STATS: statsPath } : {}) };
  return spawnLogged(process.execPath, args, { cwd: repoRoot, env, stdoutPath: join(outDir, 'logs', `${runId}.stdout.log`), stderrPath: join(outDir, 'logs', `${runId}.stderr.log`) });
}

function spawnLogged(command, args, { cwd, env, stdoutPath, stderrPath }) {
  return new Promise((resolveRun, rejectRun) => {
    const stdout = createWriteStream(stdoutPath, { flags: 'a' });
    const stderr = createWriteStream(stderrPath, { flags: 'a' });
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(stdout);
    child.stderr.pipe(stderr);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGTERM'); } catch {} setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 10_000).unref(); }, runTimeoutMs);
    child.once('error', (error) => { clearTimeout(timer); rejectRun(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      Promise.all([new Promise((ok) => stdout.end(ok)), new Promise((ok) => stderr.end(ok))]).then(() => resolveRun({ code: code ?? (signal ? 1 : 0), timedOut }));
    });
  });
}

async function readResults() {
  return (await readFile(resultsPath, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function tally(results) {
  const lines = ['tally:'];
  for (const arm of arms) {
    const runs = results.filter((result) => result.arm === arm);
    const sum = (key) => runs.reduce((total, result) => total + usageTotals(result.usage)[key], 0);
    lines.push(`  ${arm.padEnd(14)} passed ${runs.filter((result) => result.passed).length}/${runs.length}  total=${sum('total')} uncached_input=${sum('input') - sum('cached')} output=${sum('output')}`);
  }
  return lines.join('\n');
}

export function usageTotals(usage) {
  const value = usage && typeof usage === 'object' ? usage : {};
  const pick = (...keys) => { for (const key of keys) { const number = Number(value[key]); if (Number.isFinite(number)) return number; } return 0; };
  const input = pick('inputTokens', 'input_tokens');
  const output = pick('outputTokens', 'output_tokens');
  return {
    input,
    cached: pick('cachedInputTokens', 'cached_input_tokens', 'cacheReadTokens'),
    output,
    reasoning: pick('reasoningTokens', 'reasoning_tokens'),
    total: pick('totalTokens', 'total_tokens') || input + output,
  };
}

function compactMask(mask) {
  const { at, threadId, commands, ...rest } = mask;
  return Object.fromEntries(Object.entries(rest).filter(([, value]) => value));
}

async function lastJson(path) {
  if (!existsSync(path)) return null;
  const lines = (await readFile(path, 'utf8')).split('\n').filter(Boolean);
  try { return lines.length ? JSON.parse(lines.at(-1)) : null; } catch { return null; }
}

function changedFiles(cwd) {
  return spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd, encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map((line) => line.trim()).slice(0, 40);
}

function git(args) { return spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).stdout.trim(); }
function log(message) { process.stdout.write(`[${new Date().toISOString().slice(11, 19)}] ${message}\n`); }
function fail(message) { throw new Error(message); }

function parseFlags(values) {
  const result = {};
  for (let index = 0; index < values.length; index += 1) {
    const raw = values[index];
    if (!raw.startsWith('--')) throw new Error(`Unexpected positional argument: ${raw}`);
    const key = raw.slice(2);
    const next = values[index + 1];
    if (next === undefined || next.startsWith('--')) result[key] = true;
    else { result[key] = next; index += 1; }
  }
  return result;
}
