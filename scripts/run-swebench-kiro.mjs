#!/usr/bin/env node
// Kiro native vs Kiro inside Cuppet on SWE-bench Verified instances.
// Both arms get the same prompt and the same working copy of the instance's /testbed,
// and run Python through the same instance container. Patches are scored by the
// official SWE-bench harness (swebench 4.1.0, local arm64 images).
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeAcpLog } from '../benchmarks/kiro-native-vs-cuppet/analyze-acp.mjs';

const flags = parseFlags(process.argv.slice(2));
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sweDir = join(repoRoot, '.benchmark-results', 'swebench');
const outDir = resolve(String(flags['out-dir'] ?? join(sweDir, 'runs', new Date().toISOString().replace(/[:.]/g, '-'))));
const model = String(flags.model ?? 'claude-haiku-5.5');
const effort = String(flags.effort ?? 'max');
const arms = String(flags.arms ?? 'native,cuppet').split(',').map((arm) => arm.trim()).filter(Boolean);
const concurrency = Number(flags.concurrency ?? 4);
const runTimeoutMs = Number(flags['run-timeout-ms'] ?? 40 * 60_000);
const instances = JSON.parse(await readFile(join(sweDir, 'instances.json'), 'utf8'));
const filter = flags.instances ? new Set(String(flags.instances).split(',')) : null;
const selected = instances.filter((row) => !filter || filter.has(row.instance_id));
const realBin = String(flags['kiro-bin'] ?? which('kiro-cli'));
const dockerBin = which('docker');
const tapShim = join(repoRoot, 'benchmarks', 'kiro-native-vs-cuppet', 'kiro-acp-tap.mjs');
const resultsPath = join(outDir, 'results.jsonl');
const dockerEnv = {
  DOCKER_CONFIG: join(sweDir, 'docker-config'),
  DOCKER_HOST: process.env.DOCKER_HOST ?? `unix://${process.env.HOME}/.colima/benchmark/docker.sock`,
};

if (!selected.length) throw new Error('no instances selected');
for (const arm of arms) if (!['native', 'cuppet'].includes(arm)) throw new Error(`unknown arm ${arm}`);
await mkdir(join(outDir, 'logs'), { recursive: true });
await mkdir(join(outDir, 'patches'), { recursive: true });
await mkdir(join(outDir, 'cuppet-records'), { recursive: true });
await chmod(tapShim, 0o755);
const kiroVersion = spawnSync(realBin, ['--version'], { encoding: 'utf8' }).stdout.trim();
const done = new Set((await readFile(resultsPath, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line).runId));
await writeFile(join(outDir, 'run-config.json'), `${JSON.stringify({ model, effort, arms, concurrency, runTimeoutMs, instances: selected.map((row) => row.instance_id), kiroBin: realBin, kiroVersion, node: process.version, startedAt: new Date().toISOString(), cuppetCommit: git(['rev-parse', 'HEAD']) }, null, 2)}\n`);
log(`out: ${outDir}`);
log(`model=${model} effort=${effort} arms=${arms.join(',')} concurrency=${concurrency} instances=${selected.length} ${kiroVersion}`);

// Both arms of one instance are queued next to each other so they run at about the same time.
const jobs = [];
for (const [index, row] of selected.entries()) {
  const order = index % 2 === 0 ? ['native', 'cuppet'] : ['cuppet', 'native'];
  for (const arm of order) if (arms.includes(arm) && !done.has(`${row.instance_id}.${arm}`)) jobs.push({ row, arm });
}
log(`${jobs.length} jobs to run (${done.size} already recorded)`);
let next = 0;
await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
  while (next < jobs.length) {
    const job = jobs[next++];
    try { await runJob(job); } catch (error) { log(`${job.row.instance_id}.${job.arm} crashed: ${error?.stack ?? error}`); }
  }
}));
log('agent runs finished');

async function runJob({ row, arm }) {
  const id = row.instance_id;
  const runId = `${id}.${arm}`;
  const workDir = join(outDir, 'work', arm, id);
  const container = `swe-agent-${arm}-${id}`.toLowerCase().replace(/[^a-z0-9_.-]/g, '-');
  const prompt = buildPrompt(row);
  let run; let wallMs; let metrics; let logPath; let attempt = 0;
  for (;;) {
    attempt += 1;
    const suffix = attempt === 1 ? '' : `.attempt${attempt}`;
    logPath = join(outDir, 'logs', `${runId}${suffix}.acp.jsonl`);
    const stderrPath = join(outDir, 'logs', `${runId}${suffix}.stderr.log`);
    await prepareWorkDir(row, workDir, container);
    const started = Date.now();
    try {
      run = arm === 'native'
        ? await runNative({ prompt, workDir, logPath, stderrPath })
        : await runCuppet({ id, prompt, workDir, runId: `${runId}${suffix}`, logPath, stderrPath });
    } catch (error) {
      run = { exitCode: null, error: error?.message ?? String(error) };
    }
    wallMs = Date.now() - started;
    metrics = await analyzeAcpLog(logPath);
    const applied = metrics.config?.effortLevel;
    const transient = await endedWithTransientError(logPath, run);
    if (attempt >= 3) break;
    if (transient) { log(`${runId} transient Kiro service error; retrying (attempt ${attempt})`); await sleep(30_000); continue; }
    if (!applied || applied === effort) break;
    log(`${runId} ran at effort=${applied} instead of ${effort}; retrying (attempt ${attempt})`);
  }
  spawnSync(dockerBin, ['rm', '-f', container], { env: { ...process.env, ...dockerEnv } });
  const patch = extractPatch(workDir);
  const patchPath = join(outDir, 'patches', `${runId}.diff`);
  await writeFile(patchPath, patch, 'utf8');
  if (arm === 'native' && !metrics.prompts) { metrics.prompts = 1; metrics.promptChars = prompt.length; }
  const finalText = run.finalText ?? metrics.finalText ?? '';
  const record = {
    runId, instanceId: id, arm, model, effort, effortApplied: metrics.config?.effortLevel ?? null, attempts: attempt, wallMs,
    exitCode: run.exitCode ?? null,
    ...(run.error ? { error: run.error } : {}),
    ...(run.cuppetRecord ? { cuppet: run.cuppetRecord } : {}),
    patchBytes: Buffer.byteLength(patch),
    patchFiles: [...patch.matchAll(/^diff --git a\/(\S+)/gm)].map((match) => match[1]),
    metrics: { ...metrics, finalText: finalText.slice(-1500) },
  };
  await appendFile(resultsPath, `${JSON.stringify(record)}\n`, 'utf8');
  log(`${runId.padEnd(40)} patch=${record.patchBytes}B files=${record.patchFiles.length} credits=${metrics.credits.toFixed(4)} requests=${metrics.modelRequests} tools=${metrics.toolCalls} wall=${Math.round(wallMs / 1000)}s effort=${record.effortApplied}${run.error ? ` error=${run.error.slice(0, 160)}` : ''}`);
}

function buildPrompt(row) {
  return [
    `You are working in a checkout of the ${row.repo} repository. Resolve the GitHub issue below by changing the source code in the current directory.`,
    '',
    '<issue>',
    row.problem_statement.trim(),
    '</issue>',
    '',
    'Notes:',
    '- The project\'s Python environment lives in a Linux container. Run Python, pytest and the project\'s test runner through `./.swebench/run <command>`, for example `./.swebench/run python -c "import sys; print(sys.version)"`. The container sees this directory as /testbed, so your edits are visible to it immediately.',
    '- Change non-test source files only. Do not edit existing tests. Hidden tests will check the fix.',
    '- Work until the issue is fully resolved.',
  ].join('\n');
}

async function prepareWorkDir(row, workDir, container) {
  const env = { ...process.env, ...dockerEnv };
  const image = `sweb.eval.arm64.${row.instance_id.toLowerCase()}:latest`;
  spawnSync(dockerBin, ['rm', '-f', container], { env });
  await rm(workDir, { recursive: true, force: true });
  await mkdir(dirname(workDir), { recursive: true });
  const tmp = `${container}-copy`;
  spawnSync(dockerBin, ['rm', '-f', tmp], { env });
  must(dockerBin, ['create', '--name', tmp, image, 'true'], { env });
  must(dockerBin, ['cp', `${tmp}:/testbed`, workDir], { env });
  spawnSync(dockerBin, ['rm', '-f', tmp], { env });
  // Drop the image's git history so later commits (including the real fix) are not reachable.
  await rm(join(workDir, '.git'), { recursive: true, force: true });
  must('git', ['init', '-q'], { cwd: workDir });
  must('git', ['add', '-A', '-f'], { cwd: workDir });
  must('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@local', 'commit', '-q', '--no-verify', '-m', 'base'], { cwd: workDir });
  await mkdir(join(workDir, '.swebench'), { recursive: true });
  await appendFile(join(workDir, '.git', 'info', 'exclude'), '\n.swebench/\n');
  const wrapper = [
    '#!/bin/sh',
    `export DOCKER_CONFIG='${dockerEnv.DOCKER_CONFIG}' DOCKER_HOST='${dockerEnv.DOCKER_HOST}'`,
    `exec '${dockerBin}' exec -i -w /testbed ${container} /bin/bash -c 'source /opt/miniconda3/bin/activate && conda activate testbed && exec "$@"' bash "$@"`,
    '',
  ].join('\n');
  await writeFile(join(workDir, '.swebench', 'run'), wrapper, 'utf8');
  await chmod(join(workDir, '.swebench', 'run'), 0o755);
  must(dockerBin, ['run', '-d', '--name', container, '-v', `${workDir}:/testbed`, '-w', '/testbed', image, 'sleep', 'infinity'], { env });
}

function extractPatch(workDir) {
  spawnSync('git', ['add', '-A'], { cwd: workDir });
  const result = spawnSync('git', ['diff', '--cached', '--binary', 'HEAD', '--', '.', ':(exclude).swebench'], { cwd: workDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return result.stdout;
}

async function runNative({ prompt, workDir, logPath, stderrPath }) {
  const args = ['chat', '--agent-engine', 'v3', '--output-format', 'stream-json', '--trust-all-tools', '--trust-workspace', '--wrap', 'never', '--model', model, '--effort', effort, prompt];
  const result = await spawnLogged(realBin, args, { cwd: workDir, stdoutPath: logPath, stderrPath });
  return { exitCode: result.code, ...(result.timedOut ? { error: 'run timed out' } : {}) };
}

async function runCuppet({ id, prompt, workDir, runId, logPath, stderrPath }) {
  const tapTarget = join(outDir, 'logs', `${runId}.tap-target.json`);
  await writeFile(tapTarget, JSON.stringify({ realBin, log: logPath }), 'utf8');
  const recordPath = join(outDir, 'cuppet-records', `${runId}.jsonl`);
  const args = [
    join(repoRoot, 'scripts', 'run-provider-benchmark.mjs'),
    '--task-id', id,
    '--project', workDir,
    '--prompt', prompt,
    '--provider-id', 'kiro',
    '--model', model,
    '--effort', effort,
    '--policy', 'optimized',
    '--cli-command', tapShim,
    '--turn-timeout-ms', String(runTimeoutMs - 60_000),
    '--output', recordPath,
  ];
  const result = await spawnLogged(process.execPath, args, {
    cwd: repoRoot, stdoutPath: `${stderrPath}.runner-stdout.log`, stderrPath,
    env: { ...process.env, KIRO_TAP_TARGET: tapTarget },
  });
  const cuppetRecord = await readFile(recordPath, 'utf8').then((text) => JSON.parse(text.trim().split('\n').at(-1))).catch(() => null);
  const error = result.timedOut ? 'run timed out' : (cuppetRecord?.error ?? (cuppetRecord ? undefined : `runner exited ${result.code} without a record`));
  return {
    exitCode: result.code,
    cuppetRecord: cuppetRecord ? { execution: cuppetRecord.execution ?? cuppetRecord.metrics ?? null, usage: cuppetRecord.usage ?? null, elapsedMs: cuppetRecord.elapsedMs ?? null } : null,
    ...(error ? { error: String(error) } : {}),
  };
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
      Promise.all([new Promise((ok) => stdout.end(ok)), new Promise((ok) => stderr.end(ok))])
        .then(() => resolveRun({ code: code ?? (signal ? 1 : 0), signal, timedOut }));
    });
  });
}

async function endedWithTransientError(logPath, run) {
  const pattern = /TRANSIENT|ServerConnectionResetError|connection was interrupted/i;
  if (pattern.test(String(run?.error ?? ''))) return true;
  const text = await readFile(logPath, 'utf8').catch(() => '');
  const tail = text.slice(-4000);
  return /"type":"runError"/.test(tail) && pattern.test(tail);
}

function must(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 3).join(' ')} failed: ${result.stderr || result.error}`);
  return result.stdout;
}

function which(name) {
  const path = spawnSync('/bin/sh', ['-lc', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
  if (!path || !existsSync(path)) throw new Error(`${name} not found on PATH`);
  return path;
}

function git(args) { return spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).stdout.trim(); }
function sleep(ms) { return new Promise((ok) => setTimeout(ok, ms)); }
function log(message) { process.stdout.write(`[${new Date().toISOString().slice(11, 19)}] ${message}\n`); }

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
