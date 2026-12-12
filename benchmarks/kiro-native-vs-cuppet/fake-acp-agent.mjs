#!/usr/bin/env node
// Zero-cost end-to-end check of the `masked` policy. Stands in for kiro-cli: it replays the
// handshake responses from a recorded Kiro ACP log (FAKE_ACP_LOG), then on session/prompt
// sends scripted native calls (fs/read_text_file, fs/write_text_file, terminal/create) to
// Cuppet and compares each answer with what the raw read or the real shell command gives.
// Writes a JSON report to FAKE_ACP_REPORT.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

if (process.argv[2] !== 'acp') { process.stdout.write('kiro-cli 3.10.0 (fake)\n'); process.exit(0); }

const recorded = loadRecordedResults(process.env.FAKE_ACP_LOG);
const report = { checks: [] };
const pending = new Map();
let nextId = 1000;
let sessionId = 'sess_fake';
let cwd = process.cwd();

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const request = (method, params) => new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); send({ id, method, params }); });

createInterface({ input: process.stdin }).on('line', async (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id !== undefined && !message.method) { pending.get(message.id)?.(message); pending.delete(message.id); return; }
  const { id, method, params = {} } = message;
  if (method === 'session/prompt') {
    await script().catch((error) => report.checks.push({ name: 'script crashed', ok: false, detail: String(error?.stack ?? error) }));
    writeFileSync(process.env.FAKE_ACP_REPORT, `${JSON.stringify(report, null, 2)}\n`);
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Masking smoke script finished.' } } } });
    send({ id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (method === 'session/new') cwd = params.cwd ?? cwd;
  if (id === undefined) return;
  const result = recorded.get(method);
  if (!result) { send({ id, result: {} }); return; }
  send({ id, result: JSON.parse(JSON.stringify(result).replaceAll(recorded.sessionId, sessionId)) });
});

function loadRecordedResults(path) {
  const byId = new Map();
  const results = new Map();
  for (const row of readFileSync(path, 'utf8').split('\n')) {
    if (!row) continue;
    let entry; let message;
    try { entry = JSON.parse(row); message = JSON.parse(entry.line); } catch { continue; }
    if (message.method === 'session/prompt') break;
    if (entry.dir === 'in' && message.method && message.id !== undefined) byId.set(message.id, message.method);
    if (entry.dir === 'out' && message.id !== undefined && !message.method && message.result) {
      const method = byId.get(message.id);
      if (method && !results.has(method)) results.set(method, message.result);
      if (method === 'session/new') results.sessionId = message.result.sessionId;
    }
  }
  return results;
}

function check(name, ok, detail = '') { report.checks.push({ name, ok: Boolean(ok), ...(ok ? {} : { detail: String(detail).slice(0, 2000) }) }); }

function real(command) {
  const run = spawnSync('/bin/bash', ['-c', command], { cwd, encoding: 'utf8' });
  return { stdout: run.stdout, code: run.status };
}

// What ToolRuntime#bash hands the bridge for a successful command with no stderr.
const bridgeFormat = (stdout, code = 0) => [stdout ? `stdout:\n${stdout}` : '', `exit code: ${code}`].filter(Boolean).join('\n');

async function terminal(command) {
  const created = await request('terminal/create', { sessionId, command, cwd });
  if (created.error) return { error: created.error.message };
  const output = await request('terminal/output', { sessionId, terminalId: created.result.terminalId });
  await request('terminal/release', { sessionId, terminalId: created.result.terminalId });
  return { output: output.result.output, code: output.result.exitStatus?.exitCode };
}

async function script() {
  const file = join(cwd, 'src', 'csv.js');
  const disk = readFileSync(file, 'utf8');

  const full = await request('fs/read_text_file', { sessionId, path: file });
  check('fs read: full file is byte-exact', full.result?.content === disk, JSON.stringify(full).slice(0, 400));
  const ranged = await request('fs/read_text_file', { sessionId, path: file, line: 3, limit: 4 });
  check('fs read: line/limit range is byte-exact', ranged.result?.content === disk.split(/\r?\n/).slice(2, 6).join('\n'), JSON.stringify(ranged).slice(0, 400));

  const lines = disk.split('\n');
  const target = lines.findIndex((line) => line.trim().length > 8);
  const edited = [...lines]; edited[target] = `${edited[target]} // masked-edit`;
  const next = edited.join('\n');
  const write = await request('fs/write_text_file', { sessionId, path: file, content: next });
  check('fs write: succeeds', !write.error, JSON.stringify(write.error));
  check('fs write: disk content equals requested content', readFileSync(file, 'utf8') === next);
  const created = await request('fs/write_text_file', { sessionId, path: join(cwd, 'src', 'masked-new.js'), content: 'export const masked = 1;\n' });
  check('fs write: new file created', !created.error && readFileSync(join(cwd, 'src', 'masked-new.js'), 'utf8') === 'export const masked = 1;\n', JSON.stringify(created.error));

  const word = /function\s+(\w+)/.exec(disk)?.[1] ?? 'export';
  for (const command of [`grep -rn "${word}" src`, `grep -rn "${word}" .`, `grep -r "${word}" src`, 'cat src/csv.js', 'cat package.json src/csv.js', 'head -n 5 src/csv.js', 'tail -n 3 src/csv.js', "sed -n '2,6p' src/csv.js", 'ls', 'ls src', 'ls -A', 'find src -name "*.js"', 'find src -type f']) {
    const masked = await terminal(command);
    const expected = real(command);
    let ok = masked.output === bridgeFormat(expected.stdout, expected.code);
    // grep -r and find print in directory order, the masked answer in sorted order; compare the line sets.
    const lineSet = (text) => String(text ?? '').split('\n').filter((row) => row && row !== 'stdout:' && !row.startsWith('exit code')).sort().join('\n');
    if (/^(grep|find) /.test(command)) ok = lineSet(masked.output) === lineSet(expected.stdout) && masked.code === expected.code;
    if (command.startsWith('grep -rn') && command.endsWith(' .')) {
      // TST skips .git/node_modules like the CLI grep tools; real grep -r does not. Compare source matches only.
      const keep = (text) => text.split('\n').filter((row) => row && !row.startsWith('./.git/') && !row.startsWith('./node_modules/') && row !== 'stdout:' && !row.startsWith('exit code')).sort().join('\n');
      ok = keep(masked.output ?? '') === keep(expected.stdout);
    }
    check(`shell: ${command}`, ok, `masked=${JSON.stringify(masked).slice(0, 700)}\nreal=${JSON.stringify(expected).slice(0, 700)}`);
  }
  const noMatch = await terminal('grep -rn "zz_no_such_token_zz" src');
  check('shell: grep with no match fails like grep (exit 1)', Boolean(noMatch.error) || noMatch.code === 1, JSON.stringify(noMatch));

  const heredoc = await terminal("cat > notes.txt <<'EOF'\nline one\n$NOT_EXPANDED\nEOF");
  check('shell: quoted heredoc write', !heredoc.error && readFileSync(join(cwd, 'notes.txt'), 'utf8') === 'line one\n$NOT_EXPANDED\n', JSON.stringify(heredoc));

  const test = await terminal('npm test 2>&1 | tail -n 4');
  const expectedTest = real('npm test 2>&1 | tail -n 4');
  const strip = (text) => String(text ?? '').replace(/duration_ms [\d.]+/g, 'duration_ms X');
  check('shell: npm test routed through tst_validate gives the real output', strip(test.output) === strip(bridgeFormat(expectedTest.stdout, expectedTest.code)), `masked=${JSON.stringify(test).slice(0, 600)}\nreal=${JSON.stringify(expectedTest).slice(0, 600)}`);

  const plain = await terminal('node --version');
  check('shell: unrelated command runs natively', plain.output === bridgeFormat(real('node --version').stdout), JSON.stringify(plain));
}
