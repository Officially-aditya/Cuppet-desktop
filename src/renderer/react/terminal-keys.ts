/**
 * Keyboard handling for the project terminal.
 *
 * macOS: Cuppet's terminal shortcuts use Cmd, so every Ctrl combination reaches the shell
 * (Ctrl+C interrupts, Ctrl+K kills to end of line, Ctrl+J types a newline).
 * Windows and Linux: Ctrl+J toggles the panel, Ctrl+C copies only while text is selected
 * (otherwise it interrupts), Ctrl+Shift+C always copies, and Ctrl+V / Ctrl+Shift+V paste.
 * Ctrl+Alt combinations are left alone, because Windows reports AltGr as Ctrl+Alt.
 */
export type TerminalKeyAction = 'toggle' | 'copy' | 'paste' | 'clear';

type KeyLike = {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
};

function letter(event: KeyLike) {
  const code = String(event.code ?? '');
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  return String(event.key ?? '').toLowerCase();
}

export function terminalKeyAction(event: KeyLike, isMac: boolean, hasSelection: boolean): TerminalKeyAction | null {
  if (event.altKey) return null;
  const key = letter(event);
  if (isMac) {
    if (!event.metaKey || event.ctrlKey) return null;
    if (key === 'j' && !event.shiftKey) return 'toggle';
    if (key === 'k' && !event.shiftKey) return 'clear';
    if (key === 'c' && !event.shiftKey && hasSelection) return 'copy';
    return null;
  }
  if (!event.ctrlKey || event.metaKey) return null;
  if (key === 'j' && !event.shiftKey) return 'toggle';
  if (key === 'c' && (event.shiftKey || hasSelection)) return 'copy';
  if (key === 'v') return 'paste';
  return null;
}

/** The shortcut that shows or hides the terminal, anywhere in the window. */
export function isTerminalToggle(event: KeyLike & { repeat?: boolean }, isMac: boolean) {
  return !event.repeat && terminalKeyAction(event, isMac, false) === 'toggle';
}

export function terminalToggleLabel(isMac: boolean) {
  return isMac ? '⌘J' : 'Ctrl+J';
}
