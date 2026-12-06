// The Chrome DevTools protocol session the agent uses on a Browser tab page, through Electron's
// webContents.debugger. Input events and page scripts cannot see or answer JavaScript dialogs, set the
// files of a file input, change the page's viewport size or run a page's HTML drag and drop; this
// session does those, and keeps a log of the page's network requests for cuppet_browser_network.
//
// The session is attached the first time the agent uses a page and stays attached while the page
// lives. The user's own DevTools can be open at the same time. Commands never wait longer than a few
// seconds: a page blocked by a dialog, or one that has never loaded anything, leaves them unanswered.

export const MAX_NETWORK_ENTRIES = 300;
export const DEVTOOLS_PROTOCOL_VERSION = '1.3';
const COMMAND_TIMEOUT_MS = 5_000;
const ENABLE_TIMEOUT_MS = 2_500;
const MAX_URL = 300;
const MAX_DIALOG_MESSAGE = 1_000;

/** Text describing an open JavaScript dialog for the agent. */
export function describeDialog(dialog) {
  if (!dialog) return '';
  const message = JSON.stringify(String(dialog.message ?? '').slice(0, MAX_DIALOG_MESSAGE));
  switch (dialog.type) {
    case 'alert': return `an alert dialog: ${message}`;
    case 'confirm': return `a confirm dialog: ${message}`;
    case 'prompt': return `a prompt dialog: ${message}${dialog.defaultPrompt ? ` (default answer ${JSON.stringify(String(dialog.defaultPrompt).slice(0, 200))})` : ''}`;
    case 'beforeunload': return 'a "Leave site?" dialog: the page may have unsaved changes';
    default: return `a ${String(dialog.type || 'JavaScript')} dialog: ${message}`;
  }
}

/** The line given to the agent when a dialog blocks the page. */
export function dialogNotice(dialog) {
  return `The page opened ${describeDialog(dialog)}. The page is frozen until it is answered: use cuppet_browser_dialog with accept true (OK) or false (Cancel).`;
}

/** A failed request: no answer at all, or an HTTP error status. Cancelled requests are not failures. */
export function failedRequest(entry) {
  return Boolean((entry.error && !entry.canceled) || entry.status >= 400);
}

/**
 * The network requests of one page, oldest first, built from Network.* protocol events. Only web
 * addresses are kept (no data: or blob: URLs). Requests made before the current main-frame document
 * are kept but listed only with `allDocuments`.
 */
export function createNetworkLog(limit = MAX_NETWORK_ENTRIES) {
  const entries = [];
  const byId = new Map();
  let seq = 0;
  let documentSeq = 0;
  let mainFrameId = '';
  let dropped = 0;

  function add(entry) {
    entries.push(entry);
    byId.set(entry.id, entry);
    while (entries.length > limit) {
      const old = entries.shift();
      if (byId.get(old.id) === old) byId.delete(old.id);
      dropped += 1;
    }
  }

  return {
    setMainFrame(id) { mainFrameId = String(id ?? ''); },

    handle(method, params = {}) {
      if (method === 'Network.requestWillBeSent') {
        const url = String(params.request?.url ?? '');
        if (!/^(?:https?|wss?):/i.test(url)) return;
        const previous = byId.get(params.requestId);
        if (previous && params.redirectResponse) {
          previous.status = Number(params.redirectResponse.status) || 0;
          previous.statusText = String(params.redirectResponse.statusText ?? '');
          previous.redirectedTo = url;
          previous.done = true;
          byId.delete(previous.id);
        }
        const entry = {
          seq: ++seq,
          id: String(params.requestId ?? ''),
          method: String(params.request?.method ?? 'GET'),
          url,
          type: String(params.type ?? 'Other'),
          status: 0,
          statusText: '',
          error: '',
          canceled: false,
          done: false,
        };
        // A new document in the main frame: the requests before it belong to the previous page.
        if (entry.type === 'Document' && params.loaderId === params.requestId && (!mainFrameId || params.frameId === mainFrameId) && !previous) documentSeq = entry.seq;
        add(entry);
        return;
      }
      const entry = byId.get(params.requestId);
      if (!entry) return;
      if (method === 'Network.responseReceived') {
        entry.status = Number(params.response?.status) || 0;
        entry.statusText = String(params.response?.statusText ?? '');
      } else if (method === 'Network.loadingFinished') {
        entry.done = true;
      } else if (method === 'Network.loadingFailed') {
        entry.error = String(params.errorText ?? 'failed');
        entry.canceled = Boolean(params.canceled);
        if (params.blockedReason) entry.error = `${entry.error} (blocked: ${params.blockedReason})`;
        entry.done = true;
      }
    },

    /** Entries of the current document (or all kept entries), filtered. */
    list({ failedOnly = true, contains = '', allDocuments = false } = {}) {
      const needle = String(contains ?? '').toLowerCase();
      const scoped = entries.filter((entry) => allDocuments || entry.seq >= documentSeq);
      return {
        total: scoped.length,
        failed: scoped.filter(failedRequest).length,
        dropped,
        entries: scoped.filter((entry) => (!failedOnly || failedRequest(entry)) && (!needle || entry.url.toLowerCase().includes(needle))),
      };
    },

    clear() { entries.length = 0; byId.clear(); documentSeq = seq + 1; dropped = 0; },
  };
}

/** Formats network entries for the agent, newest last. */
export function formatNetwork(result, { failedOnly = true, max = 60 } = {}) {
  const shown = result.entries.slice(-max);
  const lines = [];
  if (!result.total) lines.push('The page has made no network requests since it loaded (or since the agent started watching it).');
  else lines.push(`${result.total} requests since the page loaded, ${result.failed} failed.${shown.length < result.entries.length ? ` Showing the last ${shown.length} matches.` : ''}`);
  if (result.total && !shown.length) lines.push(failedOnly ? 'No request failed. Pass failed_only: false to list every request.' : 'No request matches.');
  for (const entry of shown) {
    const outcome = entry.error ? (entry.canceled ? 'cancelled' : `failed ${entry.error}`) : entry.status ? `${entry.status}${entry.statusText ? ` ${entry.statusText}` : ''}` : 'pending';
    const url = entry.url.length > MAX_URL ? `${entry.url.slice(0, MAX_URL - 1)}…` : entry.url;
    lines.push(`${entry.method} ${outcome} ${url} (${entry.type}${entry.redirectedTo ? ', redirected' : ''})`);
  }
  return lines.join('\n');
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * One page's protocol session. `ready()` attaches and turns on the domains the agent needs; every
 * feature degrades to an explanatory error when the session cannot be attached (for example because
 * another debugger client holds it).
 */
export function createDevtoolsSession(contents) {
  const dbg = contents.debugger;
  const network = createNetworkLog();
  const dialogWatchers = new Set();
  const eventWatchers = new Set();
  const state = {
    attached: false,
    failure: '',
    networkEnabled: false,
    pageEnabled: false,
    domEnabled: false,
    dialog: null,
    lastDialog: null,
    emulation: null,
  };

  function onMessage(_event, method, params = {}) {
    if (method.startsWith('Network.')) network.handle(method, params);
    else if (method === 'Page.javascriptDialogOpening') {
      state.dialog = { type: String(params.type ?? 'alert'), message: String(params.message ?? ''), defaultPrompt: String(params.defaultPrompt ?? ''), url: String(params.url ?? ''), openedAt: Date.now() };
      for (const watcher of [...dialogWatchers]) watcher(state.dialog);
    } else if (method === 'Page.javascriptDialogClosed') {
      if (state.dialog) state.lastDialog = { ...state.dialog, accepted: Boolean(params.result), closedAt: Date.now() };
      state.dialog = null;
    } else if (method === 'Page.frameNavigated' && params.frame && !params.frame.parentId) {
      network.setMainFrame(params.frame.id);
    }
    for (const watcher of [...eventWatchers]) watcher(method, params);
  }

  function onDetach(_event, reason) {
    state.attached = false;
    state.networkEnabled = false;
    state.pageEnabled = false;
    state.domEnabled = false;
    state.dialog = null;
    state.emulation = null;
    state.failure = `The DevTools connection to the page closed (${reason || 'unknown reason'}).`;
    dbg.removeListener?.('message', onMessage);
    dbg.removeListener?.('detach', onDetach);
  }

  function attach() {
    if (state.attached) return true;
    if (contents.isDestroyed?.()) { state.failure = 'The page was closed.'; return false; }
    try {
      if (dbg.isAttached()) throw new Error('another debugger client is attached to the page');
      dbg.attach(DEVTOOLS_PROTOCOL_VERSION);
    } catch (error) {
      state.failure = `Cuppet could not attach to the page (${error instanceof Error ? error.message : String(error)}).`;
      return false;
    }
    dbg.on('message', onMessage);
    dbg.on('detach', onDetach);
    state.attached = true;
    state.failure = '';
    return true;
  }

  function send(method, params = {}, timeoutMs = COMMAND_TIMEOUT_MS) {
    if (!state.attached) return Promise.reject(new Error(state.failure || 'The DevTools connection to the page is not open.'));
    return withTimeout(Promise.resolve().then(() => dbg.sendCommand(method, params)), timeoutMs, `The page did not answer ${method} in time.`);
  }

  return {
    state,
    network,
    send,

    /** Attaches and enables the Network and Page domains. Safe to call before every request. */
    async ready() {
      if (!attach()) return false;
      if (!state.networkEnabled) state.networkEnabled = await send('Network.enable', {}, ENABLE_TIMEOUT_MS).then(() => true, () => false);
      if (!state.pageEnabled) {
        state.pageEnabled = await send('Page.enable', {}, ENABLE_TIMEOUT_MS).then(() => true, () => false);
        if (state.pageEnabled) {
          const tree = await send('Page.getFrameTree', {}, ENABLE_TIMEOUT_MS).catch(() => null);
          if (tree?.frameTree?.frame?.id) network.setMainFrame(tree.frameTree.frame.id);
        }
      }
      return true;
    },

    /** Resolves with the dialog when one opens (or is open), until `cancel` is called. */
    whenDialog() {
      let watcher;
      const promise = new Promise((resolve) => {
        if (state.dialog) { resolve(state.dialog); return; }
        watcher = resolve;
        dialogWatchers.add(watcher);
      });
      return { promise, cancel: () => { if (watcher) dialogWatchers.delete(watcher); } };
    },

    /** Resolves with the params of the first `method` event that `test` accepts, or null after `timeoutMs`. */
    nextEvent(method, timeoutMs, test = () => true) {
      return new Promise((resolve) => {
        let timer;
        const watcher = (name, params) => {
          if (name !== method || !test(params)) return;
          clearTimeout(timer);
          eventWatchers.delete(watcher);
          resolve(params);
        };
        eventWatchers.add(watcher);
        timer = setTimeout(() => { eventWatchers.delete(watcher); resolve(null); }, timeoutMs);
      });
    },

    async answerDialog({ accept, text }) {
      if (!state.dialog) return false;
      await send('Page.handleJavaScriptDialog', { accept: Boolean(accept), ...(typeof text === 'string' ? { promptText: text } : {}) });
      return true;
    },

    async enableDom() {
      if (!state.domEnabled) {
        await send('DOM.enable');
        state.domEnabled = true;
      }
    },
  };
}
