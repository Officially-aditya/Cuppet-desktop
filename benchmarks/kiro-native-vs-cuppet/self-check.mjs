#!/usr/bin/env node
// Proves the scoring is meaningful: every task must FAIL on the pristine fixture
// and PASS once its reference solution is copied over it.
import { cp, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resetWorkDir } from './reset.mjs';
import { verifyTask } from './verify.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const workDir = resolve(here, '..', '..', '.benchmark-results', 'kiro-vs-cuppet', 'selfcheck-work');
const { tasks } = JSON.parse(await readFile(join(here, 'tasks.json'), 'utf8'));
let ok = true;
for (const task of tasks) {
  await resetWorkDir(workDir, task.id);
  const pristine = await verifyTask(task.id, workDir);
  await cp(join(here, 'reference', task.id), workDir, { recursive: true });
  const solved = await verifyTask(task.id, workDir);
  const good = !pristine.passed && solved.passed;
  ok &&= good;
  console.log(`${good ? 'OK  ' : 'BAD '} ${task.id}: pristine=${pristine.passed ? 'pass' : 'fail'} reference=${solved.passed ? 'pass' : 'fail'}`);
  if (!solved.passed) console.log(JSON.stringify(solved.checks.filter((check) => !check.passed), null, 2));
}
process.exitCode = ok ? 0 : 1;
