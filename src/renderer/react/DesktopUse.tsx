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
            {state?.enabled ? 'On for this launch' : 'Off'}
          </span>
        </div>
        <span>
          Share one window from the composer for a single Build message. Review access before sending. Screenshots are optional.
        </span>
        <div className="desktop-permissions">
          {state && !state.ready
            ? 'Native helper missing. Rebuild or reinstall Cuppet.'
            : state && (
                <>
                  {state.accessibility ? (
                    'Accessibility granted'
                  ) : (
                    <button onClick={() => void refresh(false)}>Enable Accessibility</button>
                  )}
                  {state.screen ? (
                    'Screen capture available'
                  ) : (
                    <button onClick={() => void refresh(true)}>Enable Screen Recording</button>
                  )}
                </>
              )}
          <button onClick={() => void refresh()}>Refresh</button>
        </div>
        {error && <p role="alert">{error}</p>}
      </div>
      <label className="general-toggle">
        <input
          type="checkbox"
          role="switch"
          aria-label="Desktop use"
          disabled={!state?.ready || (!state.enabled && !state.accessibility)}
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

type Props = { select: (value?: DesktopChoice) => void; disabled: boolean };
export function DesktopPicker({ select, disabled }: Props) {
  const [state, setState] = useState<DesktopStatus>();
  const modal = useRef<HTMLDialogElement>(null);
  const [list, setList] = useState<Awaited<ReturnType<typeof window.cuppet.desktop.list>>>();
  const [index, setIndex] = useState(-1);
  const [mode, setMode] = useState('observe');
  const [screenshots, setScreenshots] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const api = window.cuppet.desktop;
    if (!api) return;
    let active = true;
    void api
      .state()
      .then((s) => {
        if (active) setState(s);
      })
      .catch(() => {});
    const unsubscribe = api.onState((s) => {
      setState(s);
      if (!s.enabled || s.sharing) select();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [select]);
  if (!state?.enabled) return null;
  if (state.sharing)
    return (
      <button type="button" className="desktop-stop" title={state.sharing} onClick={() => void window.cuppet.desktop.stop()}>
        ● Stop sharing
      </button>
    );
  async function open() {
    select();
    setList(undefined);
    setIndex(-1);
    setScreenshots(false);
    setMode('observe');
    setError('');
    modal.current?.showModal();
    try {
      setList(await window.cuppet.desktop.list());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Window selection failed.');
    }
  }
  return (
    <>
      <button
        type="button"
        className="composer-attach-button"
        aria-label="Share a desktop window"
        disabled={disabled}
        title="Share a desktop window for this message"
        onClick={() => void open()}
      >
        <svg viewBox="0 0 20 20" fill="none" aria-hidden="true" stroke="currentColor" strokeWidth="1.5">
          <rect x="2" y="3" width="16" height="11" rx="2" />
          <path d="M10 14v3m-4 0h8" />
        </svg>
      </button>
      <dialog className="desktop-picker" aria-label="Share a window" ref={modal}>
        <h3>Share a window</h3>
        <p>Choose a test window without private data. Only this message can use it.</p>
        {error && <p role="alert">{error}</p>}
        {!error && !list && <p role="status">Finding windows…</p>}
        {list &&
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
            <p>No supported windows found. Open a test app and try again.</p>
          ))}
        <footer>
          <button type="button" className="ghost-button" onClick={() => modal.current?.close()}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={index < 0 || disabled || !list}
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
