import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ExecutionKernel } from '../src/runtime/execution/execution-kernel.mjs';
import { sha256 } from '../src/runtime/execution/native-masking.mjs';
import { executeOpenCodeNativeTool } from '../src/runtime/opencode-native-mask.mjs';

const ok = (output, extra = {}) => ({ success: true, output, ...extra });
const denied = { success: false, denied: true, output: 'Permission denied' };

async function fixture(t, handle, { masked = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cuppet-open-code-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const projectRoot = join(dir, 'project');
  await mkdir(join(projectRoot, 'src'), { recursive: true });
  await writeFile(join(projectRoot, 'src/a.js'), 'one\ntwo\nthree\n');
  const calls = [];
  const kernel = new ExecutionKernel({ benchmarkPolicy: 'masked' });
  const inner = async (call) => {
    const args = JSON.parse(call.arguments);
    calls.push({ name: call.name, args });
    const result = await handle?.(call.name, args);
    if (result) return result;
    if (call.name === 'tst_read') {
      const { path, start_line: start, end_line: end } = args.reads?.[0] ?? args;
      const content = await readFile(join(projectRoot, path), 'utf8');
      const lines = content.split(/\r?\n/).slice(start - 1, end);
      return ok(`AUTHORITATIVE FILESYSTEM SOURCE (1 result; coverage=1/1)\n\nFILE ${path} lines ${start}-${start + lines.length - 1}\ncontent_hash: ${sha256(content)}\n${lines.map((line, i) => `${start + i}: ${line}`).join('\n')}`);
    }
    if (call.name === 'tst_edit_batch') return args.action === 'prepare'
      ? ok('batch_id: from-preparation', { details: { batchId: 'from-preparation' } })
      : ok('applied', { mutation: true, paths: ['src/a.js'] });
    throw new Error(`Unexpected call to ${call.name}`);
  };
  const execute = (call) => {
    assert.equal(call.source, 'acp-host');
    assert.match(call.id, /^opencode_mask_\d+$/);
    return masked ? kernel.execute(call, { projectRoot, execute: inner }) : inner(call);
  };
  const run = (tool, args, signal) => executeOpenCodeNativeTool({ tool, args, projectRoot, execute, signal });
  return { run, projectRoot, calls, kernel };
}

test('OpenCode read preserves one-based ranges and native line labels through masked tst_read', async (t) => {
  const { projectRoot, run, calls } = await fixture(t);
  const page = await run('read', { path: join(projectRoot, 'src/a.js'), offset: 2, limit: 1 });
  assert.equal(page.output, 'Read file src/a.js, lines 2-2\n2: two\n[Output truncated. Continue reading with offset: 3]');
  assert.equal(page.nativeOutput.type, 'text-page');
  assert.equal(page.nativeOutput.next, 3);
  assert.equal(page.nativeOutput.content, 'two');
  assert.equal((await run('read', { path: 'src/a.js' })).output, 'Read file src/a.js, lines 1-3\n1: one\n2: two\n3: three');
  assert.deepEqual(calls.map(c => c.name), ['tst_read', 'tst_read']);
  assert.equal(calls[0].args.reads[0].start_line, 2);
  assert.equal((await run('read', { path: 'src/a.js', offset: 0 })).success, false);
  assert.equal((await run('read', { path: 'photo.jpg' })).success, false);
  assert.equal(calls.length, 2);
});

test('a blank line after a read page is distinct from a final newline', async t => {
  const { run, projectRoot } = await fixture(t);
  await writeFile(join(projectRoot, 'src/a.js'), 'one\n\nthree\n');
  const page = offset => run('read', { path: 'src/a.js', offset, limit: 1 });
  assert.equal((await page(1)).nativeOutput.next, 2);
  const middle = await page(2);
  assert.equal(middle.nativeOutput.content, '');
  assert.equal(middle.nativeOutput.next, 3);
  assert.equal((await page(3)).nativeOutput.truncated, false);
  assert.equal((await page(4)).success, false);
});

test('OpenCode directory read uses a masked listing with offset and limit', async (t) => {
  const { run, projectRoot, calls } = await fixture(t, name => name === 'tst_explore' && ok('- src/a.js\nnext_offset: null'));
  await writeFile(join(projectRoot, 'src/b.txt'), 'b');
  await writeFile(join(projectRoot, 'src/c.txt'), 'c');
  const page = await run('read', { path: 'src', offset: 2, limit: 1 });
  assert.equal(page.output, 'Read directory src, entries 2-2\nb.txt\n[Output truncated. Continue reading with offset: 3]');
  assert.deepEqual(page.nativeOutput.entries, [{ path: 'src/b.txt', type: 'file' }]);
  assert.equal(page.nativeOutput.next, 3);
  assert.equal(calls[0].args.mode, 'tree');
});

test('OpenCode grep and glob filter TST pages by directory, pattern, case, and limit', async (t) => {
  const { run, calls, projectRoot } = await fixture(t, (name, args) => {
    if (name !== 'tst_explore') return;
    if (args.mode === 'search') return ok('- src/a.js:2:1 — text TWO | two\n- src/b.txt:2:2 — text TWO | TWO\nnext_offset: null');
    return ok(args.offset === 0 ? '- src/.hidden.js\n- src/other.md\nnext_offset: 2' : '- src/a.js\n- src/nested/b.ts\nnext_offset: null');
  });
  const grep = await run('grep', { path: 'src', pattern: 'TWO', literal: true, include: '*.{js,ts}', caseSensitive: false });
  assert.equal(grep.output, `Found 1 matches\n${join(projectRoot, 'src/a.js')}:\n  Line 2: two`);
  assert.equal(calls[0].args.query, 'TWO');
  assert.equal(calls[0].args.case_sensitive, false);
  assert.equal(calls[0].args.search_mode, 'text');
  const glob = await run('glob', { path: 'src', pattern: '**/*.{js,ts}', limit: 1 });
  assert.equal(glob.output.split('\n')[0], join(projectRoot, 'src/a.js'));
  assert.match(glob.output, /truncated/);
  assert.doesNotMatch(glob.output, /hidden|b\.ts/);
  assert.deepEqual(calls.slice(1).map(c => [c.name, c.args.prefix, c.args.offset]), [['tst_explore', 'src', 0], ['tst_explore', 'src', 2]]);
});

test('regex grep is quoted and sent only through Cuppet shell, including no-match and permission errors', async (t) => {
  let answer = { success: false, output: 'Tool failed: exit code: 1' };
  const { run, calls, projectRoot } = await fixture(t, () => answer);
  const args = { pattern: "a'.*$(touch nope)", include: '*.js', path: 'src' };
  assert.equal((await run('grep', args)).output, 'No matches found');
  assert.equal(calls[0].name, 'bash');
  if (process.platform !== 'win32') assert.ok(calls[0].args.command.includes("'a'\\''.*$(touch nope)'"));
  answer = denied;
  assert.deepEqual(await run('grep', args), denied);
  assert.deepEqual(calls.map(c => c.name), ['bash', 'bash']);
  for (const failure of ['Tool failed: stderr:\nerror\nexit code: 1', 'Tool failed: exit code: 2', 'Tool failed: command timed out']) {
    answer = { success: false, output: failure };
    assert.deepEqual(await run('grep', args), answer);
  }
  const hit = { path: { text: join(projectRoot, 'src/a.js') }, line_number: 2, absolute_offset: 4,
    lines: { text: 'two\n' }, submatches: [{ match: { text: 'two' }, start: 0, end: 3 }] };
  answer = ok(`stdout:\n${JSON.stringify({ type: 'match', data: hit })}\n\nexit code: 0`);
  const matches = await run('grep', { pattern: 't.o', path: 'src' });
  assert.equal(matches.nativeOutput[0].offset, 4);
  assert.deepEqual(matches.nativeOutput[0].submatches, [{ text: 'two', start: 0, end: 3 }]);
});

test('OpenCode edit preserves BOM, CRLF, literal replacement text, and a base hash', async (t) => {
  const { run, calls, projectRoot } = await fixture(t);
  const before = '\uFEFFfoo\r\nfoo\r\n';
  await writeFile(join(projectRoot, 'src/a.js'), before);
  const args = { path: 'src/a.js', oldString: 'foo\n', newString: '$&\n' };
  assert.match((await run('edit', args)).output, /2 matches/);
  assert.equal((await run('edit', { ...args, replaceAll: true })).output, 'Edited src/a.js (2 replacements)');
  assert.deepEqual(calls.map(c => c.name), ['tst_read', 'tst_read', 'tst_edit_batch', 'tst_edit_batch']);
  const [op] = calls[2].args.operations;
  assert.equal(op.expected_hash, sha256(before));
  assert.equal(before.replace(op.old_text, () => op.new_text), '\uFEFF$&\r\n$&\r\n');
  assert.deepEqual(calls[3].args, { action: 'apply', batch_id: 'from-preparation' });
});

test('OpenCode write creates or updates with exactly one prepare/apply sequence', async (t) => {
  const { run, calls } = await fixture(t);
  assert.equal((await run('write', { path: 'nested/new.txt', content: '' })).output, 'Created file successfully: nested/new.txt');
  assert.deepEqual(calls[0].args.operations, [{ op: 'create_file', path: 'nested/new.txt', content: '' }]);
  assert.equal((await run('write', { path: 'src/a.js', content: 'one\nnew\nthree\n' })).output, 'Wrote file successfully: src/a.js');
  assert.equal(calls[3].args.operations[0].old_text, 'two\n');
  assert.deepEqual(calls.map(c => c.args.action), ['prepare', 'apply', undefined, 'prepare', 'apply']);
});

test('OpenCode patch prepares all files together and rejects unsupported, duplicate, or unmatched hunks before any write', async (t) => {
  const { run, calls } = await fixture(t);
  const patch = body => run('patch', { patchText: `*** Begin Patch\n*** Add File: new.txt\n+new\n${body}\n*** End Patch` });
  for (const body of ['*** Delete File: old.txt', '*** Update File: src/a.js\n*** Move to: b.js\n-one\n+x', '*** Update File: src/a.js\n-missing\n+x', '*** Add File: ./new.txt\n+oops']) {
    assert.equal((await patch(body)).success, false);
  }
  assert.ok(calls.every(c => c.name === 'tst_read'));
  const result = await patch('*** Update File: src/a.js\n@@\n-two\n+second');
  assert.equal(result.output, 'Success. Updated the following files:\nA new.txt\nM src/a.js');
  assert.deepEqual(calls.at(-2).args.operations.map(o => [o.op, o.path]), [['create_file', 'new.txt'], ['replace_text', 'src/a.js']]);
  assert.equal(calls.at(-1).args.action, 'apply');
});

test('OpenCode fails closed on truncated reads, denied batches and cancellation between prepare and apply', async (t) => {
  const abort = new AbortController();
  let phase = 'bad-read';
  const { run, calls } = await fixture(t, (name, args) => {
    if (phase === 'bad-read') return ok('AUTHORITATIVE FILESYSTEM SOURCE (1 result; coverage=1/1)\n\nFILE src/a.js lines 1-1\ncontent_hash: ' + '0'.repeat(64) + '\n1: truncated');
    if (phase === 'abort' && args.action === 'prepare') abort.abort();
    if (phase === args.action) return denied;
  });
  const args = { path: 'src/a.js', content: 'new' };
  assert.equal((await run('write', args)).success, false);
  for (phase of ['prepare', 'apply']) assert.deepEqual(await run('write', args), denied);
  phase = 'abort';
  await assert.rejects(run('write', args, abort.signal), { name: 'AbortError' });
  assert.deepEqual(calls.map(c => c.args.action ?? c.name), ['tst_read', 'tst_read', 'prepare', 'tst_read', 'prepare', 'apply', 'tst_read', 'prepare']);
});

test('OpenCode shell routes validation, ordinary commands and background jobs through Cuppet', async (t) => {
  const { run, calls, projectRoot } = await fixture(t, (name, args) => {
    if (name === 'tst_validate') return ok(`VALIDATION RESULTS\n$ ${args.commands[0]}\nstdout:\npassed\n\nexit code: 0`);
    if (name === 'background_process') return ok('process_id: p1');
    return ok('stdout:\nregular\nexit code: 0');
  });
  assert.equal((await run('shell', { command: 'node --test', workdir: 'src' })).output, 'passed\n');
  assert.ok(calls[0].args.commands[0].includes(join(projectRoot, 'src')));
  assert.equal((await run('shell', { command: 'echo hi', timeout: 3500 })).output, 'regular');
  assert.equal(calls[1].args.timeout_ms, 3500);
  await run('shell', { command: 'npm run dev', background: true });
  assert.deepEqual(calls[2], { name: 'background_process', args: { action: 'start', command: 'npm run dev' } });
  assert.deepEqual(calls.map(c => c.name), ['tst_validate', 'bash', 'background_process']);
});

test('OpenCode refuses path escapes, malformed calls and unknown tools before invoking the host', async (t) => {
  const { run, calls, projectRoot } = await fixture(t);
  await symlink(join(projectRoot, '..'), join(projectRoot, 'outside'), 'junction');
  for (const [tool, args] of [
    ['read', { path: 'outside' }], ['glob', { path: '..', pattern: '*' }], ['grep', { path: 'outside', pattern: 'text' }],
    ['write', { path: 'outside/new.txt', content: '' }], ['write', { path: 'src/a.js' }],
    ['shell', { command: 'pwd', workdir: '..' }], ['shell', { command: '' }],
    ['patch', { patchText: 'invalid' }], ['unknown', {}], ['edit', null],
  ]) assert.equal((await run(tool, args)).success, false, tool);
  assert.equal(calls.length, 0);
});
