#!/usr/bin/env node
// Kiro native vs Kiro inside Cuppet on SWE-bench Verified tasks, natively on macOS (no Docker).
// Uses the worktrees and uv venvs built by .benchmark-results/swebench-pick/swe_local.py and grades
// with its `grade` command (official FAIL_TO_PASS / PASS_TO_PASS tests and log parsers).
// Each graded run is appended to results.jsonl immediately; reruns skip recorded runs.
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeAcpLog } from '../benchmarks/kiro-native-vs-cuppet/analyze-acp.mjs';

const flags = parseFlags(process.argv.slice(2));
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pick = join(repoRoot, '.benchmark-results', 'swebench-pick');
const outDir = resolve(String(flags['out-dir'] ?? join(pick, 'runs', new Date().toISOString().replace(/[:.]/g, '-'))));
const model = String(flags.model ?? 'claude-haiku-5.5');
const effort = String(flags.effort ?? 'max');
// --effort none: the model offers no effort levels (e.g. claude-haiku-4.5), so pass no flag to either arm.
const effortArgs = effort === 'none' ? [] : ['--effort', effort];
const arms = String(flags.arms ?? 'native,cuppet').split(',').map((a) => a.trim()).filter(Boolean);
const concurrency = Number(flags.concurrency ?? 2);
const runTimeoutMs = Number(flags['run-timeout-ms'] ?? 40 * 60_000);
const tasks = Object.fromEntries(JSON.parse(await readFile(join(pick, 'tasks20.json'), 'utf8')).map((t) => [t.instance_id, t]));
const ids = String(flags.instances ?? Object.keys(tasks).join(',')).split(',').filter(Boolean);
for (const id of ids) if (!tasks[id]) throw new Error(`unknown instance ${id}`);
const realBin = String(flags['kiro-bin'] ?? which('kiro-cli'));
const tapShim = join(repoRoot, 'benchmarks', 'kiro-native-vs-cuppet', 'kiro-acp-tap.mjs');
const resultsPath = join(outDir, 'results.jsonl');
const leakPattern = /tasks20\.json|verify\.json|verify-summary|cand_rows|verified\.parquet|haiku-high|opus-high|sonnet-high|swebench-pick\/(logs|repos)/;

await mkdir(join(outDir, 'logs'), { recursive: true });
await mkdir(join(outDir, 'patches'), { recursive: true });
await mkdir(join(outDir, 'cuppet-records'), { recursive: true });
await chmod(tapShim, 0o755);
const kiroVersion = spawnSync(realBin, ['--version'], { encoding: 'utf8' }).stdout.trim();
const done = new Set((await readFile(resultsPath, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l).runId));
await writeFile(join(outDir, 'run-config.json'), `${JSON.stringify({ model, effort, arms, concurrency, runTimeoutMs, instances: ids, kiroVersion, startedAt: new Date().toISOString(), cuppetCommit: git(['rev-parse', 'HEAD'], repoRoot) }, null, 2)}\n`);
log(`out: ${outDir}`);
log(`model=${model} effort=${effort} arms=${arms} concurrency=${concurrency} instances=${ids.length} ${kiroVersion}`);

// One worker owns one instance at a time (its worktree and venv are shared by both arms).
let next = 0;
await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, async () => {
  while (next < ids.length) {
    const id = ids[next++];
    try { await runInstance(id, ids.indexOf(id)); } catch (error) { log(`${id} crashed: ${error?.stack ?? error}`); }
  }
}));
log('all instances finished');
printTally();

async function runInstance(id, index) {
  const wt = join(pick, 'work', id);
  const verifyPath = join(pick, 'logs', id, 'verify.json');
  if (!existsSync(verifyPath)) {
    log(`${id} verifying environment (tests fail before the fix, pass with it)`);
    sh('python3', ['swe_local.py', 'verify', id], { cwd: pick, timeout: 3_600_000 });
  }
  const verify = JSON.parse(await readFile(verifyPath, 'utf8').catch(() => '{}'));
  if (!verify.usable) { log(`${id} SKIP: environment check failed (${JSON.stringify({ f2pFailsOnBase: verify.f2p_fails_on_base, f2pPassesWithGold: verify.f2p_passes_with_gold })})`); return; }
  const order = index % 2 === 0 ? ['native', 'cuppet'] : ['cuppet', 'native'];
  for (const arm of order.filter((a) => arms.includes(a))) {
    const runId = `${id}.${arm}`;
    if (done.has(runId)) continue;
    await runOne(id, arm, wt);
    printTally();
  }
}

async function runOne(id, arm, wt) {
  const runId = `${id}.${arm}`;
  const prompt = buildPrompt(tasks[id]);
  let run; let wallMs; let metrics; let logPath; let attempt = 0;
  for (;;) {
    attempt += 1;
    const suffix = attempt === 1 ? '' : `.attempt${attempt}`;
    logPath = join(outDir, 'logs', `${runId}${suffix}.acp.jsonl`);
    const stderrPath = join(outDir, 'logs', `${runId}${suffix}.stderr.log`);
    await isolate(id, wt);
    const started = Date.now();
    try {
      run = arm === 'native'
        ? await runNative({ prompt, wt, logPath, stderrPath })
        : await runCuppet({ id, prompt, wt, runId: `${runId}${suffix}`, logPath, stderrPath });
    } catch (error) { run = { exitCode: null, error: error?.message ?? String(error) }; }
    wallMs = Date.now() - started;
    metrics = await analyzeAcpLog(logPath);
    const applied = metrics.config?.effortLevel;
    const transient = await endedWithTransientError(logPath, run);
    if (attempt >= 3) break;
    if (transient) { log(`${runId} transient Kiro service error; retrying`); await restore(id, wt); await sleep(30_000); continue; }
    if (!applied || applied === effort) break;
    log(`${runId} ran at effort=${applied} instead of ${effort}; retrying`);
    await restore(id, wt);
  }
  const patch = capturePatch(wt);
  await writeFile(join(outDir, 'patches', `${runId}.diff`), patch, 'utf8');
  await unisolate(id, wt);
  const graded = grade(id);
  await restore(id, wt);
  const acp = await readFile(logPath, 'utf8').catch(() => '');
  if (arm === 'native' && !metrics.prompts) { metrics.prompts = 1; metrics.promptChars = prompt.length; }
  const record = {
    runId, instanceId: id, arm, model, effort, effortApplied: metrics.config?.effortLevel ?? null, attempts: attempt, wallMs,
    resolved: graded.resolved === true,
    grade: graded,
    leakSuspect: leakPattern.test(acp),
    exitCode: run.exitCode ?? null,
    ...(run.error ? { error: run.error } : {}),
    ...(run.cuppetRecord ? { cuppet: run.cuppetRecord } : {}),
    patchBytes: Buffer.byteLength(patch),
    patchFiles: [...patch.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]),
    metrics: { ...metrics, finalText: String(metrics.finalText ?? '').slice(-1500) },
  };
  await appendFile(resultsPath, `${JSON.stringify(record)}\n`, 'utf8');
  done.add(runId);
  log(`${runId.padEnd(36)} ${record.resolved ? 'RESOLVED' : 'FAILED  '} f2p=${graded.f2p_pass}/${graded.f2p_pass + graded.f2p_fail} p2p_fail=${graded.p2p_fail} credits=${metrics.credits.toFixed(3)} requests=${metrics.modelRequests} tools=${metrics.toolCalls} wall=${Math.round(wallMs / 1000)}s effort=${record.effortApplied}${record.leakSuspect ? ' LEAK?' : ''}${run.error ? ` error=${run.error.slice(0, 120)}` : ''}`);
}

function buildPrompt(t) {
  const runner = {
    'django/django': './.swebench/run python tests/runtests.py --settings=test_sqlite --parallel 1 <module, e.g. admin_views>',
    'sympy/sympy': './.swebench/run python bin/test <path/to/test_file.py>',
  }[t.repo] ?? './.swebench/run python -m pytest <path/to/test_file.py>';
  return [
    `You are working in a checkout of the ${t.repo} repository. Resolve the GitHub issue below by changing the source code in the current directory.`,
    '',
    '<issue>',
    t.problem_statement.trim(),
    '</issue>',
    '',
    'Notes:',
    `- The project's Python environment is already installed. Run Python and tests through \`./.swebench/run <command>\`, for example \`${runner}\`.`,
    '- Change non-test source files only. Do not edit existing tests. Hidden tests will check the fix.',
    '- Work until the issue is fully resolved.',
  ].join('\n');
}

// Swap the worktree's git link for a fresh one-commit repo so later upstream commits (the real fix) are unreachable.
async function isolate(id, wt) {
  const saved = join(pick, 'logs', id, 'gitlink');
  if (!existsSync(saved)) await rename(join(wt, '.git'), saved);
  await rm(join(wt, '.git'), { recursive: true, force: true });
  sh('git', ['init', '-q'], { cwd: wt });
  sh('git', ['add', '-A'], { cwd: wt });
  sh('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@local', 'commit', '-q', '--no-verify', '-m', 'base'], { cwd: wt });
  const env = join(pick, 'envs', id);
  await mkdir(join(wt, '.swebench'), { recursive: true });
  await appendFile(join(wt, '.git', 'info', 'exclude'), '\n.swebench/\n');
  await writeFile(join(wt, '.swebench', 'run'), `#!/bin/sh\nexport VIRTUAL_ENV='${env}' PATH='${env}/bin':"$PATH" LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8\nunset PYTHONPATH\nexec "$@"\n`, 'utf8');
  await chmod(join(wt, '.swebench', 'run'), 0o755);
}

function capturePatch(wt) {
  spawnSync('git', ['add', '-A'], { cwd: wt });
  return spawnSync('git', ['diff', '--cached', '--binary', 'HEAD', '--', '.', ':(exclude).swebench'], { cwd: wt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout;
}

// Put the original worktree link back; the agent's edits stay in the tree for grading.
async function unisolate(id, wt) {
  await rm(join(wt, '.git'), { recursive: true, force: true });
  await rm(join(wt, '.swebench'), { recursive: true, force: true });
  await rename(join(pick, 'logs', id, 'gitlink'), join(wt, '.git'));
}

async function restore(id, wt) {
  if (existsSync(join(pick, 'logs', id, 'gitlink'))) await unisolate(id, wt);
  sh('git', ['reset', '-q', '--hard', 'HEAD'], { cwd: wt });
  sh('git', ['clean', '-q', '-fd'], { cwd: wt });
}

function grade(id) {
  const r = spawnSync('python3', ['swe_local.py', 'grade', id], { cwd: pick, encoding: 'utf8', timeout: 3_600_000, maxBuffer: 64 * 1024 * 1024 });
  const line = r.stdout.trim().split('\n').reverse().find((l) => l.startsWith('{'));
  try { return JSON.parse(line); } catch { return { resolved: false, error: `${r.stdout}${r.stderr}`.slice(-1500), f2p_pass: 0, f2p_fail: 0, p2p_fail: 0 }; }
}

function printTally() {
  const rows = existsSync(resultsPath) ? spawnSync('cat', [resultsPath], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const by = {};
  for (const r of rows) {
    const a = (by[r.arm] ??= { runs: 0, resolved: 0, credits: 0, requests: 0, wallMs: 0 });
    a.runs += 1; a.resolved += r.resolved ? 1 : 0; a.credits += r.metrics.credits ?? 0; a.requests += r.metrics.modelRequests ?? 0; a.wallMs += r.wallMs;
  }
  for (const [arm, a] of Object.entries(by)) log(`TALLY ${arm.padEnd(6)} resolved ${a.resolved}/${a.runs}  credits ${a.credits.toFixed(2)}  requests ${a.requests}  wall ${Math.round(a.wallMs / 60000)}m`);
}

async function runNative({ prompt, wt, logPath, stderrPath }) {
  const args = ['chat', '--agent-engine', 'v3', '--output-format', 'stream-json', '--trust-all-tools', '--trust-workspace', '--wrap', 'never', '--model', model, ...effortArgs, prompt];
  const result = await spawnLogged(realBin, args, { cwd: wt, stdoutPath: logPath, stderrPath });
  return { exitCode: result.code, ...(result.timedOut ? { error: 'run timed out' } : {}) };
}

async function runCuppet({ id, prompt, wt, runId, logPath, stderrPath }) {
  const tapTarget = join(outDir, 'logs', `${runId}.tap-target.json`);
  await writeFile(tapTarget, JSON.stringify({ realBin, log: logPath }), 'utf8');
  const recordPath = join(outDir, 'cuppet-records', `${runId}.jsonl`);
  const args = [
    join(repoRoot, 'scripts', 'run-provider-benchmark.mjs'),
    '--task-id', id, '--project', wt, '--prompt', prompt,
    '--provider-id', 'kiro', '--model', model, ...effortArgs, '--policy', 'optimized',
    '--cli-command', tapShim, '--turn-timeout-ms', String(runTimeoutMs - 60_000), '--output', recordPath,
  ];
  const result = await spawnLogged(process.execPath, args, {
    cwd: repoRoot, stdoutPath: `${stderrPath}.runner-stdout.log`, stderrPath,
    env: { ...process.env, KIRO_TAP_TARGET: tapTarget },
  });
  const rec = await readFile(recordPath, 'utf8').then((t) => JSON.parse(t.trim().split('\n').at(-1))).catch(() => null);
  const error = result.timedOut ? 'run timed out' : (rec?.error ?? (rec ? undefined : `runner exited ${result.code} without a record`));
  return {
    exitCode: result.code,
    cuppetRecord: rec ? { execution: rec.execution ?? rec.metrics ?? null, usage: rec.usage ?? null, elapsedMs: rec.elapsedMs ?? null } : null,
    ...(error ? { error: String(error) } : {}),
  };
}

function spawnLogged(command, args, { cwd, stdoutPath, stderrPath, env = process.env }) {
  return new Promise((ok, fail) => {
    const stdout = createWriteStream(stdoutPath, { flags: 'a' });
    const stderr = createWriteStream(stderrPath, { flags: 'a' });
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(stdout);
    child.stderr.pipe(stderr);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGTERM'); } catch {} setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 10_000).unref(); }, runTimeoutMs);
    child.once('error', (e) => { clearTimeout(timer); fail(e); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      Promise.all([new Promise((d) => stdout.end(d)), new Promise((d) => stderr.end(d))]).then(() => ok({ code: code ?? (signal ? 1 : 0), signal, timedOut }));
    });
  });
}

async function endedWithTransientError(logPath, run) {
  const pattern = /TRANSIENT|ServerConnectionResetError|connection was interrupted/i;
  if (pattern.test(String(run?.error ?? ''))) return true;
  const tail = (await readFile(logPath, 'utf8').catch(() => '')).slice(-4000);
  return /"type":"runError"/.test(tail) && pattern.test(tail);
}

function sh(command, args, options = {}) {
  const r = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  if (r.status !== 0) throw new Error(`${command} ${args.slice(0, 3).join(' ')} failed: ${r.stderr || r.error}`);
  return r.stdout;
}

function which(name) {
  const path = spawnSync('/bin/sh', ['-lc', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
  if (!path || !existsSync(path)) throw new Error(`${name} not found on PATH`);
  return path;
}

function git(args, cwd) { return spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout.trim(); }
function sleep(ms) { return new Promise((d) => setTimeout(d, ms)); }
function log(message) { process.stdout.write(`[${new Date().toISOString().slice(11, 19)}] ${message}\n`); }

function parseFlags(values) {
  const result = {};
  for (let i = 0; i < values.length; i += 1) {
    const raw = values[i];
    if (!raw.startsWith('--')) throw new Error(`Unexpected positional argument: ${raw}`);
    const next = values[i + 1];
    if (next === undefined || next.startsWith('--')) result[raw.slice(2)] = true;
    else { result[raw.slice(2)] = next; i += 1; }
  }
  return result;
}
