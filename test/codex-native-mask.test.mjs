import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBashResult, splitCommandChain } from '../src/runtime/codex-native-mask.mjs';
import { applyCodexChunks, identityPatch, parseCodexPatch } from '../src/runtime/execution/codex-patch.mjs';

const source = 'function a() {\n  return 1;\n}\n\nfunction b() {\n  return 2;\n}\n';

test('applies update chunks with context, anchors and several hunks', () => {
  const files = parseCodexPatch([
    '*** Begin Patch',
    '*** Update File: src/x.js',
    '@@ function a() {',
    '-  return 1;',
    '+  return 10;',
    '@@',
    ' function b() {',
    '-  return 2;',
    '+  return 20;',
    ' }',
    '*** End Patch',
  ].join('\n'));
  assert.equal(files.length, 1);
  assert.equal(files[0].kind, 'update');
  assert.equal(applyCodexChunks(source, files[0].chunks), source.replace('return 1;', 'return 10;').replace('return 2;', 'return 20;'));
});

test('first chunk may omit its @@ header and trailing whitespace is tolerated', () => {
  const files = parseCodexPatch('*** Begin Patch\n*** Update File: x.js\n-  return 1;   \n+  return 3;\n*** End Patch');
  assert.equal(applyCodexChunks(source, files[0].chunks), source.replace('return 1;', 'return 3;'));
});

test('end-of-file chunks match at the end, pure additions append', () => {
  const eof = parseCodexPatch('*** Begin Patch\n*** Update File: x.js\n@@\n }\n+// end\n*** End of File\n*** End Patch');
  assert.equal(applyCodexChunks(source, eof[0].chunks), `${source}// end\n`);
  const add = parseCodexPatch('*** Begin Patch\n*** Update File: x.js\n@@\n+tail\n*** End Patch');
  assert.equal(applyCodexChunks('a\n', add[0].chunks), 'a\ntail\n');
});

test('a chunk that does not match returns null so Codex reports its own error', () => {
  const files = parseCodexPatch('*** Begin Patch\n*** Update File: x.js\n-not there\n+x\n*** End Patch');
  assert.equal(applyCodexChunks(source, files[0].chunks), null);
  assert.equal(parseCodexPatch('not a patch'), null);
});

test('add, delete and move sections are parsed', () => {
  const files = parseCodexPatch('*** Begin Patch\n*** Add File: n.txt\n+one\n+two\n*** Delete File: old.txt\n*** Update File: a.txt\n*** Move to: b.txt\n@@\n-x\n+y\n*** End Patch');
  assert.deepEqual(files.map((file) => file.kind), ['add', 'delete', 'update']);
  assert.equal(files[0].content, 'one\ntwo\n');
  assert.equal(files[2].moveTo, 'b.txt');
});

test('identity patch rewrites applied files with their current bytes and passes other sections through', () => {
  const files = parseCodexPatch('*** Begin Patch\n*** Add File: n.txt\n+one\n*** Update File: x.js\n@@\n-  return 1;\n+  return 9;\n*** Delete File: gone.txt\n*** End Patch');
  const next = applyCodexChunks(source, files[1].chunks);
  const applied = new Map([[files[0], 'one\n'], [files[1], next]]);
  const identity = parseCodexPatch(identityPatch(files, applied));
  assert.deepEqual(identity.map((file) => [file.kind, file.path]), [['add', 'n.txt'], ['update', 'x.js'], ['delete', 'gone.txt']]);
  assert.equal(identity[0].content, 'one\n');
  assert.equal(applyCodexChunks(next, identity[1].chunks), next);
});

test('splits top-level && / ; chains and refuses anything splitting would change', () => {
  assert.deepEqual(splitCommandChain("git status --short && cat package.json && rg -n 'a|b' src; npm test 2>&1 | tail -5"), [
    { command: 'git status --short', op: null },
    { command: 'cat package.json', op: '&&' },
    { command: "rg -n 'a|b' src", op: '&&' },
    { command: 'npm test 2>&1 | tail -5', op: ';' },
  ]);
  assert.deepEqual(splitCommandChain('cd src && ls'), [{ command: 'cd src', op: null }, { command: 'ls', op: '&&' }]);
  assert.equal(splitCommandChain('cat a.txt'), null);
  assert.equal(splitCommandChain("echo 'x && y'"), null);
  for (const command of ['a || b', 'a & b', '(cd x && ls)', 'a && $(b)', 'a && `b`', 'cat <<EOF\nx\nEOF', 'export X=1 && b', 'X=1; b', '{ a; b; }', 'a &&', 'for f in test/*.js; do cat "$f"; done', 'if true; then ls; fi', 'while read l; do echo $l; done']) {
    assert.equal(splitCommandChain(command), null, command);
  }
  assert.deepEqual(splitCommandChain('find . -name x -exec rm {} \\; && ls').map((step) => step.command), ['find . -name x -exec rm {} \\;', 'ls']);
});

test('parses ToolRuntime bash output into stdout, stderr and exit status', () => {
  assert.deepEqual(parseBashResult('stdout:\nhello\nexit code: 0'), { stdout: 'hello\n', stderr: '', code: 0 });
  assert.deepEqual(parseBashResult('Tool failed: stdout:\na\nstderr:\nb\nexit code: 2'), { stdout: 'a\n', stderr: 'b\n', code: 2 });
  assert.deepEqual(parseBashResult('stderr:\nnope\nexit code: 127'), { stdout: '', stderr: 'nope\n', code: 127 });
  assert.deepEqual(parseBashResult('exit code: 0'), { stdout: '', stderr: '', code: 0 });
  assert.deepEqual(parseBashResult('permission denied'), { stdout: '', stderr: 'permission denied\n', code: 1 });
});
