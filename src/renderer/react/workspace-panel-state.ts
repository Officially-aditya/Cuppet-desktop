export type WorkspacePanelTab = 'files' | 'changes' | 'browser' | 'memory';
export type WorkspacePanelView = 'home' | WorkspacePanelTab;

export type WorkspacePanelState = {
  open: boolean;
  view: WorkspacePanelView;
  tab: WorkspacePanelTab;
  openTabs: WorkspacePanelTab[];
  width: number;
};

export type WorkspacePanelTabDefinition = {
  id: WorkspacePanelTab;
  label: string;
  available: boolean;
};

export const PREF_WORKSPACE_PANEL = 'cuppet.desktop.pref.workspace-panel';
export const PREF_WORKSPACE_LINKS = 'cuppet.desktop.pref.workspace-links';
export const WORKSPACE_PANEL_SETTING_EVENT = 'cuppet:workspace-panel-setting';
export const WORKSPACE_PANEL_STATE_PREFIX = 'cuppet.desktop.workspace-panel.';

export const WORKSPACE_PANEL_MIN_WIDTH = 300;
export const WORKSPACE_PANEL_MAX_WIDTH = 760;
export const WORKSPACE_PANEL_DEFAULT_WIDTH = 420;
/** Width kept free for the project sidebar and the chat when the panel is resized. */
export const WORKSPACE_PANEL_RESERVED_WIDTH = 560;
/** Width kept free when the left project sidebar is collapsed to its 42px rail. */
export const WORKSPACE_PANEL_RESERVED_COLLAPSED_WIDTH = 316;

export function workspacePanelReservedWidth(sidebarCollapsed = false): number {
  return sidebarCollapsed ? WORKSPACE_PANEL_RESERVED_COLLAPSED_WIDTH : WORKSPACE_PANEL_RESERVED_WIDTH;
}

// Tabs are listed in display order; `available: false` hides a tab without losing its place.
export const WORKSPACE_PANEL_TABS: readonly WorkspacePanelTabDefinition[] = [
  { id: 'files', label: 'Files', available: true },
  { id: 'changes', label: 'Changes', available: true },
  { id: 'browser', label: 'Browser', available: true },
  { id: 'memory', label: 'Memory', available: true },
];

export const DEFAULT_WORKSPACE_PANEL_TAB: WorkspacePanelTab = 'memory';

export const DEFAULT_WORKSPACE_PANEL_STATE: WorkspacePanelState = {
  open: false,
  view: 'home',
  tab: DEFAULT_WORKSPACE_PANEL_TAB,
  openTabs: [],
  width: WORKSPACE_PANEL_DEFAULT_WIDTH,
};

export function availableWorkspacePanelTabs(): WorkspacePanelTabDefinition[] {
  return WORKSPACE_PANEL_TABS.filter((tab) => tab.available);
}

export function isAvailableWorkspacePanelTab(value: unknown): value is WorkspacePanelTab {
  return WORKSPACE_PANEL_TABS.some((tab) => tab.available && tab.id === value);
}

export function workspacePanelMaxWidth(viewportWidth?: number, reservedWidth: number = WORKSPACE_PANEL_RESERVED_WIDTH): number {
  if (typeof viewportWidth !== 'number' || !Number.isFinite(viewportWidth)) return WORKSPACE_PANEL_MAX_WIDTH;
  return Math.max(WORKSPACE_PANEL_MIN_WIDTH, Math.min(WORKSPACE_PANEL_MAX_WIDTH, Math.floor(viewportWidth - reservedWidth)));
}

export function clampWorkspacePanelWidth(value: unknown, maxWidth: number = WORKSPACE_PANEL_MAX_WIDTH): number {
  const width = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(width)) return WORKSPACE_PANEL_DEFAULT_WIDTH;
  const max = Math.max(WORKSPACE_PANEL_MIN_WIDTH, Math.min(WORKSPACE_PANEL_MAX_WIDTH, maxWidth));
  return Math.round(Math.min(max, Math.max(WORKSPACE_PANEL_MIN_WIDTH, width)));
}

export function normalizeWorkspacePanelState(value: unknown): WorkspacePanelState {
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const open = record.open === true;
  const tab = isAvailableWorkspacePanelTab(record.tab) ? record.tab : DEFAULT_WORKSPACE_PANEL_TAB;
  const openTabs: WorkspacePanelTab[] = [];
  if (Array.isArray(record.openTabs)) {
    for (const item of record.openTabs) {
      if (isAvailableWorkspacePanelTab(item) && !openTabs.includes(item)) openTabs.push(item);
    }
  }
  let view: WorkspacePanelView = 'home';
  if (record.view === 'home') view = 'home';
  else if (isAvailableWorkspacePanelTab(record.view)) view = record.view;
  else if (!('view' in record) && open && isAvailableWorkspacePanelTab(record.tab)) view = tab;
  if (view !== 'home' && !openTabs.includes(view)) openTabs.push(view);
  return {
    open,
    view,
    tab: view !== 'home' ? view : tab,
    openTabs,
    width: clampWorkspacePanelWidth(record.width),
  };
}

export function workspacePanelStateKey(projectId: string): string {
  return WORKSPACE_PANEL_STATE_PREFIX + projectId;
}

export function readWorkspacePanelState(projectId: string | null | undefined): WorkspacePanelState {
  if (!projectId) return { ...DEFAULT_WORKSPACE_PANEL_STATE };
  try {
    const saved = localStorage.getItem(workspacePanelStateKey(projectId));
    return normalizeWorkspacePanelState(saved ? JSON.parse(saved) : null);
  } catch {
    return { ...DEFAULT_WORKSPACE_PANEL_STATE };
  }
}

export function writeWorkspacePanelState(projectId: string | null | undefined, state: WorkspacePanelState): WorkspacePanelState {
  const next = normalizeWorkspacePanelState(state);
  if (!projectId) return next;
  try {
    localStorage.setItem(workspacePanelStateKey(projectId), JSON.stringify(next));
  } catch {
    // Storage can be full or unavailable; the in-memory state still applies.
  }
  return next;
}

/** Opens the panel on `tab`, adding it to `openTabs` if it is not opened yet. */
export function openWorkspacePanelTab(state: WorkspacePanelState, target: WorkspacePanelTab): WorkspacePanelState {
  const nextTab = isAvailableWorkspacePanelTab(target) ? target : state.tab;
  const existing = Array.isArray(state.openTabs) ? state.openTabs : [];
  const openTabs = existing.includes(nextTab) ? existing : [...existing, nextTab];
  return { ...state, open: true, view: nextTab, tab: nextTab, openTabs };
}

/** Switches back to the list overview while keeping any already-open tabs in the header. */
export function showWorkspacePanelHome(state: WorkspacePanelState): WorkspacePanelState {
  return { ...state, open: true, view: 'home' };
}

/** Closes one opened tab, activating a neighbor tab or returning to the list when none remain. */
export function closeWorkspacePanelTab(state: WorkspacePanelState, target: WorkspacePanelTab): WorkspacePanelState {
  const existing = Array.isArray(state.openTabs) ? state.openTabs : [];
  const idx = existing.indexOf(target);
  const openTabs = existing.filter((id) => id !== target);
  if (state.view !== target) return { ...state, openTabs };
  if (!openTabs.length) return { ...state, view: 'home', openTabs };
  const nextActive = openTabs[Math.min(Math.max(0, idx), openTabs.length - 1)];
  return { ...state, view: nextActive, tab: nextActive, openTabs };
}

/** Opens the panel on `tab`, or closes it when that tab is already showing. */
export function toggleWorkspacePanelTab(state: WorkspacePanelState, tab: WorkspacePanelTab): WorkspacePanelState {
  if (state.open && state.view === tab) return { ...state, open: false };
  return openWorkspacePanelTab(state, tab);
}

/** Moves keyboard selection across the open/available tabs, wrapping at both ends. */
export function adjacentWorkspacePanelTab(
  current: WorkspacePanelTab,
  direction: 1 | -1,
  candidates: readonly WorkspacePanelTab[] = availableWorkspacePanelTabs().map((item) => item.id),
): WorkspacePanelTab {
  if (!candidates.length) return current;
  const index = candidates.indexOf(current);
  const nextIndex = index < 0 ? 0 : (index + direction + candidates.length) % candidates.length;
  return candidates[nextIndex];
}

// Replaced at build time by Vite; undefined when this module runs outside the renderer build.
declare const __CUPPET_WORKSPACE_PANEL_DEFAULT__: boolean | undefined;

function workspacePanelBuildDefault(): boolean {
  return typeof __CUPPET_WORKSPACE_PANEL_DEFAULT__ !== 'undefined' && __CUPPET_WORKSPACE_PANEL_DEFAULT__ === true;
}

export function readWorkspacePanelEnabled(): boolean {
  try {
    const stored = localStorage.getItem(PREF_WORKSPACE_PANEL);
    return stored === null ? workspacePanelBuildDefault() : stored === '1';
  } catch {
    return workspacePanelBuildDefault();
  }
}

export function writeWorkspacePanelEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(PREF_WORKSPACE_PANEL, enabled ? '1' : '0');
  } catch {
    // Keep going so the current window still reflects the choice.
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(WORKSPACE_PANEL_SETTING_EVENT));
  }
}

export function readWorkspaceLinksEnabled(): boolean {
  try {
    const stored = localStorage.getItem(PREF_WORKSPACE_LINKS);
    return stored === null ? true : stored === '1';
  } catch {
    return true;
  }
}

export function writeWorkspaceLinksEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(PREF_WORKSPACE_LINKS, enabled ? '1' : '0');
  } catch {
    // Keep going so the current window still reflects the choice.
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(WORKSPACE_PANEL_SETTING_EVENT));
  }
}
