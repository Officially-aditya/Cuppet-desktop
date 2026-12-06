import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { loadModule } from './helpers/load-tsx.mjs';
import { isSecureBrowserUrl, normalizeBrowserUrl } from '../src/main/browser-url.mjs';
import {
  BROWSER_PARTITION,
  MAX_BROWSER_PANES,
  MAX_CAPTURE_EDGE,
  cleanBrowserUserAgent,
  appShortcut,
  browserContextMenuTemplate,
  browserAppCommand,
  createBrowserPanes,
  describeLoadError,
  downloadPathKey,
  MAX_BROWSER_POPUPS,
  safeDownloadName,
  scaleBrowserBounds,
  shortcutCommand,
  uniqueDownloadPath,
} from '../src/main/browser-pane.mjs';
import { IPC_EVENTS, IPC_METHODS, validateIpcArguments } from '../src/shared/ipc-contract.mjs';

const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const source = (name) => new URL(`../src/renderer/react/${name}`, import.meta.url).pathname;
const model = loadModule(source('browser-model.ts'));
const { BrowserTab } = loadModule(source('BrowserTab.tsx'));
const composerAttach = loadModule(source('composer-attach.ts'));

test('typed addresses become http(s) URLs and other schemes are refused', () => {
  const url = (input) => normalizeBrowserUrl(input).url;
  assert.equal(url('3000'), 'http://localhost:3000/');
  assert.equal(url('localhost:5173'), 'http://localhost:5173/');
  assert.equal(url('localhost'), 'http://localhost/');
  assert.equal(url('127.0.0.1:8080/app?x=1'), 'http://127.0.0.1:8080/app?x=1');
  assert.equal(url('0.0.0.0:3000'), 'http://localhost:3000/', 'Chromium refuses 0.0.0.0');
  assert.equal(url('[::1]:4000'), 'http://[::1]:4000/');
  assert.equal(url('myapp.localhost:3000'), 'http://myapp.localhost:3000/');
  assert.equal(url('devbox:8000'), 'http://devbox:8000/');
  assert.equal(url('example.com/docs'), 'https://example.com/docs');
  assert.equal(url('  https://example.com  '), 'https://example.com/');
  assert.equal(url('http://example.com'), 'http://example.com/');

  for (const input of ['', '   ', 'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi', 'chrome://settings', 'about:blank',
    'view-source:https://example.com', 'ftp://example.com', 'devtools://devtools', 'two words', 'justaword', 'x'.repeat(3000)]) {
    assert.ok(normalizeBrowserUrl(input).error, `refused: ${input.slice(0, 40)}`);
  }
});

test('only https and pages on this machine count as secure', () => {
  assert.equal(isSecureBrowserUrl('https://example.com/'), true);
  assert.equal(isSecureBrowserUrl('http://localhost:3000/'), true);
  assert.equal(isSecureBrowserUrl('http://127.0.0.1/'), true);
  assert.equal(isSecureBrowserUrl('http://[::1]:3000/'), true);
  assert.equal(isSecureBrowserUrl('http://example.com/'), false);
  assert.equal(isSecureBrowserUrl('http://192.168.1.4:3000/'), false);
});

test('the IPC contract bounds browser arguments', () => {
  for (const name of ['browser.state', 'browser.show', 'browser.hide', 'browser.navigate', 'browser.command', 'browser.capture']) assert.ok(IPC_METHODS[name], name);
  validateIpcArguments('browser.capture', ['p1']);
  assert.throws(() => validateIpcArguments('browser.capture', []));
  assert.throws(() => validateIpcArguments('browser.capture', ['p1', { x: 0, y: 0, width: 1, height: 1 }]), 'capture takes no region; cropping happens in the renderer');
  assert.equal(IPC_EVENTS['browser.onState'].channel, 'cuppet:browser:state');
  validateIpcArguments('browser.show', ['p1', { x: 0, y: 40, width: 400, height: 300 }]);
  validateIpcArguments('browser.hide', []);
  validateIpcArguments('browser.command', ['p1', 'devtools']);
  assert.throws(() => validateIpcArguments('browser.show', ['p1', { x: 0, y: 0, width: 1, height: Number.NaN }]));
  assert.throws(() => validateIpcArguments('browser.show', ['p1', { x: 0, y: 0, width: 1, height: 1, extra: 1 }]));
  assert.throws(() => validateIpcArguments('browser.show', ['p1', { x: 0, y: 0, width: 1 }]));
  assert.throws(() => validateIpcArguments('browser.command', ['p1', 'print']));
});

test('viewport bounds are scaled by the app zoom and empty areas show nothing', () => {
  assert.deepEqual(scaleBrowserBounds({ x: 10, y: 20, width: 300, height: 200 }), { x: 10, y: 20, width: 300, height: 200 });
  assert.deepEqual(scaleBrowserBounds({ x: 10, y: 20, width: 300, height: 200 }, 1.5), { x: 15, y: 30, width: 450, height: 300 });
  assert.equal(scaleBrowserBounds({ x: 0, y: 0, width: 0, height: 200 }), null);
  assert.equal(scaleBrowserBounds({ x: 0, y: 0, width: Number.NaN, height: 200 }), null);
});

test('load errors, user agent and shortcuts', () => {
  assert.match(describeLoadError(-102, 'ERR_CONNECTION_REFUSED', 'http://localhost:3000/'), /Nothing is answering at localhost:3000/);
  assert.match(describeLoadError(-202, 'ERR_CERT_AUTHORITY_INVALID', 'https://self.test/'), /certificate of self\.test/);
  assert.match(describeLoadError(-7, 'ERR_TIMED_OUT', ''), /ERR_TIMED_OUT/);
  assert.equal(
    cleanBrowserUserAgent('Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) cuppet-desktop/0.9.0 Chrome/140.0 Electron/44.9.3 Safari/537.36'),
    'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36',
  );
  const key = (key, extra = {}) => ({ type: 'keyDown', key, meta: false, control: false, alt: false, shift: false, ...extra });
  assert.equal(shortcutCommand(key('r', { meta: true }), 'darwin'), 'reload');
  assert.equal(shortcutCommand(key('R', { meta: true, shift: true }), 'darwin'), 'hard-reload');
  assert.equal(shortcutCommand(key('r', { control: true }), 'darwin'), null);
  assert.equal(shortcutCommand(key('r', { control: true }), 'win32'), 'reload');
  assert.equal(shortcutCommand(key('l', { meta: true }), 'darwin'), 'address');
  assert.equal(shortcutCommand(key('[', { meta: true }), 'darwin'), 'back');
  assert.equal(shortcutCommand(key('ArrowRight', { alt: true }), 'linux'), 'forward');
  assert.equal(shortcutCommand(key('i', { meta: true, alt: true }), 'darwin'), 'devtools');
  assert.equal(shortcutCommand(key('a', { meta: true }), 'darwin'), null);
  assert.equal(shortcutCommand({ ...key('r', { meta: true }), type: 'keyUp' }, 'darwin'), null);
});

function fakeElectron(options = {}) {
  class FakeContents extends EventEmitter {
    url = '';
    title = '';
    loading = false;
    destroyed = false;
    devtools = false;
    history = [];
    index = -1;
    loaded = [];
    windowOpen = null;
    navigationHistory = {
      canGoBack: () => this.index > 0,
      canGoForward: () => this.index < this.history.length - 1,
      goBack: () => { this.index -= 1; this.url = this.history[this.index]; },
      goForward: () => { this.index += 1; this.url = this.history[this.index]; },
    };
    getURL() { return this.url; }
    getTitle() { return this.title; }
    isLoading() { return this.loading; }
    isDestroyed() { return this.destroyed; }
    focused = false;
    isFocused() { return this.focused; }
    loadURL(url) { this.loaded.push(url); return Promise.resolve(); }
    commit(url) { this.history = [...this.history.slice(0, this.index + 1), url]; this.index = this.history.length - 1; this.url = url; this.emit('did-navigate', {}, url); }
    reload() { this.reloaded = (this.reloaded ?? 0) + 1; }
    reloadIgnoringCache() { this.hardReloaded = true; }
    stop() { this.stopped = true; }
    isDevToolsOpened() { return this.devtools; }
    openDevTools() { this.devtools = true; }
    closeDevTools() { this.devtools = false; }
    setWindowOpenHandler(handler) { this.windowOpen = handler; }
    captureSize = { width: 800, height: 600 };
    capturePage() {
      const size = this.captureSize;
      const image = {
        isEmpty: () => size.width === 0 || size.height === 0,
        getSize: () => ({ ...size }),
        resize: (options) => { this.resizedTo = options; return { ...image, getSize: () => ({ width: options.width, height: options.height }), toDataURL: () => `data:image/png;base64,resized${options.width}x${options.height}` }; },
        toDataURL: () => `data:image/png;base64,full${size.width}x${size.height}`,
      };
      return Promise.resolve(image);
    }
    close() { this.destroyed = true; this.emit('destroyed'); }
  }
  const views = [];
  class WebContentsView {
    constructor(options) { this.options = options; this.webContents = new FakeContents(); this.visible = true; views.push(this); }
    setVisible(value) { this.visible = value; }
    setBounds(value) { this.bounds = value; }
    setBackgroundColor() {}
  }
  const browserSession = new EventEmitter();
  browserSession.getUserAgent = () => 'Mozilla/5.0 Chrome/140.0 Electron/44.9.3 Safari/537.36';
  browserSession.setUserAgent = (value) => { browserSession.userAgent = value; };
  browserSession.setPermissionRequestHandler = (handler) => { browserSession.request = handler; };
  browserSession.setPermissionCheckHandler = (handler) => { browserSession.check = handler; };
  const partitions = [];
  const session = { fromPartition: (name) => { partitions.push(name); return browserSession; } };
  const children = new Set();
  const window = {
    contentView: { addChildView: (view) => children.add(view), removeChildView: (view) => children.delete(view) },
    webContents: { getZoomFactor: () => 1 },
    isDestroyed: () => false,
  };
  const sent = [];
  const external = [];
  const focused = [];
  const panes = createBrowserPanes({
    WebContentsView,
    session,
    getWindow: () => window,
    send: (state) => sent.push(state),
    focusAddress: (id) => focused.push(id),
    openExternal: (url) => { external.push(url); },
    platform: 'darwin',
    ...options,
  });
  return { panes, views, children, window, browserSession, partitions, sent, external, focused };
}

const BOUNDS = { x: 100, y: 80, width: 400, height: 300 };

test('pages run sandboxed in their own session that grants no permissions', () => {
  const electron = fakeElectron();
  electron.panes.navigate('p1', 'localhost:3000');
  const [view] = electron.views;
  const prefs = view.options.webPreferences;
  assert.equal(prefs.session, electron.browserSession);
  assert.deepEqual(electron.partitions, [BROWSER_PARTITION]);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.preload, undefined);
  assert.equal(view.visible, false, 'a new page stays hidden until the renderer places it');
  assert.deepEqual(view.webContents.loaded, ['http://localhost:3000/']);
  assert.equal(electron.browserSession.userAgent, 'Mozilla/5.0 Chrome/140.0 Safari/537.36');

  const decisions = {};
  for (const permission of ['media', 'geolocation', 'notifications', 'clipboard-read', 'clipboard-sanitized-write']) {
    electron.browserSession.request(view.webContents, permission, (granted) => { decisions[permission] = granted; });
  }
  assert.deepEqual(decisions, { media: false, geolocation: false, notifications: false, 'clipboard-read': false, 'clipboard-sanitized-write': true });

  let cancelled = false;
  electron.browserSession.emit('will-download', { preventDefault: () => { cancelled = true; } }, { getURL: () => 'https://example.com/file.zip' });
  assert.equal(cancelled, true);
  assert.deepEqual(electron.external, ['https://example.com/file.zip'], 'downloads go to the default browser');
});

test('navigation stays on http(s) and new windows open in the same page', () => {
  const electron = fakeElectron();
  electron.panes.navigate('p1', 'https://example.com');
  const contents = electron.views[0].webContents;
  const navigate = (url) => {
    let prevented = false;
    contents.emit('will-navigate', { preventDefault: () => { prevented = true; } }, url);
    return prevented;
  };
  assert.equal(navigate('https://example.com/next'), false);
  assert.equal(navigate('file:///etc/passwd'), true);
  assert.equal(navigate('javascript:alert(1)'), true);
  assert.equal(navigate('mailto:someone@example.com'), true);
  assert.deepEqual(electron.external, ['mailto:someone@example.com'], 'mail links open in the mail app');

  let redirected = false;
  contents.emit('will-redirect', { preventDefault: () => { redirected = true; } }, 'chrome://settings');
  assert.equal(redirected, true);

  assert.deepEqual(contents.windowOpen({ url: 'https://example.com/popup' }), { action: 'deny' });
  assert.equal(contents.loaded.at(-1), 'https://example.com/popup');
  assert.deepEqual(contents.windowOpen({ url: 'file:///tmp/x' }), { action: 'deny' });
  assert.equal(contents.loaded.at(-1), 'https://example.com/popup');

  let webview = false;
  contents.emit('will-attach-webview', { preventDefault: () => { webview = true; } });
  assert.equal(webview, true);
  assert.throws(() => electron.panes.navigate('p1', 'file:///etc/passwd'), /Only http and https/);
});

test('show places one page at a time, hide and destroy release it', () => {
  const electron = fakeElectron();
  electron.panes.navigate('p1', '3000');
  electron.panes.navigate('p2', '4000');
  const [first, second] = electron.views;
  electron.panes.show('p1', BOUNDS);
  assert.deepEqual(first.bounds, BOUNDS);
  assert.equal(first.visible, true);
  electron.panes.show('p2', BOUNDS);
  assert.equal(first.visible, false, 'showing another project hides the first page');
  assert.equal(second.visible, true);
  electron.panes.show('p2', { ...BOUNDS, width: 0 });
  assert.equal(second.visible, false, 'an empty viewport shows nothing');
  electron.panes.show('p2', BOUNDS);
  electron.panes.hide('p1');
  assert.equal(second.visible, true, 'hiding one project leaves the others alone');
  electron.panes.hide();
  assert.equal(second.visible, false);
  electron.panes.destroy('p1');
  assert.equal(first.webContents.destroyed, true);
  assert.equal(electron.children.has(first), false);
  assert.equal(electron.panes.state('p1').url, '');
  electron.panes.destroyAll();
  assert.equal(second.webContents.destroyed, true);
});

test('the zoom of the Cuppet window scales the page bounds', () => {
  const electron = fakeElectron();
  electron.window.webContents.getZoomFactor = () => 1.25;
  electron.panes.show('p1', BOUNDS);
  assert.deepEqual(electron.views[0].bounds, { x: 125, y: 100, width: 500, height: 375 });
});

test(`at most ${MAX_BROWSER_PANES} pages are kept, closing the least recently used hidden one`, () => {
  const electron = fakeElectron();
  for (const id of ['a', 'b', 'c']) electron.panes.navigate(id, '3000');
  electron.panes.show('a', BOUNDS);
  electron.panes.navigate('d', '3000');
  const [a, b, c, d] = electron.views;
  assert.equal(b.webContents.destroyed, true, 'b was the oldest hidden page');
  assert.equal(a.webContents.destroyed, false, 'the visible page is kept');
  assert.equal(c.webContents.destroyed, false);
  assert.equal(d.webContents.destroyed, false);
});

test('state follows loading, failures, crashes and history', () => {
  const electron = fakeElectron();
  const state = electron.panes.navigate('p1', 'localhost:3000');
  assert.equal(state.url, 'http://localhost:3000/', 'the address shows before the page commits');
  assert.equal(state.secure, true);
  const contents = electron.views[0].webContents;

  contents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://localhost:3000/', true);
  let latest = electron.sent.at(-1);
  assert.equal(latest.projectId, 'p1');
  assert.equal(latest.error.code, -102);
  assert.match(latest.error.description, /dev server/);

  electron.panes.command('p1', 'reload');
  assert.equal(contents.loaded.at(-1), 'http://localhost:3000/', 'retrying a failed load loads the address again');
  assert.equal(electron.panes.state('p1').error, null);

  contents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'http://localhost:3000/', true);
  contents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://localhost:9/', false);
  assert.equal(electron.panes.state('p1').error, null, 'aborted loads and failed frames are not page errors');

  contents.commit('http://localhost:3000/');
  contents.title = 'My app';
  contents.emit('page-title-updated');
  latest = electron.sent.at(-1);
  assert.equal(latest.title, 'My app');
  assert.equal(latest.canGoBack, false);

  contents.emit('did-start-navigation', { url: 'http://localhost:3000/about', isMainFrame: true, isSameDocument: false });
  assert.equal(electron.panes.state('p1').url, 'http://localhost:3000/about');
  contents.commit('http://localhost:3000/about');
  assert.equal(electron.panes.state('p1').canGoBack, true);
  electron.panes.command('p1', 'back');
  assert.equal(electron.panes.state('p1').url, 'http://localhost:3000/');
  assert.equal(electron.panes.state('p1').canGoForward, true);

  electron.panes.command('p1', 'reload');
  assert.equal(contents.reloaded, 1);
  electron.panes.command('p1', 'devtools');
  assert.equal(contents.devtools, true);
  assert.throws(() => electron.panes.command('p1', 'print'), /Unknown browser command/);

  contents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(electron.panes.state('p1').error.code, 'crashed');
});

test('shortcuts in the page act on the page, not on the Cuppet window', () => {
  const electron = fakeElectron();
  electron.panes.navigate('p1', '3000');
  const contents = electron.views[0].webContents;
  contents.commit('http://localhost:3000/');
  const press = (input) => {
    let prevented = false;
    contents.emit('before-input-event', { preventDefault: () => { prevented = true; } }, { type: 'keyDown', meta: false, control: false, alt: false, shift: false, ...input });
    return prevented;
  };
  assert.equal(press({ key: 'r', meta: true }), true);
  assert.equal(contents.reloaded, 1);
  assert.equal(press({ key: 'l', meta: true }), true);
  assert.deepEqual(electron.focused, ['p1']);
  assert.equal(press({ key: 'c', meta: true }), false, 'copy and other keys reach the page');
});

test('the renderer hides the page under overlapping dialogs and while resizing', () => {
  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
  assert.equal(model.rectsOverlap(rect(0, 0, 10, 10), rect(5, 5, 10, 10)), true);
  assert.equal(model.rectsOverlap(rect(0, 0, 10, 10), rect(10, 0, 10, 10)), false, 'touching edges do not overlap');
  assert.equal(model.rectsOverlap(rect(0, 0, 10, 10), rect(2, 2, 0, 0)), false, 'hidden elements do not count');

  const element = (box, parent = null) => ({ box, parent, contains(other) { for (let node = other; node; node = node.parent) if (node === this) return true; return false; }, getBoundingClientRect() { return box; } });
  const make = (overlays, resizing = false) => {
    const viewport = element(rect(600, 80, 400, 500));
    viewport.ownerDocument = {
      body: { classList: { contains: (name) => resizing && name === 'workspace-panel-resizing' } },
      querySelectorAll: () => overlays.map((box) => box === 'inside' ? element(rect(650, 100, 50, 50), viewport) : element(box)),
    };
    return viewport;
  };
  assert.equal(model.browserViewObscured(make([])), false);
  assert.equal(model.browserViewObscured(make([rect(0, 0, 1200, 800)])), true, 'a full-window backdrop covers the page');
  assert.equal(model.browserViewObscured(make([rect(100, 500, 200, 100)])), false, 'a menu over the chat does not');
  assert.equal(model.browserViewObscured(make(['inside'])), false);
  assert.equal(model.browserViewObscured(make([], true)), true);
  assert.match(model.BROWSER_OVERLAY_SELECTOR, /modal-backdrop/);
  assert.match(model.BROWSER_OVERLAY_SELECTOR, /\[role="dialog"\]/);
});

test('addresses read like a browser address bar', () => {
  assert.equal(model.displayBrowserUrl('http://localhost:3000/'), 'localhost:3000');
  assert.equal(model.displayBrowserUrl('http://localhost:3000/app?x=1#top'), 'localhost:3000/app?x=1#top');
  assert.equal(model.displayBrowserUrl('https://example.com/'), 'example.com');
  assert.equal(model.displayBrowserUrl('http://example.com/'), 'http://example.com', 'plain http elsewhere keeps its scheme');
  assert.equal(model.displayBrowserUrl(''), '');
});

test('the Browser tab starts with an address bar and a hint', () => {
  const html = renderToStaticMarkup(React.createElement(BrowserTab, { projectId: 'p1' }));
  assert.match(html, /aria-label="Address"/);
  assert.match(html, /placeholder="localhost:3000"/);
  assert.match(html, /Preview a page from this project/);
  assert.match(html, /aria-label="Back"[^>]*disabled/);
  assert.match(html, /aria-label="Reload"[^>]*disabled/);
  assert.doesNotMatch(html, /Not secure/);
  assert.match(html, /aria-label="Annotate for chat"[^>]*disabled/, 'nothing to annotate before a page is open');
});

test('capture returns the visible page as PNG data with its address', async () => {
  const electron = fakeElectron();
  await assert.rejects(electron.panes.capture('p1'), /Open a page/, 'no page yet');
  electron.panes.navigate('p1', '3000');
  const [view] = electron.views;
  view.webContents.commit('http://localhost:3000/');
  view.webContents.title = 'App';
  await assert.rejects(electron.panes.capture('p1'), /Open a page/, 'a hidden page is not captured');
  electron.panes.show('p1', BOUNDS);
  const shot = await electron.panes.capture('p1');
  assert.deepEqual(shot, { projectId: 'p1', url: 'http://localhost:3000/', title: 'App', dataUrl: 'data:image/png;base64,full800x600', width: 800, height: 600 });
  assert.equal(view.webContents.resizedTo, undefined);

  view.webContents.captureSize = { width: 8192, height: 2048 };
  const large = await electron.panes.capture('p1');
  assert.equal(large.width, MAX_CAPTURE_EDGE, 'very large captures are scaled down before crossing IPC');
  assert.equal(large.height, 1024);

  view.webContents.captureSize = { width: 0, height: 0 };
  await assert.rejects(electron.panes.capture('p1'), /could not be captured/);

  view.webContents.capturePage = () => Promise.reject(new Error('Current display surface not available for capture'));
  await assert.rejects(electron.panes.capture('p1'), /could not be captured\. Make sure the Cuppet window is visible/);
  delete view.webContents.capturePage;

  view.webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://localhost:3000/', true);
  await assert.rejects(electron.panes.capture('p1'), /Open a page/, 'an error page is not captured');
});

test('annotation selections map onto screenshot pixels', () => {
  // A 1600x1200 capture (2x display) shown in a 400x400 box: drawn at 400x300, 50px from the top.
  const shown = model.containedImageRect({ width: 400, height: 400 }, { width: 1600, height: 1200 });
  assert.deepEqual(shown, { x: 0, y: 50, width: 400, height: 300 });
  assert.deepEqual(model.containedImageRect({ width: 0, height: 400 }, { width: 10, height: 10 }), { x: 0, y: 0, width: 0, height: 0 });

  assert.deepEqual(model.selectionBetween({ x: 50, y: 80 }, { x: 10, y: 20 }), { x: 10, y: 20, width: 40, height: 60 }, 'dragging up and left works');
  assert.deepEqual(model.clampPoint({ x: -5, y: 500 }, shown), { x: 0, y: 350 }, 'selection stays on the screenshot');

  assert.deepEqual(model.selectionToImagePixels({ x: 100, y: 100, width: 50, height: 25 }, shown, { width: 1600, height: 1200 }), { x: 400, y: 200, width: 200, height: 100 });
  assert.equal(model.selectionToImagePixels(null, shown, { width: 1600, height: 1200 }), null, 'no selection means the whole page');
  assert.equal(model.selectionToImagePixels({ x: 100, y: 100, width: 3, height: 40 }, shown, { width: 1600, height: 1200 }), null, 'a click is not a selection');
  const edge = model.selectionToImagePixels({ x: 390, y: 340, width: 30, height: 30 }, shown, { width: 1600, height: 1200 });
  assert.deepEqual(edge, { x: 1560, y: 1160, width: 40, height: 40 }, 'selections are cut at the image edge');

  assert.deepEqual(model.fitWithin(3200, 1600), { width: 1600, height: 800 });
  assert.deepEqual(model.fitWithin(300, 200), { width: 300, height: 200 }, 'small crops are not enlarged');
  assert.deepEqual(model.fitWithin(0, 200), { width: 0, height: 0 });
});

test('annotations are named after the page and carry the note', () => {
  const at = new Date(2026, 10, 25, 9, 4, 7);
  assert.equal(model.annotationFileName('http://localhost:3000/settings', at), 'localhost-3000-2026-11-25-090407.png');
  assert.equal(model.annotationFileName('https://Example.com/', at, 'jpg'), 'example-com-2026-11-25-090407.jpg');
  assert.equal(model.annotationFileName('not a url', at), 'page-2026-11-25-090407.png');

  assert.equal(model.annotationPrompt('  ', 'http://localhost:3000/', true), '', 'no note adds no text');
  assert.equal(model.annotationPrompt('The button overlaps', 'http://localhost:3000/settings', true), 'About the attached screenshot of part of localhost:3000/settings: The button overlaps');
  assert.equal(model.annotationPrompt('Looks off', 'https://example.com/', false), 'About the attached screenshot of example.com: Looks off');

  assert.equal(model.dataUrlBytes('data:image/png;base64,AAAA'), 3);
  assert.equal(model.dataUrlBytes('data:image/png;base64,AAA='), 2);
});

test('the composer takes attachments for its own session only', () => {
  assert.equal(composerAttach.appendComposerText('', 'note'), 'note');
  assert.equal(composerAttach.appendComposerText('Fix this\n  ', 'note'), 'Fix this\n\nnote');
  assert.equal(composerAttach.appendComposerText('Fix this', '  '), 'Fix this');

  const target = new EventTarget();
  const previous = globalThis.window;
  globalThis.window = target;
  try {
    assert.equal(composerAttach.requestComposerAttach('s1', [{ name: 'a.png' }]), 'unavailable', 'nobody is listening');
    const received = [];
    target.addEventListener(composerAttach.COMPOSER_ATTACH_EVENT, (event) => {
      if (event.detail.sessionId !== 's1') return;
      received.push(event.detail);
      event.detail.result = 'attached';
    });
    assert.equal(composerAttach.requestComposerAttach('s2', [{ name: 'a.png' }]), 'unavailable');
    assert.equal(composerAttach.requestComposerAttach('s1', [{ name: 'a.png' }], 'look'), 'attached');
    assert.equal(received.length, 1);
    assert.equal(received[0].text, 'look');
  } finally {
    globalThis.window = previous;
  }
});

function fakePopup() {
  const popup = new EventEmitter();
  popup.webContents = new EventEmitter();
  popup.webContents.loaded = [];
  popup.webContents.loadURL = (url) => { popup.webContents.loaded.push(url); return Promise.resolve(); };
  popup.webContents.setWindowOpenHandler = (handler) => { popup.webContents.windowOpen = handler; };
  popup.closed = false;
  popup.isDestroyed = () => popup.closed;
  popup.close = () => { popup.closed = true; popup.emit('closed'); };
  return popup;
}

test('real pop-ups open in their own sandboxed window, up to a limit, and tab links stay in the page', () => {
  const electron = fakeElectron();
  electron.panes.navigate('p1', 'https://example.com');
  const contents = electron.views[0].webContents;
  const opened = contents.windowOpen({ url: 'https://accounts.example.com/sign-in', disposition: 'new-window' });
  assert.equal(opened.action, 'allow');
  const options = opened.overrideBrowserWindowOptions;
  assert.equal(options.parent, electron.window, 'the pop-up belongs to the Cuppet window');
  assert.equal(options.webPreferences.session, electron.browserSession);
  assert.equal(options.webPreferences.sandbox, true);
  assert.equal(options.webPreferences.nodeIntegration, false);
  assert.equal(options.webPreferences.preload, undefined);

  assert.deepEqual(contents.windowOpen({ url: 'https://example.com/tab', disposition: 'foreground-tab' }), { action: 'deny' });
  assert.equal(contents.loaded.at(-1), 'https://example.com/tab', 'a link that asks for a tab opens in the page');

  const popups = Array.from({ length: MAX_BROWSER_POPUPS }, () => fakePopup());
  for (const popup of popups) contents.emit('did-create-window', popup);
  assert.deepEqual(contents.windowOpen({ url: 'https://example.com/one-more', disposition: 'new-window' }), { action: 'deny' });
  assert.equal(contents.loaded.at(-1), 'https://example.com/one-more', 'past the limit a pop-up loads in the page');
  popups[0].close();
  assert.equal(contents.windowOpen({ url: 'https://example.com/again', disposition: 'new-window' }).action, 'allow', 'closing a pop-up frees its place');

  // A pop-up keeps the navigation policy, and its own pop-ups load inside it.
  const popup = popups[1];
  let prevented = false;
  popup.webContents.emit('will-navigate', { preventDefault: () => { prevented = true; } }, 'file:///etc/hosts');
  assert.equal(prevented, true);
  assert.deepEqual(popup.webContents.windowOpen({ url: 'https://accounts.example.com/next' }), { action: 'deny' });
  assert.deepEqual(popup.webContents.loaded, ['https://accounts.example.com/next']);
  assert.deepEqual(popup.webContents.windowOpen({ url: 'mailto:help@example.com' }), { action: 'deny' });
  assert.deepEqual(electron.external, ['mailto:help@example.com']);

  electron.panes.destroy('p1');
  assert.equal(popups.every((item) => item.closed), true, 'closing the page closes its pop-ups');
});

test('downloads are saved in the Downloads folder under a safe, unused name and can be shown', async (t) => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'cuppet-downloads-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'report.pdf'), 'existing');

  assert.equal(safeDownloadName('../../etc/passwd'), 'passwd');
  assert.equal(safeDownloadName('C:\\Users\\me\\a<b>.txt'), 'a_b_.txt');
  assert.equal(safeDownloadName('...'), 'download');
  assert.equal(safeDownloadName(''), 'download');
  assert.equal(uniqueDownloadPath('/d', 'a.txt', (path) => path === '/d/a.txt' || path === '/d/a (1).txt'), '/d/a (2).txt');
  assert.equal(uniqueDownloadPath('/d', 'notes', () => false), '/d/notes');

  // Windows refuses device names as files and drops trailing dots and spaces.
  assert.equal(safeDownloadName('CON.txt'), '_CON.txt');
  assert.equal(safeDownloadName('nul'), '_nul');
  assert.equal(safeDownloadName('com1.tar.gz'), '_com1.tar.gz');
  assert.equal(safeDownloadName('console.log'), 'console.log');
  assert.equal(safeDownloadName('report.pdf. '), 'report.pdf');
  assert.equal(safeDownloadName(`${'a'.repeat(199)}. tail`).endsWith('.'), false, 'cutting the name cannot leave a trailing dot');
  // Two downloads that differ only in case are one file on NTFS and APFS.
  assert.equal(downloadPathKey('C:\\Users\\me\\Downloads\\Report.pdf', 'win32'), downloadPathKey('c:\\users\\me\\downloads\\report.pdf', 'win32'));
  assert.notEqual(downloadPathKey('/home/me/Report.pdf', 'linux'), downloadPathKey('/home/me/report.pdf', 'linux'));

  const reports = [];
  const shown = [];
  const electron = fakeElectron({
    downloadsDirectory: () => directory,
    sendDownload: (value) => reports.push(value),
    showItemInFolder: (path) => shown.push(path),
  });
  electron.panes.navigate('p1', 'https://example.com');
  const contents = electron.views[0].webContents;
  const item = (filename) => {
    const value = new EventEmitter();
    value.getFilename = () => filename;
    value.getURL = () => `https://example.com/${filename}`;
    value.setSavePath = (path) => { value.savePath = path; };
    value.getReceivedBytes = () => 10;
    value.getTotalBytes = () => 10;
    return value;
  };
  const first = item('report.pdf');
  const second = item('report.pdf');
  let cancelled = false;
  const event = { preventDefault: () => { cancelled = true; } };
  electron.browserSession.emit('will-download', event, first, contents);
  electron.browserSession.emit('will-download', event, second, contents);
  assert.equal(cancelled, false);
  assert.equal(first.savePath, join(directory, 'report (1).pdf'), 'an existing file is not overwritten');
  assert.equal(second.savePath, join(directory, 'report (2).pdf'), 'two downloads at once get different names');
  assert.deepEqual(electron.external, [], 'nothing goes to the default browser');
  assert.deepEqual(reports.map((report) => [report.id, report.projectId, report.filename, report.state]), [
    ['1', 'p1', 'report (1).pdf', 'progressing'],
    ['2', 'p1', 'report (2).pdf', 'progressing'],
  ]);

  await writeFile(first.savePath, 'done');
  first.emit('done', {}, 'completed');
  second.emit('done', {}, 'cancelled');
  assert.deepEqual(reports.slice(2).map((report) => [report.id, report.state]), [['1', 'completed'], ['2', 'cancelled']]);
  assert.deepEqual(electron.panes.revealDownload('1'), { revealed: true });
  assert.deepEqual(shown, [first.savePath]);
  assert.throws(() => electron.panes.revealDownload('2'), /no longer available/, 'only finished downloads can be shown');
  assert.throws(() => electron.panes.revealDownload('/etc/passwd'), /no longer available/);
  await rm(first.savePath);
  assert.throws(() => electron.panes.revealDownload('1'), /moved or deleted/);
});

test('a mouse back or forward button acts on the page only while it has focus', () => {
  assert.equal(browserAppCommand('browser-backward'), 'back');
  assert.equal(browserAppCommand('browser-forward'), 'forward');
  assert.equal(browserAppCommand('media-play-pause'), null);
  const electron = fakeElectron({ platform: 'win32' });
  electron.panes.show('p1', BOUNDS);
  const contents = electron.views[0].webContents;
  contents.commit('https://example.com/a');
  contents.commit('https://example.com/b');
  assert.equal(electron.panes.appCommand('browser-backward'), false, 'the chat keeps the button when the page is not focused');
  assert.equal(contents.url, 'https://example.com/b');
  contents.focused = true;
  assert.equal(electron.panes.appCommand('browser-backward'), true);
  assert.equal(contents.url, 'https://example.com/a');
  assert.equal(electron.panes.appCommand('browser-forward'), true);
  assert.equal(contents.url, 'https://example.com/b');
  assert.equal(electron.panes.appCommand('media-play-pause'), false);
  electron.panes.hide('p1');
  assert.equal(electron.panes.appCommand('browser-backward'), false, 'a hidden page is left alone');
});

test('right-clicking a page shows a menu that acts on that page', () => {
  const menus = [];
  const copied = [];
  const electron = fakeElectron({ showContextMenu: (template, window) => menus.push({ template, window }), copyText: (text) => copied.push(text) });
  electron.panes.navigate('p1', 'https://example.com');
  const contents = electron.views[0].webContents;
  contents.commit('https://example.com/');
  contents.emit('context-menu', {}, { linkURL: 'https://example.com/docs', x: 4, y: 5, editFlags: {} });
  assert.equal(menus.length, 1);
  assert.equal(menus[0].window, electron.window);
  const labels = menus[0].template.map((item) => item.label ?? '-');
  assert.deepEqual(labels, ['Open Link', 'Open Link in Your Browser', 'Copy Link Address', '-', 'Back', 'Forward', 'Reload', '-', 'Inspect Element']);
  const byLabel = (label) => menus[0].template.find((item) => item.label === label);
  assert.equal(byLabel('Back').enabled, false);
  byLabel('Open Link').click();
  assert.equal(contents.loaded.at(-1), 'https://example.com/docs');
  byLabel('Open Link in Your Browser').click();
  assert.deepEqual(electron.external, ['https://example.com/docs']);
  byLabel('Copy Link Address').click();
  assert.deepEqual(copied, ['https://example.com/docs']);

  const edited = [];
  const editable = browserContextMenuTemplate({ isEditable: true, editFlags: { canCopy: true, canPaste: false } }, { edit: (command) => edited.push(command) });
  assert.deepEqual(editable.filter((item) => item.label).map((item) => [item.label, item.enabled]).slice(0, 6), [
    ['Undo', false], ['Redo', false], ['Cut', false], ['Copy', true], ['Paste', false], ['Select All', true],
  ]);
  editable.find((item) => item.label === 'Paste').click();
  assert.deepEqual(edited, ['paste']);
  const selection = browserContextMenuTemplate({ selectionText: ' some text ' }, {});
  assert.equal(selection[0].label, 'Copy');
  const unsafe = browserContextMenuTemplate({ linkURL: 'javascript:alert(1)', mediaType: 'image', srcURL: 'file:///x.png' }, {});
  assert.equal(unsafe.some((item) => /Link|Image/.test(item.label ?? '')), false, 'only web links and images get their own items');
});

test("Cuppet's own shortcuts still reach the app while the page has focus", () => {
  const key = (key, extra = {}) => ({ type: 'keyDown', key, code: '', meta: false, control: false, alt: false, shift: false, ...extra });
  assert.deepEqual(appShortcut(key('j', { meta: true, code: 'KeyJ' }), 'darwin'), { key: 'j', code: 'KeyJ', altKey: false, shiftKey: false, metaKey: true, ctrlKey: false });
  assert.equal(appShortcut(key('ß', { meta: true, alt: true, code: 'KeyS' }), 'darwin').key, 's', 'Alt+S on macOS types ß, the code still names S');
  assert.equal(appShortcut(key('j', { control: true }), 'win32').code, 'KeyJ', 'the code is derived from the key when missing');
  assert.equal(appShortcut(key('j', { control: true }), 'darwin'), null);
  assert.equal(appShortcut(key('s', { meta: true, code: 'KeyS' }), 'darwin'), null, 'Cmd+S without Alt belongs to the page');
  assert.equal(appShortcut(key('r', { meta: true, code: 'KeyR' }), 'darwin'), null);
  assert.equal(appShortcut({ ...key('j', { meta: true, code: 'KeyJ' }), type: 'keyUp' }, 'darwin'), null);

  // Workspace panel shortcuts reach Cuppet from a focused page, but AltGr typing stays with the page.
  assert.deepEqual(appShortcut(key('¡', { meta: true, alt: true, code: 'Digit1' }), 'darwin'), { key: '1', code: 'Digit1', altKey: true, shiftKey: false, metaKey: true, ctrlKey: false }, 'Option+1 types ¡ on macOS; the code still names 1');
  assert.equal(appShortcut(key('∫', { meta: true, alt: true, code: 'KeyB' }), 'darwin').key, 'b');
  assert.equal(appShortcut(key('3', { control: true, alt: true, code: 'Digit3' }), 'win32').key, '3');
  assert.equal(appShortcut(key('4', { control: true, alt: true }), 'win32').code, 'Digit4', 'the code is derived from a digit key when missing');
  assert.equal(appShortcut(key('b', { control: true, alt: true, code: 'KeyB' }), 'linux').key, 'b');
  // AltGr reports Ctrl+Alt on Windows. AltGr+2 types @ on many layouts and AltGr+S types ś on Polish ones.
  assert.equal(appShortcut(key('@', { control: true, alt: true, code: 'Digit2' }), 'win32'), null);
  assert.equal(appShortcut(key('ś', { control: true, alt: true, code: 'KeyS' }), 'win32'), null);
  assert.equal(appShortcut(key('5', { control: true, alt: true, code: 'Digit5' }), 'win32'), null, 'only tabs that exist have shortcuts');
  assert.equal(appShortcut(key('1', { control: true, code: 'Digit1' }), 'win32'), null, 'Ctrl+1 without Alt belongs to the page');

  const replayed = [];
  const electron = fakeElectron({ sendAppShortcut: (shortcut) => replayed.push(shortcut) });
  electron.panes.navigate('p1', 'https://example.com');
  const contents = electron.views[0].webContents;
  let prevented = 0;
  const event = { preventDefault: () => { prevented += 1; } };
  contents.emit('before-input-event', event, key('j', { meta: true, code: 'KeyJ' }));
  assert.equal(prevented, 1);
  assert.deepEqual(replayed.map((shortcut) => shortcut.code), ['KeyJ']);
  contents.emit('before-input-event', event, key('a', { meta: true, code: 'KeyA' }));
  assert.equal(prevented, 1, 'other keys are left to the page');
  assert.equal(replayed.length, 1);
});

test('covering a page hides it and returns a snapshot sized to the viewport', async () => {
  const electron = fakeElectron();
  assert.equal(await electron.panes.cover('p1'), null, 'no page');
  electron.panes.navigate('p1', '3000');
  const [view] = electron.views;
  view.webContents.commit('http://localhost:3000/');
  assert.equal(await electron.panes.cover('p1'), null, 'a hidden page has nothing to cover');
  const image = (width, height) => ({
    isEmpty: () => !width || !height,
    getSize: () => ({ width, height }),
    resize: ({ width: next }) => image(next, Math.round(height * next / width)),
    toJPEG: () => Buffer.from(`jpeg${width}x${height}`),
  });
  view.webContents.capturePage = () => Promise.resolve(image(800, 600));
  electron.panes.show('p1', BOUNDS);
  const shot = await electron.panes.cover('p1');
  assert.equal(view.visible, false);
  assert.deepEqual(shot, { projectId: 'p1', dataUrl: `data:image/jpeg;base64,${Buffer.from('jpeg400x300').toString('base64')}`, width: 400, height: 300 });

  // Shown again while the snapshot is taken: the page stays and no snapshot is used.
  electron.panes.show('p1', BOUNDS);
  let release;
  view.webContents.capturePage = () => new Promise((resolve) => { release = () => resolve(image(800, 600)); });
  const pending = electron.panes.cover('p1');
  await Promise.resolve();
  electron.panes.show('p1', BOUNDS);
  release();
  assert.equal(await pending, null);
  assert.equal(view.visible, true);

  // A failed capture still hides the page, with a blank cover.
  view.webContents.capturePage = () => Promise.reject(new Error('Current display surface not available'));
  assert.equal(await electron.panes.cover('p1'), null);
  assert.equal(view.visible, false);
});

test('console warnings and errors are captured per navigation and capped cleanly', () => {
  const electron = fakeElectron();
  electron.panes.navigate('p1', 'https://example.com');
  const contents = electron.views[0].webContents;
  contents.emit('console-message', { level: 'info', message: 'ignore info', lineNumber: 1, sourceId: 'app.js' });
  contents.emit('console-message', { level: 'warning', message: 'Deprecated API', lineNumber: 12, sourceId: 'app.js' });
  contents.emit('console-message', { level: 'error', message: 'Uncaught ReferenceError: foo', lineNumber: 42, sourceId: 'main.js' });
  contents.emit('console-message', null, 3, 'Legacy signature error', 9, 'legacy.js');

  let state = electron.panes.state('p1');
  assert.equal(state.consoleErrors.length, 3);
  assert.deepEqual(
    state.consoleErrors.map((entry) => [entry.level, entry.message, entry.line]),
    [
      ['warning', 'Deprecated API', 12],
      ['error', 'Uncaught ReferenceError: foo', 42],
      ['error', 'Legacy signature error', 9],
    ],
  );

  // Subframe navigations preserve current page errors.
  contents.emit('did-start-navigation', { url: 'https://example.com/frame', isMainFrame: false, isSameDocument: false });
  assert.equal(electron.panes.state('p1').consoleErrors.length, 3);

  // Main-frame navigation clears prior console errors.
  contents.emit('did-start-navigation', { url: 'https://example.com/next', isMainFrame: true, isSameDocument: false });
  assert.deepEqual(electron.panes.state('p1').consoleErrors, []);

  for (let i = 0; i < 40; i += 1) {
    contents.emit('console-message', { level: 'error', message: `err ${i}` });
  }
  state = electron.panes.state('p1');
  assert.equal(state.consoleErrors.length, 30);
  assert.equal(state.consoleErrors[0].message, 'err 10');
  assert.equal(state.consoleErrors.at(-1).message, 'err 39');
});
