import { useEffect, useRef, useState, useCallback } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { Project, TerminalSession, TerminalEvent } from '../types';
import { APPEARANCE_CHANGED_EVENT, terminalAppearance } from './appearance';
import { isTerminalToggle, terminalKeyAction, terminalToggleLabel } from './terminal-keys';

type Status = 'idle' | 'starting' | 'ready' | 'exited' | 'error';

type Props = {
  project: Project | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
};

export function ProjectTerminal({ project, open: openProp, onOpenChange }: Props) {
  const terminal = window.cuppet.terminal;
  const isMac = window.cuppet.native?.platform === 'darwin';
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = openProp ?? uncontrolledOpen;
  const [height, setHeight] = useState(() => window.innerHeight <= 700 ? 190 : 250);
  const panelRef = useRef<HTMLElement | null>(null);
  const resizeStart = useRef<{ y: number; height: number } | null>(null);
  const maxHeight = Math.max(120, Math.floor(window.innerHeight * 0.6));

  const openRef = useRef(open);
  useEffect(() => { openRef.current = open; }, [open]);
  const onOpenChangeRef = useRef(onOpenChange);
  useEffect(() => { onOpenChangeRef.current = onOpenChange; }, [onOpenChange]);

  const setOpen = useCallback((value: boolean | ((current: boolean) => boolean)) => {
    const next = typeof value === 'function' ? value(openRef.current) : value;
    if (onOpenChangeRef.current) onOpenChangeRef.current(next);
    else setUncontrolledOpen(next);
  }, []);

  const [session, setSession] = useState<TerminalSession | null>(null);
  const [status, setStatus] = useState<Status>('idle');
  const statusRef = useRef<Status>('idle');
  useEffect(() => { statusRef.current = status; }, [status]);
  // The size last sent to the shell. Every resize makes the shell redraw its prompt, so only
  // real changes are sent.
  const sentSize = useRef<{ sessionId: string; cols: number; rows: number } | null>(null);
  const terminalContainerRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const sessionRef = useRef<TerminalSession | null>(null);
  const projectIdRef = useRef<string | null>(project?.id ?? null);
  const prevProjectIdRef = useRef<string | null>(project?.id ?? null);
  const startGeneration = useRef(0);

  useEffect(() => {
    const updateTheme = () => { if (xtermRef.current) xtermRef.current.options.theme = terminalAppearance(); };
    window.addEventListener(APPEARANCE_CHANGED_EVENT, updateTheme);
    return () => window.removeEventListener(APPEARANCE_CHANGED_EVENT, updateTheme);
  }, []);

  useEffect(() => { sessionRef.current = session; }, [session]);

  // Handle project switch: only trigger when project?.id actually changes. The start effect
  // below opens the new project's shell.
  useEffect(() => {
    const currentId = project?.id ?? null;
    if (prevProjectIdRef.current === currentId) return;
    prevProjectIdRef.current = currentId;
    projectIdRef.current = currentId;
    startGeneration.current += 1;
    const active = sessionRef.current;
    sessionRef.current = null;
    setSession(null);
    statusRef.current = 'idle';
    setStatus('idle');
    if (active && terminal) void terminal.stop(active.sessionId).catch(() => undefined);
    if (xtermRef.current) {
      xtermRef.current.reset();
    }
  }, [project?.id, terminal]);

  // Listen to terminal backend events
  useEffect(() => {
    if (!terminal?.onEvent) return;
    const unsubscribe = terminal.onEvent((event) => {
      const active = sessionRef.current;
      if (!active || event.sessionId !== active.sessionId || event.projectId !== active.projectId) return;
      if (event.type === 'output' && event.data) {
        xtermRef.current?.write(event.data);
      } else if (event.type === 'exit') {
        setStatus('exited');
        statusRef.current = 'exited';
        setSession(null);
        sessionRef.current = null;
        sentSize.current = null;
        const code = typeof event.code === 'number' && event.code !== 0 ? ` with code ${event.code}` : '';
        xtermRef.current?.write(`\r\n\x1b[90m[Process exited${code}. Press Enter to start a new shell.]\x1b[0m\r\n`);
      } else if (event.type === 'error') {
        setStatus('error');
        xtermRef.current?.write(`\r\n\x1b[31m${event.message || 'Terminal error'}\x1b[0m\r\n`);
      }
    });
    return unsubscribe;
  }, [terminal]);

  // Clean up on unmount
  useEffect(() => {
    return () => {
      startGeneration.current += 1;
      const active = sessionRef.current;
      sessionRef.current = null;
      if (active && terminal) void terminal.stop(active.sessionId).catch(() => undefined);
      xtermRef.current?.dispose();
      xtermRef.current = null;
      fitAddonRef.current = null;
    };
  }, [terminal]);

  const initTerminal = useCallback(() => {
    const container = terminalContainerRef.current;
    if (!container || xtermRef.current) return;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      cursorWidth: 2,
      cursorInactiveStyle: 'bar',
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
      fontSize: 11,
      lineHeight: 1.2,
      theme: terminalAppearance(),
      allowTransparency: true,
      convertEol: true,
      scrollback: 5000,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    // Paint the idle caret before the window delivers its first focus event.
    (term as any)._core.coreService.isCursorInitialized = true;
    term.refresh(0, term.rows - 1);
    xtermRef.current = term;
    fitAddonRef.current = fitAddon;

    // xterm scrolls a virtual viewport, so forward activity to the shared idle timer.
    term.onScroll(() => term.element?.dispatchEvent(new Event('scroll')));

    term.onData((data) => {
      const active = sessionRef.current;
      if (!terminal) return;
      if (!active) {
        // After the shell exits, Enter starts a new one instead of respawning on its own, so a
        // shell that exits at startup cannot loop.
        const current = statusRef.current;
        if ((current === 'exited' || current === 'error') && data.includes('\r')) {
          term.reset();
          void startTerminal(projectIdRef.current || 'default');
        }
        return;
      }
      void terminal.write(active.sessionId, data).catch(() => undefined);
    });

    term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
      const action = terminalKeyAction(event, isMac, term.hasSelection());
      if (!action) return true;
      // Returning false leaves the key to the browser: the window listener toggles the panel
      // and the textarea's native paste event reaches xterm.
      if (event.type !== 'keydown') return false;
      if (action === 'copy') {
        const selection = term.getSelection();
        if (selection) void window.cuppet?.native?.copyText(selection).catch(() => undefined);
        // Windows and Linux: once copied, the next Ctrl+C interrupts again.
        if (!isMac) term.clearSelection();
        event.preventDefault();
      } else if (action === 'clear') {
        term.clear();
        event.preventDefault();
      }
      return false;
    });
  }, [terminal, isMac]);

  // Start a shell when the panel opens. After an exit or a failed start, wait for Enter.
  useEffect(() => {
    if (!open) return;
    initTerminal();
    if (!session && status === 'idle') {
      void startTerminal(project?.id || 'default');
    }
  }, [open, project?.id, session, status, initTerminal]);

  // Fit and focus when open changes to true
  useEffect(() => {
    if (!open) return;
    initTerminal();

    const frame = requestAnimationFrame(() => {
      try {
        const term = xtermRef.current;
        if (term) {
          const core = (term as any)._core;
          if (core?._charSizeService && (!core._renderService?.dimensions?.css?.cell?.width)) {
            core._charSizeService.measure();
          }
        }
        fitAddonRef.current?.fit();
        xtermRef.current?.focus();
        syncSize();
      } catch {}
    });

    return () => cancelAnimationFrame(frame);
  }, [open, initTerminal, terminal]);

  // ResizeObserver for automatic terminal resizing
  useEffect(() => {
    const node = terminalContainerRef.current;
    if (!node || !open || typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(() => {
      if (!xtermRef.current || !fitAddonRef.current) return;
      try {
        fitAddonRef.current.fit();
        syncSize();
      } catch {}
    });

    observer.observe(node);
    return () => observer.disconnect();
  }, [open, terminal]);

  // Cmd+J (Ctrl+J on Windows and Linux) toggles the terminal.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTerminalToggle(event, isMac)) return;
      event.preventDefault();
      setOpen((current) => !current);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setOpen, isMac]);

  function syncSize() {
    const term = xtermRef.current;
    const active = sessionRef.current;
    if (!term || !active || !terminal || term.cols <= 0 || term.rows <= 0) return;
    const last = sentSize.current;
    if (last && last.sessionId === active.sessionId && last.cols === term.cols && last.rows === term.rows) return;
    sentSize.current = { sessionId: active.sessionId, cols: term.cols, rows: term.rows };
    void terminal.resize(active.sessionId, term.cols, term.rows).catch(() => undefined);
  }

  async function startTerminal(projectId: string = 'default') {
    if (!terminal) return;
    const generation = ++startGeneration.current;
    statusRef.current = 'starting';
    setStatus('starting');
    try {
      const cols = xtermRef.current?.cols && xtermRef.current.cols > 0 ? xtermRef.current.cols : 80;
      const rows = xtermRef.current?.rows && xtermRef.current.rows > 0 ? xtermRef.current.rows : 24;
      const next = await terminal.start(projectId, { cols, rows });
      const stale = generation !== startGeneration.current || projectIdRef.current !== (projectId === 'default' ? null : projectId);
      if (stale) {
        await terminal.stop(next.sessionId).catch(() => undefined);
        return;
      }
      setSession(next);
      sessionRef.current = next;
      sentSize.current = { sessionId: next.sessionId, cols, rows };
      statusRef.current = 'ready';
      setStatus('ready');
      // A PTY already turns \n into \r\n. Converting again breaks full-screen programs such as
      // vim and less, which move the cursor down with a bare \n. Plain pipes still need it.
      if (xtermRef.current) xtermRef.current.options.convertEol = next.pty === false;
      if (xtermRef.current && fitAddonRef.current) {
        try {
          fitAddonRef.current.fit();
          syncSize();
        } catch {}
      }
      xtermRef.current?.focus();
    } catch (reason) {
      if (generation !== startGeneration.current || projectIdRef.current !== (projectId === 'default' ? null : projectId)) return;
      xtermRef.current?.write(`\r\n\x1b[31m${cleanError(reason)}\x1b[0m\r\n\x1b[90m[Press Enter to try again.]\x1b[0m\r\n`);
      statusRef.current = 'error';
      setStatus('error');
    }
  }

  return (
    <section ref={panelRef} className={`project-terminal ${open ? 'open' : 'collapsed'}`} style={open ? { height } : undefined} aria-label="Project terminal">
      {open && <div
        className="project-terminal-resizer"
        role="separator"
        aria-label="Resize terminal"
        aria-orientation="horizontal"
        aria-valuemin={120}
        aria-valuemax={maxHeight}
        aria-valuenow={Math.min(height, maxHeight)}
        tabIndex={0}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          resizeStart.current = { y: event.clientY, height: panelRef.current?.getBoundingClientRect().height ?? height };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const start = resizeStart.current;
          if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          setHeight(Math.max(120, Math.min(maxHeight, start.height + start.y - event.clientY)));
        }}
        onPointerUp={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onLostPointerCapture={() => { resizeStart.current = null; }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          setHeight((current) => Math.max(120, Math.min(maxHeight, current + (event.key === 'ArrowUp' ? 24 : -24))));
        }}
      />}
      <button type="button" className="project-terminal-bar" aria-expanded={open} aria-label={open ? 'Hide terminal' : 'Show terminal'} onClick={() => setOpen((current) => !current)}>
        <span className="project-terminal-title">{project?.name ? `Terminal — ${project.name}` : 'Terminal'}</span>
        <span className="project-terminal-shortcut">{terminalToggleLabel(isMac)}</span>
      </button>

      <div className="project-terminal-body" onClick={() => xtermRef.current?.focus()}>
        <div ref={terminalContainerRef} className="project-terminal-xterm-container" />
      </div>
    </section>
  );
}

function cleanError(error: unknown) {
  return error instanceof Error ? error.message : String(error ?? 'Terminal error');
}
