import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import type { Attachment, BrowserCapture, BrowserConsoleEntry, BrowserCover, BrowserDownload, BrowserPaneState, DevServer } from '../types';
import { BrowserAnnotator } from './BrowserAnnotator';
import { browserViewObscured, displayBrowserUrl, emptyBrowserState, readBrowserUrl, writeBrowserUrl } from './browser-model';
import { requestComposerAttach, requestComposerInsert } from './composer-attach';

export type BrowserNavigateRequest = { id: number; url: string };

type Props = {
  projectId: string;
  sessionId?: string | null;
  active?: boolean;
  navigateRequest?: BrowserNavigateRequest | null;
  onNavigateRequestHandled?: (id: number) => void;
};
type BrowserCommand = 'back' | 'forward' | 'reload' | 'stop' | 'devtools';
type ViewportPreset = 'full' | 'mobile' | 'tablet';

/**
 * A small browser for previewing the project, for example a local dev server.
 * The page itself is a native view owned by the main process (src/main/browser-pane.mjs),
 * placed over this tab's viewport; this component draws the toolbar and the empty and error states.
 */
export function BrowserTab({ projectId, sessionId = null, active = true, navigateRequest = null, onNavigateRequestHandled }: Props) {
  const [state, setState] = useState<BrowserPaneState>(() => emptyBrowserState(projectId));
  const [stateLoaded, setStateLoaded] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const [obscured, setObscured] = useState(false);
  const [preset, setPreset] = useState<ViewportPreset>('full');
  const [serversOpen, setServersOpen] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [contextSent, setContextSent] = useState(false);
  // A still screenshot being annotated for chat; the live page is hidden meanwhile.
  const [annotation, setAnnotation] = useState<BrowserCapture | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [captureError, setCaptureError] = useState<string | null>(null);
  // A still of the page, shown dimmed while a dialog covers the tab.
  const [coverShot, setCoverShot] = useState<BrowserCover | null>(null);
  const [download, setDownload] = useState<BrowserDownload | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const address = useRef<HTMLInputElement>(null);
  const serversWrapRef = useRef<HTMLDivElement>(null);
  const restored = useRef(false);
  const lastNavigateId = useRef(0);

  const accept = useCallback((next: BrowserPaneState | null | undefined) => {
    if (next && next.projectId === projectId) setState(next);
  }, [projectId]);

  const navigate = useCallback(async (value: string) => {
    try {
      accept(await window.cuppet.browser.navigate(projectId, value));
      setInputError(null);
      setDraft(null);
      return true;
    } catch (error) {
      setInputError(cleanError(error));
      return false;
    }
  }, [accept, projectId]);

  const command = useCallback((name: BrowserCommand) => {
    void window.cuppet.browser.command(projectId, name).then(accept, () => undefined);
  }, [accept, projectId]);

  // Follow the page state synced from the main process.
  useEffect(() => {
    let cancelled = false;
    const unsubscribe = window.cuppet.browser.onState(accept);
    void window.cuppet.browser.state(projectId).then((current) => {
      if (cancelled) return;
      accept(current);
      setStateLoaded(true);
    }, () => undefined);
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [accept, projectId]);

  // Reopen the project's last page the first time the Browser tab becomes active with no open URL.
  useEffect(() => {
    if (!active || !stateLoaded || navigateRequest || restored.current) return;
    restored.current = true;
    const remembered = readBrowserUrl(projectId);
    if (!state.url && !state.error && remembered) void navigate(remembered);
  }, [active, navigate, navigateRequest, projectId, state.error, state.url, stateLoaded]);

  // Honor links clicked in chat markdown or other workspace tabs.
  useEffect(() => {
    if (!active || !navigateRequest || navigateRequest.id === lastNavigateId.current) return;
    lastNavigateId.current = navigateRequest.id;
    restored.current = true;
    setAnnotation(null);
    setServersOpen(false);
    onNavigateRequestHandled?.(navigateRequest.id);
    void navigate(navigateRequest.url);
  }, [active, navigate, navigateRequest, onNavigateRequestHandled]);

  useEffect(() => window.cuppet.browser.onFocusAddress((id) => {
    if (id !== projectId) return;
    address.current?.focus();
    address.current?.select();
  }), [projectId]);

  // Cuppet's shortcuts pressed while the page had focus are replayed here, where they are handled.
  useEffect(() => window.cuppet.browser.onAppShortcut?.((shortcut) => {
    window.dispatchEvent(new KeyboardEvent('keydown', {
      key: shortcut.key,
      code: shortcut.code,
      altKey: shortcut.altKey,
      shiftKey: shortcut.shiftKey,
      metaKey: shortcut.metaKey,
      ctrlKey: shortcut.ctrlKey,
      bubbles: true,
      cancelable: true,
    }));
  }), []);

  useEffect(() => window.cuppet.browser.onDownload?.((next) => {
    if (next.projectId && next.projectId !== projectId) return;
    setDownload(next);
    setDownloadError(null);
  }), [projectId]);

  useEffect(() => {
    if (state.url && !state.error && !state.loading) writeBrowserUrl(projectId, state.url);
  }, [projectId, state.error, state.loading, state.url]);

  // A new page replaces what was typed, unless the address bar is being edited.
  useEffect(() => {
    if (document.activeElement !== address.current) setDraft(null);
  }, [state.url]);

  // Dismiss the running-servers popover on outside click or Escape.
  useEffect(() => {
    if (!serversOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (serversWrapRef.current?.contains(event.target as Node)) return;
      setServersOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setServersOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [serversOpen]);

  // Hide the page while a dialog, menu or popover drawn by the renderer overlaps it.
  useEffect(() => {
    let frame = 0;
    const check = () => {
      frame = 0;
      setObscured(viewport.current ? browserViewObscured(viewport.current) : false);
    };
    const schedule = () => { if (!frame) frame = window.requestAnimationFrame(check); };
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'open', 'role'] });
    window.addEventListener('resize', schedule);
    check();
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, []);

  // Keep the native page over the viewport while this tab is visible and unobstructed.
  const showing = active && Boolean(state.url) && !state.error && !obscured && !annotation;
  // A dialog covers the page: it is replaced by a dimmed still, so the tab is not left blank.
  const covering = active && obscured && Boolean(state.url) && !state.error && !annotation;
  useEffect(() => () => { void window.cuppet.browser.hide(projectId).catch(() => undefined); }, [projectId]);
  useEffect(() => {
    const element = viewport.current;
    const stage = stageRef.current;
    if (!element || !showing) return;
    let frame = 0;
    let last = '';
    const sync = () => {
      frame = 0;
      const rect = element.getBoundingClientRect();
      const bounds = { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) };
      const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
      if (key === last) return;
      last = key;
      if (bounds.width < 1 || bounds.height < 1) void window.cuppet.browser.hide(projectId).catch(() => undefined);
      else void window.cuppet.browser.show(projectId, bounds, preset).catch(() => undefined);
    };
    const schedule = () => { if (!frame) frame = window.requestAnimationFrame(sync); };
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    if (stage) {
      observer.observe(stage);
      stage.addEventListener('scroll', schedule, { passive: true });
    }
    window.addEventListener('resize', schedule);
    sync();
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      observer.disconnect();
      stage?.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, [preset, projectId, showing]);
  useEffect(() => {
    if (showing) return;
    const cover = window.cuppet.browser.cover;
    if (!covering || !cover) {
      void window.cuppet.browser.hide(projectId).catch(() => undefined);
      return;
    }
    let cancelled = false;
    void cover(projectId).then((shot) => {
      if (!cancelled && shot?.projectId === projectId) setCoverShot(shot);
    }, () => {
      void window.cuppet.browser.hide(projectId).catch(() => undefined);
    });
    return () => { cancelled = true; };
  }, [covering, projectId, showing]);
  useEffect(() => { if (!covering) setCoverShot(null); }, [covering]);

  const shownUrl = displayBrowserUrl(state.url);
  const editing = draft !== null;
  const canAnnotate = Boolean(sessionId) && Boolean(state.url) && !state.error && !obscured;
  const consoleEntries = state.consoleErrors ?? [];
  const errorCount = consoleEntries.filter((entry) => entry.level === 'error').length;

  const startAnnotation = async () => {
    if (annotation) {
      setAnnotation(null);
      return;
    }
    if (!canAnnotate || capturing) return;
    setCapturing(true);
    setCaptureError(null);
    try {
      const shot = await window.cuppet.browser.capture(projectId);
      if (shot.projectId === projectId) setAnnotation(shot);
    } catch (error) {
      setCaptureError(cleanError(error, 'The page could not be captured.'));
    } finally {
      setCapturing(false);
    }
  };

  const attachAnnotation = (attachment: Attachment, text: string) => {
    if (!sessionId) return 'Open a chat for this project to attach the screenshot.';
    const result = requestComposerAttach(sessionId, [attachment], text);
    if (result === 'full') return 'The message already has 16 attachments. Remove one and try again.';
    if (result === 'unavailable') return 'The chat for this project is not open, so the screenshot could not be attached.';
    setAnnotation(null);
    return null;
  };

  const sendContextToChat = () => {
    if (!sessionId || !state.url) return;
    const text = formatBrowserContextPrompt(state.url, state.title, consoleEntries);
    const result = requestComposerInsert(sessionId, text);
    if (result === 'attached') {
      setContextSent(true);
      window.setTimeout(() => setContextSent(false), 1600);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await navigate(draft ?? shownUrl)) {
      setAnnotation(null);
      address.current?.blur();
    }
  };

  const addressKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    setDraft(null);
    setInputError(null);
    address.current?.blur();
  };

  const revealDownload = (id: string) => {
    setDownloadError(null);
    void window.cuppet.browser.revealDownload(id).catch((error) => setDownloadError(cleanError(error, 'The download could not be shown.')));
  };

  const openServer = (url: string) => {
    setAnnotation(null);
    setServersOpen(false);
    void navigate(url);
  };

  return (
    <section className="browser-tab" aria-label="Browser">
      <div ref={serversWrapRef}>
        <form className="changes-toolbar browser-toolbar" onSubmit={(event) => void submit(event)}>
          <button type="button" className="changes-icon-button" aria-label="Back" title="Back" disabled={!state.canGoBack} onClick={() => command('back')}>
            <ArrowIcon direction="back" />
          </button>
          <button type="button" className="changes-icon-button" aria-label="Forward" title="Forward" disabled={!state.canGoForward} onClick={() => command('forward')}>
            <ArrowIcon direction="forward" />
          </button>
          {state.loading ? (
            <button type="button" className="changes-icon-button" aria-label="Stop loading" title="Stop loading" onClick={() => command('stop')}>
              <StopIcon />
            </button>
          ) : (
            <button type="button" className="changes-icon-button" aria-label="Reload" title="Reload" disabled={!state.url} onClick={() => command('reload')}>
              <ReloadIcon />
            </button>
          )}
          <label className={`browser-address${inputError ? ' invalid' : ''}`}>
            {state.url && !state.secure && !editing && <span className="browser-insecure" title="This page is not encrypted">Not secure</span>}
            <input
              ref={address}
              type="text"
              value={draft ?? shownUrl}
              placeholder="localhost:3000"
              aria-label="Address"
              aria-invalid={inputError ? true : undefined}
              aria-describedby={inputError ? 'browser-address-error' : undefined}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              onFocus={(event) => {
                if (draft === null) setDraft(shownUrl);
                const input = event.currentTarget;
                window.requestAnimationFrame(() => input.select());
              }}
              onBlur={() => { if (draft === shownUrl) setDraft(null); }}
              onChange={(event) => { setDraft(event.target.value); setInputError(null); }}
              onKeyDown={addressKey}
            />
          </label>
          <button
            type="button"
            className={`changes-icon-button${serversOpen ? ' active' : ''}`}
            aria-label="Local dev servers"
            title="Running local servers"
            aria-expanded={serversOpen}
            onClick={() => setServersOpen((current) => !current)}
          >
            <ServersIcon />
          </button>
          <button type="button" className="changes-icon-button" aria-label="Open in your browser" title="Open in your browser" disabled={!state.url} onClick={() => void window.cuppet.native.openExternal(state.url).catch(() => undefined)}>
            <ExternalIcon />
          </button>
          <button
            type="button"
            className={`changes-icon-button${annotation ? ' active' : ''}`}
            aria-label="Annotate for chat"
            title={annotation ? 'Back to the page' : 'Annotate for chat: attach a screenshot of the page or part of it'}
            aria-pressed={Boolean(annotation)}
            disabled={!annotation && (!canAnnotate || capturing)}
            onClick={() => void startAnnotation()}
          >
            <AnnotateIcon />
          </button>
          <button type="button" className="changes-icon-button" aria-label="Developer tools" title="Developer tools" disabled={!state.url} onClick={() => command('devtools')}>
            <DevtoolsIcon />
          </button>
          {state.loading && <span className="browser-progress" aria-hidden="true" />}
        </form>
        {serversOpen && (
          <div className="browser-servers-popover" role="dialog" aria-label="Running local servers">
            <DevServerList onOpen={openServer} />
          </div>
        )}
      </div>

      <div className="browser-subbar">
        <div className="browser-preset-group" role="group" aria-label="Viewport size">
          <button type="button" className={`browser-preset-button${preset === 'full' ? ' active' : ''}`} aria-pressed={preset === 'full'} onClick={() => setPreset('full')}>
            Full
          </button>
          <button type="button" className={`browser-preset-button${preset === 'mobile' ? ' active' : ''}`} title="390 × 844 mobile viewport" aria-pressed={preset === 'mobile'} onClick={() => setPreset('mobile')}>
            Mobile
          </button>
          <button type="button" className={`browser-preset-button${preset === 'tablet' ? ' active' : ''}`} title="768 × 1024 tablet viewport" aria-pressed={preset === 'tablet'} onClick={() => setPreset('tablet')}>
            Tablet
          </button>
        </div>
        <div className="browser-subbar-right">
          {consoleEntries.length > 0 && (
            <button
              type="button"
              className={`browser-console-badge${errorCount ? ' has-errors' : ''}${consoleOpen ? ' active' : ''}`}
              aria-expanded={consoleOpen}
              onClick={() => setConsoleOpen((v) => !v)}
            >
              {errorCount > 0 ? `${errorCount} ${errorCount === 1 ? 'error' : 'errors'}` : `${consoleEntries.length} ${consoleEntries.length === 1 ? 'warning' : 'warnings'}`}
            </button>
          )}
          {sessionId && (
            <button
              type="button"
              className="browser-context-button"
              disabled={!state.url}
              title={consoleEntries.length ? 'Send current page URL and recent console errors to chat' : 'Send current page URL to chat'}
              onClick={sendContextToChat}
            >
              {contextSent ? 'Added to chat' : consoleEntries.length ? 'Send errors to chat' : 'Send URL'}
            </button>
          )}
        </div>
      </div>

      {inputError && <p className="browser-input-error" id="browser-address-error" role="alert">{inputError}</p>}
      {captureError && !annotation && <p className="browser-input-error" role="alert">{captureError}</p>}
      {download && (
        <DownloadNotice download={download} error={downloadError} onReveal={() => revealDownload(download.id)} onDismiss={() => { setDownload(null); setDownloadError(null); }} />
      )}

      <div ref={stageRef} className={`browser-viewport-stage${preset !== 'full' ? ` preset-${preset}` : ''}`}>
        <div ref={viewport} className={`browser-viewport${preset !== 'full' ? ` preset-${preset}` : ''}`}>
          {annotation ? (
            <BrowserAnnotator shot={annotation} onCancel={() => setAnnotation(null)} onAttach={attachAnnotation} />
          ) : !state.url ? (
            <div className="changes-empty">
              <p>Preview a page from this project, such as your dev server.</p>
              <p className="changes-empty-hint">Type an address above, for example localhost:3000, or pick a server below.</p>
              <DevServerList onOpen={openServer} />
            </div>
          ) : state.error ? (
            <div className="changes-empty" role="alert">
              <p>Could not open {displayBrowserUrl(state.error.url) || shownUrl}</p>
              <p className="changes-empty-hint">{state.error.description}</p>
              <p><button type="button" className="browser-retry" onClick={() => command('reload')}>Try again</button></p>
              {state.error.code === -102 && <DevServerList onOpen={openServer} />}
            </div>
          ) : obscured ? (
            <div className="browser-covered" aria-hidden="true">
              {coverShot && <img className="browser-covered-shot" src={coverShot.dataUrl} width={coverShot.width} height={coverShot.height} alt="" draggable={false} />}
            </div>
          ) : null}
        </div>
      </div>

      {consoleOpen && consoleEntries.length > 0 && (
        <div className="browser-console-drawer" role="region" aria-label="Browser console output">
          <div className="browser-console-header">
            <span>Console ({consoleEntries.length})</span>
            {sessionId && state.url && (
              <button type="button" className="browser-context-button" onClick={sendContextToChat}>
                {contextSent ? 'Added to chat' : 'Send to chat'}
              </button>
            )}
            <button type="button" className="changes-icon-button" aria-label="Close console log" title="Close" onClick={() => setConsoleOpen(false)}>
              <StopIcon />
            </button>
          </div>
          <ul className="browser-console-list">
            {consoleEntries.map((entry, idx) => (
              <li key={`${entry.timestamp}-${idx}`} className={`browser-console-item ${entry.level}`}>
                <span className="browser-console-level">{entry.level}</span>
                <span className="browser-console-msg">{entry.message}</span>
                {entry.source && (
                  <span className="browser-console-src">
                    {shortSource(entry.source)}{entry.line ? `:${entry.line}` : ''}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function DownloadNotice({ download, error, onReveal, onDismiss }: { download: BrowserDownload; error: string | null; onReveal: () => void; onDismiss: () => void }) {
  const name = download.filename;
  const text = download.state === 'progressing' ? `Downloading ${name}…`
    : download.state === 'completed' ? `Saved ${name} to Downloads.`
      : download.state === 'cancelled' ? `The download of ${name} was cancelled.`
        : `${name} could not be downloaded.`;
  const folder = window.cuppet?.native?.platform === 'darwin' ? 'Show in Finder' : 'Show in folder';
  return (
    <p className={`browser-download ${download.state}`} role="status">
      <span className="browser-download-text" title={name}>{error ?? text}</span>
      {download.state === 'completed' && <button type="button" className="browser-download-action" onClick={onReveal}>{folder}</button>}
      <button type="button" className="changes-icon-button browser-download-dismiss" aria-label="Dismiss" title="Dismiss" onClick={onDismiss}>
        <StopIcon />
      </button>
    </p>
  );
}

/** Web servers running on this machine, to open with one click instead of typing their address. */
function DevServerList({ onOpen }: { onOpen: (url: string) => void }) {
  const [servers, setServers] = useState<DevServer[] | null>(null);
  const [looking, setLooking] = useState(false);
  const generation = useRef(0);

  const look = useCallback(() => {
    const list = window.cuppet.browser.devServers;
    const id = ++generation.current;
    if (!list) {
      setServers([]);
      return;
    }
    setLooking(true);
    list().then((found) => {
      if (id === generation.current) setServers(Array.isArray(found) ? found : []);
    }, () => {
      if (id === generation.current) setServers([]);
    }).finally(() => {
      if (id === generation.current) setLooking(false);
    });
  }, []);

  useEffect(() => {
    look();
    return () => { generation.current += 1; };
  }, [look]);

  return (
    <div className="browser-servers">
      <div className="browser-servers-header">
        <span>Running on this machine</span>
        <button type="button" className="changes-icon-button" aria-label="Look for servers again" title="Look for servers again" disabled={looking} onClick={look}>
          <ReloadIcon />
        </button>
      </div>
      {servers === null ? (
        <p className="changes-empty-hint">Looking for running servers…</p>
      ) : !servers.length ? (
        <p className="changes-empty-hint">{looking ? 'Looking for running servers…' : 'No web servers found. Start your dev server, then look again.'}</p>
      ) : (
        <ul className="browser-server-list" aria-label="Running servers">
          {servers.map((server) => (
            <li key={server.port}>
              <button type="button" className="browser-server" title={`Open ${server.url}`} onClick={() => onOpen(server.url)}>
                <span className="browser-server-address">localhost:{server.port}</span>
                {(server.title || server.process) && <span className="browser-server-detail">{server.title || server.process}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function cleanError(error: unknown, fallback = 'That address could not be opened.') {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '').trim() || fallback;
}

function shortSource(source: string): string {
  try {
    const parsed = new URL(source);
    return parsed.pathname.split('/').filter(Boolean).pop() || parsed.host;
  } catch {
    return source.split(/[\\/]/).pop() || source;
  }
}

function formatBrowserContextPrompt(url: string, title: string, entries: readonly BrowserConsoleEntry[]): string {
  const where = displayBrowserUrl(url) || url;
  const header = title ? `Regarding the preview page ${where} (${title}):` : `Regarding the preview page ${where}:`;
  if (!entries.length) return header;
  const recent = entries.slice(-8).map((entry) => {
    const loc = entry.source ? ` (${shortSource(entry.source)}${entry.line ? `:${entry.line}` : ''})` : '';
    return `[${entry.level}] ${entry.message}${loc}`;
  });
  return `${header}\n\`\`\`text\n${recent.join('\n')}\n\`\`\``;
}

function ServersIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2.5" y="2.5" width="11" height="4" rx="1" stroke="currentColor" strokeWidth="1.25" />
      <rect x="2.5" y="9.5" width="11" height="4" rx="1" stroke="currentColor" strokeWidth="1.25" />
      <circle cx="4.8" cy="4.5" r="0.7" fill="currentColor" />
      <circle cx="4.8" cy="11.5" r="0.7" fill="currentColor" />
    </svg>
  );
}

function AnnotateIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M2.5 5V3.5a1 1 0 0 1 1-1H5M11 2.5h1.5a1 1 0 0 1 1 1V5M13.5 11v1.5a1 1 0 0 1-1 1H11M5 13.5H3.5a1 1 0 0 1-1-1V11" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M8 5.5v5M5.5 8h5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function ArrowIcon({ direction }: { direction: 'back' | 'forward' }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d={direction === 'back' ? 'M13 8H3m4-4L3 8l4 4' : 'M3 8h10m-4-4 4 4-4 4'} stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ReloadIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M13 8a5 5 0 1 1-1.46-3.54M13 3v2.5h-2.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="m4.5 4.5 7 7m0-7-7 7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function ExternalIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M9 3h4v4M13 3 7.5 8.5M12 9.5V12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h2.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function DevtoolsIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="3" width="12" height="10" rx="1.5" stroke="currentColor" strokeWidth="1.2" />
      <path d="m5 7 1.5 1.5L5 10M8 10h3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
