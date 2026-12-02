import { spawnSync } from 'node:child_process';

const { GITHUB_REPOSITORY, GITHUB_SERVER_URL, GITHUB_SHA } = process.env;
const repository = `repos/${GITHUB_REPOSITORY}`;
const runUrl = `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/`;
const workflowPaths = new Set(['.github/workflows/ci.yml', '.github/workflows/provider-v2-selected.yml']);
const gateJobs = new Set(['phase-gates', 'provider-v2']);

function readApi(path) {
  const result = spawnSync('gh', ['api', `${repository}/${path}`], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
  if (result.status !== 0) {
    console.error(`Unable to read release checks from ${path}: ${result.error?.message ?? result.stderr.trim()}`);
    return null;
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    console.error(`GitHub returned invalid release check data from ${path}.`);
    return null;
  }
}

function isRequiredRun(run) {
  return run?.head_sha === GITHUB_SHA && workflowPaths.has(run.path);
}

const indexedRuns = readApi(`actions/runs?head_sha=${GITHUB_SHA}&per_page=100`)?.workflow_runs ?? [];
const runs = new Map(indexedRuns.filter(isRequiredRun).map(run => [String(run.id), run]));
const completed = new Set([...runs.values()].filter(run => run.status === 'completed').map(run => run.path));

if (completed.size < workflowPaths.size) {
  // Commit checks can expose the run IDs while the Actions run index is delayed.
  const checks = readApi(`commits/${GITHUB_SHA}/check-runs?per_page=100`)?.check_runs ?? [];
  const runIds = new Set();
  for (const check of checks) {
    if (check.head_sha !== GITHUB_SHA || check.app?.slug !== 'github-actions' || !gateJobs.has(check.name)) continue;
    if (!check.details_url?.startsWith(runUrl)) continue;
    const id = check.details_url.slice(runUrl.length).split('/')[0];
    if (/^\d+$/.test(id) && runs.get(id)?.status !== 'completed') runIds.add(id);
  }
  for (const id of runIds) {
    const run = readApi(`actions/runs/${id}`);
    if (isRequiredRun(run) && String(run.id) === id) runs.set(id, run);
  }
}

console.log(JSON.stringify({ workflow_runs: [...runs.values()] }));
