// Native pages for the workspace panel's Browser tab.
//
// Each project gets its own WebContentsView, laid over the Browser tab's viewport. The
// renderer reports where the viewport is and when the page may be shown; this module owns
// the pages, their navigation policy and their session. Pages run sandboxed, without a
// preload script or Node, in a separate session that grants no permissions.
import { existsSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { isSecureBrowserUrl, isWebUrl, normalizeBrowserUrl } from './browser-url.mjs';

export const BROWSER_PARTITION = 'persist:cuppet-browser';
/** Pages kept alive at once; the least recently shown hidden page is closed past this. */
export const MAX_BROWSER_PANES = 3;
export const BROWSER_COMMANDS = ['back', 'forward', 'reload', 'stop', 'devtools'];
/** Pop-up windows one page may have open at once; past this, a pop-up loads in the page itself. */
export const MAX_BROWSER_POPUPS = 4;
/** How long covering a page waits for its snapshot before hiding the page anyway. */
export const COVER_SNAPSHOT_TIMEOUT_MS = 150;

/** Longest edge, in pixels, of a capture sent to the renderer; larger pages are scaled down. */
export const MAX_CAPTURE_EDGE = 4096;
/** The page size, in CSS pixels, of a page the agent opens before the Browser tab has shown it. */
export const AGENT_DEFAULT_VIEWPORT = { width: 1280, height: 800 };
// How long such a page is shown, nearly all off the window, to wake it (see agentPage).
const AGENT_WAKE_MS = 50;
const DEVICE_VIEWPORTS = new Map([
  ['mobile', { width: 390, height: 844 }],
  ['tablet', { width: 768, height: 1024 }],
]);

const ABORTED = -3;
// Permissions a page in the Browser tab may use. Everything else (camera, location, notifications...) is denied.
const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write']);
const MAX_BOUND = 100_000;
const EDIT_COMMANDS = new Set(['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']);
// Completed downloads that "Show in folder" can still find.
const MAX_REMEMBERED_DOWNLOADS = 50;
// Console errors/warnings kept per Browser tab pane so the user can share them with chat.
const MAX_CONSOLE_ERRORS = 30;

/** Settings for every page and pop-up: sandboxed, no preload, no Node, in the browser session. */
function pagePreferences(session) {
  return {
    session,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    navigateOnDragDrop: false,
    safeDialogs: true,
    spellcheck: false,
  };
}

/** Window options for a pop-up a page opens, such as a sign-in window. */
export function popupWindowOptions(parent, session) {
  return { parent, show: true, autoHideMenuBar: true, backgroundColor: '#ffffff', webPreferences: pagePreferences(session) };
}

// Windows refuses these as file names, with or without an extension (`con.txt`, `NUL`).
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;

/** A file name from a download, safe to save in the Downloads folder on any platform. */
export function safeDownloadName(value) {
  const name = String(value ?? '').replaceAll('\\', '/').split('/').pop()
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .slice(0, 200)
    .replace(/^[.\s]+/, '')
    // Windows drops trailing dots and spaces, so `a.txt.` would be saved as `a.txt`.
    .replace(/[.\s]+$/, '');
  if (!name) return 'download';
  return WINDOWS_RESERVED_NAME.test(name) ? `_${name}` : name;
}

/** The key two download paths share when the file system treats them as one file. */
export function downloadPathKey(path, platform = process.platform) {
  // NTFS and the default APFS volume ignore case, so `Report.pdf` and `report.pdf` collide.
  return platform === 'linux' ? String(path) : String(path).toLowerCase();
}

/** The page command for a Windows or Linux app-command, such as a mouse's back button. */
export function browserAppCommand(command) {
  if (command === 'browser-backward') return 'back';
  if (command === 'browser-forward') return 'forward';
  if (command === 'browser-refresh') return 'reload';
  if (command === 'browser-stop') return 'stop';
  return null;
}

/** `name` in `directory`, or `name (1)`, `name (2)`... when that file already exists. */
export function uniqueDownloadPath(directory, name, exists = existsSync) {
  const extension = extname(name);
  const stem = extension ? name.slice(0, -extension.length) : name;
  let candidate = join(directory, name);
  for (let index = 1; exists(candidate) && index < 1000; index++) candidate = join(directory, `${stem} (${index})${extension}`);
  return candidate;
}

export function emptyBrowserPaneState(projectId) {
  return { projectId, url: '', title: '', loading: false, canGoBack: false, canGoForward: false, secure: false, error: null, consoleErrors: [] };
}

/** Removes the Electron and app tokens so sites see an ordinary Chrome user agent. */
export function cleanBrowserUserAgent(value) {
  return String(value ?? '').replace(/\s(?:Electron|cuppet[\w-]*)\/\S+/gi, '').trim();
}

export function describeLoadError(code, description, url) {
  let host = '';
  try { host = new URL(url).host; } catch {}
  const where = host || 'this address';
  switch (code) {
    case -102: return `Nothing is answering at ${where}. If it is your dev server, check that it is running.`;
    case -105: return `${where} could not be found.`;
    case -106: return 'You appear to be offline.';
    case -109: return `${where} could not be reached.`;
    case -118: return `${where} took too long to respond.`;
    case -324: return `${where} closed the connection without sending anything.`;
    default:
      if (code <= -200 && code > -300) return `The security certificate of ${where} is not trusted.`;
      return description ? `The page could not be loaded (${description}).` : 'The page could not be loaded.';
  }
}

/** Converts viewport bounds from CSS pixels to window coordinates, or null when nothing would show. */
export function scaleBrowserBounds(bounds, zoomFactor = 1) {
  const factor = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  const value = (key) => Math.round(Math.min(MAX_BOUND, Math.max(-MAX_BOUND, Number(bounds?.[key]) * factor)));
  const rect = { x: value('x'), y: value('y'), width: value('width'), height: value('height') };
  if (Object.values(rect).some((item) => !Number.isFinite(item)) || rect.width < 1 || rect.height < 1) return null;
  return rect;
}

export function configureBrowserSession(target, { download = null, openExternal = () => undefined } = {}) {
  target.setPermissionRequestHandler((_contents, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
  target.setPermissionCheckHandler((_contents, permission) => ALLOWED_PERMISSIONS.has(permission));
  // Downloads are saved to the Downloads folder. Without one, they go to the default browser.
  target.on('will-download', (event, item, contents) => {
    if (download?.(item, contents)) return;
    event.preventDefault();
    const url = item?.getURL?.();
    if (isWebUrl(url)) openExternal(url);
  });
  try { target.setUserAgent(cleanBrowserUserAgent(target.getUserAgent())); } catch {}
}

export function createBrowserPanes({
  WebContentsView,
  session,
  getWindow,
  send = () => {},
  focusAddress = () => {},
  openExternal = () => undefined,
  platform = process.platform,
  /** The folder downloads are saved in, or null to hand downloads to the default browser. */
  downloadsDirectory = () => null,
  sendDownload = () => {},
  showItemInFolder = () => {},
  showContextMenu = () => {},
  copyText = () => {},
  sendAppShortcut = () => {},
}) {
  const panes = new Map();
  let configured = null;
  let lastDownloadId = 0;
  const downloads = new Map();
  const reservedDownloads = new Set();

  function browserSession() {
    const target = session.fromPartition(BROWSER_PARTITION);
    if (configured !== target) {
      configureBrowserSession(target, { download, openExternal: safeOpenExternal });
      configured = target;
    }
    return target;
  }

  /** The project whose page, or one of its pop-ups, has these contents. */
  function ownerOf(contents) {
    if (!contents) return null;
    for (const pane of panes.values()) {
      if (pane.view.webContents === contents) return pane.projectId;
      for (const popup of pane.popups) if (popup.webContents === contents) return pane.projectId;
    }
    return null;
  }

  /** Saves a download in the Downloads folder and reports it to the renderer. False when there is no folder. */
  function download(item, contents) {
    let directory = null;
    try { directory = downloadsDirectory(); } catch {}
    if (!directory || typeof item?.setSavePath !== 'function') return false;
    const path = uniqueDownloadPath(directory, safeDownloadName(item.getFilename?.()), (candidate) => reservedDownloads.has(downloadPathKey(candidate, platform)) || existsSync(candidate));
    const reservation = downloadPathKey(path, platform);
    reservedDownloads.add(reservation);
    item.setSavePath(path);
    const id = String(++lastDownloadId);
    const projectId = ownerOf(contents);
    const report = (state) => reportDownload({
      id,
      projectId,
      filename: basename(path),
      state,
      receivedBytes: Number(item.getReceivedBytes?.()) || 0,
      totalBytes: Number(item.getTotalBytes?.()) || 0,
    });
    item.once?.('done', (_event, state) => {
      reservedDownloads.delete(reservation);
      if (state === 'completed') {
        downloads.set(id, path);
        while (downloads.size > MAX_REMEMBERED_DOWNLOADS) downloads.delete(downloads.keys().next().value);
      }
      report(state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'failed');
    });
    report('progressing');
    return true;
  }

  function reportDownload(value) {
    try { sendDownload(value); } catch {}
  }

  function safeOpenExternal(url) {
    try {
      const parsed = new URL(String(url ?? ''));
      if (['http:', 'https:', 'mailto:'].includes(parsed.protocol)) void Promise.resolve(openExternal(parsed.toString())).catch(() => undefined);
    } catch {}
  }

  function live(pane) {
    return pane && !pane.view.webContents.isDestroyed();
  }

  function stateOf(projectId) {
    const pane = panes.get(projectId);
    if (!live(pane)) return emptyBrowserPaneState(projectId);
    const contents = pane.view.webContents;
    const committed = contents.getURL();
    const url = pane.pendingUrl || (committed === 'about:blank' ? '' : committed);
    const history = contents.navigationHistory;
    return {
      projectId,
      url,
      title: contents.getTitle() || '',
      loading: contents.isLoading(),
      canGoBack: Boolean(history?.canGoBack()),
      canGoForward: Boolean(history?.canGoForward()),
      secure: isSecureBrowserUrl(url),
      error: pane.error ? { ...pane.error } : null,
      consoleErrors: pane.consoleErrors.slice(),
    };
  }

  function emit(pane) {
    if (panes.get(pane.projectId) === pane) send(stateOf(pane.projectId));
  }

  function load(pane, url) {
    pane.error = null;
    pane.pendingUrl = url;
    // Failures are reported through did-fail-load.
    void pane.view.webContents.loadURL(url).catch(() => undefined);
    emit(pane);
  }

  function run(pane, command) {
    const contents = pane.view.webContents;
    const history = contents.navigationHistory;
    if (command === 'back') { if (history.canGoBack()) history.goBack(); }
    else if (command === 'forward') { if (history.canGoForward()) history.goForward(); }
    else if (command === 'stop') contents.stop();
    else if (command === 'reload') {
      // A failed load has no page to reload, so the failed address is tried again.
      if (pane.error?.url) load(pane, pane.error.url);
      else if (contents.getURL()) { pane.error = null; contents.reload(); }
    } else if (command === 'devtools') {
      if (contents.isDevToolsOpened()) contents.closeDevTools();
      else contents.openDevTools({ mode: 'detach' });
    }
  }

  function wire(pane) {
    const contents = pane.view.webContents;
    const update = () => emit(pane);
    guardNavigation(contents);
    contents.setWindowOpenHandler(({ url, disposition }) => {
      if (!isWebUrl(url)) {
        safeOpenExternal(url);
        return { action: 'deny' };
      }
      // A real pop-up (window.open with a size, as sign-in flows use) gets its own window, so it
      // can talk back to the page through window.opener. Links that ask for a new tab open in the page.
      if (disposition === 'new-window' && pane.popups.size < MAX_BROWSER_POPUPS) {
        return { action: 'allow', overrideBrowserWindowOptions: popupWindowOptions(pane.window, browserSession()) };
      }
      load(pane, url);
      return { action: 'deny' };
    });
    contents.on('did-create-window', (popup) => wirePopup(pane, popup));
    contents.on('context-menu', (_event, params) => {
      const template = browserContextMenuTemplate(params, pageActions(pane));
      if (template.length) showContextMenu(template, pane.window);
    });
    contents.on('did-start-navigation', (details, legacyUrl, legacySameDocument, legacyMainFrame) => {
      const url = details?.url ?? legacyUrl;
      const mainFrame = details?.isMainFrame ?? legacyMainFrame;
      const sameDocument = details?.isSameDocument ?? legacySameDocument;
      if (!mainFrame || sameDocument) return;
      pane.error = null;
      pane.consoleErrors = [];
      pane.pendingUrl = typeof url === 'string' ? url : pane.pendingUrl;
      update();
    });
    contents.on('console-message', (event, legacyLevel, legacyMessage, legacyLine, legacySourceId) => {
      const details = event && typeof event === 'object' && ('level' in event || 'message' in event)
        ? event
        : { level: legacyLevel, message: legacyMessage, lineNumber: legacyLine, sourceId: legacySourceId };
      const rawLevel = details.level;
      const level = rawLevel === 'error' || rawLevel === 3 ? 'error'
        : rawLevel === 'warning' || rawLevel === 2 ? 'warning'
          : null;
      if (!level) return;
      const text = String(details.message ?? '').trim();
      if (!text) return;
      pane.consoleErrors.push({
        level,
        message: text.slice(0, 600),
        ...(details.sourceId ? { source: String(details.sourceId).slice(0, 240) } : {}),
        ...(Number.isFinite(details.lineNumber) && details.lineNumber > 0 ? { line: Number(details.lineNumber) } : {}),
        timestamp: Date.now(),
      });
      if (pane.consoleErrors.length > MAX_CONSOLE_ERRORS) {
        pane.consoleErrors.splice(0, pane.consoleErrors.length - MAX_CONSOLE_ERRORS);
      }
      update();
    });
    contents.on('did-navigate', () => {
      pane.pendingUrl = '';
      pane.documents += 1;
      // A cross-site navigation can replace the widget that held the preset.
      if (pane.preset !== 'full' && !pane.agentViewport) applyViewportPreset(pane);
      update();
    });
    contents.on('did-navigate-in-page', (_event, _url, isMainFrame) => { if (isMainFrame) update(); });
    contents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (!isMainFrame || code === ABORTED) return;
      pane.error = { code, description: describeLoadError(code, description, url), url: url || pane.pendingUrl };
      update();
    });
    contents.on('render-process-gone', (_event, details) => {
      if (details?.reason === 'clean-exit') return;
      pane.error = { code: 'crashed', description: 'The page stopped unexpectedly.', url: pane.pendingUrl || contents.getURL() };
      update();
    });
    contents.on('did-start-loading', update);
    contents.on('did-stop-loading', update);
    contents.on('page-title-updated', update);
    // A page that asks "Leave site?" keeps itself open. The agent can leave anyway, once, when it asks to.
    contents.on('will-prevent-unload', (event) => {
      if (!pane.allowUnload) {
        // The navigation is cancelled, so the address goes back to the page that stayed.
        pane.unloadRefusals += 1;
        pane.pendingUrl = '';
        update();
        return;
      }
      pane.allowUnload = false;
      event.preventDefault();
    });
    contents.on('before-input-event', (event, input) => {
      const shortcut = appShortcut(input, platform);
      if (shortcut) {
        // Cuppet's own shortcuts still work while the page has focus.
        event.preventDefault();
        try { sendAppShortcut(shortcut); } catch {}
        return;
      }
      const command = shortcutCommand(input, platform);
      if (!command) return;
      // Stops the app menu from acting on the Cuppet window, for example Cmd+R reloading the app.
      event.preventDefault();
      if (command === 'address') focusAddress(pane.projectId);
      else if (command === 'hard-reload') { pane.error = null; contents.reloadIgnoringCache(); }
      else run(pane, command);
    });
    contents.once('destroyed', () => {
      if (panes.get(pane.projectId) === pane) panes.delete(pane.projectId);
    });
  }

  /** Pages and pop-ups load only http(s); other schemes go to the system, and webviews are refused. */
  function guardNavigation(contents) {
    const guard = (event, url) => {
      if (isWebUrl(url)) return;
      event.preventDefault();
      safeOpenExternal(url);
    };
    contents.on('will-navigate', guard);
    contents.on('will-redirect', guard);
    contents.on('will-attach-webview', (event) => event.preventDefault());
  }

  function wirePopup(pane, popup) {
    if (!popup?.webContents) return;
    pane.popups.add(popup);
    const contents = popup.webContents;
    guardNavigation(contents);
    // A pop-up's own pop-ups load in the pop-up.
    contents.setWindowOpenHandler?.(({ url }) => {
      if (isWebUrl(url)) void Promise.resolve(contents.loadURL(url)).catch(() => undefined);
      else safeOpenExternal(url);
      return { action: 'deny' };
    });
    popup.once?.('closed', () => pane.popups.delete(popup));
  }

  function pageActions(pane) {
    const contents = pane.view.webContents;
    const history = contents.navigationHistory;
    return {
      canGoBack: Boolean(history?.canGoBack()),
      canGoForward: Boolean(history?.canGoForward()),
      open: (url) => { if (isWebUrl(url)) load(pane, url); },
      openExternal: (url) => safeOpenExternal(url),
      copyText: (text) => { try { copyText(String(text ?? '')); } catch {} },
      copyImageAt: (x, y) => contents.copyImageAt?.(x, y),
      edit: (command) => { if (EDIT_COMMANDS.has(command)) contents[command]?.(); },
      run: (command) => { if (live(pane)) run(pane, command); },
      inspect: (x, y) => contents.inspectElement?.(x, y),
    };
  }

  function close(pane) {
    panes.delete(pane.projectId);
    for (const popup of pane.popups) {
      try { if (!popup.isDestroyed?.()) popup.close(); } catch {}
    }
    pane.popups.clear();
    try { pane.window.contentView.removeChildView(pane.view); } catch {}
    try { if (!pane.view.webContents.isDestroyed()) pane.view.webContents.close(); } catch {}
  }

  function evict(keep) {
    while (panes.size > MAX_BROWSER_PANES) {
      const oldest = [...panes.values()]
        .filter((pane) => pane.projectId !== keep && !pane.visible)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (!oldest) return;
      close(oldest);
    }
  }

  function ensure(projectId) {
    const window = getWindow();
    if (!window || window.isDestroyed?.()) throw new Error('The Cuppet window is not available.');
    let pane = panes.get(projectId);
    if (pane && (!live(pane) || pane.window !== window)) {
      close(pane);
      pane = undefined;
    }
    if (!pane) {
      const view = new WebContentsView({ webPreferences: pagePreferences(browserSession()) });
      view.setVisible(false);
      view.setBackgroundColor('#ffffff');
      window.contentView.addChildView(view);
      pane = { projectId, view, window, visible: false, lastUsed: Date.now(), pendingUrl: '', error: null, consoleErrors: [], popups: new Set(), showToken: 0, cssBounds: null, preset: 'full', viewportScale: 1, agentViewport: false, documents: 0, awakeDocument: -1, sized: false, agentReady: false, allowUnload: false, unloadRefusals: 0 };
      panes.set(projectId, pane);
      wire(pane);
      evict(projectId);
    }
    pane.lastUsed = Date.now();
    return pane;
  }

  function setVisible(pane, visible) {
    pane.visible = visible;
    pane.view.setVisible(visible);
  }

  function applyViewportPreset(pane, preset = pane.preset, scale = pane.viewportScale) {
    const contents = pane.view.webContents;
    const viewport = DEVICE_VIEWPORTS.get(preset);
    if (viewport) contents.enableDeviceEmulation({ screenPosition: 'desktop', viewSize: viewport, deviceScaleFactor: 0, scale });
    else contents.disableDeviceEmulation();
  }

  return {
    state: (projectId) => stateOf(projectId),

    /** Places the project's page over the viewport and shows it; every other page is hidden. */
    show(projectId, bounds, preset = 'full') {
      const pane = ensure(projectId);
      pane.showToken += 1;
      const rect = scaleBrowserBounds(bounds, pane.window.webContents?.getZoomFactor?.() ?? 1);
      for (const other of panes.values()) if (other !== pane && other.visible) setVisible(other, false);
      if (!rect) {
        setVisible(pane, false);
        return stateOf(projectId);
      }
      pane.cssBounds = { width: Math.round(Number(bounds.width)), height: Math.round(Number(bounds.height)) };
      pane.view.setBounds(rect);
      const viewport = DEVICE_VIEWPORTS.get(preset);
      const scale = viewport ? Math.min(1, rect.width / viewport.width, rect.height / viewport.height) : 1;
      if (preset !== pane.preset || scale !== pane.viewportScale) {
        if (!pane.agentViewport) applyViewportPreset(pane, preset, scale);
        pane.preset = preset;
        pane.viewportScale = scale;
      }
      pane.sized = true;
      setVisible(pane, true);
      return stateOf(projectId);
    },

    /** Hides one project's page, or every page when no project is given. */
    hide(projectId = null) {
      for (const pane of panes.values()) {
        if ((!projectId || pane.projectId === projectId) && live(pane)) {
          pane.showToken += 1;
          setVisible(pane, false);
        }
      }
    },

    /**
     * Hides the page because a dialog drawn by the renderer is about to cover it, and returns a
     * snapshot of it to show dimmed in its place. Returns null when there is nothing to show, and
     * leaves the page alone if it was shown again while the snapshot was taken.
     */
    async cover(projectId) {
      const pane = panes.get(projectId);
      if (!live(pane)) return null;
      if (!pane.visible) return null;
      const token = ++pane.showToken;
      const contents = pane.view.webContents;
      let image = null;
      if (!pane.error && contents.getURL()) {
        let timer;
        const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), COVER_SNAPSHOT_TIMEOUT_MS); });
        image = await Promise.race([Promise.resolve().then(() => contents.capturePage()).catch(() => null), timeout]);
        clearTimeout(timer);
      }
      if (pane.showToken !== token || !live(pane)) return null;
      setVisible(pane, false);
      if (!image || image.isEmpty()) return null;
      // The snapshot is drawn at the viewport's size in CSS pixels, so it is scaled to that width.
      const width = Math.max(1, pane.cssBounds?.width || image.getSize().width);
      if (image.getSize().width > width) image = image.resize({ width, quality: 'good' });
      const size = image.getSize();
      return { projectId, dataUrl: `data:image/jpeg;base64,${image.toJPEG(70).toString('base64')}`, width: size.width, height: size.height };
    },

    navigate(projectId, input) {
      const result = normalizeBrowserUrl(input);
      if (result.error) throw new Error(result.error);
      load(ensure(projectId), result.url);
      return stateOf(projectId);
    },

    /** A PNG of what the project's page shows right now, for annotating it in chat. */
    async capture(projectId) {
      const pane = panes.get(projectId);
      if (!live(pane) || !pane.visible || pane.error || !pane.view.webContents.getURL()) throw new Error('Open a page before taking a screenshot.');
      let image;
      try { image = await pane.view.webContents.capturePage(); } catch { image = null; }
      if (!image || image.isEmpty()) throw new Error('The page could not be captured. Make sure the Cuppet window is visible and try again.');
      let { width, height } = image.getSize();
      const edge = Math.max(width, height);
      if (edge > MAX_CAPTURE_EDGE) {
        const scale = MAX_CAPTURE_EDGE / edge;
        image = image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'good' });
        ({ width, height } = image.getSize());
      }
      const state = stateOf(projectId);
      return { projectId, url: state.url, title: state.title, dataUrl: image.toDataURL(), width, height };
    },

    /**
     * Handles a window app-command (Windows and Linux send one for a mouse's back and forward
     * buttons) when the page has focus. True when a page acted on it.
     */
    appCommand(name) {
      const command = browserAppCommand(name);
      if (!command) return false;
      for (const pane of panes.values()) {
        if (!live(pane) || !pane.visible || !pane.view.webContents.isFocused?.()) continue;
        run(pane, command);
        return true;
      }
      return false;
    },

    command(projectId, command) {
      if (!BROWSER_COMMANDS.includes(command)) throw new Error('Unknown browser command.');
      const pane = panes.get(projectId);
      if (live(pane)) run(pane, command);
      return stateOf(projectId);
    },

    /**
     * The project's page for the agent (see browser-agent.mjs), opened if needed. The page keeps running
     * timers and animations while the Browser tab is hidden.
     *
     * A page widget that has never been shown has no viewport and drops input events, and every
     * cross-site navigation makes a new widget. So while the tab is hidden, the page is shown for a
     * moment after each navigation, at the window's bottom-right corner where at most one pixel of it
     * is on screen. With background throttling off, it then stays live while hidden.
     */
    async agentPage(projectId) {
      const pane = ensure(projectId);
      const contents = pane.view.webContents;
      if (!pane.agentReady) {
        pane.agentReady = true;
        try { contents.setBackgroundThrottling?.(false); } catch {}
      }
      if (!pane.visible && pane.awakeDocument !== pane.documents) {
        const current = pane.view.getBounds?.();
        const size = pane.sized && current?.width >= 1 && current?.height >= 1 ? { width: current.width, height: current.height } : AGENT_DEFAULT_VIEWPORT;
        const [width, height] = pane.window.getContentSize?.() ?? [0, 0];
        pane.view.setBounds({ x: Math.max(0, width - 1), y: Math.max(0, height - 1), ...size });
        pane.view.setVisible(true);
        await new Promise((resolve) => setTimeout(resolve, AGENT_WAKE_MS));
        if (live(pane) && !pane.visible) pane.view.setVisible(false);
        pane.awakeDocument = pane.documents;
        pane.sized = true;
      }
      return {
        contents,
        visible: () => live(pane) && pane.visible,
        state: () => stateOf(projectId),
        consoleEntries: () => pane.consoleErrors.slice(),
        navigate: (input) => {
          const result = normalizeBrowserUrl(input);
          if (result.error) throw new Error(result.error);
          load(pane, result.url);
          return result.url;
        },
        run: (name) => { if (BROWSER_COMMANDS.includes(name) && live(pane)) run(pane, name); },
        /** The page area's size in window pixels: the Browser tab's viewport, or the size a hidden page was given. */
        viewSize: () => {
          const bounds = pane.view.getBounds?.();
          return bounds?.width >= 1 && bounds?.height >= 1 ? { width: bounds.width, height: bounds.height } : { ...AGENT_DEFAULT_VIEWPORT };
        },
        viewportScale: () => pane.viewportScale,
        useAgentViewport: () => { pane.agentViewport = true; },
        restoreViewportPreset: () => {
          pane.agentViewport = false;
          if (pane.preset !== 'full') applyViewportPreset(pane);
        },
        /** Lets the next navigation leave a page that asks "Leave site?". */
        allowUnloadOnce: (allow = true) => { pane.allowUnload = Boolean(allow); },
        /** How many navigations a "Leave site?" page has refused so far. */
        unloadRefusals: () => pane.unloadRefusals,
      };
    },

    /** Shows a finished download in Finder or Explorer. Only files this module saved can be shown. */
    revealDownload(id) {
      const path = downloads.get(String(id));
      if (!path) throw new Error('That download is no longer available.');
      if (!existsSync(path)) throw new Error('The downloaded file was moved or deleted.');
      showItemInFolder(path);
      return { revealed: true };
    },

    destroy(projectId) {
      const pane = panes.get(projectId);
      if (pane) close(pane);
    },

    destroyAll() {
      for (const pane of [...panes.values()]) close(pane);
    },
  };
}

/** Browser shortcuts handled while the page has focus. */
export function shortcutCommand(input, platform = process.platform) {
  if (!input || input.type !== 'keyDown') return null;
  const mac = platform === 'darwin';
  const primary = mac ? input.meta : input.control;
  const key = String(input.key ?? '');
  const lower = key.toLowerCase();
  if (key === 'F5' || (primary && !input.alt && lower === 'r')) return input.shift ? 'hard-reload' : 'reload';
  if (primary && !input.alt && !input.shift && lower === 'l') return 'address';
  if (key === 'F12' || (primary && input.alt && lower === 'i') || (!mac && input.control && input.shift && lower === 'i')) return 'devtools';
  if ((mac && input.meta && key === '[') || (input.alt && !primary && key === 'ArrowLeft')) return 'back';
  if ((mac && input.meta && key === ']') || (input.alt && !primary && key === 'ArrowRight')) return 'forward';
  return null;
}

// Cuppet shortcuts that keep working while the page has focus. Keep this in step with the
// renderer's keydown handlers: Sidebar (primary+Alt+S), ProjectTerminal (primary+J) and the
// workspace panel (primary+Alt+B and primary+Alt+1-4, see workspace-panel-commands.ts).
const APP_SHORTCUTS = [
  { code: 'KeyJ', alt: false, shift: false },
  { code: 'KeyS', alt: true, shift: false },
  { code: 'KeyB', alt: true, shift: false },
  { code: 'Digit1', alt: true, shift: false },
  { code: 'Digit2', alt: true, shift: false },
  { code: 'Digit3', alt: true, shift: false },
  { code: 'Digit4', alt: true, shift: false },
];

function codeForKey(key) {
  if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`;
  if (/^\d$/.test(key)) return `Digit${key}`;
  return '';
}

/**
 * The key event to replay in the Cuppet window when the page receives one of Cuppet's own
 * shortcuts, or null. `key` is the plain letter or digit, because Alt changes it on macOS
 * (Alt+S types ß). On Windows and Linux, Ctrl+Alt is also AltGr, so a key that types another
 * character (AltGr+S types ś on a Polish keyboard) stays with the page.
 */
export function appShortcut(input, platform = process.platform) {
  if (!input || input.type !== 'keyDown') return null;
  const mac = platform === 'darwin';
  if (!(mac ? input.meta : input.control)) return null;
  const key = String(input.key ?? '');
  const code = String(input.code ?? '') || codeForKey(key);
  const shortcut = APP_SHORTCUTS.find((item) => item.code === code && item.alt === Boolean(input.alt) && item.shift === Boolean(input.shift));
  if (!shortcut) return null;
  const letter = code.replace(/^(?:Key|Digit)/, '').toLowerCase();
  if (!mac && input.alt && key.toLowerCase() !== letter) return null;
  return {
    key: input.shift ? letter.toUpperCase() : letter,
    code,
    altKey: Boolean(input.alt),
    shiftKey: Boolean(input.shift),
    metaKey: Boolean(input.meta),
    ctrlKey: Boolean(input.control),
  };
}

/**
 * The right-click menu for a page, from Electron's context-menu params. `page` supplies the
 * actions; see pageActions in createBrowserPanes.
 */
export function browserContextMenuTemplate(params = {}, page = {}) {
  const items = [];
  const group = (list) => {
    if (!list.length) return;
    if (items.length) items.push({ type: 'separator' });
    items.push(...list);
  };
  const link = isWebUrl(params.linkURL) ? params.linkURL : '';
  if (link) {
    group([
      { label: 'Open Link', click: () => page.open?.(link) },
      { label: 'Open Link in Your Browser', click: () => page.openExternal?.(link) },
      { label: 'Copy Link Address', click: () => page.copyText?.(link) },
    ]);
  }
  if (params.mediaType === 'image' && isWebUrl(params.srcURL)) {
    group([
      { label: 'Copy Image', click: () => page.copyImageAt?.(params.x, params.y) },
      { label: 'Copy Image Address', click: () => page.copyText?.(params.srcURL) },
    ]);
  }
  const flags = params.editFlags ?? {};
  if (params.isEditable) {
    group([
      { label: 'Undo', enabled: Boolean(flags.canUndo), click: () => page.edit?.('undo') },
      { label: 'Redo', enabled: Boolean(flags.canRedo), click: () => page.edit?.('redo') },
    ]);
    group([
      { label: 'Cut', enabled: Boolean(flags.canCut), click: () => page.edit?.('cut') },
      { label: 'Copy', enabled: Boolean(flags.canCopy), click: () => page.edit?.('copy') },
      { label: 'Paste', enabled: Boolean(flags.canPaste), click: () => page.edit?.('paste') },
      { label: 'Select All', enabled: flags.canSelectAll !== false, click: () => page.edit?.('selectAll') },
    ]);
  } else if (String(params.selectionText ?? '').trim()) {
    group([{ label: 'Copy', click: () => page.edit?.('copy') }]);
  }
  group([
    { label: 'Back', enabled: Boolean(page.canGoBack), click: () => page.run?.('back') },
    { label: 'Forward', enabled: Boolean(page.canGoForward), click: () => page.run?.('forward') },
    { label: 'Reload', click: () => page.run?.('reload') },
  ]);
  group([{ label: 'Inspect Element', click: () => page.inspect?.(params.x, params.y) }]);
  return items;
}
