// The agent's tools for Cuppet's built-in browser: the Browser tab of the workspace panel.
//
// The pages live in the Electron main process (src/main/browser-agent.mjs). This module defines the
// tools the model sees, asks the user for permission, and sends each request to main as an
// `app-browser.request` event; main answers with `integration.appBrowser.respond`. The tools are only
// offered while the desktop app says the Browser tab is available (`integration.appBrowser.sync`).
//
// Permission: reading a page (status, snapshot, screenshot, console, network, wait) is allowed like browserControl
// observation. Acting on a page is asked per site: "Always" covers that site for the rest of the chat.
// Auto mode allows acting on local dev servers (localhost and loopback addresses) without asking. Running
// a script in the page is asked per script, and choosing project files for a page's file input is asked
// per site and set of files, except on local dev servers in Auto mode. Full access allows everything;
// plan mode refuses everything but reading.
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const APP_BROWSER_TOOL_PREFIX = 'cuppet_browser_';
const DEFAULT_TIMEOUT_MS = 45_000;
const LONG_TIMEOUT_MS = 75_000;
const MAX_PENDING = 32;
const MAX_UPLOAD_FILES = 20;
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

const REF = { type: 'string', description: 'Element ref from cuppet_browser_snapshot, such as "e12".' };
const POINT = {
  x: { type: 'number', description: 'Horizontal position in the latest cuppet_browser_screenshot image, in its pixels. Use with y when an element has no ref.' },
  y: { type: 'number', description: 'Vertical position in the latest screenshot image, in its pixels.' },
};

const TOOLS = [
  {
    op: 'status',
    readOnly: true,
    description: 'Show what Cuppet\'s built-in browser has open: address, title, whether it is loading, any load error and how many console errors the page logged. The built-in browser is the Browser tab of this project\'s workspace panel, which the user can watch. It is separate from the user\'s own Chrome.',
    properties: {},
  },
  {
    op: 'navigate',
    description: 'Open an address in Cuppet\'s built-in browser (the Browser tab of this project\'s workspace panel, which the user can watch), or go back, forward or reload. Use it to run and check the project\'s web app, for example its dev server. "localhost:3000" and other bare addresses work. Waits for the page to load; take a snapshot afterwards.',
    properties: {
      url: { type: 'string', description: 'The address to open. Omit when using action.' },
      action: { type: 'string', enum: ['back', 'forward', 'reload'], description: 'Go back, forward or reload instead of opening an address.' },
      force: { type: 'boolean', description: 'Leave a page that asks "Leave site?" (unsaved changes on it are lost). Only after a navigation reported that the page stayed open.' },
    },
  },
  {
    op: 'snapshot',
    readOnly: true,
    description: 'Read the page in the built-in browser as text: headings, visible text, and each interactive element as [ref] role "name" state. Pass refs to the other cuppet_browser tools. Take a new snapshot after the page changes. More exact and cheaper than a screenshot for finding and using controls.',
    properties: {
      max_elements: { type: 'integer', minimum: 20, maximum: 800, description: 'Most interactive elements to list. Default 300.' },
    },
  },
  {
    op: 'screenshot',
    readOnly: true,
    description: 'Take a screenshot of what the built-in browser shows. Use it to check layout and visual results, or to find something a snapshot does not list, such as a canvas. Positions in the image can be passed to cuppet_browser_click as x and y.',
    properties: {},
  },
  {
    op: 'click',
    description: 'Click an element in the built-in browser with a real mouse click. Give a ref from cuppet_browser_snapshot, or x and y from the latest screenshot. An element covered by something else, such as a dialog, is refused unless force is true.',
    properties: {
      ref: REF,
      ...POINT,
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button. Default left.' },
      double: { type: 'boolean', description: 'Double-click.' },
      force: { type: 'boolean', description: 'Click at the element\'s position even if something covers it or it is disabled.' },
    },
  },
  {
    op: 'type',
    description: 'Type text into a text field in the built-in browser. Replaces what the field holds unless clear is false. Set submit to press Enter afterwards, for example to submit a form or search.',
    properties: {
      ref: REF,
      text: { type: 'string', description: 'The text to type. An empty string with clear true empties the field.' },
      clear: { type: 'boolean', description: 'Replace the current value. Default true; false types at the end.' },
      submit: { type: 'boolean', description: 'Press Enter after typing.' },
    },
    required: ['ref', 'text'],
  },
  {
    op: 'press',
    description: 'Press a key or key combination in the built-in browser, sent to the focused element. Examples: "Enter", "Escape", "Tab", "ArrowDown", "Shift+Tab", "Mod+A" (Mod is Cmd on macOS, Ctrl elsewhere).',
    properties: { key: { type: 'string', description: 'The key or combination.' } },
    required: ['key'],
  },
  {
    op: 'scroll',
    description: 'Scroll the page in the built-in browser, or a scrollable element from the snapshot. With the ref of a non-scrollable element, scrolls it into view.',
    properties: {
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right', 'top', 'bottom'], description: 'Default down.' },
      ref: { type: 'string', description: 'A scrollable element, or an element to scroll into view. Omit to scroll the page.' },
      amount: { type: 'number', description: 'Pixels to scroll. Default most of the visible height.' },
    },
  },
  {
    op: 'select',
    description: 'Choose options in a <select> (a combobox or listbox in the snapshot) in the built-in browser, by option value or label. For custom dropdowns, click them instead.',
    properties: {
      ref: REF,
      values: { type: 'array', items: { type: 'string' }, description: 'Option values or labels. Give several only for a multiple select.' },
    },
    required: ['ref', 'values'],
  },
  {
    op: 'hover',
    description: 'Move the mouse over an element in the built-in browser, for menus or tooltips that open on hover. Give a ref, or x and y from the latest screenshot.',
    properties: { ref: REF, ...POINT },
  },
  {
    op: 'drag',
    description: 'Drag with the mouse in the built-in browser: press on one element or point, move to another and release. Works for HTML drag and drop, sortable lists, sliders and canvas drawing. Give from_ref or from_x/from_y, and to_ref or to_x/to_y (positions from the latest screenshot). Both ends must be visible on screen.',
    properties: {
      from_ref: { type: 'string', description: 'Element to start the drag on, from cuppet_browser_snapshot.' },
      from_x: { type: 'number', description: 'Start position in the latest screenshot image, in its pixels.' },
      from_y: { type: 'number', description: 'Start position in the latest screenshot image, in its pixels.' },
      to_ref: { type: 'string', description: 'Element to drop on.' },
      to_x: { type: 'number', description: 'Drop position in the latest screenshot image, in its pixels.' },
      to_y: { type: 'number', description: 'Drop position in the latest screenshot image, in its pixels.' },
      force: { type: 'boolean', description: 'Start the drag even if something covers the start element.' },
    },
  },
  {
    op: 'upload',
    description: 'Choose files from this project for a file upload in the built-in browser. Give the ref of the file input, or of the button or label that opens the file chooser; the chooser is answered for you and never shown. Paths are relative to the project root; files outside the project cannot be chosen.',
    properties: {
      ref: REF,
      paths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_UPLOAD_FILES, description: 'Project files to choose, such as "fixtures/avatar.png".' },
    },
    required: ['ref', 'paths'],
  },
  {
    op: 'dialog',
    description: 'Answer the JavaScript dialog (alert, confirm or prompt) open in the built-in browser. A dialog freezes the page, so the other tools report when one is open; answer it before anything else.',
    properties: {
      accept: { type: 'boolean', description: 'True presses OK, false presses Cancel. Default true.' },
      text: { type: 'string', description: 'The answer to type into a prompt dialog.' },
    },
  },
  {
    op: 'resize',
    description: 'Set the page size in the built-in browser, to check a responsive layout: for example 390×844 for a phone, 768×1024 for a tablet. mobile also turns on touch input and the page\'s mobile viewport. The size stays, also after navigating, until reset is true. A size larger than the Browser tab is drawn scaled down.',
    properties: {
      width: { type: 'integer', minimum: 200, maximum: 3840, description: 'Width in CSS pixels.' },
      height: { type: 'integer', minimum: 200, maximum: 4000, description: 'Height in CSS pixels.' },
      mobile: { type: 'boolean', description: 'Emulate a phone or tablet: touch input and the page\'s mobile viewport.' },
      reset: { type: 'boolean', description: 'Go back to the Browser tab\'s own size. Width and height are ignored.' },
    },
  },
  {
    op: 'wait',
    readOnly: true,
    description: 'Wait in the built-in browser until text appears (or, with gone, disappears) or a CSS selector matches a visible element. With neither, waits for loading to finish, after timeout_ms if given.',
    properties: {
      text: { type: 'string', description: 'Text to wait for, case-insensitive.' },
      selector: { type: 'string', description: 'CSS selector to wait for.' },
      gone: { type: 'boolean', description: 'Wait for the text or selector to disappear instead.' },
      timeout_ms: { type: 'integer', minimum: 0, maximum: 30000, description: 'Longest wait. Default 5000.' },
    },
  },
  {
    op: 'evaluate',
    description: 'Run JavaScript in the page in the built-in browser and return the result as text (JSON for objects). Give one expression, or a function such as "() => { ... }" that may be async. Use it to read app state or check details the snapshot does not show. Prefer click and type for interacting.',
    properties: { expression: { type: 'string', description: 'An expression or function.' } },
    required: ['expression'],
  },
  {
    op: 'console',
    readOnly: true,
    description: 'Read the errors and warnings the page in the built-in browser has logged to its console since it loaded.',
    properties: {},
  },
  {
    op: 'network',
    readOnly: true,
    description: 'List the network requests of the page in the built-in browser since it loaded: method, status and address. By default only failed ones (HTTP 4xx/5xx or no answer), to debug API calls and missing files. Requests are recorded from the first time an agent tool used the page.',
    properties: {
      failed_only: { type: 'boolean', description: 'Only failed requests. Default true.' },
      contains: { type: 'string', description: 'Only requests whose address contains this text, such as "/api/".' },
      all_pages: { type: 'boolean', description: 'Include requests of earlier pages, not just the current one.' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Most requests to list, newest last. Default 60.' },
      clear: { type: 'boolean', description: 'Empty the log after reading it, to see only the requests a following action makes.' },
    },
  },
];

const BY_NAME = new Map(TOOLS.map((tool) => [`${APP_BROWSER_TOOL_PREFIX}${tool.op}`, tool]));
export const APP_BROWSER_TOOL_NAMES = new Set(BY_NAME.keys());

export function isAppBrowserTool(name) {
  return BY_NAME.has(String(name ?? ''));
}

export function appBrowserToolDefinitions() {
  return TOOLS.map((tool) => ({
    type: 'function',
    function: {
      name: `${APP_BROWSER_TOOL_PREFIX}${tool.op}`,
      description: tool.description,
      parameters: { type: 'object', properties: structuredClone(tool.properties), ...(tool.required ? { required: [...tool.required] } : {}), additionalProperties: false },
    },
  }));
}

/** True for an origin on this computer: localhost, *.localhost and loopback addresses. */
export function isLoopbackOrigin(origin) {
  let host;
  try { host = new URL(String(origin ?? '')).hostname.toLowerCase(); } catch { return false; }
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '[::1]' || host === '::1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function originOf(url) {
  try {
    const parsed = new URL(String(url ?? ''));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : '';
  } catch {
    return '';
  }
}

/** Bridges tool calls to the Browser tab in the Electron main process. */
export class AppBrowserHost {
  #emit;
  #available = false;
  #pending = new Map();

  /** @param {{ emit?: (event: Record<string, unknown>) => void }} [options] `emit` must reach Electron main only. */
  constructor({ emit = () => {} } = {}) {
    this.#emit = emit;
  }

  available() { return this.#available; }
  status() { return { available: this.#available, pending: this.#pending.size }; }

  sync(params = {}) {
    this.#available = params?.available === true;
    if (!this.#available) this.#failAll('Cuppet\'s built-in browser was closed.');
    return this.status();
  }

  definitions() { return this.#available ? appBrowserToolDefinitions() : []; }
  has(name) { return this.#available && isAppBrowserTool(name); }

  /** Sends one operation to Electron main and waits for its answer. */
  request(projectId, op, args = {}, { signal, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (!this.#available) return Promise.reject(new Error('Cuppet\'s built-in browser is not available. Turn on the workspace panel in Settings > General and keep the Cuppet window open.'));
    if (signal?.aborted) return Promise.reject(abortError());
    if (this.#pending.size >= MAX_PENDING) return Promise.reject(new Error('Too many browser requests are waiting. Try again.'));
    const requestId = `abr_${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const finish = (callback, value) => {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', abort);
        this.#pending.delete(requestId);
        callback(value);
      };
      const abort = () => finish(reject, abortError());
      const timer = setTimeout(() => finish(reject, new Error('Cuppet\'s built-in browser did not answer in time.')), timeoutMs);
      timer.unref?.();
      signal?.addEventListener?.('abort', abort, { once: true });
      this.#pending.set(requestId, { resolve: (value) => finish(resolve, value), reject: (error) => finish(reject, error) });
      try {
        this.#emit({ type: 'app-browser.request', requestId, projectId, op, args });
      } catch (error) {
        finish(reject, error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** An answer from Electron main. Unknown or late answers are ignored. */
  respond(params = {}) {
    const pending = this.#pending.get(String(params?.requestId ?? ''));
    if (!pending) return { accepted: false };
    if (params.ok === true) pending.resolve(params.result && typeof params.result === 'object' ? params.result : {});
    else pending.reject(new Error(String(params.error || 'The built-in browser could not do that.').slice(0, 2000)));
    return { accepted: true };
  }

  close() { this.#failAll('Cuppet runtime is stopping.'); }

  #failAll(message) {
    for (const pending of [...this.#pending.values()]) pending.reject(new Error(message));
  }
}

/**
 * Runs one cuppet_browser_* tool call: checks permission, sends the request and shapes the result for
 * the model. `authorize` is the tool runtime's permission check for the session.
 */
export async function runAppBrowserTool({ host, name, args = {}, projectId, projectRoot = null, authorize, signal }) {
  const tool = BY_NAME.get(String(name ?? ''));
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  if (!projectId) throw new Error('Cuppet\'s built-in browser belongs to a project. Use it from a project chat.');
  const input = toRequest(tool.op, args && typeof args === 'object' ? args : {});
  const ask = (request) => host.request(projectId, request.op, request.args, { signal, timeoutMs: request.timeoutMs });

  if (tool.readOnly) {
    await authorize({
      action: 'app-browser-read',
      resources: [`Cuppet browser · ${tool.op}`],
      description: `Read the page in Cuppet's built-in browser (${tool.op}).`,
      fingerprintKey: tool.op,
    });
    return shape(await ask({ op: tool.op, args: input, timeoutMs: tool.op === 'wait' ? LONG_TIMEOUT_MS : DEFAULT_TIMEOUT_MS }));
  }

  let origin;
  if (tool.op === 'navigate' && !input.action) {
    if (typeof input.url !== 'string' || !input.url.trim()) throw new Error('Give a url, or an action: back, forward or reload.');
    const resolved = await ask({ op: 'resolve', args: { url: input.url } });
    origin = String(resolved.origin || '');
    if (!origin) throw new Error('Only http and https addresses can be opened in the built-in browser.');
    input.url = resolved.url;
  } else {
    const status = await ask({ op: 'status', args: {} });
    origin = originOf(status?.state?.url);
    if (!origin) throw new Error('No web page is open in the built-in browser. Use cuppet_browser_navigate first.');
  }

  if (tool.op === 'evaluate') {
    const expression = String(input.expression ?? '');
    await authorize({
      action: 'app-browser-script',
      resources: [origin, expression],
      description: `Run this script in the page at ${origin} in Cuppet's built-in browser. It can read and change anything that page can, including your data on that site.`,
      fingerprintKey: expression,
    });
  } else if (tool.op === 'upload') {
    const files = await uploadFiles(projectRoot, input.paths);
    // The files must be readable by the agent at all (provider credentials and the like never are)...
    await authorize({
      action: 'read',
      resources: files.map((file) => file.relative),
      description: `Read ${files.length === 1 ? 'this file' : 'these files'} to choose ${files.length === 1 ? 'it' : 'them'} in a page in Cuppet's built-in browser.`,
    });
    // ...and the site gets their contents.
    await authorize({
      action: 'app-browser-upload',
      resources: [origin, ...files.map((file) => file.relative)],
      description: `Let the agent choose ${files.map((file) => file.relative).join(', ')} for a file upload on ${origin} in Cuppet's built-in browser. The page can read ${files.length === 1 ? 'the file' : 'the files'} and send ${files.length === 1 ? 'it' : 'them'} to that site.`,
      fingerprintKey: JSON.stringify(files.map((file) => file.relative)),
    });
    input.files = files.map((file) => file.absolute);
    delete input.paths;
  } else {
    await authorize({
      action: 'app-browser-control',
      resources: [origin],
      description: `Let the agent ${describe(tool.op, input)} in Cuppet's built-in browser on ${origin}. "Always" lets it click, type and navigate on this site for the rest of this chat.`,
      fingerprintKey: origin,
    });
  }
  return shape(await ask({ op: tool.op, args: { ...input, expectOrigin: origin }, timeoutMs: tool.op === 'navigate' || tool.op === 'upload' ? LONG_TIMEOUT_MS : DEFAULT_TIMEOUT_MS }));
}

function toRequest(op, args) {
  const request = { ...args };
  const rename = (from, to) => {
    if (args[from] !== undefined) request[to] = args[from];
    delete request[from];
  };
  if (op === 'snapshot') rename('max_elements', 'maxElements');
  if (op === 'wait') rename('timeout_ms', 'timeoutMs');
  if (op === 'drag') {
    for (const [from, to] of [['from_ref', 'fromRef'], ['from_x', 'fromX'], ['from_y', 'fromY'], ['to_ref', 'toRef'], ['to_x', 'toX'], ['to_y', 'toY']]) rename(from, to);
  }
  if (op === 'network') {
    rename('failed_only', 'failedOnly');
    rename('all_pages', 'allPages');
  }
  delete request.expectOrigin;
  // Files are only ever resolved here, from `paths`.
  delete request.files;
  return request;
}

/** Project files for an upload: inside the project (after following links), existing, and not too large. */
export async function uploadFiles(projectRoot, paths) {
  if (!projectRoot) throw new Error('Choosing files needs a project.');
  const list = Array.isArray(paths) ? paths.filter((path) => typeof path === 'string' && path.trim()) : [];
  if (!list.length) throw new Error('Give the project files to choose in paths.');
  if (list.length > MAX_UPLOAD_FILES) throw new Error(`At most ${MAX_UPLOAD_FILES} files can be chosen at once.`);
  const root = await realpath(projectRoot);
  const files = [];
  let total = 0;
  for (const path of list) {
    const requested = path.trim();
    let absolute;
    try { absolute = await realpath(resolve(root, requested)); } catch { throw new Error(`${requested} does not exist in the project.`); }
    const inside = relative(root, absolute);
    if (!inside || inside.startsWith(`..${sep}`) || inside === '..' || isAbsolute(inside)) throw new Error(`${requested} is outside the project. Only project files can be chosen; copy the file into the project first.`);
    const info = await stat(absolute);
    if (!info.isFile()) throw new Error(`${requested} is not a file.`);
    total += info.size;
    if (total > MAX_UPLOAD_BYTES) throw new Error(`The files are larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB together.`);
    const display = inside.split(sep).join('/');
    if (!files.some((file) => file.absolute === absolute)) files.push({ absolute, relative: display });
  }
  return files;
}

function describe(op, input) {
  const target = input.ref ? ` ${String(input.ref).slice(0, 12)}` : Number.isFinite(Number(input.x)) ? ` at (${Math.round(input.x)}, ${Math.round(input.y)})` : '';
  switch (op) {
    case 'navigate': return input.action === 'reload' ? 'reload the page' : input.action ? `go ${input.action}` : `open ${String(input.url).slice(0, 300)}`;
    case 'click': return `click${target}`;
    case 'type': return `type into${target}`;
    case 'press': return `press ${String(input.key ?? '').slice(0, 40)}`;
    case 'scroll': return 'scroll';
    case 'select': return `choose an option in${target}`;
    case 'hover': return `hover over${target}`;
    case 'drag': return `drag${input.fromRef ? ` ${String(input.fromRef).slice(0, 12)}` : ''}${input.toRef ? ` to ${String(input.toRef).slice(0, 12)}` : ''}`;
    case 'dialog': return `${input.accept === false ? 'dismiss' : 'accept'} a dialog`;
    case 'resize': return input.reset ? 'reset the page size' : `set the page size to ${Number(input.width)}×${Number(input.height)}`;
    default: return op;
  }
}

function shape(result) {
  const text = String(result?.text ?? '');
  const image = result?.image && typeof result.image.dataUrl === 'string' && /^data:image\/(?:jpeg|png|webp);base64,/.test(result.image.dataUrl) ? result.image : null;
  return {
    output: text,
    contentItems: image ? [{ type: 'inputText', text }, { type: 'inputImage', imageUrl: image.dataUrl }] : [],
    paths: [],
    mutation: false,
    browserScreenshots: Boolean(image),
  };
}

function abortError() { const error = new Error('Generation stopped'); error.name = 'AbortError'; return error; }
