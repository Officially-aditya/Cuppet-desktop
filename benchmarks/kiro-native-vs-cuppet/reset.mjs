#!/usr/bin/env node
// Restore the disposable benchmark work directory to the pristine fixture.
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const allowedRoot = join(repoRoot, '.benchmark-results');

/** Fixture files that only exist for specific tasks (e.g. a failing test for the bug-fix task). */
export async function excludedFixtureFiles(taskId) {
  const { taskOnlyFiles = {} } = JSON.parse(await readFile(join(here, 'tasks.json'), 'utf8'));
  return Object.entries(taskOnlyFiles).filter(([, owners]) => !owners.includes(taskId)).map(([path]) => path);
}

/** Absolute path of the fixture a task starts from (tasks.json `fixture`, default "fixture"). */
export async function fixtureDir(taskId) {
  const { tasks = [] } = JSON.parse(await readFile(join(here, 'tasks.json'), 'utf8'));
  const task = tasks.find((item) => item.id === taskId);
  if (!task) throw new Error(`unknown task ${taskId}`);
  return join(here, task.fixture ?? 'fixture');
}

export async function resetWorkDir(workDir, taskId) {
  if (!taskId) throw new Error('resetWorkDir needs a task id');
  const target = resolve(workDir);
  const rel = relative(allowedRoot, target);
  if (!rel || rel.startsWith('..') || rel.split(sep).includes('..')) {
    throw new Error(`refusing to reset ${target}: work dir must be inside ${allowedRoot}`);
  }
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  await cp(await fixtureDir(taskId), target, { recursive: true });
  for (const path of await excludedFixtureFiles(taskId)) await rm(join(target, path), { force: true });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: target, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
  return target;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [workDir, taskId] = process.argv.slice(2);
  if (!workDir || !taskId) throw new Error('usage: reset.mjs <work-dir> <task-id>');
  console.log(await resetWorkDir(workDir, taskId));
}
