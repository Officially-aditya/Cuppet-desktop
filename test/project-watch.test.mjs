import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_WATCHED_DIRECTORIES, createProjectWatchers } from '../src/main/project-watch.mjs';
import { invalidateProjectFileIndex, listProjectDirectory, searchProjectFiles, walkProjectFiles } from '../src/main/project-files.mjs';

async function project(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'cuppet-watch-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'project');
  await mkdir(join(root, 'src', 'lib'), { recursive: true });
  await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(root, '.git'));
  await writeFile(join(root, 'src', 'app.ts'), '');
  await writeFile(join(root, 'src', 'lib', 'app-helpers.ts'), '');
  await writeFile(join(root, 'README.md'), '');
  await writeFile(join(root, 'node_modules', 'pkg', 'app.js'), '');
  await writeFile(join(root, '.git', 'HEAD'), '');
  return { dir, root };
}

function fakeWatch() {
  const watchers = [];
  const watch = (path, options, listener) => {
    const watcher = new EventEmitter();
    watcher.path = path;
    watcher.options = options;
    watcher.closed = false;
    watcher.close = () => { watcher.closed = true; };
    watcher.fire = (type, name) => listener(type, name);
    watchers.push(watcher);
    return watcher;
  };
  return { watch, watchers, open: () => watchers.filter((watcher) => !watcher.closed) };
}

test('only the folders the renderer shows are watched, without recursion', async (t) => {
  const { root } = await project(t);
  const fake = fakeWatch();
  const watchers = createProjectWatchers({ watch: fake.watch, debounceMs: 5, platform: 'linux' });
  t.after(() => watchers.closeAll());

  assert.deepEqual(await watchers.set('p1', root, ['', 'src', 'src/../src', '../outside', 'missing']), { watching: 2 });
  assert.deepEqual(fake.open().map((watcher) => watcher.path).sort(), [root, join(root, 'src')]);
  assert.equal(fake.watchers[0].options.persistent, false);

  // The same folders again change nothing; a smaller list closes what is no longer shown.
  await watchers.set('p1', root, ['', 'src']);
  assert.equal(fake.watchers.length, 2);
  assert.deepEqual(await watchers.set('p1', root, ['src', 'src/lib']), { watching: 2 });
  assert.deepEqual(fake.open().map((watcher) => watcher.path).sort(), [join(root, 'src'), join(root, 'src', 'lib')]);

  assert.deepEqual(await watchers.set('p1', root, []), { watching: 0 });
  assert.equal(fake.open().length, 0);

  const many = Array.from({ length: MAX_WATCHED_DIRECTORIES + 10 }, (_, index) => (index ? `src/x${index}` : 'src'));
  assert.deepEqual(await watchers.set('p2', root, many), { watching: 1 }, 'folders that do not exist are skipped, and the list is capped');
});

test('changes are batched per project, skip .git, and name the changed child', async (t) => {
  const { root } = await project(t);
  const fake = fakeWatch();
  const sent = [];
  const changedRoots = [];
  const watchers = createProjectWatchers({ watch: fake.watch, debounceMs: 10, platform: 'linux', send: (change) => sent.push(change), onChange: (value) => changedRoots.push(value) });
  t.after(() => watchers.closeAll());
  await watchers.set('p1', root, ['', 'src']);
  const top = fake.watchers.find((watcher) => watcher.path === root);
  const src = fake.watchers.find((watcher) => watcher.path === join(root, 'src'));

  top.fire('rename', '.git');
  top.fire('change', '.DS_Store');
  await delay(30);
  assert.deepEqual(sent, [], 'changes inside .git are not reported');

  src.fire('rename', 'new.ts');
  src.fire('change', 'app.ts');
  top.fire('rename', 'README.md');
  top.fire('change', null);
  assert.deepEqual(sent, [], 'changes wait for the debounce');
  await delay(40);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].projectId, 'p1');
  assert.deepEqual(sent[0].paths.sort(), ['', 'README.md', 'src', 'src/app.ts', 'src/new.ts']);
  assert.deepEqual(changedRoots, [root], 'the search index of the root is dropped');

  // A watched folder that fails is dropped and reported, so its parent can list it again.
  src.emit('error', new Error('gone'));
  assert.equal(src.closed, true);
  await delay(40);
  assert.deepEqual(sent.at(-1).paths, ['src']);

  // Nothing is sent after a project stops watching.
  top.fire('rename', 'late.txt');
  watchers.stop('p1');
  await delay(40);
  assert.equal(sent.length, 2);
  assert.equal(top.closed, true);
});

test('on Windows one recursive root watch covers the shown folders, so none of them is locked', async (t) => {
  const { root } = await project(t);
  const fake = fakeWatch();
  const sent = [];
  const watchers = createProjectWatchers({ watch: fake.watch, debounceMs: 10, platform: 'win32', send: (change) => sent.push(change) });
  t.after(() => watchers.closeAll());

  assert.deepEqual(await watchers.set('p1', root, ['', 'src', 'missing']), { watching: 2 });
  assert.equal(fake.watchers.length, 1, 'one handle for the whole project');
  assert.equal(fake.watchers[0].path, root);
  assert.deepEqual(fake.watchers[0].options, { persistent: false, recursive: true });

  // Showing another folder reuses the same watch.
  await watchers.set('p1', root, ['', 'src', 'src/lib']);
  assert.equal(fake.watchers.length, 1);

  const [rootWatch] = fake.watchers;
  rootWatch.fire('change', 'src\\app.ts');
  rootWatch.fire('rename', 'src\\lib\\new.ts');
  rootWatch.fire('rename', 'README.md');
  rootWatch.fire('change', 'node_modules\\pkg\\app.js');
  rootWatch.fire('change', '.git\\HEAD');
  rootWatch.fire('change', 'src\\.git\\index');
  await delay(40);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].paths.sort(), ['', 'README.md', 'src', 'src/app.ts', 'src/lib', 'src/lib/new.ts'], 'only shown folders are reported, never .git or folders that are not open');

  // An overflow without a name reports every shown folder.
  rootWatch.fire('change', null);
  await delay(40);
  assert.deepEqual(sent[1].paths.sort(), ['', 'src', 'src/lib']);

  // If the root watch fails, the shown folders are reported and watched again on the next listing.
  rootWatch.emit('error', new Error('gone'));
  assert.equal(rootWatch.closed, true);
  await delay(40);
  assert.deepEqual(sent[2].paths.sort(), ['', 'src', 'src/lib']);
  assert.deepEqual(await watchers.set('p1', root, ['', 'src']), { watching: 2 });
  assert.equal(fake.open().length, 1);

  watchers.stop('p1');
  assert.equal(fake.open().length, 0);
});

test('on Windows a folder watch falls back to its own handle when recursion is unavailable', async (t) => {
  const { root } = await project(t);
  const fake = fakeWatch();
  const watch = (path, options, listener) => {
    if (options.recursive) throw new Error('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
    return fake.watch(path, options, listener);
  };
  const watchers = createProjectWatchers({ watch, debounceMs: 5, platform: 'win32' });
  t.after(() => watchers.closeAll());
  assert.deepEqual(await watchers.set('p1', root, ['', 'src']), { watching: 2 });
  assert.deepEqual(fake.open().map((watcher) => watcher.path).sort(), [root, join(root, 'src')]);
});

test('a project that moves to another root starts over', async (t) => {
  const first = await project(t);
  const second = await project(t);
  const fake = fakeWatch();
  const watchers = createProjectWatchers({ watch: fake.watch, debounceMs: 5, platform: 'linux' });
  t.after(() => watchers.closeAll());
  await watchers.set('p1', first.root, ['src']);
  await watchers.set('p1', second.root, ['src']);
  assert.deepEqual(fake.open().map((watcher) => watcher.path), [join(second.root, 'src')]);
});

test('a real folder reports a new file', async (t) => {
  const { root } = await project(t);
  const sent = [];
  const watchers = createProjectWatchers({ debounceMs: 20, send: (change) => sent.push(change) });
  t.after(() => watchers.closeAll());
  await watchers.set('p1', root, ['src']);
  // macOS starts delivering events shortly after the watch opens; changes before that are not seen.
  await delay(150);
  await writeFile(join(root, 'src', 'created.ts'), 'x');
  for (let attempt = 0; attempt < 50 && !sent.length; attempt++) await delay(20);
  assert.ok(sent.length >= 1, 'fs.watch reported the change');
  assert.ok(sent.flatMap((change) => change.paths).includes('src'));
});

test('long folders are listed a page at a time', async (t) => {
  const { root } = await project(t);
  await mkdir(join(root, 'many'));
  await Promise.all(Array.from({ length: 25 }, (_, index) => writeFile(join(root, 'many', `f${index + 1}.txt`), '')));
  const noGit = async () => null;
  const first = await listProjectDirectory(root, 'many', { gitIgnored: noGit, limit: 10 });
  assert.deepEqual([first.offset, first.total, first.truncated, first.entries.length], [0, 25, true, 10]);
  assert.equal(first.entries[0].name, 'f1.txt');
  assert.equal(first.entries[9].name, 'f10.txt');
  const last = await listProjectDirectory(root, 'many', { gitIgnored: noGit, offset: 20, limit: 10 });
  assert.deepEqual([last.offset, last.total, last.truncated], [20, 25, false]);
  assert.deepEqual(last.entries.map((entry) => entry.name), ['f21.txt', 'f22.txt', 'f23.txt', 'f24.txt', 'f25.txt']);
  const bad = await listProjectDirectory(root, 'many', { gitIgnored: noGit, offset: -5, limit: 'x' });
  assert.deepEqual([bad.offset, bad.entries.length], [0, 25], 'bad paging values fall back to the defaults');
});

test('file search ranks names first, uses git when it can, and drops deleted files', async (t) => {
  const { root } = await project(t);
  t.after(() => invalidateProjectFileIndex(root));
  const listed = ['src/app.ts', 'src/lib/app-helpers.ts', 'docs/application.md', 'README.md', 'src/deleted-app.ts'];
  const result = await searchProjectFiles(root, 'app', { listFiles: async () => listed });
  assert.equal(result.gitAware, true);
  assert.deepEqual(result.results.map((item) => item.path), ['src/app.ts', 'src/lib/app-helpers.ts'], 'files that are listed but gone are left out');
  assert.equal(result.results[0].name, 'app.ts');

  const twoTerms = await searchProjectFiles(root, 'lib app', { listFiles: async () => listed });
  assert.deepEqual(twoTerms.results.map((item) => item.path), ['src/lib/app-helpers.ts'], 'every term has to match');
  assert.deepEqual((await searchProjectFiles(root, '   ', { listFiles: async () => listed })).results, []);

  invalidateProjectFileIndex(root);
  const walked = await searchProjectFiles(root, 'app', { listFiles: async () => null });
  assert.equal(walked.gitAware, false);
  assert.deepEqual(walked.results.map((item) => item.path), ['src/app.ts', 'src/lib/app-helpers.ts'], 'without git, node_modules and .git are skipped');
  assert.deepEqual((await walkProjectFiles(root)).sort(), ['README.md', 'src/app.ts', 'src/lib/app-helpers.ts']);
});
