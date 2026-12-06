// Lets the coding agent drive a project's page in the Browser tab: navigate, read, click, type and so on.
//
// Requests come from the runtime process (src/runtime/app-browser.mjs), which has already asked the
// user for permission. Each request that acts on a page carries the origin that permission was given
// for, and is refused if the page has since moved to another origin. Clicks and key presses are real
// input events sent to the page, so pages see the same events a person's input makes; reading the page
// runs in an isolated JavaScript world (browser-agent-page.mjs) that page scripts cannot reach. What
// input events and page scripts cannot do (dialogs, file choosers, viewport size, HTML drag and drop,
// the network log) goes through the page's DevTools protocol session (browser-agent-devtools.mjs).
import { AGENT_WORLD_ID, pageScript } from './browser-agent-page.mjs';
import { createDevtoolsSession, describeDialog, dialogNotice, formatNetwork } from './browser-agent-devtools.mjs';
import { normalizeBrowserUrl } from './browser-url.mjs';

export const BROWSER_AGENT_OPS = ['status', 'resolve', 'navigate', 'snapshot', 'screenshot', 'click', 'type', 'press', 'scroll', 'select', 'hover', 'drag', 'upload', 'dialog', 'resize', 'wait', 'evaluate', 'console', 'network'];
/** Ops that change the page. Each must name the origin the user allowed. */
export const BROWSER_AGENT_CONTROL_OPS = new Set(['navigate', 'click', 'type', 'press', 'scroll', 'select', 'hover', 'drag', 'upload', 'dialog', 'resize', 'evaluate']);
/** Ops that still work while a JavaScript dialog blocks the page. */
const DIALOG_SAFE_OPS = new Set(['dialog', 'screenshot', 'console', 'network']);
/** Longest edge of a screenshot given to the agent. Larger images cost tokens without helping models see more. */
export const MAX_AGENT_SCREENSHOT_EDGE = 1568;
export const MAX_AGENT_WAIT_MS = 30_000;
/** Smallest and largest page size the agent can set with resize, in CSS pixels. */
export const AGENT_VIEWPORT_LIMITS = { min: 200, maxWidth: 3840, maxHeight: 4000 };
export const MAX_AGENT_UPLOAD_FILES = 20;
const NAVIGATION_TIMEOUT_MS = 20_000;
const SETTLE_TIMEOUT_MS = 8_000;
const EVALUATE_TIMEOUT_MS = 15_000;
const FILE_CHOOSER_TIMEOUT_MS = 5_000;
const DRAG_STEPS = 12;
const WAIT_POLL_MS = 250;
const MAX_OUTPUT = 24_000;
const MAX_TEXT_INPUT = 20_000;
const REF = /^e\d{1,7}$/;

const KEY_CODES = {
  enter: 'Enter', return: 'Enter', tab: 'Tab', escape: 'Escape', esc: 'Escape', backspace: 'Backspace',
  delete: 'Delete', del: 'Delete', insert: 'Insert', space: 'Space', spacebar: 'Space',
  arrowup: 'Up', up: 'Up', arrowdown: 'Down', down: 'Down', arrowleft: 'Left', left: 'Left', arrowright: 'Right', right: 'Right',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
};
const KEY_CHARS = { Enter: '\r', Space: ' ' };

/** The origin of an http(s) address, or '' for anything else (about:blank, a load error...). */
export function pageOrigin(url) {
  try {
    const parsed = new URL(String(url ?? ''));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : '';
  } catch {
    return '';
  }
}

/**
 * Parses a key or key combination such as "Enter", "a", "Shift+Tab" or "Mod+K" (Mod is Cmd on macOS
 * and Ctrl elsewhere) into the fields of Electron keyboard input events.
 */
export function parseKeyCombo(value, platform = process.platform) {
  const source = String(value ?? '').trim();
  if (!source || source.length > 40) throw new Error('Give a key such as "Enter", "Escape", "a" or "Mod+A".');
  const parts = source === '+' ? ['+'] : source.endsWith('++') ? [...source.slice(0, -2).split('+'), '+'] : source.split('+');
  const keyName = parts.pop().trim();
  const modifiers = [];
  for (const part of parts) {
    const name = part.trim().toLowerCase();
    const modifier = { shift: 'shift', control: 'control', ctrl: 'control', alt: 'alt', option: 'alt', opt: 'alt', meta: 'meta', cmd: 'meta', command: 'meta', super: 'meta', win: 'meta', mod: platform === 'darwin' ? 'meta' : 'control' }[name];
    if (!modifier) throw new Error(`Unknown modifier "${part}". Use Shift, Control, Alt, Meta or Mod.`);
    if (!modifiers.includes(modifier)) modifiers.push(modifier);
  }
  let keyCode;
  if ([...keyName].length === 1) keyCode = keyName;
  else if (KEY_CODES[keyName.toLowerCase()]) keyCode = KEY_CODES[keyName.toLowerCase()];
  else if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(keyName)) keyCode = keyName.toUpperCase();
  else throw new Error(`Unknown key "${keyName}".`);
  const shifted = modifiers.includes('shift') && /^[a-z]$/.test(keyCode) ? keyCode.toUpperCase() : keyCode;
  const typing = !modifiers.includes('control') && !modifiers.includes('meta');
  const char = KEY_CHARS[keyCode] ?? ([...keyCode].length === 1 && typing ? shifted : null);
  return { keyCode: shifted, modifiers, char, label: [...modifiers.map((item) => item[0].toUpperCase() + item.slice(1)), keyName].join('+') };
}

/** Where a click given in screenshot pixels lands on the page, in CSS pixels. */
export function screenshotPointToPage(point, shot) {
  if (!shot || !(shot.width > 0) || !(shot.height > 0) || !(shot.cssWidth > 0) || !(shot.cssHeight > 0)) return { x: point.x, y: point.y };
  return { x: point.x * (shot.cssWidth / shot.width), y: point.y * (shot.cssHeight / shot.height) };
}

/**
 * The page size the agent asked for, checked, and the scale that fits it in the page area (`view`,
 * window pixels). A size larger than the Browser tab is shown scaled down, as DevTools device mode does.
 */
export function viewportRequest(args, view) {
  const width = Number(args?.width);
  const height = Number(args?.height);
  const { min, maxWidth, maxHeight } = AGENT_VIEWPORT_LIMITS;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < min || height < min || width > maxWidth || height > maxHeight) {
    throw new Error(`Give a whole-number width from ${min} to ${maxWidth} and height from ${min} to ${maxHeight} CSS pixels, or reset: true.`);
  }
  const fit = Math.min(1, (Number(view?.width) || width) / width, (Number(view?.height) || height) / height);
  return { width, height, mobile: Boolean(args?.mobile), scale: Math.max(0.1, Math.floor(fit * 1000) / 1000) };
}

/** Points between `from` and `to`, excluding `from` and including `to`, for a drag the page can follow. */
export function dragPath(from, to, steps = DRAG_STEPS) {
  const count = Math.max(1, Math.round(steps));
  return Array.from({ length: count }, (_, index) => ({ x: from.x + ((to.x - from.x) * (index + 1)) / count, y: from.y + ((to.y - from.y) * (index + 1)) / count }));
}

/** Formats a snapshot from the page into the text the agent reads. */
export function formatSnapshot(snapshot) {
  const viewport = snapshot?.viewport ?? {};
  const lines = [
    `Page: ${JSON.stringify(String(snapshot?.title ?? ''))} — ${snapshot?.url ?? ''}`,
    `Viewport ${viewport.width ?? '?'}×${viewport.height ?? '?'} CSS px, scrolled to x=${viewport.scrollX ?? 0} y=${viewport.scrollY ?? 0} of ${viewport.scrollWidth ?? '?'}×${viewport.scrollHeight ?? '?'}.`,
    'Interactive elements are listed in page order as [ref] role "name" state. Pass a ref to cuppet_browser_click, _type, _select, _hover or _scroll. Refs stay valid until the page navigates.',
    '',
    ...(Array.isArray(snapshot?.lines) ? snapshot.lines : []),
  ];
  if (snapshot?.omitted > 0) lines.push('', `(${snapshot.omitted} more interactive elements were not listed. Raise max_elements, or scroll and take another snapshot.)`);
  if (snapshot?.textTruncated) lines.push('(Page text was cut short. Scroll, or use cuppet_browser_evaluate to read a specific part.)');
  if (!snapshot?.elements && !snapshot?.lines?.length) lines.push('(The page shows no text or interactive elements. It may still be loading, or draw everything in a canvas: take a screenshot.)');
  return capText(lines.join('\n'));
}

export function createBrowserAgent({
  panes,
  platform = process.platform,
  onActivity = () => {},
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const shots = new Map();
  const queues = new Map();
  // One DevTools session per page, kept while the page lives.
  const sessions = new WeakMap();
  // The page each project's agent last used, so status can report its dialog and viewport.
  const lastPage = new Map();

  function devtools(contents) {
    let session = sessions.get(contents);
    if (!session) {
      session = createDevtoolsSession(contents);
      sessions.set(contents, session);
    }
    return session;
  }

  /** Runs one agent request. Requests for the same project run one at a time, in order. */
  function run(projectId, op, args = {}) {
    const previous = queues.get(projectId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => execute(projectId, op, record(args)));
    queues.set(projectId, next);
    const forget = () => { if (queues.get(projectId) === next) queues.delete(projectId); };
    next.then(forget, forget);
    return next;
  }

  async function execute(projectId, op, args) {
    if (!BROWSER_AGENT_OPS.includes(op)) throw new Error(`Unknown browser operation: ${op}`);
    if (op === 'status') return status(projectId);
    if (op === 'resolve') return resolve(args);
    let handle = await panes.agentPage(projectId);
    // A page that has never loaded anything answers no DevTools commands, so it loads a blank page first.
    if (!handle.contents.getURL()) {
      await Promise.resolve(handle.contents.loadURL('about:blank')).catch(() => undefined);
      handle = await panes.agentPage(projectId);
    }
    const cdp = devtools(handle.contents);
    lastPage.set(projectId, handle.contents);
    await cdp.ready();
    await keepViewport(handle, cdp);
    if (BROWSER_AGENT_CONTROL_OPS.has(op)) checkOrigin(op, handle, args);
    if (cdp.state.dialog && !DIALOG_SAFE_OPS.has(op)) throw new Error(`${dialogNotice(cdp.state.dialog)} Nothing else can be done on the page until then.`);
    report(projectId, op, 'start');
    let ok = false;
    try {
      const result = await OPERATIONS[op](projectId, handle, args, cdp);
      ok = true;
      return result;
    } finally {
      report(projectId, op, 'end', ok);
    }
  }

  function report(projectId, op, phase, ok) {
    try { onActivity({ projectId, op, phase, ...(phase === 'end' ? { ok: Boolean(ok) } : {}) }); } catch {}
  }

  function status(projectId) {
    const state = panes.state(projectId);
    const lines = state.url
      ? [`Page: ${JSON.stringify(state.title || '')} — ${state.url}`, state.loading ? 'The page is still loading.' : 'The page has finished loading.']
      : ['No page is open in the Browser tab. Use cuppet_browser_navigate to open one, for example your dev server.'];
    if (state.error) lines.push(`Load error: ${state.error.description}`);
    const errors = (state.consoleErrors ?? []).filter((entry) => entry.level === 'error').length;
    if (state.consoleErrors?.length) lines.push(`Console: ${errors} errors, ${state.consoleErrors.length - errors} warnings. Use cuppet_browser_console to read them.`);
    const contents = lastPage.get(projectId);
    const cdp = contents && !contents.isDestroyed?.() ? sessions.get(contents) : null;
    if (cdp?.state.dialog) lines.push(dialogNotice(cdp.state.dialog));
    if (cdp?.state.emulation) lines.push(`The page is set to ${cdp.state.emulation.width}×${cdp.state.emulation.height} CSS pixels${cdp.state.emulation.mobile ? ' (mobile)' : ''} by cuppet_browser_resize.`);
    if (cdp?.state.networkEnabled) {
      const network = cdp.network.list({ failedOnly: true });
      if (network.failed) lines.push(`Network: ${network.failed} of ${network.total} requests failed. Use cuppet_browser_network to see them.`);
    }
    return { text: lines.join('\n'), state: publicState(state) };
  }

  function resolve(args) {
    const result = normalizeBrowserUrl(String(args.url ?? '').slice(0, 4096));
    if (result.error) throw new Error(result.error);
    return { url: result.url, origin: pageOrigin(result.url) };
  }

  function checkOrigin(op, handle, args) {
    const expected = String(args.expectOrigin ?? '');
    if (op === 'navigate' && !args.action) {
      const target = resolve(args);
      if (!expected || target.origin !== expected) throw new Error('The address changed after permission was given. Try again.');
      return;
    }
    const current = pageOrigin(handle.contents.getURL());
    if (!current) throw new Error('No web page is open in the Browser tab. Use cuppet_browser_navigate first.');
    if (current !== expected) throw new Error(`The page moved to ${current} after permission was given. Take a new snapshot and try again.`);
  }

  async function page(contents, request) {
    const cdp = sessions.get(contents);
    if (cdp?.state.dialog) throw dialogBlocked(cdp.state.dialog);
    const watch = cdp?.whenDialog();
    let result;
    try {
      const run = contents.executeJavaScriptInIsolatedWorld(AGENT_WORLD_ID, [{ code: pageScript(request) }], false);
      // Page scripts, this one included, stop while a dialog is open.
      result = await (watch ? Promise.race([run, watch.promise.then((dialog) => { throw dialogBlocked(dialog); })]) : run);
    } catch (error) {
      if (error?.dialog) throw error;
      throw new Error(`The page did not respond (${cleanError(error)}). It may be navigating; wait and try again.`);
    } finally {
      watch?.cancel();
    }
    return record(result);
  }

  async function element(contents, ref, request) {
    if (!REF.test(String(ref ?? ''))) throw new Error('Give the ref of an element from cuppet_browser_snapshot, such as "e12".');
    const result = await page(contents, { ...request, ref });
    if (result.error === 'stale') throw new Error(`Element ${ref} is no longer on the page. Take a new snapshot.`);
    if (result.error === 'not-visible') throw new Error(`${result.description} has no size on screen, so it cannot be used. Take a new snapshot.`);
    if (result.error === 'offscreen') throw new Error(`${result.description} could not be scrolled into view.`);
    if (result.error === 'not-editable') throw new Error(`${result.description} is not a text field. Click it, or pick a textbox from the snapshot.`);
    if (result.error === 'read-only') throw new Error(`${result.description} is disabled or read-only.`);
    if (result.error === 'not-select') throw new Error(`${result.description} is not a <select>. Click it to open its options instead.`);
    if (result.error === 'no-option') throw new Error(`No option matches ${JSON.stringify(result.value)}. Options: ${(result.options ?? []).join(' | ')}`);
    if (result.error) throw new Error(`The page refused the request (${result.error}).`);
    return result;
  }

  /**
   * Waits for a page load that is starting or under way to stop, up to `timeoutMs`. True when it
   * stopped, false on timeout, 'dialog' when a JavaScript dialog opened and froze the page.
   */
  async function loaded(contents, timeoutMs) {
    await delay(60);
    const cdp = sessions.get(contents);
    if (cdp?.state.dialog) return 'dialog';
    if (!contents.isLoading()) return true;
    return new Promise((done) => {
      let timer;
      const watch = cdp?.whenDialog();
      const finish = (value) => {
        clearTimeout(timer);
        watch?.cancel();
        contents.removeListener?.('did-stop-loading', stopped);
        contents.removeListener?.('destroyed', stopped);
        done(value);
      };
      const stopped = () => finish(true);
      timer = setTimeout(() => finish(false), timeoutMs);
      watch?.promise.then(() => finish('dialog'));
      contents.once('did-stop-loading', stopped);
      contents.once('destroyed', stopped);
      if (!contents.isLoading()) finish(true);
    });
  }

  /** Gives the page a moment to react to input, and lets a navigation it started finish. */
  async function settle(contents) {
    await delay(120);
    if (sessions.get(contents)?.state.dialog) return;
    if (contents.isLoading()) await loaded(contents, SETTLE_TIMEOUT_MS);
  }

  function afterAction(handle, before, summary) {
    const state = handle.state();
    const lines = [summary];
    if (state.url !== before) lines.push(`The page navigated to ${state.url || 'a blank page'}.`);
    if (state.error) lines.push(`Load error: ${state.error.description}`);
    lines.push(`Page: ${JSON.stringify(state.title || '')} — ${state.url}${state.loading ? ' (still loading)' : ''}`);
    const dialog = sessions.get(handle.contents)?.state.dialog;
    if (dialog) lines.push(dialogNotice(dialog));
    return { text: lines.join('\n'), state: publicState(state) };
  }

  function mouse(handle, type, point, extra = {}) {
    const { contents } = handle;
    const zoom = Number(contents.getZoomFactor?.()) || 1;
    // The Browser preset and an agent resize can both draw the page at a smaller scale.
    const scale = Number(sessions.get(contents)?.state.emulation?.scale) || handle.viewportScale?.() || 1;
    contents.sendInputEvent({ type, x: Math.round(point.x * zoom * scale), y: Math.round(point.y * zoom * scale), ...extra });
  }

  function key(contents, combo) {
    contents.sendInputEvent({ type: 'keyDown', keyCode: combo.keyCode, modifiers: combo.modifiers });
    if (combo.char) contents.sendInputEvent({ type: 'char', keyCode: combo.char, modifiers: combo.modifiers });
    contents.sendInputEvent({ type: 'keyUp', keyCode: combo.keyCode, modifiers: combo.modifiers });
  }

  async function pointFor(projectId, contents, args, { allowCovered = false, scroll = true } = {}) {
    if (args.ref !== undefined && args.ref !== null && args.ref !== '') {
      const located = await element(contents, args.ref, { op: 'locate', scroll });
      if (located.disabled && !args.force) throw new Error(`${located.description} is disabled.`);
      if (located.covered && !args.force && !allowCovered) {
        throw new Error(`${located.description} is covered by ${located.covered}. Close or move what covers it, or pass force: true to click whatever is on top.`);
      }
      return { x: located.x, y: located.y, description: located.description };
    }
    const x = Number(args.x);
    const y = Number(args.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) throw new Error('Give either a ref from cuppet_browser_snapshot or x and y from the latest screenshot.');
    const point = screenshotPointToPage({ x, y }, shots.get(projectId));
    const hit = await page(contents, { op: 'describe-point', ...point });
    return { ...point, description: `${hit.description ?? 'the page'} at (${Math.round(x)}, ${Math.round(y)})` };
  }

  /** Applies the page size set by resize again when the page area changed size (the tab was shown, or resized). */
  async function keepViewport(handle, cdp) {
    const current = cdp.state.emulation;
    if (!current) return;
    const view = handle.viewSize();
    if (view.width === current.view.width && view.height === current.view.height) return;
    await setViewport(handle, cdp, current).catch(() => undefined);
  }

  async function setViewport(handle, cdp, request) {
    const view = handle.viewSize();
    const size = viewportRequest(request, view);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 0, mobile: size.mobile, scale: size.scale });
    handle.useAgentViewport?.();
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: size.mobile, ...(size.mobile ? { maxTouchPoints: 5 } : {}) }).catch(() => undefined);
    cdp.state.emulation = { ...size, view };
    return size;
  }

  function requireDevtools(cdp, feature) {
    if (!cdp.state.attached) throw new Error(`${feature} needs Cuppet's DevTools connection to the page, which is not available: ${cdp.state.failure || 'unknown reason'}`);
  }

  const OPERATIONS = {
    async navigate(_projectId, handle, args, cdp) {
      const before = handle.state().url;
      const committed = handle.contents.getURL();
      const refusals = handle.unloadRefusals?.() ?? 0;
      handle.allowUnloadOnce?.(Boolean(args.force));
      try {
        if (args.action) {
          if (!['back', 'forward', 'reload'].includes(args.action)) throw new Error('action must be back, forward or reload.');
          handle.run(args.action);
        } else {
          handle.navigate(args.url);
        }
        const finished = await loaded(handle.contents, NAVIGATION_TIMEOUT_MS);
        // A "Leave site?" page answers after the load has started, so give it a moment.
        if (finished !== 'dialog' && handle.contents.getURL() === committed) await delay(150);
        const state = handle.state();
        const lines = [];
        const refused = (handle.unloadRefusals?.() ?? 0) > refusals;
        if (refused) {
          lines.push(`The page asked "Leave site?" (it may have unsaved changes), so it stayed open at ${state.url}. To leave anyway and lose those changes, call cuppet_browser_navigate again with force: true.`);
        } else if (finished === 'dialog') {
          lines.push(`Opened ${state.url}, but it is not finished loading.`, dialogNotice(cdp.state.dialog));
        } else if (state.error) lines.push(`The page could not be loaded: ${state.error.description}`);
        else if (args.action && state.url === before && args.action !== 'reload') lines.push(`There is no page to go ${args.action} to.`);
        else lines.push(`${finished ? 'Loaded' : 'Still loading after 20 seconds:'} ${JSON.stringify(state.title || '')} — ${state.url}`);
        if (finished !== 'dialog' && !refused) lines.push('Take a snapshot to see what is on the page.');
        return { text: lines.join('\n'), state: publicState(state) };
      } finally {
        handle.allowUnloadOnce?.(false);
      }
    },

    async snapshot(_projectId, handle, args) {
      const maxElements = clamp(args.maxElements, 20, 800, 300);
      const result = await page(handle.contents, { op: 'snapshot', maxElements, maxText: 6000 });
      return { text: formatSnapshot(result), state: publicState(handle.state()) };
    },

    async screenshot(projectId, handle, _args, cdp) {
      let image = null;
      // A page set smaller than the Browser tab by resize is drawn in its top-left corner.
      const emulation = cdp.state.emulation;
      const area = emulation ? { x: 0, y: 0, width: Math.max(1, Math.round(emulation.width * emulation.scale)), height: Math.max(1, Math.round(emulation.height * emulation.scale)) } : undefined;
      try { image = await (area ? handle.contents.capturePage(area) : handle.contents.capturePage()); } catch {}
      if (!image || image.isEmpty()) throw new Error('The page could not be captured. Make sure the Cuppet window is open and not minimised, then try again.');
      let { width, height } = image.getSize();
      const edge = Math.max(width, height);
      if (edge > MAX_AGENT_SCREENSHOT_EDGE) {
        const scale = MAX_AGENT_SCREENSHOT_EDGE / edge;
        image = image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'good' });
        ({ width, height } = image.getSize());
      }
      const viewport = cdp.state.dialog ? {} : await page(handle.contents, { op: 'viewport' }).catch(() => ({}));
      shots.set(projectId, { width, height, cssWidth: Number(viewport.width) || emulation?.width || 0, cssHeight: Number(viewport.height) || emulation?.height || 0 });
      const state = handle.state();
      const notes = [];
      if (cdp.state.dialog) notes.push(`${dialogNotice(cdp.state.dialog)} The dialog itself is not in the image.`);
      return {
        text: [`Screenshot of ${JSON.stringify(state.title || '')} — ${state.url}. The image is ${width}×${height} pixels; x and y given to cuppet_browser_click, _hover or _drag are read in this image's pixels.`, ...notes].join('\n'),
        image: { dataUrl: `data:image/jpeg;base64,${image.toJPEG(80).toString('base64')}`, width, height },
        state: publicState(state),
      };
    },

    async click(projectId, handle, args) {
      const contents = handle.contents;
      const before = handle.state().url;
      const point = await pointFor(projectId, contents, args);
      const button = ['left', 'right', 'middle'].includes(args.button) ? args.button : 'left';
      mouse(handle, 'mouseMove', point);
      mouse(handle, 'mouseDown', point, { button, clickCount: 1 });
      mouse(handle, 'mouseUp', point, { button, clickCount: 1 });
      if (args.double) {
        mouse(handle, 'mouseDown', point, { button, clickCount: 2 });
        mouse(handle, 'mouseUp', point, { button, clickCount: 2 });
      }
      await settle(contents);
      return afterAction(handle, before, `${args.double ? 'Double-clicked' : button === 'left' ? 'Clicked' : `${button[0].toUpperCase()}${button.slice(1)}-clicked`} ${point.description}.`);
    },

    async hover(projectId, handle, args) {
      const point = await pointFor(projectId, handle.contents, args, { allowCovered: true });
      mouse(handle, 'mouseMove', point);
      await settle(handle.contents);
      return afterAction(handle, handle.state().url, `Moved the pointer over ${point.description}.`);
    },

    async drag(projectId, handle, args, cdp) {
      requireDevtools(cdp, 'Dragging');
      const contents = handle.contents;
      const before = handle.state().url;
      const from = await pointFor(projectId, contents, { ref: args.fromRef, x: args.fromX, y: args.fromY, force: args.force });
      // The target is not scrolled into view: that would move the element being dragged.
      const to = await pointFor(projectId, contents, { ref: args.toRef, x: args.toX, y: args.toY, force: true }, { allowCovered: true, scroll: false }).catch((error) => {
        throw new Error(/could not be scrolled into view/.test(error.message) ? `${error.message.replace(/ could not be scrolled into view\.$/, '')} is off screen. Scroll so that both elements are visible, then drag again.` : error.message);
      });
      const input = (type, point, extra = {}) => cdp.send('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, ...extra });
      let dragData = null;
      await cdp.send('Input.setInterceptDrags', { enabled: true });
      try {
        const intercepted = cdp.nextEvent('Input.dragIntercepted', 4_000).then((event) => { dragData = event?.data ?? null; });
        await input('mouseMoved', from);
        await input('mousePressed', from, { button: 'left', buttons: 1, clickCount: 1 });
        for (const point of dragPath(from, to)) {
          await input('mouseMoved', point, { button: 'left', buttons: 1 });
          await delay(16);
        }
        await Promise.race([intercepted, delay(120)]);
        if (dragData) {
          // The page started an HTML drag: the drop is delivered as drag events.
          for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x: to.x, y: to.y, data: dragData });
        }
        await input('mouseReleased', to, { button: 'left', buttons: 0, clickCount: 1 });
      } finally {
        await cdp.send('Input.setInterceptDrags', { enabled: false }).catch(() => undefined);
      }
      await settle(contents);
      return afterAction(handle, before, `Dragged ${from.description} to ${to.description}${dragData ? ' with HTML drag and drop' : ''}.`);
    },

    async upload(projectId, handle, args, cdp) {
      requireDevtools(cdp, 'Choosing files');
      const contents = handle.contents;
      const files = Array.isArray(args.files) ? args.files.filter((file) => typeof file === 'string' && file) : [];
      if (!files.length) throw new Error('Give the files to choose.');
      if (files.length > MAX_AGENT_UPLOAD_FILES) throw new Error(`At most ${MAX_AGENT_UPLOAD_FILES} files can be chosen at once.`);
      const names = files.map((file) => file.split(/[\\/]/).pop()).join(', ');
      const before = handle.state().url;
      const token = `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
      const target = await element(contents, args.ref, { op: 'file-target', token });
      if (target.fileInput) {
        if (target.disabled) throw new Error(`${target.description} is disabled.`);
        if (files.length > 1 && !target.multiple) throw new Error(`${target.description} takes one file.`);
        try {
          await cdp.enableDom();
          await cdp.send('DOM.getDocument', { depth: 0 });
          const search = await cdp.send('DOM.performSearch', { query: `[data-cuppet-upload="${token}"]`, includeUserAgentShadowDOM: true });
          let nodeId = 0;
          try {
            if (search.resultCount > 0) nodeId = (await cdp.send('DOM.getSearchResults', { searchId: search.searchId, fromIndex: 0, toIndex: 1 })).nodeIds?.[0] ?? 0;
          } finally {
            await cdp.send('DOM.discardSearchResults', { searchId: search.searchId }).catch(() => undefined);
          }
          if (!nodeId) throw new Error(`${target.description} could not be found by the DevTools connection. Take a new snapshot and try again.`);
          await cdp.send('DOM.setFileInputFiles', { files, nodeId });
        } finally {
          await page(contents, { op: 'file-untarget' }).catch(() => undefined);
        }
        await settle(contents);
        return afterAction(handle, before, `Chose ${names} in ${target.description}.`);
      }
      // Any other element, such as a styled "Upload" button: click it and answer the file chooser it opens.
      await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
      const dialogWatch = cdp.whenDialog();
      let point;
      try {
        const chooser = cdp.nextEvent('Page.fileChooserOpened', FILE_CHOOSER_TIMEOUT_MS);
        point = await pointFor(projectId, contents, { ref: args.ref, force: args.force });
        mouse(handle, 'mouseMove', point);
        mouse(handle, 'mouseDown', point, { button: 'left', clickCount: 1 });
        mouse(handle, 'mouseUp', point, { button: 'left', clickCount: 1 });
        const opened = await Promise.race([chooser, dialogWatch.promise.then(() => null)]);
        if (!opened) {
          const dialog = cdp.state.dialog;
          throw new Error(dialog
            ? `Clicking ${point.description} opened a dialog instead of a file chooser. ${dialogNotice(dialog)}`
            : `Clicking ${point.description} did not open a file chooser. Give the ref of the file input, or of the button or label that opens it.`);
        }
        if (opened.mode === 'selectSingle' && files.length > 1) throw new Error(`${point.description} takes one file.`);
        await cdp.send('DOM.setFileInputFiles', { files, backendNodeId: opened.backendNodeId });
      } finally {
        dialogWatch.cancel();
        await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => undefined);
      }
      await settle(contents);
      return afterAction(handle, before, `Clicked ${point.description} and chose ${names} in the file chooser it opened.`);
    },

    async dialog(_projectId, handle, args, cdp) {
      const dialog = cdp.state.dialog;
      if (!dialog) {
        const last = cdp.state.lastDialog;
        throw new Error(last && Date.now() - last.closedAt < 60_000
          ? `No dialog is open. The last one, ${describeDialog(last)}, was ${last.accepted ? 'accepted' : 'dismissed'}.`
          : 'No dialog is open on the page.');
      }
      const before = handle.state().url;
      const accept = args.accept !== false;
      const text = dialog.type === 'prompt' && typeof args.text === 'string' ? args.text.slice(0, MAX_TEXT_INPUT) : undefined;
      await cdp.answerDialog({ accept, text });
      await settle(handle.contents);
      return afterAction(handle, before, `${accept ? 'Accepted' : 'Dismissed'} ${describeDialog(dialog)}${text !== undefined && accept ? ` with the answer ${JSON.stringify(text)}` : ''}.`);
    },

    async resize(_projectId, handle, args, cdp) {
      requireDevtools(cdp, 'Changing the page size');
      if (args.reset) {
        await cdp.send('Emulation.clearDeviceMetricsOverride');
        await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => undefined);
        cdp.state.emulation = null;
        handle.restoreViewportPreset?.();
        await delay(150);
        const viewport = await page(handle.contents, { op: 'viewport' }).catch(() => ({}));
        return { text: `The page uses the Browser tab's own size again${viewport.width ? `: ${viewport.width}×${viewport.height} CSS pixels` : ''}.`, state: publicState(handle.state()) };
      }
      const size = await setViewport(handle, cdp, args);
      await delay(150);
      const viewport = await page(handle.contents, { op: 'viewport' }).catch(() => ({}));
      const parts = [`The page is now ${viewport.width || size.width}×${viewport.height || size.height} CSS pixels${size.mobile ? ', with mobile layout and touch input' : ''}`];
      if (size.scale < 1) parts.push(`, drawn at ${Math.round(size.scale * 100)}% to fit the Browser tab`);
      return { text: `${parts.join('')}. It stays this size, also after navigating, until resize is called with reset: true. Take a snapshot or screenshot to check the layout.`, state: publicState(handle.state()) };
    },

    async network(_projectId, handle, args, cdp) {
      requireDevtools(cdp, 'The network log');
      if (!cdp.state.networkEnabled) throw new Error('The network log is not available for this page yet. Load a page first.');
      const failedOnly = args.failedOnly !== false;
      const result = cdp.network.list({ failedOnly, contains: typeof args.contains === 'string' ? args.contains.slice(0, 200) : '', allDocuments: Boolean(args.allPages) });
      const text = formatNetwork(result, { failedOnly, max: clamp(args.limit, 1, 200, 60) });
      if (args.clear) cdp.network.clear();
      return { text: capText(text), state: publicState(handle.state()) };
    },

    async type(_projectId, handle, args) {
      const contents = handle.contents;
      const text = String(args.text ?? '');
      if (text.length > MAX_TEXT_INPUT) throw new Error(`Text is limited to ${MAX_TEXT_INPUT} characters.`);
      const before = handle.state().url;
      const clear = args.clear !== false;
      const focused = await element(contents, args.ref, { op: 'focus', clear });
      if (text) {
        contents.insertText(text);
        // Text is inserted through a different channel than key events, so a following Enter could
        // arrive first. Wait until the field shows the text.
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const current = await page(contents, { op: 'field-value', ref: args.ref, raw: true }).catch(() => ({}));
          if (typeof current.value !== 'string' || current.value.includes(text.slice(-20))) break;
          await delay(25);
        }
      } else if (clear && focused.hadValue) key(contents, parseKeyCombo('Backspace', platform));
      if (args.submit) key(contents, parseKeyCombo('Enter', platform));
      await settle(contents);
      const summary = `${text ? `Typed ${text.length} characters into` : clear ? 'Cleared' : 'Focused'} ${focused.description}${args.submit ? ' and pressed Enter' : ''}.`;
      const lines = [summary];
      if (handle.state().url === before) {
        const value = await page(contents, { op: 'field-value', ref: args.ref }).catch(() => ({}));
        if (typeof value.value === 'string' && !value.password) lines.push(`Its value is now ${JSON.stringify(value.value)}.`);
      }
      return afterAction(handle, before, lines.join(' '));
    },

    async press(_projectId, handle, args) {
      const combo = parseKeyCombo(args.key, platform);
      const before = handle.state().url;
      key(handle.contents, combo);
      await settle(handle.contents);
      return afterAction(handle, before, `Pressed ${combo.label}.`);
    },

    async scroll(_projectId, handle, args) {
      const direction = ['up', 'down', 'left', 'right', 'top', 'bottom'].includes(args.direction) ? args.direction : 'down';
      const amount = Number.isFinite(Number(args.amount)) && Number(args.amount) > 0 ? Math.min(Number(args.amount), 100_000) : undefined;
      const request = { op: 'scroll', direction, ...(amount ? { amount } : {}) };
      const result = args.ref ? await element(handle.contents, args.ref, request) : await page(handle.contents, request);
      if (result.error === 'stale') throw new Error(`Element ${args.ref} is no longer on the page. Take a new snapshot.`);
      await settle(handle.contents);
      const text = result.description
        ? `${result.description[0].toUpperCase()}${result.description.slice(1)}.`
        : result.moved
          ? `Scrolled the ${result.container === 'page' ? 'page' : result.container} ${direction}. Position: x=${result.position?.x} y=${result.position?.y} of ${result.size?.width}×${result.size?.height}.`
          : `The ${result.container === 'page' ? 'page' : result.container} did not move: it is already at the ${direction === 'up' || direction === 'top' ? 'top' : direction === 'left' ? 'left edge' : direction === 'right' ? 'right edge' : 'bottom'}, or nothing there scrolls.`;
      return { text, state: publicState(handle.state()) };
    },

    async select(_projectId, handle, args) {
      const values = Array.isArray(args.values) ? args.values.slice(0, 50).map(String) : [String(args.values ?? args.value ?? '')];
      const before = handle.state().url;
      const result = await element(handle.contents, args.ref, { op: 'select', values });
      await settle(handle.contents);
      return afterAction(handle, before, `Selected ${result.selected.map((item) => JSON.stringify(item)).join(', ')} in ${result.description}.`);
    },

    async wait(_projectId, handle, args) {
      const timeout = clamp(args.timeoutMs, 0, MAX_AGENT_WAIT_MS, 5_000);
      const text = typeof args.text === 'string' ? args.text.slice(0, 500) : '';
      const selector = typeof args.selector === 'string' ? args.selector.slice(0, 500) : '';
      if (!text && !selector) {
        if (args.timeoutMs !== undefined) await delay(timeout);
        const finished = await loaded(handle.contents, Math.max(1, MAX_AGENT_WAIT_MS - timeout));
        const state = handle.state();
        if (finished === 'dialog') return { text: dialogNotice(sessions.get(handle.contents)?.state.dialog), state: publicState(state) };
        return { text: `${finished ? 'The page has finished loading' : 'The page is still loading'}: ${JSON.stringify(state.title || '')} — ${state.url}`, state: publicState(state) };
      }
      const deadline = Date.now() + timeout;
      const what = selector ? `an element matching ${JSON.stringify(selector)}` : `the text ${JSON.stringify(text)}`;
      for (;;) {
        const result = await page(handle.contents, { op: 'wait', text, selector, gone: Boolean(args.gone) }).catch((error) => (error?.dialog ? { dialog: true } : {}));
        if (result.dialog) return { text: `Stopped waiting for ${what}. ${dialogNotice(sessions.get(handle.contents)?.state.dialog)}`, state: publicState(handle.state()) };
        if (result.error === 'bad-selector') throw new Error(`${JSON.stringify(selector)} is not a valid CSS selector.`);
        if (result.matched) return { text: `${args.gone ? `${what} is gone` : `Found ${what}`}.`, state: publicState(handle.state()) };
        if (Date.now() >= deadline) return { text: `Timed out after ${timeout} ms: ${args.gone ? `${what} is still there` : `${what} did not appear`}.`, state: publicState(handle.state()) };
        await delay(WAIT_POLL_MS);
      }
    },

    async evaluate(_projectId, handle, args) {
      const expression = String(args.expression ?? '').trim().replace(/;+\s*$/, '');
      if (!expression) throw new Error('Give a JavaScript expression or function to run in the page.');
      if (expression.length > MAX_TEXT_INPUT) throw new Error(`Scripts are limited to ${MAX_TEXT_INPUT} characters.`);
      const code = `(async () => {\ntry {\nlet value = (${expression}\n);\nif (typeof value === 'function') value = value();\nvalue = await value;\nif (value === undefined) return { ok: true, value: 'undefined' };\nif (typeof Element !== 'undefined' && value instanceof Element) return { ok: true, value: value.outerHTML.slice(0, 4000) };\nif (typeof value === 'string') return { ok: true, value };\ntry { return { ok: true, value: JSON.stringify(value, null, 2) ?? String(value) }; } catch { return { ok: true, value: String(value) }; }\n} catch (error) { return { ok: false, error: String(error && error.stack || error).slice(0, 2000) }; }\n})()`;
      let timer;
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`The script did not finish within ${EVALUATE_TIMEOUT_MS / 1000} seconds.`)), EVALUATE_TIMEOUT_MS); });
      const watch = sessions.get(handle.contents)?.whenDialog();
      const blocked = watch ? watch.promise.then((dialog) => { throw dialogBlocked(dialog); }) : new Promise(() => {});
      let result;
      try {
        result = await Promise.race([handle.contents.executeJavaScript(code, false), timeout, blocked]);
      } catch (error) {
        if (error?.dialog) throw new Error(`The script opened a dialog and is waiting for it. ${dialogNotice(error.dialog)}`);
        const message = cleanError(error);
        throw new Error(/^Script failed to execute/.test(message) ? 'The script could not run. Check it for syntax errors: it must be one expression or function, such as "document.title" or "() => { ... }".' : `The script failed: ${message}`);
      } finally {
        clearTimeout(timer);
        watch?.cancel();
      }
      if (result?.ok === false) throw new Error(`The script threw: ${result.error}`);
      await settle(handle.contents);
      return { text: capText(`Result:\n${String(result?.value ?? '')}`), state: publicState(handle.state()) };
    },

    async console(_projectId, handle) {
      const entries = handle.consoleEntries();
      if (!entries.length) return { text: 'The page has logged no errors or warnings since it loaded.', state: publicState(handle.state()) };
      const lines = entries.map((entry) => `${entry.level}: ${entry.message}${entry.source ? ` (${entry.source}${entry.line ? `:${entry.line}` : ''})` : ''}`);
      return { text: capText(`Console errors and warnings since the page loaded, oldest first:\n${lines.join('\n')}`), state: publicState(handle.state()) };
    },
  };

  return {
    run,
    forget(projectId) { shots.delete(projectId); lastPage.delete(projectId); },
  };
}

function dialogBlocked(dialog) {
  return Object.assign(new Error(dialogNotice(dialog)), { dialog });
}

function publicState(state) {
  return { url: state?.url ?? '', title: state?.title ?? '', loading: Boolean(state?.loading), error: state?.error?.description ?? null };
}
function clamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
}
function capText(value) {
  const text = String(value ?? '');
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n(Output cut at ${MAX_OUTPUT} characters.)` : text;
}
function record(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function cleanError(error) { return String(error instanceof Error ? error.message : error ?? 'unknown error').replace(/^Error:\s*/, '').slice(0, 500); }
