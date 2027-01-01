import { useEffect, useRef, useState } from 'react';
import type { DesktopChoice, DesktopStatus } from '../types';
import './desktop-use.css';

export function DesktopSettings() {
  const [state, setState] = useState<DesktopStatus>();
  const [error, setError] = useState('');
  async function refresh(permission?: boolean) {
    try {
      setError('');
      setState(await (permission === undefined ? window.cuppet.desktop.status() : window.cuppet.desktop.permission(permission)));
    } catch {
      setError('Desktop engine unavailable. Check the installation and retry.');
    }
  }
  useEffect(() => {
    if (window.cuppet.desktop) void refresh();
  }, []);
  if (!window.cuppet.desktop) return null;
  return (
    <div className="settings-row general-settings-row integration-row">
      <div>
        <div className="integration-title-row">
          <strong>Desktop use</strong>
          <span className={'settings-status-pill compact' + (state?.enabled ? '' : ' muted')}>
            {state?.enabled ? 'On' : 'Off'}
          </span>
        </div>
        <span>
          Agents in any project can ask to use an open window. You approve each Build message and choose whether to allow screenshots.
        </span>
        <div className="desktop-permissions">
          {state && !state.ready
            ? 'Native helper missing. Rebuild or reinstall Cuppet.'
            : state && (
                <>
                  {state.accessibility ? (
                    'Accessibility granted'
                  ) : (
                    <button type="button" onClick={() => void refresh(false)}>Enable Accessibility</button>
                  )}
                  {state.screen ? (
                    'Screen capture available'
                  ) : (
                    <button type="button" onClick={() => void refresh(true)}>Enable Screen Recording</button>
                  )}
                </>
              )}
          <button type="button" onClick={() => void refresh()}>Refresh</button>
        </div>
        {error && <p role="alert">{error}</p>}
      </div>
      <label className="general-toggle">
        <input
          type="checkbox"
          role="switch"
          aria-label="Desktop use"
          disabled={!state?.enabled && (!state?.ready || !state.accessibility)}
          checked={Boolean(state?.enabled)}
          onChange={(e) =>
            void window.cuppet.desktop
              .enable(e.target.checked)
              .then(() => refresh())
              .catch(() => setError('Could not change desktop access.'))
          }
        />
      </label>
    </div>
  );
}

export function useDesktopStatus() {
  const [state, setState] = useState<DesktopStatus>();
  useEffect(() => {
    const api = window.cuppet.desktop;
    if (!api) return;
    // A late initial snapshot must never overwrite a newer event (especially Stop).
    let acceptInitial = true;
    const unsubscribe = api.onState((s) => {
      acceptInitial = false;
      setState(s);
    });
    void api.state().then(s => {
      if (acceptInitial) setState(s);
    }).catch(() => {});
    return () => {
      acceptInitial = false;
      unsubscribe();
    };
  }, []);
  return state;
}

type Props = { state?: DesktopStatus; draft: string; select: (value?: DesktopChoice) => void; disabled: boolean };
export function DesktopPicker({ state, draft, select, disabled }: Props) {
  const modal = useRef<HTMLDialogElement>(null);
  const [list, setList] = useState<Awaited<ReturnType<typeof window.cuppet.desktop.list>>>();
  const [index, setIndex] = useState(-1);
  const [mode, setMode] = useState('observe');
  const [screenshots, setScreenshots] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!state?.enabled || state.sharing) select();
  }, [state, select]);
  // A mention only offers the picker. It never chooses a target or grants access.
  const browser = !disabled && /\b(Safari|Firefox|Chrome|Microsoft Edge|Brave Browser)\b/i.exec(draft)?.[0];
  const [picking, setPicking] = useState(false);
  useEffect(() => {
    if (!picking || !state?.enabled || state.sharing) return;
    let active = true;
    void window.cuppet.desktop.list().then(
      windows => { if (active) setList(windows); },
      e => { if (active) setError(e instanceof Error ? e.message : 'Window selection failed.'); },
    );
    return () => { active = false; };
  }, [picking, state?.enabled, state?.sharing]);
  if (!state || (!state.enabled && !browser && !picking)) return null;
  if (state.sharing)
    return (
      <button type="button" className="desktop-stop" title={state.sharing} onClick={() => void window.cuppet.desktop.stop()}>
        ● Stop sharing
      </button>
    );
  function open() {
    select();
    setList(undefined);
    setIndex(-1);
    setScreenshots(false);
    setMode('observe');
    setError('');
    modal.current?.showModal();
    setPicking(true);
  }
  return (
    <>
      <button
        type="button"
        className={browser ? 'composer-integration-chip desktop-suggestion' : 'composer-attach-button'}
        aria-label="Share a desktop window"
        disabled={disabled}
        title="Share a desktop window for this message"
        onClick={open}
      >
        {browser ? 'Share ' + browser + ' window' : (
          <svg viewBox="0 0 20 20" fill="none" aria-hidden="true" stroke="currentColor" strokeWidth="1.5">
            <rect x="2" y="3" width="16" height="11" rx="2" />
            <path d="M10 14v3m-4 0h8" />
          </svg>
        )}
      </button>
      <dialog className="desktop-picker" aria-label="Share a window" ref={modal} onClose={() => setPicking(false)}>
        <h3>Share a window</h3>
        <p>Choose a window for this message only. For browsers, use a separate window without private tabs or sensitive data.</p>
        {!state.enabled && <DesktopSettings />}
        {error && <p role="alert">{error}</p>}
        {state.enabled && !error && !list && <p role="status">Finding windows…</p>}
        {state.enabled && list &&
          (list.windows.length ? (
            <>
              <label>
                Window
                <select value={index} onChange={(e) => setIndex(Number(e.target.value))}>
                  <option disabled value={-1}>
                    Choose a window…
                  </option>
                  {list.windows.map((name, i) => (
                    <option key={i} value={i}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Access
                <select value={mode} onChange={(e) => setMode(e.target.value)}>
                  <option value="observe">Observe only</option>
                  <option value="foreground">Foreground control</option>
                  <option value="background">Background control · accessibility only</option>
                </select>
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={screenshots}
                  disabled={!list.images}
                  onChange={(e) => setScreenshots(e.target.checked)}
                />{' '}
                Share screenshots {list.images ? '' : '(unavailable for this provider)'}
              </label>
            </>
          ) : (
            <p>No supported windows found. Open the app or browser and try again.</p>
          ))}
        <footer>
          <button type="button" className="ghost-button" onClick={() => modal.current?.close()}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={!state.enabled || index < 0 || disabled || !list}
            onClick={() => {
              if (list) select({ index, selection: list.selection, mode, screenshots, label: list.windows[index] });
              modal.current?.close();
            }}
          >
            Use for this message
          </button>
        </footer>
      </dialog>
    </>
  );
}
