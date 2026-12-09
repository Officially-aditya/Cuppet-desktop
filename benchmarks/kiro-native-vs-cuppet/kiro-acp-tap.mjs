#!/usr/bin/env node
// Transparent kiro-cli wrapper used only by the Cuppet arm of the benchmark.
// It forwards argv/stdin/stdout/stderr unchanged and appends every stdin/stdout
// line to the log named in tap-target.json, so Kiro's own ACP usage metadata
// (credits, context usage, tool calls) can be read back for both arms.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const targetFile = process.env.KIRO_TAP_TARGET || join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.benchmark-results', 'kiro-vs-cuppet', 'tap-target.json');
let target = {};
try { target = JSON.parse(readFileSync(targetFile, 'utf8')); } catch {}
const real = target.realBin || 'kiro-cli';
const log = target.log || '';

const child = spawn(real, process.argv.slice(2), { stdio: ['pipe', 'pipe', 'inherit'], env: process.env });
const write = (dir, line) => {
  if (!log) return;
  try { appendFileSync(log, `${JSON.stringify({ t: Date.now(), pid: child.pid, argv: process.argv.slice(2).join(' '), dir, line })}\n`); } catch {}
};
const splitter = (dir) => {
  let buffer = '';
  return (chunk) => {
    buffer += chunk.toString('utf8');
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      write(dir, buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
    }
  };
};
const teeIn = splitter('in');
const teeOut = splitter('out');
process.stdin.on('data', (chunk) => { teeIn(chunk); child.stdin.write(chunk); });
process.stdin.on('end', () => child.stdin.end());
child.stdin.on('error', () => {});
child.stdout.on('data', (chunk) => { teeOut(chunk); process.stdout.write(chunk); });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { try { child.kill(signal); } catch {} });
child.on('error', (error) => { process.stderr.write(`kiro-acp-tap: ${error.message}\n`); process.exit(127); });
child.on('exit', (code, signal) => { process.exit(code ?? (signal ? 1 : 0)); });
