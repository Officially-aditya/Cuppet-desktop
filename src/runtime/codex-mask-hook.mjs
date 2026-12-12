#!/usr/bin/env node
// Codex PreToolUse hook for native-tool masking. Forwards the hook event to the
// Cuppet runtime that launched Codex and prints its decision. On failure it prints
// nothing in benchmark mode (Codex runs the call natively, counted by Cuppet) and
// denies the call in strict product mode, so nothing bypasses Cuppet.
import { connect } from 'node:net';

const socketPath = process.env.CUPPET_CODEX_MASK_SOCKET;
const token = process.env.CUPPET_CODEX_MASK_TOKEN;
const strict = process.env.CUPPET_CODEX_MASK_STRICT === '1';
const denyUnavailable = () => {
  if (strict) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Cuppet could not run this tool call. Retry it.' } }));
};
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  if (!socketPath || !token) return denyUnavailable();
  let event;
  try { event = JSON.parse(input); } catch { return denyUnavailable(); }
  const socket = connect(socketPath);
  let reply = '';
  let failed = false;
  socket.setEncoding('utf8');
  socket.on('connect', () => socket.end(`${JSON.stringify({ token, event })}\n`));
  socket.on('data', (chunk) => { reply += chunk; });
  socket.on('error', () => { if (!failed) { failed = true; denyUnavailable(); } });
  socket.on('end', () => {
    if (failed) return;
    try {
      const { output } = JSON.parse(reply);
      if (output) process.stdout.write(JSON.stringify(output));
    } catch { denyUnavailable(); }
  });
});
