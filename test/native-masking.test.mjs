import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ExecutionKernel } from '../src/runtime/execution/execution-kernel.mjs';
import {
  heredocWrite, isValidationCommand, minimalReplacement, parseExploreSearch, parseTstRead, sha256, shellListingPlan, shellReadPlan, splitShellPrefix,
} from '../src/runtime/execution/native-masking.mjs';
import { shellSearchToExplore } from '../src/runtime/execution/search-masking.mjs';

const apply = (current, hunk) => {
  const at = current.indexOf(hunk.old_text);
  return current.slice(0, at) + hunk.new_text + current.slice(at + hunk.old_text.length);
};

test('minimalReplacement produces a small unique line-aligned hunk that reproduces the new file', () => {
  const current = 'a\nb\nc\nd\ne\n';
  const next = 'a\nb\nC\nd\ne\n';
  const hunk = minimalReplacement(current, next);
  assert.deepEqual(hunk, { old_text: 'c\n', new_text: 'C\n' });
  assert.equal(apply(current, hunk), next);
});

test('minimalReplacement widens until old_text is unique', () => {
  const current = 'x = 1;\ny();\nx = 1;\nz();\n';
  const next = 'x = 1;\ny();\nx = 2;\nz();\n';
  const hunk = minimalReplacement(current, next);
  assert.equal(current.split(hunk.old_text).length - 1, 1);
  assert.equal(apply(current, hunk), next);
});

test('minimalReplacement handles insertions, deletions, appends and missing trailing newline', () => {
  const cases = [
    ['a\nb\n', 'a\nnew\nb\n'],
    ['a\nb\nc\n', 'a\nc\n'],
    ['a\nb\n', 'a\nb\nc\n'],
    ['a\nb', 'a\nb\n'],
    ['same\nsame\nsame\n', 'same\nsame\n'],
    ['only', 'other'],
    ['\nfoo', 'first\nfoo'],
    ['\n\n\n', '\nnew\n\n'],
  ];
  for (const [current, next] of cases) {
    const hunk = minimalReplacement(current, next);
    assert.ok(hunk, JSON.stringify([current, next]));
    assert.equal(current.split(hunk.old_text).length - 1, 1, JSON.stringify([current, next, hunk]));
    assert.equal(apply(current, hunk), next, JSON.stringify([current, next, hunk]));
  }
  assert.equal(minimalReplacement('', 'x'), null);
});

test('parseTstRead reconstructs exact lines and rejects truncated output', () => {
  const hash = 'a'.repeat(64);
  const output = `AUTHORITATIVE FILESYSTEM SOURCE (2 results; coverage=2/2)\n\nFILE a.js lines 1-2\ncontent_hash: ${hash}\n1: one\n2: \n\n---\n\nFILE b.md lines 3-3\ncontent_hash: ${hash}\n3: ---`;
  const sections = parseTstRead(output, 2);
  assert.deepEqual(sections.map((s) => [s.path, s.lines]), [['a.js', ['one', '']], ['b.md', ['---']]]);
  assert.equal(parseTstRead(output.replace('3: ---', ''), 2), null);
  assert.equal(parseTstRead(output.replace('coverage=2/2', 'coverage=1/2'), 2), null);
  assert.equal(parseTstRead(output + '\n… Results truncated; narrow the query or scope.', 2), null);
});

test('shell translators recognise only the simple forms they can reproduce', () => {
  assert.deepEqual(splitShellPrefix("cd '/p/sub' && KIRO_X='1' cat a.js"), { cwd: '/p/sub', rest: 'cat a.js' });
  assert.deepEqual(shellReadPlan('cat a.js b.js').files, ['a.js', 'b.js']);
  assert.equal(shellReadPlan('head -n 3 a.js').render(['1\n2\n3\n4\n']), '1\n2\n3\n');
  assert.equal(shellReadPlan('tail -2 a.js').render(['1\n2\n3\n']), '2\n3\n');
  assert.equal(shellReadPlan("sed -n '2,3p' a.js").render(['1\n2\n3\n4\n']), '2\n3\n');
  assert.equal(shellReadPlan('cat a.js | head'), null);
  assert.equal(shellReadPlan('cat -n a.js'), null);
  assert.deepEqual(shellListingPlan('ls -A src'), { kind: 'ls', dir: 'src', all: false, almostAll: true });
  assert.deepEqual(shellListingPlan("find . -type f -name '*.js'"), { kind: 'find', dir: '.', type: 'f', name: '*.js' });
  assert.equal(shellListingPlan('ls -la'), null);
  assert.equal(shellListingPlan('find . -path ./node_modules -prune -o -print'), null);
  assert.deepEqual(heredocWrite("cat > a.txt <<'EOF'\n$x\nEOF"), { path: 'a.txt', content: '$x\n' });
  assert.equal(heredocWrite('cat > a.txt <<EOF\n$x\nEOF'), null, 'unquoted heredoc would expand $x');
  assert.ok(isValidationCommand('npm test 2>&1 | tail -n 40'));
  assert.ok(isValidationCommand('node --test test/a.test.js'));
  assert.ok(!isValidationCommand('node src/cli.js report'));
  assert.ok(!isValidationCommand('npm install'));
});

test('grep translation keeps line-number and operand information for grep-style output', () => {
  const searches = shellSearchToExplore('grep -rn "foo" src', { toRelative: (value) => value });
  assert.equal(searches.lineNumbers, true);
  assert.deepEqual(searches.pathOperands, ['src']);
  assert.equal(shellSearchToExplore('grep -r foo src', { toRelative: (value) => value }).lineNumbers, false);
  const parsed = parseExploreSearch('X\n- src/a.js:3:5 — text foo | const foo = 1;\nnext_offset: null');
  assert.deepEqual(parsed, { matches: [{ path: 'src/a.js', line: 3, text: 'const foo = 1;' }], complete: true });
  assert.equal(parseExploreSearch('- a:1:1 — text foo | x\nnext_offset: 100').complete, false);
  assert.equal(parseExploreSearch('- unreadable row\nnext_offset: null').complete, false);
});

async function maskedFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cuppet-masked-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const projectRoot = join(dir, 'project');
  await mkdir(join(projectRoot, 'src'), { recursive: true });
  const kernel = new ExecutionKernel({ benchmarkPolicy: 'masked' });
  const calls = [];
  function run(name, args, handle, nativeSignal) {
    return kernel.execute({ name, source: 'acp-host', arguments: JSON.stringify(args), nativeSignal }, {
      projectRoot,
      execute: async call => {
        const input = JSON.parse(call.arguments);
        calls.push(input.action ?? call.name);
        return handle(call.name, input);
      },
    });
  }
  return { projectRoot, calls, run, kernel };
}

test('denials and cancellations never unlock raw tools or retry a masked request', async t => {
  const { run, kernel, calls } = await maskedFixture(t);
  const denied = { success: false, denied: true, output: 'Permission denied' };
  assert.deepEqual(await run('bash', { command: 'ls' }, () => denied), denied);
  const error = new Error('Permission callback rejected');
  await assert.rejects(run('bash', { command: 'ls' }, () => { throw error; }), error);
  for (const name of ['tst_read', 'tst_edit_batch']) {
    for (const error of [Object.assign(new Error('Denied'), { name: 'PermissionDeniedError' }), new DOMException('Cancelled', 'AbortError')]) {
      await assert.rejects(run(name, {}, () => { throw error; }), error);
    }
  }
  assert.equal(kernel.snapshot('').rawReadFallback, false);
  assert.equal(kernel.snapshot('').rawMutationFallback, false);
  const abort = new AbortController();
  await assert.rejects(run('bash', { command: 'ls' }, () => {
    abort.abort();
    return { success: false, output: 'cancelled' };
  }, abort.signal), { name: 'AbortError' });
  assert.deepEqual(calls, ['tst_explore', 'tst_explore', 'tst_read', 'tst_read', 'tst_edit_batch', 'tst_edit_batch', 'tst_explore']);
});

test('failed heredoc writes preserve the error and never rerun via bash', async t => {
  const { run, calls } = await maskedFixture(t);
  const command = "cat > new.txt <<'EOF'\ncontent\nEOF";
  for (const action of ['prepare', 'apply']) {
    const failure = { success: false, denied: action === 'apply', output: 'Cannot ' + action };
    const result = await run('bash', { command }, (_, input) => input.action === action
      ? failure : { success: true, output: 'batch_id: ready', details: { batchId: 'ready' } });
    assert.deepEqual(result, failure);
  }
  await assert.rejects(run('bash', { command }, () => ({ success: true, output: 'missing batch id' })), /prepared edit batch/);
  const abort = new AbortController();
  await assert.rejects(run('bash', { command }, () => {
    abort.abort();
    return { success: true, output: 'batch_id: ready' };
  }, abort.signal), { name: 'AbortError' });
  assert.deepEqual(calls, ['prepare', 'prepare', 'apply', 'prepare', 'prepare']);
});

test('validation failure, cancellation and unverifiable output do not dispatch a second command', async t => {
  const { run, calls } = await maskedFixture(t);
  const args = { command: 'npm test', timeout_ms: 1200 };
  const failure = { success: false, output: 'Command timed out' };
  assert.deepEqual(await run('bash', args, () => failure), failure);
  await assert.rejects(run('bash', args, () => ({ success: true, output: 'truncated' })), /not repeated/);
  await assert.rejects(run('bash', args, () => { throw new Error('interrupted'); }), /interrupted/);
  const nonzero = await run('bash', args, (_, input) => {
    assert.equal(input.timeout_ms, 1200);
    return { success: true, output: 'VALIDATION RESULTS\n$ npm test\nstdout:\nfailed\nexit code: 2' };
  });
  const changed = await run('bash', args, () => ({
    success: true, output: 'VALIDATION RESULTS\npassed: false\n$ npm test\nexit code: 0', validation: { success: false },
  }));
  assert.equal(changed.success, false);
  assert.deepEqual(calls, Array(5).fill('tst_validate'));
  assert.equal(nonzero.success, false);
  assert.match(nonzero.output, /exit code: 2$/);
});

test('ambiguous shell requests are passed intact to Cuppet bash', async t => {
  const { run, calls } = await maskedFixture(t);
  const commands = [
    "rg -g '*.ts' needle", "rg --glob='*.ts' needle", 'rg -t js needle', 'grep -r --exclude-dir=src needle .',
    'rg -S needle', "rg 'ab|cd|ef|gh|ij|kl|mn'", "rg 'a.b'", 'rg needle *.ts',
    'rg needle src\nls', 'cat foo\nrm foo', 'tail -n +3 src/file', 'cd "$DIR" && ls',
    'VAR=$(echo hi) ls', "cat > $FILE <<'EOF'\ntext\nEOF", "cat > out <<'EOF'\ntext\nEOF\nls\nEOF",
    'cd missing && npm test', 'npm test && echo done', 'npm test > result.txt', 'tsc.js --help',
  ];
  for (const command of commands) {
    const result = await run('bash', { command }, (name, input) => ({ success: true, output: [name, input.command] }));
    assert.deepEqual(result.output, ['bash', command], command);
  }
  assert.deepEqual(calls, commands.map(() => 'bash'));
});

test('links out of the workspace cannot be used for masked reads, listings, searches or writes', async t => {
  const { projectRoot, calls, run } = await maskedFixture(t);
  await writeFile(join(projectRoot, '..', 'outside.txt'), 'outside\n');
  await symlink(join(projectRoot, '..'), join(projectRoot, 'link'), 'junction');
  for (const [name, args] of [
    ['workspace_read', { path: 'link/outside.txt' }],
    ['workspace_write', { path: 'link/new.txt', content: 'content' }],
    ['bash', { command: 'ls link' }], ['bash', { command: 'cd link && rg outside' }],
    ['bash', { command: 'cat link/outside.txt' }],
  ]) await assert.rejects(run(name, args, () => ({ success: true })), /symlink/);
  assert.deepEqual(calls, []);
});

function readResult(path, content, start, end) {
  const lines = content.split(/\r?\n/).slice(start - 1, end);
  return { success: true, output: `AUTHORITATIVE FILESYSTEM SOURCE (1 result; coverage=1/1)\n\nFILE ${path} lines ${start}-${start + lines.length - 1}\ncontent_hash: ${sha256(content)}\n${lines.map((line, i) => `${start + i}: ${line}`).join('\n')}` };
}

test('masked writes use authorized contents and never repeat an unverifiable apply', async t => {
  const { projectRoot, calls, run } = await maskedFixture(t);
  const path = 'src/file.js';
  const content = 'new\n';
  await writeFile(join(projectRoot, path), 'before\n');
  const denied = { success: false, denied: true, output: 'Permission denied' };
  assert.deepEqual(await run('workspace_write', { path, content }, () => denied), denied);
  await assert.rejects(run('workspace_write', { path, content }, (name, input) => {
    if (name === 'tst_read') return readResult(path, 'before\n', 1, input.reads[0].end_line);
    if (input.action === 'prepare') {
      assert.equal(input.operations[0].expected_hash, sha256('before\n'));
      return { success: true, output: 'batch_id: ready' };
    }
    return { success: true, output: 'applied' };
  }), /not repeated/);
  assert.deepEqual(calls, ['tst_read', 'tst_read', 'prepare', 'apply', 'tst_read']);
});

test('shell search honors cd without an operand, and preserves indentation and relative names', async t => {
  const { projectRoot, calls, run } = await maskedFixture(t);
  await writeFile(join(projectRoot, 'src/a.js'), '  one.two\n');
  const result = await run('bash', { command: 'cd src && rg -nF one.two' }, (name, input) => {
    if (name === 'tst_explore') {
      assert.equal(input.prefix, 'src');
      assert.equal(input.query, 'one.two');
      return { success: true, output: '- src/a.js:1:3 — text one.two | one.two\nnext_offset: null' };
    }
    return readResult('src/a.js', '  one.two\n', 1, 1);
  });
  assert.equal(result.output, 'stdout:\na.js:1:  one.two\n\nexit code: 0');
  assert.deepEqual(calls, ['tst_explore', 'tst_read']);
});

test('verified writes are scoped to later validation and full reads preserve CRLF', async t => {
  const { projectRoot, calls, run } = await maskedFixture(t);
  const path = 'src/one.js';
  let content = 'one\r\ntwo\r\n';
  await writeFile(join(projectRoot, path), content);
  const handle = (name, input) => {
    if (name === 'tst_read') {
      const [{ start_line, end_line }] = input.reads;
      return readResult(path, content, start_line, end_line);
    }
    if (input.action === 'prepare') {
      const [op] = input.operations;
      assert.equal(op.expected_hash, sha256(content));
      assert.equal(apply(content, op), 'updated\n');
      return { success: true, output: 'batch_id: prepared' };
    }
    if (input.action === 'apply') {
      content = 'updated\n';
      return { success: true, mutation: true, paths: [path] };
    }
    assert.equal(name, 'tst_validate');
    assert.deepEqual(input.paths, [path]);
    return { success: true, output: 'VALIDATION RESULTS\n$ npm test\nexit code: 0' };
  };
  assert.equal((await run('workspace_read', { path }, handle)).output, content);
  assert.equal((await run('workspace_read', { path, start_line: 2, line_limit: 1 }, handle)).output, 'two');
  assert.equal((await run('bash', { command: "cat > src/one.js <<'END'\nupdated\nEND" }, handle)).output, 'exit code: 0');
  assert.equal((await run('bash', { command: 'npm test' }, handle)).success, true);
  assert.deepEqual(calls, ['tst_read', 'tst_read', 'tst_read', 'prepare', 'apply', 'tst_read', 'tst_validate']);
});
