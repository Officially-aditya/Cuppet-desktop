import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const columns = 'pid=,ppid=,uid=,lstart=,command=';
const packagedMacRuntime = /^(\/.+\/cuppet\.app\/Contents)\/MacOS\/cuppet \1\/Resources\/app\.asar\/src\/runtime\/main\.mjs$/;

// Windows does not expose a previous process's environment through CIM. Mark
// managed launches so that an unmarked runtime or another profile is never killed.
export function runtimeArguments(entry, dataDir, platform = process.platform) {
  if (platform !== 'win32') return [entry];
  const profile = createHash('sha256').update(dataDir).digest('hex');
  return [entry, '--cuppet-desktop-runtime=' + profile];
}

async function cleanupWindows({ execPath, entry, dataDir }) {
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = [execPath, ...runtimeArguments(entry, dataDir)]
    .map(arg => /\s/.test(arg) ? '"' + arg + '"' : arg).join(' ');
  // ParentProcessId persists after parent death on Windows. Pin the process
  // handle, then verify command, owner and absence of the original parent.
  const script = `
    $ErrorActionPreference = 'Stop'
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $apps = Get-CimInstance Win32_Process -Filter "Name='cuppet.exe' OR Name='electron.exe'"
    foreach ($app in $apps) {
      if ($app.CommandLine -cne $env:CUPPET_EXPECTED_COMMAND) { continue }
      $child = Get-Process -Id $app.ProcessId
      try {
        $null = $child.Handle
        $live = Get-CimInstance Win32_Process -Filter "ProcessId=$($app.ProcessId)"
        if ($live.CommandLine -cne $env:CUPPET_EXPECTED_COMMAND -or $live.ExecutablePath -ne $env:CUPPET_EXPECTED_EXE) { continue }
        if ($live.CreationDate -ne $app.CreationDate -or $live.ParentProcessId -le 0) { continue }
        if ((Invoke-CimMethod -InputObject $live -MethodName GetOwnerSid).Sid -ne $sid) { continue }
        if (Get-CimInstance Win32_Process -Filter "ProcessId=$($live.ParentProcessId)") { continue }
        if (!$child.HasExited) { $child.Kill() }
      } finally { $child.Dispose() }
    }`;
  await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, CUPPET_EXPECTED_COMMAND: command, CUPPET_EXPECTED_EXE: execPath },
    windowsHide: true, timeout: 2_500,
  });
}

async function ps(pid) {
  // Only request environment data for an already identified orphan candidate.
  // Never log ps output or exceptions, which can include private environment values.
  const args = pid ? ['eww', '-p', String(pid)] : ['-axww'];
  const { stdout } = await run('/bin/ps', [...args, '-o', columns], {
    env: { LC_ALL: 'C' }, timeout: 1_500, maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

function parseOrphan(line) {
  const match = line.trim().match(/^(\d+)\s+1\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+)$/);
  if (!match || Number(match[2]) !== process.getuid()) return;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff || pid === process.pid) return;
  return { pid, started: match[3], command: match[4] };
}

function hasVariable(environment, assignment) {
  const index = environment.indexOf(' ' + assignment);
  return index >= 0 && /^(?:$| [A-Za-z_][A-Za-z0-9_]*=)/.test(environment.slice(index + assignment.length + 1));
}

async function stillOwned(candidate, dataDir, inspect) {
  const current = parseOrphan(await inspect(candidate.pid));
  if (current?.pid !== candidate.pid || current.started !== candidate.started) return false;
  if (!current.command.startsWith(candidate.command + ' ')) return false;
  const environment = current.command.slice(candidate.command.length);
  return hasVariable(environment, 'ELECTRON_RUN_AS_NODE=1') &&
    hasVariable(environment, 'CUPPET_USER_DATA_DIR=' + dirname(dataDir)) &&
    hasVariable(environment, 'CUPPET_DATA_DIR=' + dataDir);
}

// Runs only in the desktop holding the single-instance lock, before opening the
// runtime database. Older macOS builds may have run from a different app bundle.
export async function cleanupStaleRuntimes({ entry, dataDir, execPath = process.execPath }, {
  inspect = ps, signal = process.kill, graceMs = 1_000,
} = {}) {
  if (process.platform === 'win32') return cleanupWindows({ execPath, entry, dataDir }).catch(() => undefined);
  if (process.platform !== 'darwin' && process.platform !== 'linux') return;
  const listing = await inspect().catch(() => '');
  const candidates = listing.split('\n').map(parseOrphan).filter(candidate => candidate && (
    candidate.command === execPath + ' ' + entry ||
    (process.platform === 'darwin' && packagedMacRuntime.test(candidate.command))
  ));
  await Promise.all(candidates.map(async candidate => {
    try {
      // Recheck start time, owner, parent and profile immediately before each
      // signal. An exited process, reused PID or failed inspection is a no-op.
      if (!await stillOwned(candidate, dataDir, inspect)) return;
      signal(candidate.pid, 'SIGTERM');
      await delay(graceMs);
      if (await stillOwned(candidate, dataDir, inspect)) signal(candidate.pid, 'SIGKILL');
    } catch {
      // Cleanup is best effort. Never guess when a process cannot be verified.
    }
  }));
}
