#!/usr/bin/env node
// Kiro native vs Kiro inside Cuppet, same model/effort, same reset fixture,
// hidden acceptance tests. See benchmarks/kiro-native-vs-cuppet/README.md.
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeAcpLog } from '../benchmarks/kiro-native-vs-cuppet/analyze-acp.mjs';
import { resetWorkDir } from '../benchmarks/kiro-native-vs-cuppet/reset.mjs';
import { summarize } from '../benchmarks/kiro-native-vs-cuppet/summarize.mjs';
import { verifyTask } from '../benchmarks/kiro-native-vs-cuppet/verify.mjs';

const flags = parseFlags(process.argv.slice(2));
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const benchDir = join(repoRoot, 'benchmarks', 'kiro-native-vs-cuppet');
const resultsRoot = join(repoRoot, '.benchmark-results', 'kiro-vs-cuppet');
const outDir = resolve(String(flags['out-dir'] ?? join(resultsRoot, new Date().toISOString().replace(/[:.]/g, '-'))));
const workDir = join(outDir, 'work');
const model = String(flags.model ?? 'claude-haiku-5.5');
const effort = String(flags.effort ?? 'max');
const reps = Number(flags.reps ?? 3);
const repStart = Number(flags["rep-start"] ?? 1);
const arms = String(flags.arms ?? 'native,cuppet').split(',').map((arm) => arm.trim()).filter(Boolean);
const runTimeoutMs = Number(flags['run-timeout-ms'] ?? 25 * 60_000);
const manifest = JSON.parse(await readFile(join(benchDir, 'tasks.json'), 'utf8'));
const taskFilter = flags.tasks ? new Set(String(flags.tasks).split(',')) : null;
const tasks = manifest.tasks.filter((task) => !taskFilter || taskFilter.has(task.id));
const realBin = String(flags['kiro-bin'] ?? whichKiro());
const tapShim = join(benchDir, 'kiro-acp-tap.mjs');
const tapTargets = [join(outDir, 'tap-target.json'), join(resultsRoot, 'tap-target.json')];
const resultsPath = join(outDir, 'results.jsonl');
const MASK_AGENT = 'cuppet-masked';

if (!tasks.length) throw new Error('no tasks selected');
for (const arm of arms) if (!['native', 'cuppet', 'cuppet-masked'].includes(arm)) throw new Error(`unknown arm ${arm}`);
await mkdir(join(outDir, 'logs'), { recursive: true });
await mkdir(join(outDir, 'cuppet-records'), { recursive: true });
await chmod(tapShim, 0o755);
const kiroVersion = spawnSync(realBin, ['--version'], { encoding: 'utf8' }).stdout.trim();
await writeFile(join(outDir, 'run-config.json'), `${JSON.stringify({ model, effort, reps, repStart, arms, tasks: tasks.map((task) => task.id), kiroBin: realBin, kiroVersion, node: process.version, startedAt: new Date().toISOString(), cuppetCommit: git(['rev-parse', 'HEAD']) }, null, 2)}\n`);
log(`out: ${outDir}`);
log(`model=${model} effort=${effort} reps=${reps} arms=${arms.join(',')} tasks=${tasks.map((task) => task.id).join(',')} ${kiroVersion}`);

for (let rep = repStart; rep < repStart + reps; rep += 1) {
  for (const [taskIndex, task] of tasks.entries()) {
    // Alternate which arm goes first so time-of-day / service drift does not favour one arm.
    const order = (rep + taskIndex) % 2 === 0 ? [...arms] : [...arms].reverse();
    for (const [position, arm] of order.entries()) {
      const runId = `${task.id}.r${rep}.${arm}`;
      // Kiro occasionally fails to apply --effort and silently falls back to its default
      // ("failed to set effort"). Such a run is not the configuration under test, so retry it.
      let run; let wallMs; let metrics; let logPath; let attempt = 0;
      for (;;) {
        attempt += 1;
        const suffix = attempt === 1 ? '' : `.attempt${attempt}`;
        logPath = join(outDir, 'logs', `${runId}${suffix}.acp.jsonl`);
        const stderrPath = join(outDir, 'logs', `${runId}${suffix}.stderr.log`);
        await resetWorkDir(workDir, task.id);
        if (arm === 'cuppet-masked') await installMaskAgent();
        const started = Date.now();
        try {
          run = arm === 'native'
            ? await runNative({ task, logPath, stderrPath })
            : await runCuppet({ task, runId: `${runId}${suffix}`, logPath, stderrPath, masked: arm === 'cuppet-masked' });
        } catch (error) {
          run = { exitCode: null, error: error?.message ?? String(error) };
        }
        wallMs = Date.now() - started;
        metrics = await analyzeAcpLog(logPath);
        const applied = metrics.config?.effortLevel;
        const transient = await endedWithTransientError(logPath, run);
        if (attempt >= 4) break;
        if (transient) { log(`${runId} hit a transient Kiro service error; discarding attempt ${attempt} and retrying`); await new Promise((done) => setTimeout(done, 30_000)); continue; }
        if (!applied || applied === effort) break;
        log(`${runId} ran at effort=${applied} instead of ${effort}; discarding attempt ${attempt} and retrying`);
      }
      const verification = await verifyTask(task.id, workDir);
      // The native arm passes the prompt on argv, so there is no ACP stdin to measure.
      if (arm === 'native' && !metrics.prompts) { metrics.prompts = 1; metrics.promptChars = task.prompt.length; }
      const finalText = run.finalText ?? metrics.finalText ?? '';
      const record = {
        runId, taskId: task.id, rep, arm, position, model, effort, effortApplied: metrics.config?.effortLevel ?? null, attempts: attempt, wallMs,
        passed: verification.passed,
        checks: verification.checks,
        claimedSuccess: claimsSuccess(finalText),
        exitCode: run.exitCode ?? null,
        ...(run.error ? { error: run.error } : {}),
        ...(run.cuppetRecord ? { cuppet: run.cuppetRecord } : {}),
        changedFiles: changedFiles(workDir),
        metrics: { ...metrics, finalText: finalText.slice(-1500) },
      };
      await appendFile(resultsPath, `${JSON.stringify(record)}\n`, 'utf8');
      log(`${runId.padEnd(32)} ${record.passed ? 'PASS' : 'FAIL'} credits=${metrics.credits.toFixed(4)} requests=${metrics.modelRequests} tools=${metrics.toolCalls} ctx=${metrics.maxContextPct.toFixed(2)}% wall=${Math.round(wallMs / 1000)}s model=${metrics.config.model ?? '?'}${run.error ? ` error=${run.error.slice(0, 160)}` : ''}`);
    }
  }
}

const summary = await summarize(resultsPath, { jsonPath: join(outDir, 'summary.json'), markdownPath: join(outDir, 'summary.md') });
log(await readFile(join(outDir, 'summary.md'), 'utf8'));
log(`summary: ${join(outDir, 'summary.md')} (${summary.runs} runs)`);

async function runNative({ task, logPath, stderrPath }) {
  const args = ['chat', '--agent-engine', 'v3', '--output-format', 'stream-json', '--trust-all-tools', '--trust-workspace', '--wrap', 'never', '--model', model, '--effort', effort, task.prompt];
  const result = await spawnLogged(realBin, args, { cwd: workDir, stdoutPath: logPath, stderrPath });
  return { exitCode: result.code, ...(result.timedOut ? { error: 'run timed out' } : {}) };
}

async function runCuppet({ task, runId, logPath, stderrPath, masked = false }) {
  for (const path of tapTargets) await writeFile(path, JSON.stringify({ realBin, log: logPath }), 'utf8');
  const recordPath = join(outDir, 'cuppet-records', `${runId}.jsonl`);
  const args = [
    join(repoRoot, 'scripts', 'run-provider-benchmark.mjs'),
    '--task-id', task.id,
    '--project', workDir,
    '--prompt', task.prompt,
    '--provider-id', 'kiro',
    '--model', model,
    '--effort', effort,
    '--policy', masked ? 'masked' : 'optimized',
    '--cli-command', tapShim,
    '--turn-timeout-ms', String(runTimeoutMs - 60_000),
    '--output', recordPath,
  ];
  const result = await spawnLogged(process.execPath, args, {
    cwd: repoRoot, stdoutPath: `${stderrPath}.runner-stdout.log`, stderrPath,
    env: { ...process.env, KIRO_TAP_TARGET: tapTargets[0], ...(masked ? { CUPPET_MASK_KIRO_MODE: MASK_AGENT } : {}) },
  });
  const cuppetRecord = await readFile(recordPath, 'utf8').then((text) => JSON.parse(text.trim().split('\n').at(-1))).catch(() => null);
  const error = result.timedOut ? 'run timed out' : (cuppetRecord?.error ?? (cuppetRecord ? undefined : `runner exited ${result.code} without a record`));
  return {
    exitCode: result.code,
    cuppetRecord: cuppetRecord ? { execution: cuppetRecord.execution ?? cuppetRecord.metrics ?? null, usage: cuppetRecord.usage ?? null, elapsedMs: cuppetRecord.elapsedMs ?? null } : null,
    ...(error ? { error: String(error) } : {}),
  };
}

// cuppet-masked: Kiro runs its built-in grep in-process (never over ACP) and ignores hooks in ACP
// sessions, so a workspace agent hides it. Searches then use the shell, which reaches Cuppet as
// terminal/create and is answered with tst_explore. The agent adds no prompt of its own.
// It lives in .kiro/ (git-excluded) so the verifier and changed-file report ignore it.
async function installMaskAgent() {
  await mkdir(join(workDir, '.kiro', 'agents'), { recursive: true });
  await writeFile(join(workDir, '.kiro', 'agents', `${MASK_AGENT}.json`), `${JSON.stringify({ name: MASK_AGENT, description: 'Cuppet masked benchmark arm', tools: ['*'], excludedTools: ['grep_search', 'grep', 'glob'] }, null, 2)}\n`);
  await appendFile(join(workDir, '.git', 'info', 'exclude'), '\n.kiro/\n');
}

function spawnLogged(command, args, { cwd, stdoutPath, stderrPath, env = process.env }) {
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
      Promise.all([new Promise((done) => stdout.end(done)), new Promise((done) => stderr.end(done))])
        .then(() => resolveRun({ code: code ?? (signal ? 1 : 0), signal, timedOut }));
    });
  });
}

/** True when the run stopped because of a Kiro service/connection error rather than the model finishing. */
async function endedWithTransientError(logPath, run) {
  const pattern = /TRANSIENT|ServerConnectionResetError|connection was interrupted/i;
  if (pattern.test(String(run?.error ?? ''))) return true;
  const text = await readFile(logPath, 'utf8').catch(() => '');
  const tail = text.slice(-4000);
  return /"type":"runError"/.test(tail) && pattern.test(tail);
}

function claimsSuccess(text) {
  const tail = String(text).slice(-1500).toLowerCase();
  if (!tail.trim()) return false;
  if (/\b(could not|couldn't|unable to|failed to|still fail|not able to)\b/.test(tail)) return false;
  return /\b(all tests pass|tests pass|passing|passed|done|fixed|implemented|complete|completed|succeed)/.test(tail);
}

function changedFiles(cwd) {
  const result = spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd, encoding: 'utf8' });
  return result.stdout.split('\n').filter(Boolean).map((line) => line.trim()).slice(0, 40);
}

function whichKiro() {
  const result = spawnSync('/bin/sh', ['-lc', 'command -v kiro-cli'], { encoding: 'utf8' });
  const path = result.stdout.trim();
  if (!path) throw new Error('kiro-cli not found on PATH; pass --kiro-bin');
  return path;
}

function git(args) {
  return spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).stdout.trim();
}

function log(message) {
  process.stdout.write(`[${new Date().toISOString().slice(11, 19)}] ${message}\n`);
}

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
