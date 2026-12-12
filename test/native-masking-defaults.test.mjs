import assert from 'node:assert/strict';
import { connect } from 'node:net';
import test from 'node:test';
import { CodexNativeMask } from '../src/runtime/codex-native-mask.mjs';
import { ExecutionKernel } from '../src/runtime/execution/execution-kernel.mjs';
import { nativeMaskingFor } from '../src/runtime/execution/search-masking.mjs';

test('native masking is requested by default for Kiro, Codex and OpenCode', () => {
  assert.equal(nativeMaskingFor('kiro', {}), true);
  assert.equal(nativeMaskingFor('codex', {}), true);
  assert.equal(nativeMaskingFor('Kiro', {}), true);
  assert.equal(nativeMaskingFor('opencode', {}), true);
  assert.equal(nativeMaskingFor('opencode', { CUPPET_NATIVE_MASKING: '0' }), false);
  for (const id of ['claude-code', 'github-copilot', 'antigravity', '', undefined]) assert.equal(nativeMaskingFor(id, {}), false);
  assert.equal(nativeMaskingFor('kiro', { CUPPET_NATIVE_MASKING: '0' }), false);
});

test('benchmark runs keep their explicit execution policy', () => {
  assert.equal(nativeMaskingFor('kiro', { CUPPET_PROVIDER_BENCHMARK: '1', CUPPET_EXECUTION_BENCHMARK_POLICY: 'optimized' }), false);
  assert.equal(nativeMaskingFor('codex', { CUPPET_PROVIDER_BENCHMARK: '1' }), false);
  assert.equal(nativeMaskingFor('opencode', { CUPPET_PROVIDER_BENCHMARK: '1', CUPPET_EXECUTION_BENCHMARK_POLICY: 'masked' }), true);
});

test('a per-call masked policy lets native ACP calls run while the optimized default blocks them', async () => {
  const kernel = new ExecutionKernel();
  const calls = [];
  const execute = async (call) => { calls.push(call.name); return { success: true, output: 'ok', contentItems: [], paths: [], mutation: false, validation: null }; };
  const call = { id: '1', source: 'acp-host', name: 'bash', arguments: JSON.stringify({ command: 'node --version' }) };
  const blocked = await kernel.execute(call, { sessionId: 'optimized', execute });
  assert.equal(blocked.success, false);
  assert.match(blocked.output, /cuppet_execute/);
  assert.deepEqual(calls, []);
  const masked = await kernel.execute(call, { sessionId: 'masked', execute, policy: 'masked' });
  assert.equal(masked.success, true);
  assert.deepEqual(calls, ['bash']);
  // An unknown per-call policy falls back to the constructor default.
  const fallback = await kernel.execute(call, { sessionId: 'other', execute, policy: 'nonsense' });
  assert.equal(fallback.success, false);
});

async function hookReply(mask, event) {
  const { CUPPET_CODEX_MASK_SOCKET: socketPath, CUPPET_CODEX_MASK_TOKEN: token } = mask.env;
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let reply = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.end(`${JSON.stringify({ token, event })}\n`));
    socket.on('data', (chunk) => { reply += chunk; });
    socket.on('error', reject);
    socket.on('end', () => resolve(JSON.parse(reply).output));
  });
}

test('strict Codex masking denies calls Cuppet cannot serve instead of letting them run natively', async () => {
  const root = process.cwd();
  const strict = await CodexNativeMask.create({ projectRoot: root, strict: true });
  const lenient = await CodexNativeMask.create({ projectRoot: root });
  try {
    assert.equal(strict.env.CUPPET_CODEX_MASK_STRICT, '1');
    assert.equal(lenient.env.CUPPET_CODEX_MASK_STRICT, undefined);
    const unready = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } };
    assert.equal((await hookReply(strict, unready)).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(await hookReply(lenient, unready), null);

    strict.setExecutor(async () => ({ success: true, output: 'stdout:\nok\nexit code: 0' }));
    const outside = await hookReply(strict, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls', workdir: '/' } });
    assert.equal(outside.hookSpecificOutput.permissionDecision, 'deny');
    const remove = await hookReply(strict, { hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Delete File: x.txt\n*** End Patch' } });
    assert.equal(remove.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(remove.hookSpecificOutput.permissionDecisionReason, /rm or mv/);

    strict.setExecutor(async (call) => (call.name === 'workspace_read'
      ? { success: true, output: 'a\n' }
      : { success: false, output: 'Plan mode is read-only.' }));
    const denied = await hookReply(strict, { hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: x.txt\n-a\n+b\n*** End Patch' } });
    assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /Plan mode is read-only/);
  } finally {
    await strict.close();
    await lenient.close();
  }
});
