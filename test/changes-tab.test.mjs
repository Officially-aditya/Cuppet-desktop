import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadModule } from './helpers/load-tsx.mjs';
import { GIT_DIFF_MAX_BYTES, readProjectGitDiff } from '../src/main/project-files.mjs';
import { MutationJournal } from '../src/runtime/mutation-journal.mjs';
import { listSessionEditedFiles, readSessionEdits } from '../src/runtime/session-edited-files.mjs';

const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const source = (name) => new URL(`../src/renderer/react/${name}`, import.meta.url).pathname;
const { collectTurnDiff } = loadModule(source('turn-diff.ts'));
const { buildChangesModel, createFileChangeTracker, editedFileEvents, isShellEdit, normalizeChangePath, undoneEditEvents, undoneExecutionIds } = loadModule(source('changes-model.ts'));
const { reduceTranscriptEvent } = loadModule(source('chat-transcript.ts'));
const { parseDiff } = loadModule(source('diff-parse.ts'));

const tool = (id, name, args, extra = {}) => ({ id, type: 'tool', tool: name, argumentsJson: JSON.stringify(args), sequence: Number(id.replace(/\D/g, '')) || 1, status: 'complete', ...extra });

test('turn diffs rebuild edits from arguments, count written lines and skip failed calls', () => {
  const turn = collectTurnDiff([
    tool('t1', 'workspace_write', { path: 'src/new.ts', content: 'one\ntwo' }),
    tool('t2', 'workspace_edit', { path: 'src/app.ts', old_text: 'a', new_text: 'b\nc' }),
    tool('t3', 'workspace_edit', { path: 'src/failed.ts', old_text: 'x', new_text: 'y' }, { status: 'error' }),
  ]);
  assert.deepEqual(turn.files.map((file) => [file.path, file.status]), [['src/new.ts', 'added'], ['src/app.ts', 'modified']]);
  assert.match(turn.rawDiff, /@@ -0,0 \+1,2 @@\n\+one\n\+two/, 'the header counts lines, not characters');
  const parsed = parseDiff(turn.rawDiff, turn.files);
  assert.deepEqual(parsed.map((file) => [file.path, file.additions, file.deletions]), [['src/new.ts', 2, 0], ['src/app.ts', 2, 1]]);
});

test('TST batches without diff output use their operations, including new files and MCP-prefixed names', () => {
  const turn = collectTurnDiff([
    tool('t1', 'mcp_cuppet_runtime_ab12_tst_edit_batch', { action: 'prepare', operations: [
      { op: 'replace_text', path: 'src/a.ts', old_text: 'old', new_text: 'new' },
      { op: 'create_file', path: 'src/b.ts', content: 'export {};\n' },
    ] }),
  ]);
  assert.deepEqual(turn.files.map((file) => [file.path, file.status]), [['src/a.ts', 'modified'], ['src/b.ts', 'added']]);
  const parsed = parseDiff(turn.rawDiff, turn.files);
  assert.deepEqual(parsed.map((file) => [file.path, file.status, file.additions, file.deletions]), [['src/a.ts', 'modified', 1, 1], ['src/b.ts', 'added', 2, 0]]);
});

test('tool output that already holds a unified diff is used as is', () => {
  const details = 'TST EDIT BATCH APPLIED\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -2,1 +2,1 @@\n-old\n+new';
  const turn = collectTurnDiff([tool('t1', 'tst_edit_batch', { action: 'apply', batch_id: 'b1' }, { details })]);
  assert.equal(turn.rawDiff, details);
  assert.deepEqual(parseDiff(turn.rawDiff, turn.files).map((file) => [file.path, file.additions, file.deletions]), [['src/a.ts', 1, 1]]);
});

test('masked native writes count once, with files taken from the applied diff', () => {
  const diff = '--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,1 @@\n+export {};\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new';
  const masked = (id, details) => ({ id, type: 'tool', tool: 'tst_edit_batch', argumentsJson: '{}', sequence: Number(id.replace(/\D/g, '')), status: 'complete', details });
  const turn = collectTurnDiff([
    { id: 'p1', type: 'tool', tool: 'Write File', argumentsJson: JSON.stringify({ path: '/repo/src/new.ts', text: 'export {};' }), sequence: 1, status: 'complete' },
    masked('t2', `TST EDIT BATCH PREPARED (no files written)\nbatch_id: b1\npaths: src/new.ts, src/a.ts\n\n${diff}`),
    masked('t3', `TST EDIT BATCH APPLIED\nbatch_id: b1\npaths: src/new.ts, src/a.ts\n\n${diff}`),
  ]);
  assert.deepEqual(turn.files.map((file) => [file.path, file.status]), [['src/new.ts', 'added'], ['src/a.ts', 'modified']]);
  assert.deepEqual(parseDiff(turn.rawDiff, turn.files).map((file) => [file.path, file.additions, file.deletions]), [['src/new.ts', 1, 0], ['src/a.ts', 1, 1]]);
});

test('a batch preview and a failed apply leave the Changes tab empty', () => {
  const batch = 'mcp_cuppet_runtime_ab12_tst_edit_batch';
  const diff = '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-before\n+after';
  const turn = collectTurnDiff([
    tool('t1', batch, { action: 'prepare', operations: [{ op: 'replace_text', path: 'a.ts' }] },
      { details: 'TST EDIT BATCH PREPARED (no files written)\n' + diff }),
    tool('t2', batch, { action: 'apply' }, { status: 'error', details: diff }),
  ]);
  assert.deepEqual(turn, { files: [], rawDiff: '' });
});

test('argument-free diffs match the diff viewer for quoted paths, deletions and header-like content', () => {
  const details = [
    'TST EDIT BATCH APPLIED',
    '--- "a/src/a b.ts"\tdate', '+++ "b/src/a b.ts"\tdate', '@@ -1,2 +1,2 @@',
    '--- old note', ' context', '+++ new note',
    '--- a/src/gone.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-old',
  ].join('\r\n');
  const turn = collectTurnDiff([tool('t1', 'tst_edit_batch', {}, { details })]);
  assert.deepEqual(turn.files.map((file) => [file.path, file.status]), [['src/a b.ts', 'modified'], ['src/gone.ts', 'deleted']]);
  assert.deepEqual(parseDiff(turn.rawDiff, turn.files).map((file) => [file.path, file.additions, file.deletions]), [['src/a b.ts', 1, 1], ['src/gone.ts', 0, 1]]);
});

test('the chat model merges turns with the journal and flags shell changes', () => {
  const first = collectTurnDiff([tool('t1', 'workspace_edit', { path: '/repo/src/app.ts', old_text: 'a', new_text: 'b' })]);
  const second = collectTurnDiff([tool('t2', 'workspace_edit', { path: 'src/app.ts', old_text: 'b', new_text: 'c\nd' })]);
  const model = buildChangesModel({
    turns: [first, second],
    projectRoot: '/repo',
    edits: [
      { path: 'src/app.ts', tool: 'workspace_edit', updatedAt: 10, kind: 'file' },
      { path: 'package-lock.json', tool: 'bash', updatedAt: 20, kind: 'barrier' },
      { path: 'docs/notes.md', tool: 'workspace_write', updatedAt: 30, kind: 'file' },
    ],
  });
  assert.deepEqual(model.entries.map((entry) => [entry.path, entry.additions, entry.deletions, entry.shell]), [
    ['docs/notes.md', 0, 0, false],
    ['package-lock.json', 0, 0, true],
    ['src/app.ts', 3, 2, false],
  ]);
  assert.equal(model.shellChanges, true);
  assert.equal(model.missingDiffs, 2);
  assert.deepEqual([model.additions, model.deletions], [3, 2]);
  assert.deepEqual(model.entries[2].tools, ['workspace_edit']);

  const tracked = buildChangesModel({ turns: [first], edits: [{ path: 'src/app.ts', tool: 'workspace_edit', kind: 'file' }] });
  assert.equal(tracked.shellChanges, false, 'tracked edits alone never raise the shell notice');
});

test('journal replies and paths are normalised defensively', () => {
  assert.deepEqual(editedFileEvents({ sessionId: 's', files: [{ path: 'a' }, { path: '' }, null, { tool: 'x' }] }), [{ path: 'a' }]);
  assert.deepEqual(editedFileEvents([{ path: 'b' }]), [{ path: 'b' }]);
  assert.deepEqual(editedFileEvents(null), []);
  assert.equal(normalizeChangePath('C:\\work\\repo\\src\\a.ts', 'C:\\work\\repo\\'), 'src/a.ts');
  assert.equal(normalizeChangePath('c:\\Work\\Repo\\src\\a.ts', 'C:\\work\\repo'), 'src/a.ts', 'Windows roots match whatever the case');
  assert.equal(normalizeChangePath('\\\\server\\Share\\repo\\a.ts', '\\\\SERVER\\share\\repo'), 'a.ts', 'and so do UNC roots');
  assert.equal(normalizeChangePath('/Repo/a.ts', '/repo'), '/Repo/a.ts', 'POSIX roots stay case-sensitive');
  assert.equal(normalizeChangePath('./src/a.ts'), 'src/a.ts');
  assert.equal(normalizeChangePath('/elsewhere/a.ts', '/repo'), '/elsewhere/a.ts');
  assert.equal(isShellEdit({ tool: 'cuppet_execute' }), true);
  assert.equal(isShellEdit({ tool: 'workspace_edit', kind: 'barrier' }), true);
  assert.equal(isShellEdit({ tool: 'workspace_edit', kind: 'file' }), false);
});

test('the runtime journal reports whether each change was a tracked edit or a shell barrier', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cuppet-edited-files-'));
  try {
    const projectRoot = join(dir, 'project');
    await (await import('node:fs/promises')).mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, 'a.txt'), 'before');
    const journal = new MutationJournal(join(dir, 'mutation-journal'));
    const token = await journal.beginFile({ sessionId: 's1', executionId: 'e1', tool: 'workspace_edit', projectRoot, path: 'a.txt' });
    await writeFile(join(projectRoot, 'a.txt'), 'after');
    await journal.commitFile(token);
    await journal.recordBarrier({ sessionId: 's1', executionId: 'e2', tool: 'bash', projectRoot, paths: ['build/out.js'] });
    const files = await listSessionEditedFiles(dir, 's1');
    assert.deepEqual(files.map((file) => [file.path, file.tool, file.kind]), [['a.txt', 'workspace_edit', 'file'], ['build/out.js', 'bash', 'barrier']]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function renderTab(props, { editedFiles = async () => ({ files: [] }) } = {}) {
  const previous = globalThis.window;
  globalThis.window = {
    cuppet: {
      sessions: { editedFiles },
      native: { projectFileEditor: async () => null, openProjectFile: async () => ({}), copyText: async () => ({}) },
      onEvent: () => () => {},
    },
    setTimeout, clearTimeout,
  };
  try {
    const { ChangesTab } = loadModule(source('ChangesTab.tsx'), {
      './client-transcript': { clientTranscriptSnapshot: () => ({}), subscribeClientTranscript: () => () => {} },
    });
    return renderToStaticMarkup(React.createElement(ChangesTab, props));
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
}

test('the Changes tab lists a focused turn with the same counts as the diff modal', () => {
  const turn = collectTurnDiff([
    tool('t1', 'workspace_edit', { path: 'src/app.ts', old_text: 'a', new_text: 'b\nc' }),
    tool('t2', 'workspace_write', { path: 'src/new.ts', content: 'x' }),
  ]);
  const modal = parseDiff(turn.rawDiff, turn.files);
  const html = renderTab({
    session: { id: 's1', projectId: 'p1', messages: [] },
    projectId: 'p1',
    focus: { ...turn, id: 1, sessionId: 's1', path: 'src/new.ts' },
  });
  assert.match(html, /Selected turn/);
  assert.match(html, />2 files</);
  const additions = modal.reduce((sum, file) => sum + file.additions, 0);
  const deletions = modal.reduce((sum, file) => sum + file.deletions, 0);
  assert.match(html, new RegExp(`class="changes-summary"><span>2 files</span><span class="diff-stat-add">\\+${additions}</span><span class="diff-stat-del">−${deletions}</span>`));
  assert.match(html, /aria-current="true"[^>]*data-path="src\/new.ts"/, 'the card opens at the requested file');
  assert.match(html, /class="changes-diff-path" title="src\/new.ts"/);
});

test('the Changes tab explains an empty chat and ignores a focus from another chat', () => {
  const turn = collectTurnDiff([tool('t1', 'workspace_edit', { path: 'a.ts', old_text: 'a', new_text: 'b' })]);
  const html = renderTab({
    session: { id: 's2', projectId: 'p1', messages: [] },
    projectId: 'p1',
    focus: { ...turn, id: 1, sessionId: 's1' },
  });
  assert.doesNotMatch(html, /Selected turn/);
  assert.match(html, /No files changed in this chat yet/);
});

test('undone edits drop the diffs of earlier turns, and later or still-applied edits stay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cuppet-undone-'));
  try {
    const projectRoot = join(dir, 'project');
    await (await import('node:fs/promises')).mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, 'a.txt'), 'before');
    const journal = new MutationJournal(join(dir, 'mutation-journal'));
    const token = await journal.beginFile({ sessionId: 's1', executionId: 'e1', tool: 'workspace_edit', projectRoot, path: 'a.txt' });
    await writeFile(join(projectRoot, 'a.txt'), 'after');
    await journal.commitFile(token);
    assert.equal((await journal.undoLatest({ sessionId: 's1', projectRoot })).undone, true);
    const reply = await readSessionEdits(dir, 's1');
    assert.deepEqual(reply.files, []);
    assert.deepEqual(reply.undone.map((event) => [event.path, event.executionId]), [['a.txt', 'e1']]);
    assert.ok(reply.undone[0].undoneAt > 0, 'the journal records when the edit was undone');
    assert.deepEqual(undoneEditEvents(reply).map((event) => event.path), ['a.txt']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  assert.deepEqual(undoneEditEvents({ undone: [{ path: '' }, null, { path: 'b' }] }), [{ path: 'b' }]);
  assert.deepEqual(undoneEditEvents([{ path: 'b' }]), [], 'a bare list is the applied files, not the undone ones');
  assert.deepEqual([...undoneExecutionIds([{ path: 'b.ts', executionId: 'e2' }], [{ path: 'a.ts', executionId: 'e1' }, { path: 'c.ts', executionId: 'e2' }])], ['e1'], 'a call with an applied edit is kept');

  const edit = (id, path, text) => collectTurnDiff([tool(id, 'workspace_edit', { path, old_text: 'x', new_text: text })]);
  const model = buildChangesModel({
    turns: [
      { ...edit('t1', 'a.ts', 'one'), completedAt: 100 },
      { ...edit('t2', 'b.ts', 'two'), completedAt: 100 },
      { ...edit('t3', 'a.ts', 'three'), completedAt: 300 },
      { ...edit('t4', 'c.ts', 'four') },
    ],
    edits: [{ path: 'b.ts', tool: 'workspace_edit', kind: 'file', updatedAt: 100 }],
    undone: [{ path: 'a.ts', undoneAt: 200 }, { path: 'b.ts', undoneAt: 200 }, { path: 'c.ts', undoneAt: 200 }],
  });
  const lines = (path) => model.entries.find((entry) => entry.path === path)?.lines.filter((line) => line.type === 'add').map((line) => line.text);
  assert.deepEqual(lines('a.ts'), ['three'], 'the turn after the undo stays, the one before it goes');
  assert.deepEqual(lines('b.ts'), ['two'], 'a path with an applied edit keeps its diff');
  assert.deepEqual(lines('c.ts'), ['four'], 'a turn still running is never dropped');
});

test('the Changes tab marker counts only finished calls that changed files', () => {
  const changed = createFileChangeTracker();
  const activity = (type, values) => ({ type: 'runtime.activity', messageId: 'm1', source: 'execution', activity: { type, ...values } });
  assert.equal(changed(activity('activity.tool.opened', { callId: 'c1', tool: 'workspace_edit', argumentsJson: '{"path":"a"}' })), false);
  assert.equal(changed(activity('activity.tool.closed', { callId: 'c1', status: 'success' })), true, 'the tool name is remembered from the start');
  assert.equal(changed(activity('activity.tool.closed', { callId: 'c2', tool: 'workspace_edit', status: 'error' })), false);
  assert.equal(changed(activity('activity.tool.closed', { callId: 'c3', tool: 'tst_read', status: 'success' })), false);
  changed(activity('activity.tool.opened', { callId: 'c4', tool: 'mcp_x_tst_edit_batch', argumentsJson: '{"action":"prepare"}' }));
  assert.equal(changed(activity('activity.tool.closed', { callId: 'c4', status: 'success', details: '--- a/x\n+++ b/x' })), false, 'preparing a batch writes nothing');
  changed(activity('activity.tool.opened', { callId: 'c5', tool: 'mcp_x_tst_edit_batch', argumentsJson: '{"action":"apply","batch_id":"b"}' }));
  assert.equal(changed(activity('activity.tool.closed', { callId: 'c5', status: 'success' })), true);
  assert.equal(changed(activity('activity.tool.closed', { callId: 'c6', tool: 'bash', status: 'success', details: 'diff --git\n--- a/y\n+++ b/y' })), true, 'output holding a diff counts');
  assert.equal(changed({ type: 'message.completed' }), false);
  assert.equal(changed(null), false);
});

test('long turns keep every edit past the item limit and drop older reads first', () => {
  let state = {};
  let sequence = 0;
  const call = (tool, args) => {
    sequence += 1;
    state = reduceTranscriptEvent(state, { type: 'runtime.activity', messageId: 'm1', source: 'execution', sequence, activity: { type: 'activity.tool.closed', executionId: `x${sequence}`, tool, argumentsJson: JSON.stringify(args), status: 'success' } });
  };
  for (let index = 0; index < 150; index++) {
    call('workspace_edit', { path: `src/f${index}.ts`, old_text: 'a', new_text: 'b' });
    call('tst_read', { path: `src/f${index}.ts` });
  }
  const items = state.m1.items;
  const edits = items.filter((item) => item.tool === 'workspace_edit');
  const reads = items.filter((item) => item.tool === 'tst_read');
  assert.equal(edits.length, 150, 'every edit survives');
  assert.equal(reads.length, 40, 'the latest other items still show');
  assert.equal(reads.at(-1).id, `x${sequence}`);
  assert.equal(collectTurnDiff(items).files.length, 150, 'the diff of the turn has every file');
});

test('readProjectGitDiff reports uncommitted changes, untracked files, and branch diffs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cuppet-git-diff-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nonGit = await readProjectGitDiff(dir, { scope: 'uncommitted' });
  assert.equal(nonGit.available, false);

  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@cuppet.local');
  git('config', 'user.name', 'Cuppet Test');
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src/a.ts'), 'export const v = 1;\n');
  git('add', 'src/a.ts');
  git('commit', '-m', 'init');

  git('checkout', '-b', 'feature/ui');
  await writeFile(join(dir, 'src/a.ts'), 'export const v = 2;\n');
  git('add', 'src/a.ts');
  git('commit', '-m', 'bump v');

  await writeFile(join(dir, 'src/a.ts'), 'export const v = 3;\n');
  await writeFile(join(dir, 'src/untracked.ts'), 'export const fresh = true;\n');

  const uncommitted = await readProjectGitDiff(dir, { scope: 'uncommitted' });
  assert.equal(uncommitted.available, true);
  assert.equal(uncommitted.branch, 'feature/ui');
  assert.ok(uncommitted.files.some((f) => f.path === 'src/a.ts' && f.status === 'modified'));
  assert.ok(uncommitted.files.some((f) => f.path === 'src/untracked.ts' && f.status === 'added'));
  assert.match(uncommitted.rawDiff, /\+export const fresh = true;/);

  const branch = await readProjectGitDiff(dir, { scope: 'branch' });
  assert.equal(branch.available, true);
  assert.equal(branch.baseBranch, 'main');
  assert.ok(branch.files.some((f) => f.path === 'src/a.ts'));
  assert.match(branch.rawDiff, /-export const v = 1;/);
  assert.match(branch.rawDiff, /\+export const v = 3;/);
});

test('both Git scopes retain the leading patch and the full file list after patch overflow', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cuppet-git-overflow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main');
  await writeFile(join(dir, 'large.txt'), 'original\n');
  await writeFile(join(dir, 'smaller.txt'), 'before\n');
  git('add', '.');
  git('-c', 'user.email=test@cuppet.local', '-c', 'user.name=Cuppet Test', 'commit', '-m', 'init');
  git('checkout', '-b', 'feature');

  const repeated = `${'界'.repeat(1999)}\n`;
  const changed = `first new line\n${repeated.repeat(700)}last new line\n`;
  assert.ok(Buffer.byteLength(changed) > 2 * GIT_DIFF_MAX_BYTES);
  await writeFile(join(dir, 'large.txt'), changed);
  await writeFile(join(dir, 'smaller.txt'), 'after\n');
  await writeFile(join(dir, 'untracked.txt'), 'untracked\n');

  for (const scope of ['uncommitted', 'branch']) {
    const diff = await readProjectGitDiff(dir, { scope });
    assert.equal(diff.error, null, scope);
    assert.equal(diff.truncated, true, scope);
    assert.match(diff.rawDiff, /\+first new line\n/, scope);
    assert.ok(diff.rawDiff.endsWith(`+${repeated}`), 'truncated patches end at a complete line');
    assert.ok(Buffer.byteLength(diff.rawDiff) <= GIT_DIFF_MAX_BYTES, scope);
    assert.doesNotMatch(diff.rawDiff, /last new line|\uFFFD/, scope);
    assert.deepEqual(diff.files.map((file) => file.path), scope === 'branch'
      ? ['large.txt', 'smaller.txt']
      : ['large.txt', 'smaller.txt', 'untracked.txt']);
  }
});

test('a staged patch at the Git byte cap is complete until another patch has to be omitted', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cuppet-git-cap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main');
  const path = join(dir, 'staged.txt');
  await writeFile(path, 'beginning\nx\n');
  git('add', 'staged.txt');
  const length = git('diff', '--cached').length;
  await writeFile(path, `beginning\n${'x'.repeat(1 + GIT_DIFF_MAX_BYTES - length)}\n`);
  git('add', 'staged.txt');

  const complete = await readProjectGitDiff(dir);
  assert.equal(Buffer.byteLength(complete.rawDiff), GIT_DIFF_MAX_BYTES);
  assert.equal(complete.truncated, false);

  await writeFile(join(dir, 'untracked.txt'), 'untracked\n');
  const truncated = await readProjectGitDiff(dir);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.rawDiff, complete.rawDiff);
  assert.deepEqual(truncated.files.map((file) => file.path), ['staged.txt', 'untracked.txt']);
});

test('untracked text previews report omitted lines while binary entries keep their markers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cuppet-git-untracked-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  await writeFile(join(dir, 'binary.bin'), Buffer.alloc(128 * 1024));
  const binaryOnly = await readProjectGitDiff(dir);
  assert.equal(binaryOnly.truncated, false);
  assert.match(binaryOnly.rawDiff, /Binary files/);

  await writeFile(join(dir, 'large.txt'), `beginning\n${'another line\n'.repeat(6000)}omitted tail\n`);
  await writeFile(join(dir, 'single-line.txt'), 'x'.repeat(100_000));
  await writeFile(join(dir, 'small.txt'), 'complete text\n');
  const diff = await readProjectGitDiff(dir);
  assert.equal(diff.error, null);
  assert.equal(diff.truncated, true);
  assert.match(diff.rawDiff, /\+beginning\n/);
  assert.match(diff.rawDiff, /\+complete text/);
  assert.doesNotMatch(diff.rawDiff, /omitted tail|\+x{20}/);
  assert.deepEqual(diff.files.map((file) => file.path), ['binary.bin', 'large.txt', 'single-line.txt', 'small.txt']);
});

test('draft chats expose the Git diff scope button in ChangesTab', () => {
  const html = renderTab({ session: null, projectId: 'p1' });
  assert.match(html, />Git</);
  assert.match(html, /No files changed in this chat yet/);
});
