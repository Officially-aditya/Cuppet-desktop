import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadModule } from './helpers/load-tsx.mjs';
import { gitIgnoredPaths, isHiddenProjectEntry, listProjectDirectory, normalizeProjectPath, readProjectFilePreview } from '../src/main/project-files.mjs';

const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const source = (name) => new URL(`../src/renderer/react/${name}`, import.meta.url).pathname;
const model = loadModule(source('files-model.ts'));
const { fileLanguage } = loadModule(source('markdown.ts'));
const { FilePreviewBody, createFilesReveal } = loadModule(source('FilesTab.tsx'));

async function project(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'cuppet-files-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'project');
  await mkdir(join(root, 'src', 'lib'), { recursive: true });
  await mkdir(join(root, '.git'));
  await writeFile(join(root, 'src', 'file10.ts'), 'ten');
  await writeFile(join(root, 'src', 'file2.ts'), 'two');
  await writeFile(join(root, 'README.md'), '# hi\n');
  await writeFile(join(root, '.DS_Store'), '');
  await writeFile(join(root, 'Thumbs.db'), '');
  await writeFile(join(root, 'desktop.ini'), '');
  await writeFile(join(dir, 'secret.txt'), 'outside');
  return { dir, root };
}

const noGit = async () => null;
const names = (listing) => listing.entries.map((entry) => `${entry.name}:${entry.kind}`);

test('directory listings put folders first, sort names naturally and hide .git', async (t) => {
  const { root } = await project(t);
  const top = await listProjectDirectory(root, '', { gitIgnored: noGit });
  assert.deepEqual(names(top), ['src:directory', 'README.md:file']);
  assert.equal(top.path, '');
  assert.equal(top.gitAware, false);
  const src = await listProjectDirectory(root, 'src/', { gitIgnored: noGit });
  assert.equal(src.path, 'src');
  assert.deepEqual(src.entries.map((entry) => entry.path), ['src/lib', 'src/file2.ts', 'src/file10.ts']);
  // Case does not matter on NTFS or APFS, so `.GIT` is the same folder as `.git`.
  for (const name of ['.GIT', '.ds_store', 'THUMBS.DB', 'Desktop.ini']) assert.equal(isHiddenProjectEntry(name), true, name);
  assert.equal(isHiddenProjectEntry('.github'), false);
});

test('listings and previews never leave the project, even through symlinks', async (t) => {
  const { dir, root } = await project(t);
  await symlink(join(dir, 'secret.txt'), join(root, 'leak.txt'));
  await symlink(dir, join(root, 'up'));
  await symlink(join(root, 'src'), join(root, 'src-link'));
  const top = await listProjectDirectory(root, '', { gitIgnored: noGit });
  const byName = Object.fromEntries(top.entries.map((entry) => [entry.name, entry]));
  assert.equal(byName['leak.txt'].kind, 'external');
  assert.equal(byName.up.kind, 'external');
  assert.equal(byName['src-link'].kind, 'directory', 'a link that stays inside the project can be browsed');
  assert.equal(byName['src-link'].symlink, true);

  for (const path of ['..', '../', 'src/../..', '/etc', 'C:/Windows', 'up']) {
    await assert.rejects(listProjectDirectory(root, path, { gitIgnored: noGit }), /escapes|Not a folder/, path);
  }
  for (const path of ['../secret.txt', 'leak.txt', 'up/secret.txt', '/etc/hosts']) {
    await assert.rejects(readProjectFilePreview(root, path), /escapes/, path);
  }
  await assert.rejects(listProjectDirectory(root, 'README.md', { gitIgnored: noGit }), /Not a folder/);
  await assert.rejects(readProjectFilePreview(root, 'src'), /Only project files/);
  await assert.rejects(readProjectFilePreview(root, ''), /required/);
  assert.equal(normalizeProjectPath('./src//lib/'), 'src/lib');
  assert.equal(normalizeProjectPath('src\\lib'), 'src/lib');
  assert.throws(() => normalizeProjectPath('C:foo'), /escapes/, 'drive-relative paths are refused');
  assert.throws(() => normalizeProjectPath('c:\\Windows'), /escapes/);
  assert.throws(() => normalizeProjectPath('\\\\server\\share'), /escapes/, 'UNC paths are refused');
  assert.throws(() => normalizeProjectPath('notes.txt:hidden', { platform: 'win32' }), /Invalid/, 'NTFS alternate data streams are refused on Windows');
  assert.throws(() => normalizeProjectPath('src/notes.txt::$DATA', { platform: 'win32' }), /Invalid/);
  assert.equal(normalizeProjectPath('src/a:b.txt', { platform: 'darwin' }), 'src/a:b.txt', 'a colon is an ordinary character elsewhere');
  assert.throws(() => normalizeProjectPath('a\0b'), /Invalid/);
});

test('directory paths and file previews preserve filename whitespace', async (t) => {
  const { root } = await project(t);
  const folder = ' leading folder';
  const name = process.platform === 'win32' ? ' leading.txt' : ' leading.txt ';
  await mkdir(join(root, folder));
  await writeFile(join(root, folder, name), 'nested file');
  await writeFile(join(root, name), 'exact filename');
  await writeFile(join(root, name.trim()), 'a different file');

  const listing = await listProjectDirectory(root, folder, { gitIgnored: noGit });
  assert.equal(listing.path, folder);
  assert.equal(listing.entries[0].path, `${folder}/${name}`);
  assert.equal((await readProjectFilePreview(root, listing.entries[0].path)).content, 'nested file');

  const top = await listProjectDirectory(root, '', { gitIgnored: noGit });
  const spaced = top.entries.find((entry) => entry.name === name);
  assert.equal((await readProjectFilePreview(root, spaced.path)).content, 'exact filename');
});

test('previews return text, mark binary files, and cut large files at a line end', async (t) => {
  const { root } = await project(t);
  const text = await readProjectFilePreview(root, 'README.md');
  assert.deepEqual({ ...text, modifiedAt: 0 }, { path: 'README.md', size: 5, modifiedAt: 0, truncated: false, binary: false, content: '# hi\n' });

  await writeFile(join(root, 'image.bin'), Buffer.from([0x89, 0x50, 0x00, 0x01]));
  const binary = await readProjectFilePreview(root, 'image.bin');
  assert.equal(binary.binary, true);
  assert.equal(binary.content, '');

  await writeFile(join(root, 'long.txt'), 'line one\nline two\nline three\n');
  const cut = await readProjectFilePreview(root, 'long.txt', { maxBytes: 14 });
  assert.equal(cut.truncated, true);
  assert.equal(cut.size, 29);
  assert.equal(cut.content, 'line one\n', 'the half line is dropped');

  // Files written on Windows: CRLF line endings, and UTF-16 from Windows PowerShell 5.
  await writeFile(join(root, 'crlf.txt'), 'one\r\ntwo\r\n');
  assert.equal((await readProjectFilePreview(root, 'crlf.txt')).content, 'one\ntwo\n');
  await writeFile(join(root, 'ps.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('héllo\r\n', 'utf16le')]));
  const utf16 = await readProjectFilePreview(root, 'ps.txt');
  assert.equal(utf16.binary, false);
  assert.equal(utf16.content, 'héllo\n');
});

test('git-ignored entries are marked, and folders are matched as folders', { skip: spawnSync('git', ['--version']).status !== 0 && 'git is not installed' }, async (t) => {
  const { root } = await project(t);
  await rm(join(root, '.git'), { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
  await writeFile(join(root, '.gitignore'), 'build/\n*.log\n');
  await mkdir(join(root, 'build'));
  await writeFile(join(root, 'debug.log'), 'x');
  const top = await listProjectDirectory(root, '');
  assert.equal(top.gitAware, true);
  assert.deepEqual(top.entries.filter((entry) => entry.ignored).map((entry) => entry.name), ['build', 'debug.log']);

  const outside = await realpath(await mkdtemp(join(tmpdir(), 'cuppet-nogit-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  assert.equal(await gitIgnoredPaths(outside, ['a']), null, 'a folder outside any repository has no git information');
});

const listing = (path, entries) => ({ listing: { path, entries, total: entries.length, truncated: false, gitAware: true }, loading: false, error: null });
const dir = (path, extra = {}) => ({ name: path.split('/').pop(), path, kind: 'directory', ...extra });
const file = (path, extra = {}) => ({ name: path.split('/').pop(), path, kind: 'file', ...extra });

test('the tree shows open folders depth first and inherits ignored state', () => {
  const directories = new Map([
    ['', listing('', [dir('build', { ignored: true }), dir('src'), file('README.md')])],
    ['build', listing('build', [file('build/out.js')])],
    ['src', listing('src', [file('src/a.ts')])],
  ]);
  const changed = model.changedPathSet([{ path: '/work/app/src/a.ts' }, { path: '../outside.ts' }], '/work/app');
  assert.deepEqual([...changed], ['src/a.ts', 'src']);

  const rows = model.flattenFileTree(directories, new Set(['build', 'src']), changed);
  assert.deepEqual(rows.map((row) => [row.entry.path, row.depth, row.ignored, row.changed]), [
    ['build', 0, true, false],
    ['build/out.js', 1, true, false],
    ['src', 0, false, true],
    ['src/a.ts', 1, false, true],
    ['README.md', 0, false, false],
  ]);
  assert.deepEqual(model.flattenFileTree(directories, new Set()).map((row) => row.entry.path), ['build', 'src', 'README.md'], 'closed folders hide their children');
  assert.deepEqual(model.ancestorDirectories('a/b/c.ts'), ['a', 'a/b']);
  assert.equal(model.parentDirectory('a/b/c.ts'), 'a/b');
  assert.equal(model.parentDirectory('c.ts'), '');
});

test('tree keys follow the ARIA tree pattern', () => {
  const directories = new Map([
    ['', listing('', [dir('src'), file('README.md')])],
    ['src', listing('src', [file('src/a.ts')])],
  ]);
  const closed = model.flattenFileTree(directories, new Set());
  const open = model.flattenFileTree(directories, new Set(['src']));
  const key = (rows, current, name) => model.treeKeyAction(rows, current, name);
  assert.deepEqual(key(closed, null, 'ArrowDown'), { type: 'select', path: 'src' });
  assert.deepEqual(key(closed, 'src', 'ArrowRight'), { type: 'expand', path: 'src' });
  assert.deepEqual(key(open, 'src', 'ArrowRight'), { type: 'select', path: 'src/a.ts' });
  assert.deepEqual(key(open, 'src', 'ArrowLeft'), { type: 'collapse', path: 'src' });
  assert.deepEqual(key(open, 'src/a.ts', 'ArrowLeft'), { type: 'select', path: 'src' });
  assert.equal(key(open, 'README.md', 'ArrowLeft'), null, 'top-level rows have no parent row');
  assert.deepEqual(key(open, 'src/a.ts', 'ArrowDown'), { type: 'select', path: 'README.md' });
  assert.deepEqual(key(open, 'README.md', 'ArrowDown'), { type: 'select', path: 'README.md' }, 'the last row stays selected');
  assert.deepEqual(key(open, 'README.md', 'Home'), { type: 'select', path: 'src' });
  assert.deepEqual(key(open, 'src', 'End'), { type: 'select', path: 'README.md' });
  assert.deepEqual(key(open, 'src', 'Enter'), { type: 'toggle', path: 'src' });
  assert.equal(key(open, 'src', 'x'), null);
});

test('file sizes, line counts and preview languages', () => {
  assert.equal(model.formatFileSize(512), '512 B');
  assert.equal(model.formatFileSize(1536), '1.5 KB');
  assert.equal(model.formatFileSize(3 * 1024 * 1024), '3.0 MB');
  assert.equal(model.formatFileSize(40 * 1024), '40 KB');
  assert.equal(model.previewLineCount('a\nb\n'), 2);
  assert.equal(model.previewLineCount('a\nb'), 2);
  assert.equal(model.previewLineCount(''), 0);
  assert.equal(fileLanguage('src/App.tsx'), 'typescript');
  assert.equal(fileLanguage('Dockerfile'), 'dockerfile');
  assert.equal(fileLanguage('config/.zshrc'), 'bash');
  assert.equal(fileLanguage('LICENSE'), null);
  assert.equal(fileLanguage('notes.unknown'), null);
});

test('the preview numbers lines, highlights known languages and explains cut-off files', () => {
  const preview = (data) => renderToStaticMarkup(React.createElement(FilePreviewBody, { path: 'src/a.ts', preview: { path: 'src/a.ts', data, loading: false, error: null } }));
  const base = { path: 'src/a.ts', size: 30, modifiedAt: 1, truncated: false, binary: false };
  const html = preview({ ...base, content: 'const a = 1;\nconst b = "<b>";\n' });
  assert.match(html, /<pre class="files-preview-gutter" aria-hidden="true">1\n2<\/pre>/);
  assert.match(html, /hljs-keyword/);
  assert.match(html, /&lt;b&gt;/, 'file content is escaped');
  assert.doesNotMatch(html, /<b>/);
  assert.match(preview({ ...base, size: 4_000_000, truncated: true, content: 'x\n' }), /too large to preview in full\. Showing its first 1 lines/);
  assert.match(preview({ ...base, binary: true, content: '' }), /Binary file/);
  assert.match(preview({ ...base, content: '' }), /Empty file/);
  const failed = renderToStaticMarkup(React.createElement(FilePreviewBody, { path: 'x', preview: { path: 'x', data: null, loading: false, error: 'It no longer exists.' } }));
  assert.match(failed, /Could not read this file: It no longer exists\./);
  const first = createFilesReveal('a.ts');
  assert.ok(createFilesReveal('a.ts').id > first.id, 'every reveal has a new id');
  assert.equal(createFilesReveal('a.ts', 42).line, 42);
});

test('image previews decode as data URLs and markdown switches between preview and source', async (t) => {
  const { root } = await project(t);
  const tinyPng = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
  await writeFile(join(root, 'pixel.png'), tinyPng);
  const imgPreview = await readProjectFilePreview(root, 'pixel.png');
  assert.equal(imgPreview.binary, true);
  assert.match(imgPreview.imageDataUrl ?? '', /^data:image\/png;base64,/);

  await writeFile(join(root, 'huge.png'), Buffer.alloc(2 * 1024 * 1024 + 64));
  const hugePreview = await readProjectFilePreview(root, 'huge.png');
  assert.equal(hugePreview.binary, true);
  assert.equal(hugePreview.truncated, true);
  assert.equal(hugePreview.imageDataUrl, undefined);

  const imgHtml = renderToStaticMarkup(React.createElement(FilePreviewBody, {
    path: 'pixel.png',
    preview: { path: 'pixel.png', data: imgPreview, loading: false, error: null },
  }));
  assert.match(imgHtml, /<img class="files-preview-image" src="data:image\/png;base64,/);

  const mdData = { path: 'README.md', size: 12, modifiedAt: 1, truncated: false, binary: false, content: '# Heading\n\n`src/a.ts`\n' };
  const mdRendered = renderToStaticMarkup(React.createElement(FilePreviewBody, {
    path: 'README.md',
    viewMode: 'preview',
    preview: { path: 'README.md', data: mdData, loading: false, error: null },
  }));
  assert.match(mdRendered, /<h1>Heading<\/h1>/);
  assert.match(mdRendered, /files-preview-markdown/);

  const mdSource = renderToStaticMarkup(React.createElement(FilePreviewBody, {
    path: 'README.md',
    viewMode: 'source',
    preview: { path: 'README.md', data: mdData, loading: false, error: null },
  }));
  assert.match(mdSource, /files-preview-gutter/);
  assert.doesNotMatch(mdSource, /<h1>Heading<\/h1>/);
});
