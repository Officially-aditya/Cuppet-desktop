import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const workDir = process.env.BENCH_WORK_DIR;
if (!workDir) throw new Error('BENCH_WORK_DIR is required');

export function load(relativePath) {
  return import(pathToFileURL(join(workDir, relativePath)).href);
}
