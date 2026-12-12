import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { authorizeNativeTool } from '../src/runtime/providers/opencode-steering/permissions.js';

const call = { sessionID: 'session', messageID: 'message', agent: 'build', id: 'call' };
const rule = (action, resource, effect = 'deny') => ({ action, resource, effect });
const defaults = [
  rule('*', '*', 'allow'), rule('read', '*.env', 'ask'), rule('read', '*.env.*', 'ask'),
  rule('read', '*.env.example', 'allow'),
];

function plugin(agentRules = [], sessionRules) {
  return {
    location: { directory: process.cwd() },
    agent: { get: async ({ agentID }) => {
      assert.equal(agentID, call.agent);
      return { data: { permissions: [...defaults, ...agentRules] } };
    } },
    session: { get: async ({ sessionID }) => {
      assert.equal(sessionID, call.sessionID);
      return { permissions: sessionRules };
    } },
  };
}

test('OpenCode 2.0.27 folds session rules over agent rules, preserving default .env prompts', async () => {
  const ctx = plugin([rule('read', 'src/*')], [rule('read', 'src/a?.js', 'allow')]);
  const read = path => authorizeNativeTool(ctx, 'read', { path }, call);
  assert.equal(await read('src/ab.js'), undefined);
  await assert.rejects(read('src/a.js'), /denied/i);
  await assert.rejects(read(join(process.cwd(), 'src/sub/x.js')), /denied/i);
  assert.equal(await read('example/.env.example'), undefined);
  for (const path of ['.env', 'nested/.env.production']) {
    assert.deepEqual(await read('./' + path), { action: 'read', resources: [path] });
  }
});

test('OpenCode checks grep and glob patterns and every edit target before dispatch', async () => {
  const ctx = plugin([rule('grep', 'secret.*'), rule('glob', '*.key'), rule('edit', 'protected/*')]);
  const check = (tool, args) => authorizeNativeTool(ctx, tool, args, call);
  await assert.rejects(check('grep', { pattern: 'secret.*', path: 'src' }), /denied/i);
  await assert.rejects(check('glob', { pattern: '**/*.key' }), /denied/i);
  assert.equal(await check('grep', { pattern: 'secretX' }), undefined);
  for (const tool of ['write', 'edit']) {
    await assert.rejects(check(tool, { path: './protected/file' }), /denied/i);
  }
  for (const header of ['Add File', 'Update File', 'Delete File', 'Move to']) {
    const patchText = ['*** Begin Patch', '*** Update File: src/a.js', '*** ' + header + ': protected/x', '*** End Patch'].join('\r\n');
    await assert.rejects(check('patch', { patchText }), /denied/i);
  }
  await assert.rejects(check('patch', { patchText: '*** Begin Patch\n*** End Patch' }));
});

test('OpenCode checks a full patch before asking for permission and refreshes session rules per call', async () => {
  const sessionRules = [rule('edit', 'src/*', 'ask')];
  const ctx = plugin([], sessionRules);
  const patchText = [
    '*** Begin Patch', '*** Add File: src/new', '+*** Update File: ignored',
    '*** Update File: README', '@@', '-one', '+two', '*** End Patch',
  ].join('\n');
  const check = () => authorizeNativeTool(ctx, 'patch', { patchText }, call);
  assert.deepEqual(await check(), { action: 'edit', resources: ['src/new', 'README'] });
  sessionRules.push(rule('edit', 'README'));
  await assert.rejects(check(), /denied/i);
  sessionRules.push(rule('edit', '*', 'allow'));
  assert.equal(await check(), undefined);
});

test('OpenCode refuses out-of-project paths, symlink aliases, and missing permission data', async t => {
  const ctx = plugin();
  const directory = mkdtempSync(join(tmpdir(), 'cuppet-opencode-permissions-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  ctx.location.directory = directory;
  writeFileSync(join(directory, '.env'), 'fixture');
  symlinkSync('.env', join(directory, 'alias'));
  for (const path of ['../outside', '~/outside', 'alias', '', '   ']) {
    await assert.rejects(authorizeNativeTool(ctx, 'read', { path }, call));
  }
  await assert.rejects(authorizeNativeTool(ctx, 'shell', { command: 'pwd', workdir: '..' }, call));
  ctx.agent.get = async () => ({ data: {} });
  await assert.rejects(authorizeNativeTool(ctx, 'write', { path: 'new-file' }, call));
});

test('restricted shell commands fail closed when a command can contain more than one operation', async () => {
  const ctx = plugin([rule('shell', 'git push *'), rule('shell', 'git status *', 'ask')]);
  const check = command => authorizeNativeTool(ctx, 'shell', { command }, call);
  for (const command of ['git push', ' git push origin ', 'pwd && git push', 'pwd\ngit push', 'echo $(git push)', 'pwd | git push']) {
    await assert.rejects(check(command), /denied/i);
  }
  assert.equal(await check('git diff --stat'), undefined);
  assert.deepEqual(await check('git status'), { action: 'shell', resources: ['git status'] });
  assert.equal(await authorizeNativeTool(plugin(), 'shell', { command: 'pwd && ls' }, call), undefined);
  const external = plugin([rule('external_directory', '*')]);
  await assert.rejects(authorizeNativeTool(external, 'shell', { command: 'cd .. && pwd' }, call), /denied/i);
  await assert.rejects(check('  '), /denied/i);
});

test('shell permission checks normalize repeated spaces and keep external directory rules for simple commands', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'cuppet-opencode-shell-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  symlinkSync(tmpdir(), join(directory, 'outside'), 'junction');
  const ctx = plugin([rule('external_directory', '*'), rule('shell', 'git push *'), rule('shell', 'git status *', 'ask')]);
  ctx.location.directory = directory;
  const check = (command, workdir) => authorizeNativeTool(ctx, 'shell', { command, workdir }, call);
  await assert.rejects(check('git  push origin'), /denied/i);
  assert.deepEqual(await check('git   status --short'), { action: 'shell', resources: ['git status --short'] });
  for (const command of ['cat ../outside', 'cat /etc/hosts', 'git --git-dir=../repo status', 'cat outside/file', 'ls outside']) {
    await assert.rejects(check(command), /denied/i, command);
  }
  assert.equal(await check('cat ./src/a.txt'), undefined);
  assert.equal(await check('cat ../a.txt', 'src'), undefined);
  assert.equal(await check('git diff --stat'), undefined);
});

test('newer OpenCode performs native permission assertions with tool provenance and propagates rejection', async () => {
  const ctx = plugin();
  const denial = new Error('declined by the user');
  ctx.permission = { assert: async request => {
    assert.deepEqual(request, {
      sessionID: call.sessionID, agent: call.agent,
      source: { type: 'tool', messageID: call.messageID, id: call.id },
      action: 'edit', resources: ['before', 'after'], save: ['before', 'after'],
    });
    throw denial;
  } };
  const patchText = '*** Begin Patch\n*** Update File: before\n*** Move to: after\n*** End Patch';
  await assert.rejects(authorizeNativeTool(ctx, 'patch', { patchText }, call), error => error === denial);
});

test('newer OpenCode never receives an ambiguous shell command as a single unrestricted resource', async () => {
  const ctx = plugin([rule('shell', 'git push *')]);
  const approvals = [];
  ctx.permission = { assert: async request => approvals.push(request.resources) };
  const check = command => authorizeNativeTool(ctx, 'shell', { command }, call);
  await assert.rejects(check('pwd; git push'), /denied/i);
  assert.equal(await check('git status'), undefined);
  assert.deepEqual(approvals, [['git status']]);
});

test('newer OpenCode checks external paths before asserting shell permissions and preserves quoted arguments', async () => {
  const ctx = plugin([], [rule('external_directory', '*', 'ask')]);
  const approvals = [];
  ctx.permission = { assert: async request => approvals.push(request.resources) };
  const check = command => authorizeNativeTool(ctx, 'shell', { command }, call);
  await assert.rejects(check('cat ../file'), /denied/i);
  await check('git   diff --stat');
  assert.deepEqual(approvals, [['git diff --stat']]);
  ctx.session.get = async () => ({ permissions: [rule('external_directory', '*', 'allow')] });
  await check('echo "two  spaces"');
  assert.deepEqual(approvals.at(-1), ['echo "two  spaces"']);
});
