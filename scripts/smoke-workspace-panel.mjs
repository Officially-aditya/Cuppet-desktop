// After building the renderer, run with `npx electron scripts/smoke-workspace-panel.mjs`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { app, webContents } from 'electron';
import { ConversationDatabase } from '../src/runtime/database.mjs';

const fixtures = resolve('.release');
await mkdir(fixtures, { recursive: true });
const root = await mkdtemp(join(fixtures, 'workspace-panel-smoke-'));
app.once('quit', () => {
  try { rmSync(root, { recursive: true, force: true }); } catch {}
});
const profile = join(root, 'profile');
await mkdir(join(profile, 'runtime'), { recursive: true });
app.setPath('userData', profile);
app.commandLine.appendSwitch('use-mock-keychain');
const watchdog = setTimeout(() => { console.error('Workspace panel smoke timed out'); app.exit(1); }, 45000);

const server = createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><meta name="viewport" content="width=device-width"><title>' + req.url + '</title><button id="target" style="position:absolute;left:300px;top:350px;width:100px;height:100px" onclick="this.textContent=\'clicked\'">target</button>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const origin = 'http://127.0.0.1:' + port;
const alternate = 'http://localhost:' + port;
const alpha = join(root, 'alpha');
const beta = join(root, 'beta');
const db = new ConversationDatabase(join(profile, 'runtime', 'conversations.sqlite3'));
for (const [projectId, path, title] of [['alpha', alpha, 'Alpha Chat'], ['beta', beta, 'Beta Chat']]) {
  await mkdir(join(path, 'nested'), { recursive: true });
  await writeFile(join(path, 'nested', 'tracked.txt'), 'original ' + projectId + '\n');
  await writeFile(join(path, 'only-' + projectId + '.txt'), 'file from ' + projectId + '\n');
  execFileSync('git', ['-C', path, 'init', '-q', '-b', 'trunk']);
  execFileSync('git', ['-C', path, 'add', '.']);
  execFileSync('git', ['-C', path, '-c', 'user.email=test@cuppet.local', '-c', 'user.name=Cuppet Test', 'commit', '-qm', 'seed']);
  db.createProject({ id: projectId, name: projectId, canonicalPath: await realpath(path) });
  db.createSession({ id: projectId + '-chat', projectId, title });
  const markdown = '[Web ' + projectId + '](' + origin + '/' + projectId + ') and [File ' + projectId + '](only-' + projectId + '.txt)';
  db.appendMessage({ id: projectId + '-answer', sessionId: projectId + '-chat', role: 'assistant', content: markdown });
}
db.close();

const firstWindow = new Promise((resolve) => app.once('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', () => resolve(win));
}));
void app.whenReady().then(async () => {
  await import('../src/main/main.mjs');
  const win = await firstWindow;
  win.setSize(1180, 760);
  win.show();
  win.focus();
  win.webContents.setBackgroundThrottling(false);
  const evaluate = async (fn, ...args) => {
    const { value, error } = await win.webContents.executeJavaScript(`(async () => {
      try { return { value: await (${fn.toString()})(...${JSON.stringify(args)}) }; }
      catch (error) { return { error: error.message }; }
    })()`);
    if (error) throw new Error(error);
    return value;
  };
  async function until(description, read, timeout = 8500) {
    for (const deadline = Date.now() + timeout; Date.now() < deadline; await delay(50)) {
      const result = await read();
      if (result) return result;
    }
    throw new Error('Timed out waiting for ' + description);
  }
  const click = (selector) => evaluate((selector) => {
    const node = document.querySelector(selector);
    if (!node) throw new Error('Missing button ' + selector);
    node.click();
  }, selector);
  const has = (selector, text) => evaluate((selector, text) => document.querySelector(selector)?.textContent.includes(text) ?? false, selector, text);
  const clickNamed = (selector, name) => evaluate((selector, name) => {
    const node = [...document.querySelectorAll(selector)].find((item) => item.textContent.trim() === name || item.textContent.trim().startsWith(name + ' '));
    if (!node) throw new Error('Missing ' + selector + ' named ' + name);
    node.click();
  }, selector, name);
  const switchChat = async (id, title) => {
    await clickNamed('.session-item .session-title', title);
    await until(title + ' to be ready', () => has('.react-messages', 'Web ' + id));
  };
  const browserAt = (id, url) => evaluate(async (id, url) => {
    const state = await window.cuppet.browser.state(id);
    return state.url === url && !state.loading && !state.error;
  }, id, url);
  const returnHome = () => click('[aria-label="All workspace tools"]');
  const press = (selector, key) => evaluate((selector, key) => {
    const node = document.querySelector(selector);
    node.focus();
    node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    return document.activeElement?.id;
  }, selector, key);

  await until('project sessions', () => has('.react-app', 'Beta Chat'));
  await clickNamed('button', 'Settings');
  await until('workspace settings', () => has('.general-settings-stack', 'Workspace panel'));
  const checkSwitches = async () => evaluate(async () => {
    const inputs = [...document.querySelectorAll('.general-settings-stack .settings-toggle-row input')];
    for (const input of inputs) {
      await Promise.all(input.getAnimations({ subtree: true }).map((animation) => animation.finished));
      const track = getComputedStyle(input);
      const thumb = getComputedStyle(input, '::after');
      const left = parseFloat(thumb.left) + new DOMMatrix(thumb.transform === 'none' ? undefined : thumb.transform).m41;
      const right = input.clientWidth - left - parseFloat(thumb.width);
      if (input.offsetWidth <= input.offsetHeight || track.backgroundImage !== 'none' ||
          !(left > 0 && right > 0 && (input.checked ? left > right : left < right))) {
        throw new Error('Invalid switch track or thumb position for ' + input.labels[0].querySelector('strong').textContent);
      }
    }
    return inputs.map((input) => ({ checked: input.checked, disabled: input.disabled }));
  });
  const panelToggle = '.general-settings-stack .settings-toggle-row:first-of-type';
  if (await evaluate((selector) => document.querySelector(selector + ' input').checked, panelToggle)) await click(panelToggle);
  assert.deepEqual(await checkSwitches(), [{ checked: false, disabled: false }, { checked: true, disabled: true }]);
  await click(panelToggle);
  assert.deepEqual(await checkSwitches(), [{ checked: true, disabled: false }, { checked: true, disabled: false }]);
  await click('.settings-close-button');
  await switchChat('beta', 'Beta Chat');
  await clickNamed('.react-messages a, .react-messages [data-cuppet-project-file]', 'Web beta');
  await until('Beta web link', () => browserAt('beta', origin + '/beta'));
  await clickNamed('.react-messages a, .react-messages [data-cuppet-project-file]', 'File beta');
  await until('Beta file link', () => has('.files-tab', 'file from beta'));

  await switchChat('alpha', 'Alpha Chat');
  await clickNamed('.react-messages a, .react-messages [data-cuppet-project-file]', 'Web alpha');
  await until('Alpha web link', () => browserAt('alpha', origin + '/alpha'));
  await clickNamed('.react-messages a, .react-messages [data-cuppet-project-file]', 'File alpha');
  await until('Alpha file link', () => has('.files-tab', 'file from alpha'));
  await switchChat('beta', 'Beta Chat');
  await until('Beta file restored', () => has('.files-tab', 'file from beta'));
  assert.equal(await has('.files-tab', 'only-alpha.txt'), false);
  assert.equal(await browserAt('beta', origin + '/beta'), true);
  assert.equal(await evaluate(() => window.dispatchEvent(new CustomEvent('cuppet:open-in-workspace', { cancelable:true, detail:{ type:'browser', projectId:'alpha', url:'http://localhost/foreign' } }))), true);
  console.log('Project link routing and preview state stayed with their project');

  await switchChat('alpha', 'Alpha Chat');
  await click('#workspace-panel-tab-browser');
  await evaluate((url) => window.cuppet.browser.navigate('alpha', url), origin + '/later');
  await until('later Browser page', () => browserAt('alpha', origin + '/later'));
  await click('[aria-label="Close Browser tab"]');
  await returnHome();
  await clickNamed('.workspace-nav-item', 'Browser');
  await until('Browser address restored', () => evaluate(() => document.querySelector('input[aria-label="Address"]')?.value.endsWith('/later')));
  assert.equal(await browserAt('alpha', origin + '/later'), true);
  console.log('Reopening Browser retained later navigation');

  const browser = await until('native Browser page', async () => webContents.getAllWebContents().find((page) => page.getURL() === origin + '/later'));
  const metrics = () => browser.executeJavaScript('({ width: innerWidth, height: innerHeight, tablet: matchMedia("(min-width: 768px)").matches })');
  await clickNamed('.browser-preset-button', 'Tablet');
  await until('768 × 1024 tablet layout', async () => {
    const { width, height, tablet } = await metrics();
    return width === 768 && height === 1024 && tablet;
  });
  const viewportBox = await evaluate(() => {
    const viewport = document.querySelector('.browser-viewport').getBoundingClientRect();
    const stage = document.querySelector('.browser-viewport-stage').getBoundingClientRect();
    return { width: viewport.width, height: viewport.height, fits: viewport.left >= stage.left && viewport.top >= stage.top && viewport.right <= stage.right && viewport.bottom <= stage.bottom };
  });
  assert.ok(viewportBox.fits && viewportBox.width < 768 && Math.abs(viewportBox.width / viewportBox.height - 768 / 1024) < 0.02, JSON.stringify(viewportBox));
  browser.focus();
  for (const type of ['mouseDown','mouseUp']) {
    const scale = Math.min(viewportBox.width / 768, viewportBox.height / 1024);
    browser.sendInputEvent({ type, x: Math.round(350 * scale), y: Math.round(400 * scale), button: 'left', clickCount: 1 });
  }
  await until('scaled native pointer hit', () => browser.executeJavaScript('document.querySelector("#target").textContent === "clicked"'));
  await evaluate((url) => window.cuppet.browser.navigate('alpha', url), alternate + '/next');
  await until('next site to load', () => browserAt('alpha', alternate + '/next'));
  await until('preset to survive site navigation', async () => { const m = await metrics(); return m.width === 768 && m.height === 1024 && m.tablet; });
  await clickNamed('.browser-preset-button', 'Mobile');
  await until('390 × 844 mobile layout', async () => { const m = await metrics(); return m.width === 390 && m.height === 844 && !m.tablet; });
  await clickNamed('.browser-preset-button', 'Full');
  await until('full pane layout', async () => { const m = await metrics(); return m.width >= 400 && m.height < 844 && !m.tablet; });
  console.log('Device layouts keep their dimensions and accept native pointer input');

  await returnHome();
  const keyboard = await press('#workspace-panel-tab-files', 'ArrowRight');
  assert.equal(keyboard, 'workspace-panel-tab-browser');
  await until('Browser tab selected by arrow key', () => evaluate(() => document.querySelector('#workspace-panel-tab-browser').getAttribute('aria-selected') === 'true'));
  await returnHome();
  assert.equal(await press('[aria-label="All workspace tools"]', 'ArrowLeft'), 'workspace-panel-tab-browser');
  assert.equal(await press('#workspace-panel-tab-browser', 'End'), 'workspace-panel-tab-browser');
  assert.equal(await press('#workspace-panel-tab-browser', 'ArrowRight'), 'workspace-panel-tab-files');
  console.log('Overview tab keys move focus and wrap');

  await click('[aria-label="Close Files tab"]');
  await returnHome();
  await clickNamed('.workspace-nav-item', 'Changes');
  await clickNamed('.changes-toolbar button', 'Git');
  await until('verified clean repository', () => has('.changes-tab', 'Working tree is clean.'));
  assert.equal(await evaluate(() => Boolean(document.querySelector('.files-tab'))), false);
  await writeFile(join(alpha, 'nested', 'tracked.txt'), 'external edit without Files\n');
  await until('external change without file watcher', () => has('.changes-tab', 'external edit without Files'));
  execFileSync('git', ['-C', alpha, 'restore', 'nested/tracked.txt']);
  await until('working tree clean after revert', () => has('.changes-tab', 'Working tree is clean.'));
  await clickNamed('.changes-git-subtoolbar button', 'Branch');
  await until('missing base error', () => has('.changes-notice[role="alert"]', 'No base branch'));
  assert.equal(await has('.changes-tab', 'No branch changes'), false);
  execFileSync('git', ['-C', alpha, 'branch', 'main']);
  await until('empty branch comparison once the base exists', () => has('.changes-tab', 'No branch changes relative to main.'));
  console.log('Git detects nested external changes and recovers once the base branch exists');

  await returnHome();
  await clickNamed('.workspace-nav-item', 'Files');
  const spaced = process.platform === 'win32' ? ' spaced.txt' : ' spaced.txt ';
  await writeFile(join(alpha, spaced), 'filename with spaces\n');
  await until('spaced file appearing', () => evaluate((path) => [...document.querySelectorAll('.files-tab [data-path]')].some((row) => row.dataset.path === path), spaced));
  await click('.files-tab [data-path="' + spaced + '"]');
  await until('spaced filename opened', () => has('.files-tab', 'filename with spaces'));
  const editor = await evaluate((path) => window.cuppet.native.projectFileEditor('alpha', path), spaced);
  assert.equal(editor.path, await realpath(join(alpha, spaced)));
  console.log('The Files tree opened an exact filename with surrounding spaces');
  clearTimeout(watchdog);
  server.close();
  app.quit();
}).catch((error) => {
  clearTimeout(watchdog);
  server.close();
  console.error(error);
  app.exit(1);
});
