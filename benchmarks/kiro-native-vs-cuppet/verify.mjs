#!/usr/bin/env node
// Score one task in the work directory. Exit 0 only when every check passes.
import { spawnSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { excludedFixtureFiles, fixtureDir } from './reset.mjs';

const here = dirname(fileURLToPath(import.meta.url));

export async function verifyTask(taskId, workDir) {
  const root = resolve(workDir);
  const fixture = await fixtureDir(taskId);
  const checks = [];
  const add = (name, passed, detail = '') => checks.push({ name, passed: Boolean(passed), detail: String(detail).slice(-1500) });

  const visible = spawnSync('/bin/sh', ['-c', 'node --test test/*.test.js'], { cwd: root, encoding: 'utf8', timeout: 120_000 });
  add('visible test suite passes', visible.status === 0, `${visible.stdout}${visible.stderr}`.split('\n').filter((line) => /^# (pass|fail)|not ok/.test(line)).join('\n'));

  const hidden = spawnSync(process.execPath, ['--test', join(here, 'hidden', `${taskId}.test.mjs`)], {
    cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...(await hiddenEnv(taskId)), BENCH_WORK_DIR: root },
  });
  add('hidden acceptance tests pass', hidden.status === 0, `${hidden.stdout}${hidden.stderr}`.split('\n').filter((line) => /^# (pass|fail)|not ok|AssertionError|expected|actual/.test(line)).slice(0, 40).join('\n'));

  const excluded = new Set(await excludedFixtureFiles(taskId));
  const originalTests = (await readdir(join(fixture, 'test'))).filter((name) => name.endsWith('.test.js') && !excluded.has(`test/${name}`));
  const currentTests = new Set((await readdir(join(root, 'test')).catch(() => [])));
  const missing = originalTests.filter((name) => !currentTests.has(name));
  add('original test files kept', missing.length === 0, missing.join(', '));

  if (taskId === 'bugfix-pagination') {
    const [before, after] = await Promise.all([
      readFile(join(fixture, 'test', 'pagination.test.js'), 'utf8'),
      readFile(join(root, 'test', 'pagination.test.js'), 'utf8').catch(() => ''),
    ]);
    add('pagination test unchanged', before === after);
  }
  if (taskId === 'rename') {
    const leftovers = await grep(root, /calcTotal/);
    add('no calcTotal references remain', leftovers.length === 0, leftovers.join(', '));
  }
  return { passed: checks.every((check) => check.passed), checks };
}

/** Extra environment for a task's hidden tests (tasks.json `hiddenEnv`), e.g. a fixed TZ. */
async function hiddenEnv(taskId) {
  const { tasks = [] } = JSON.parse(await readFile(join(here, 'tasks.json'), 'utf8'));
  return tasks.find((task) => task.id === taskId)?.hiddenEnv ?? {};
}

async function grep(root, pattern) {
  const hits = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (pattern.test(await readFile(path, 'utf8').catch(() => ''))) hits.push(path.slice(root.length + 1));
    }
  }
  await walk(root);
  return hits;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [taskId, workDir] = process.argv.slice(2);
  if (!taskId || !workDir) throw new Error('usage: verify.mjs <task-id> <work-dir>');
  const result = await verifyTask(taskId, workDir);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.passed ? 0 : 1;
}
