import assert from 'node:assert/strict';
import test from 'node:test';
import { diffStatusLetter, diffTotals, formatHunkText, mergeParsedFiles, parseDiff } from '../src/renderer/react/diff-parse.ts';
import { highlightCodeLines, splitHighlightedHtmlLines } from '../src/renderer/react/markdown.ts';

const summary = (files) => files.map(({ path, oldPath, status, binary, additions, deletions }) => ({ path, ...(oldPath ? { oldPath } : {}), status, binary, additions, deletions }));

test('added, deleted and modified files take their status from the headers, not from line counts', () => {
  const raw = [
    '--- /dev/null', '+++ b/src/new.ts', '@@ -0,0 +1,2 @@', '+one', '+two',
    '--- a/src/old.ts', '+++ /dev/null', '@@ -1,1 +0,0 @@', '-gone',
    '--- a/src/grow.ts', '+++ b/src/grow.ts', '@@ -3,1 +3,2 @@', ' keep', '+added',
  ].join('\n');
  assert.deepEqual(summary(parseDiff(raw)), [
    { path: 'src/new.ts', status: 'added', binary: false, additions: 2, deletions: 0 },
    { path: 'src/old.ts', status: 'deleted', binary: false, additions: 0, deletions: 1 },
    // Lines were only added, but the file already existed.
    { path: 'src/grow.ts', status: 'modified', binary: false, additions: 1, deletions: 0 },
  ]);
  const grow = parseDiff(raw)[2];
  assert.deepEqual(grow.lines.map((line) => [line.type, line.oldNum ?? null, line.newNum ?? null]), [
    ['hunk', null, null], ['ctx', 3, 3], ['add', null, 4],
  ]);
});

test('git renames keep the old path, with or without content changes', () => {
  const raw = [
    'diff --git a/docs/old name.md b/docs/new name.md', 'similarity index 90%', 'rename from docs/old name.md', 'rename to docs/new name.md',
    '--- a/docs/old name.md', '+++ b/docs/new name.md', '@@ -1 +1 @@', '-Title', '+New title',
    'diff --git a/a.txt b/b.txt', 'similarity index 100%', 'rename from a.txt', 'rename to b.txt',
  ].join('\n');
  assert.deepEqual(summary(parseDiff(raw)), [
    { path: 'docs/new name.md', oldPath: 'docs/old name.md', status: 'renamed', binary: false, additions: 1, deletions: 1 },
    { path: 'b.txt', oldPath: 'a.txt', status: 'renamed', binary: false, additions: 0, deletions: 0 },
  ]);
  assert.equal(diffStatusLetter('renamed'), 'R');
});

test('binary entries are flagged and never parsed as text', () => {
  const raw = [
    'diff --git a/assets/logo.png b/assets/logo.png', 'new file mode 100644', 'index 0000000..1b2c3d4', 'Binary files /dev/null and b/assets/logo.png differ',
    'diff --git a/assets/icon.ico b/assets/icon.ico', 'index 1111111..2222222 100644', 'GIT binary patch', 'literal 12', 'zcmZ?wbhEHbRA2y',
    'diff --git a/gone.bin b/gone.bin', 'deleted file mode 100644', 'Binary files a/gone.bin and /dev/null differ',
  ].join('\n');
  assert.deepEqual(summary(parseDiff(raw)), [
    { path: 'assets/logo.png', status: 'added', binary: true, additions: 0, deletions: 0 },
    { path: 'assets/icon.ico', status: 'modified', binary: true, additions: 0, deletions: 0 },
    { path: 'gone.bin', status: 'deleted', binary: true, additions: 0, deletions: 0 },
  ]);
  assert.ok(parseDiff(raw).every((file) => file.lines.length === 0));
});

test('a deleted line that starts with "-- " stays inside its hunk', () => {
  const raw = ['--- a/schema.sql', '+++ b/schema.sql', '@@ -1,2 +1,1 @@', '--- old comment', ' SELECT 1;'].join('\n');
  const files = parseDiff(raw);
  assert.equal(files.length, 1);
  assert.deepEqual(summary(files), [{ path: 'schema.sql', status: 'modified', binary: false, additions: 0, deletions: 1 }]);
  assert.equal(files[0].lines[1].text, '-- old comment');
});

test('tool output preambles, timestamps and quoted paths are handled', () => {
  const raw = [
    'TST EDIT BATCH PREPARED (no files written)', 'paths: src/a.ts', '',
    '--- a/src/a.ts\t2026-01-01 00:00:00', '+++ b/src/a.ts\t2026-01-01 00:00:01', '@@ -1,1 +1,1 @@', '-x', '+y',
    'diff --git "a/with space.txt" "b/with space.txt"', '--- "a/with space.txt"', '+++ "b/with space.txt"', '@@ -1 +1 @@', '-a', '+b',
  ].join('\n');
  assert.deepEqual(parseDiff(raw).map((file) => file.path), ['src/a.ts', 'with space.txt']);
});

test('repeated sections for one file merge in order, and the file list fills gaps', () => {
  const raw = [
    '--- /dev/null', '+++ b/notes.md', '@@ -0,0 +1,1 @@', '+first',
    '--- a/notes.md', '+++ b/notes.md', '@@ -1,1 +1,2 @@', ' first', '+second',
  ].join('\n');
  const files = parseDiff(raw, [
    { path: 'notes.md', status: 'modified' },
    { path: 'opaque.txt', status: 'added' },
    { path: 'own-diff.txt', diff: '--- a/own-diff.txt\n+++ b/own-diff.txt\n@@ -1 +1 @@\n-a\n+b' },
  ]);
  assert.deepEqual(summary(files), [
    { path: 'notes.md', status: 'added', binary: false, additions: 2, deletions: 0 },
    { path: 'opaque.txt', status: 'added', binary: false, additions: 0, deletions: 0 },
    { path: 'own-diff.txt', status: 'modified', binary: false, additions: 1, deletions: 1 },
  ]);
  assert.deepEqual(diffTotals(files), { additions: 3, deletions: 1 });
  const base = { path: 'f', binary: false, lines: [], additions: 0, deletions: 0, raw: '' };
  assert.equal(mergeParsedFiles({ ...base, status: 'added' }, { ...base, status: 'deleted' }).status, 'deleted');
  assert.equal(mergeParsedFiles({ ...base, status: 'deleted' }, { ...base, status: 'added' }).status, 'modified');
});

test('synthetic hunk headers are hidden and real ones are kept', () => {
  assert.equal(formatHunkText('@@ -1,2 +1,3 @@ function main()'), '@@ -1,2 +1,3 @@ function main()');
  for (const header of ['@@ edit @@', '@@ apply @@', '@@ checked whole-file projection @@', '']) assert.equal(formatHunkText(header), null, header);
  assert.equal(formatHunkText('@@ replace_node @@'), 'replace_node');
});

test('multi-line syntax highlighting splits cleanly per line with balanced spans', () => {
  const lines = highlightCodeLines(['/* line 1', 'line 2 */', 'const x = 1;'], 'src/demo.ts');
  assert.ok(lines);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /<span class="hljs-comment">\/\* line 1<\/span>/);
  assert.match(lines[1], /^<span class="hljs-comment">line 2 \*\/<\/span>$/);
  assert.match(lines[2], /hljs-keyword/);

  const balanced = splitHighlightedHtmlLines('<span class="hljs-string">"a\nb"</span>');
  assert.deepEqual(balanced, [
    '<span class="hljs-string">"a</span>',
    '<span class="hljs-string">b"</span>',
  ]);
});
