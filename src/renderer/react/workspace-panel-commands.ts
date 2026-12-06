import type { CommandDefinition } from '../types';
import {
  availableWorkspacePanelTabs,
  isAvailableWorkspacePanelTab,
  openWorkspacePanelTab,
  toggleWorkspacePanelTab,
  type WorkspacePanelState,
  type WorkspacePanelTab,
} from './workspace-panel-state';

// Keyboard shortcuts and palette actions for the workspace panel. They run in the renderer,
// so the palette handles them itself instead of sending them to the runtime.
//
// Shortcuts use the primary key with Alt: ⌥⌘B / Ctrl+Alt+B shows or hides the panel, and
// ⌥⌘1–4 / Ctrl+Alt+1–4 show a tab, or hide the panel when that tab is already showing.
// The browser pane forwards the same keys while a page has focus; keep APP_SHORTCUTS in
// src/main/browser-pane.mjs in step with this file.

export type WorkspacePanelCommand = { type: 'toggle' } | { type: 'tab'; tab: WorkspacePanelTab };

export const WORKSPACE_PANEL_COMMAND_PREFIX = 'cuppet.workspace.';
export const WORKSPACE_PANEL_TOGGLE_COMMAND = `${WORKSPACE_PANEL_COMMAND_PREFIX}toggle`;

const TOGGLE_KEY = 'b';
const TAB_KEYS: Record<WorkspacePanelTab, string> = { files: '1', changes: '2', browser: '3', memory: '4' };

type KeyLike = {
  key?: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
};

function commandKey(command: WorkspacePanelCommand): string {
  return command.type === 'toggle' ? TOGGLE_KEY : TAB_KEYS[command.tab];
}

function keyCode(key: string): string {
  return /^\d$/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`;
}

/** The shortcut as shown in titles and the palette: ⌥⌘1 on macOS, Ctrl+Alt+1 elsewhere. */
export function workspacePanelShortcutLabel(command: WorkspacePanelCommand, mac: boolean): string {
  const key = commandKey(command).toUpperCase();
  return mac ? `⌥⌘${key}` : `Ctrl+Alt+${key}`;
}

/** The shortcut in `aria-keyshortcuts` form, for example `Meta+Alt+1`. */
export function workspacePanelAriaShortcut(command: WorkspacePanelCommand, mac: boolean): string {
  return `${mac ? 'Meta' : 'Control'}+Alt+${commandKey(command).toUpperCase()}`;
}

/**
 * The workspace panel command a key press asks for, or null.
 * On macOS the physical key decides, because Option changes the typed character (⌥1 types ¡).
 * Elsewhere the typed character must match too, so AltGr, which reports Ctrl+Alt, can still
 * type characters such as { on keyboards that put them on a number key.
 */
export function workspacePanelShortcut(event: KeyLike, mac: boolean): WorkspacePanelCommand | null {
  if (!event || event.repeat || !event.altKey || event.shiftKey) return null;
  if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return null;
  const code = String(event.code ?? '');
  const key = String(event.key ?? '').toLowerCase();
  const matches = (expected: string) => (mac ? code === keyCode(expected) || (!code && key === expected) : key === expected);
  if (matches(TOGGLE_KEY)) return { type: 'toggle' };
  for (const tab of availableWorkspacePanelTabs()) {
    if (matches(TAB_KEYS[tab.id])) return { type: 'tab', tab: tab.id };
  }
  return null;
}

/** Palette actions: one to show or hide the panel and one per tab. */
export function workspacePanelCommands(mac: boolean): CommandDefinition[] {
  const define = (id: string, title: string, description: string, command: WorkspacePanelCommand): CommandDefinition => ({
    id,
    slash: null,
    aliases: [],
    title,
    description: `${description} (${workspacePanelShortcutLabel(command, mac)})`,
    scope: 'workspace',
    authority: 'renderer',
    paletteOnly: true,
    requiresSession: false,
    takesText: false,
  });
  return [
    define(WORKSPACE_PANEL_TOGGLE_COMMAND, 'Toggle workspace panel', 'Show or hide the Files, Changes, Browser and Memory panel', { type: 'toggle' }),
    ...availableWorkspacePanelTabs().map((tab) => define(
      `${WORKSPACE_PANEL_COMMAND_PREFIX}tab.${tab.id}`,
      `Show ${tab.label} tab`,
      `Open the workspace panel on ${tab.label}`,
      { type: 'tab', tab: tab.id },
    )),
  ];
}

/** The command behind a palette action id, or null for ids that are not workspace panel actions. */
export function workspacePanelCommandFor(id: string): WorkspacePanelCommand | null {
  if (id === WORKSPACE_PANEL_TOGGLE_COMMAND) return { type: 'toggle' };
  const prefix = `${WORKSPACE_PANEL_COMMAND_PREFIX}tab.`;
  if (!id.startsWith(prefix)) return null;
  const tab = id.slice(prefix.length);
  return isAvailableWorkspacePanelTab(tab) ? { type: 'tab', tab } : null;
}

/**
 * The panel state after a command. A shortcut for the tab already showing hides the panel,
 * like the memory graph button; the palette always shows the tab it names.
 */
export function applyWorkspacePanelCommand(state: WorkspacePanelState, command: WorkspacePanelCommand, { toggleTab = true } = {}): WorkspacePanelState {
  if (command.type === 'toggle') return { ...state, open: !state.open };
  if (!toggleTab) return openWorkspacePanelTab(state, command.tab);
  return toggleWorkspacePanelTab(state, command.tab);
}
