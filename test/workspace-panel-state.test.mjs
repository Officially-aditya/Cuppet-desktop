import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';

const source = stripTypeScriptTypes(await readFile(new URL('../src/renderer/react/workspace-panel-state.ts', import.meta.url), 'utf8'));
let instance = 0;
const load = () => import(`data:text/javascript,${encodeURIComponent(source + '\n// instance ' + instance++)}`);

async function fixture(t, initial = {}) {
  const previous = { localStorage: globalThis.localStorage, window: globalThis.window };
  const saved = new Map(Object.entries(initial));
  const events = [];
  globalThis.localStorage = {
    getItem: (key) => saved.has(key) ? saved.get(key) : null,
    setItem: (key, value) => { saved.set(key, String(value)); },
  };
  globalThis.window = { dispatchEvent: (event) => { events.push(event.type); return true; } };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  return { panel: await load(), saved, events };
}

test('the setting is off by default and announces changes', async (t) => {
  const { panel, saved, events } = await fixture(t);
  assert.equal(panel.readWorkspacePanelEnabled(), false);
  panel.writeWorkspacePanelEnabled(true);
  assert.equal(saved.get(panel.PREF_WORKSPACE_PANEL), '1');
  assert.equal(panel.readWorkspacePanelEnabled(), true);
  assert.deepEqual(events, [panel.WORKSPACE_PANEL_SETTING_EVENT]);
  panel.writeWorkspacePanelEnabled(false);
  assert.equal(panel.readWorkspacePanelEnabled(), false);
});

test('panel state is saved per project and survives a reload', async (t) => {
  const { panel, saved } = await fixture(t);
  assert.deepEqual(panel.readWorkspacePanelState('alpha'), panel.DEFAULT_WORKSPACE_PANEL_STATE);
  const custom = { open: true, view: 'memory', tab: 'memory', openTabs: ['memory'], width: 512 };
  panel.writeWorkspacePanelState('alpha', custom);
  assert.deepEqual(JSON.parse(saved.get('cuppet.desktop.workspace-panel.alpha')), custom);
  const reloaded = await load();
  assert.deepEqual(reloaded.readWorkspacePanelState('alpha'), custom);
  assert.deepEqual(reloaded.readWorkspacePanelState('beta'), panel.DEFAULT_WORKSPACE_PANEL_STATE);
});

test('chats without a project never persist panel state', async (t) => {
  const { panel, saved } = await fixture(t);
  panel.writeWorkspacePanelState(null, { open: true, view: 'memory', tab: 'memory', openTabs: ['memory'], width: 500 });
  assert.equal(saved.size, 0);
  assert.equal(panel.readWorkspacePanelState(null).open, false);
});

test('saved state is sanitised: bad JSON, unknown or unavailable tabs, and out-of-range widths', async (t) => {
  const { panel } = await fixture(t, {
    'cuppet.desktop.workspace-panel.broken': '{not json',
    'cuppet.desktop.workspace-panel.future': JSON.stringify({ open: 'yes', tab: 'terminal', width: 10_000 }),
    'cuppet.desktop.workspace-panel.tiny': JSON.stringify({ open: true, tab: 'nope', width: 12 }),
    'cuppet.desktop.workspace-panel.legacy': JSON.stringify({ open: true, tab: 'browser', width: 450 }),
  });
  assert.deepEqual(panel.readWorkspacePanelState('broken'), panel.DEFAULT_WORKSPACE_PANEL_STATE);
  assert.deepEqual(panel.readWorkspacePanelState('future'), { open: false, view: 'home', tab: 'memory', openTabs: [], width: panel.WORKSPACE_PANEL_MAX_WIDTH });
  assert.deepEqual(panel.readWorkspacePanelState('tiny'), { open: true, view: 'home', tab: 'memory', openTabs: [], width: panel.WORKSPACE_PANEL_MIN_WIDTH });
  assert.deepEqual(panel.readWorkspacePanelState('legacy'), { open: true, view: 'browser', tab: 'browser', openTabs: ['browser'], width: 450 });
});

test('width clamps to the panel limits and to the space left by the viewport', async (t) => {
  const { panel } = await fixture(t);
  assert.equal(panel.clampWorkspacePanelWidth(Number.NaN), panel.WORKSPACE_PANEL_DEFAULT_WIDTH);
  assert.equal(panel.clampWorkspacePanelWidth('400'), panel.WORKSPACE_PANEL_DEFAULT_WIDTH);
  assert.equal(panel.clampWorkspacePanelWidth(450.6), 451);
  assert.equal(panel.clampWorkspacePanelWidth(700, 520), 520);
  assert.equal(panel.workspacePanelMaxWidth(1600), panel.WORKSPACE_PANEL_MAX_WIDTH);
  assert.equal(panel.workspacePanelMaxWidth(1000), 1000 - panel.WORKSPACE_PANEL_RESERVED_WIDTH);
  assert.equal(panel.workspacePanelMaxWidth(640), panel.WORKSPACE_PANEL_MIN_WIDTH);
  assert.equal(panel.workspacePanelMaxWidth(undefined), panel.WORKSPACE_PANEL_MAX_WIDTH);
});

test('the graph entry point and list-first hub manage openTabs cleanly', async (t) => {
  const { panel } = await fixture(t);
  const closed = { open: false, view: 'home', tab: 'memory', openTabs: [], width: 420 };
  const opened = panel.toggleWorkspacePanelTab(closed, 'memory');
  assert.deepEqual(opened, { open: true, view: 'memory', tab: 'memory', openTabs: ['memory'], width: 420 });
  assert.deepEqual(panel.toggleWorkspacePanelTab(opened, 'memory'), { ...opened, open: false });
  assert.equal(panel.toggleWorkspacePanelTab(closed, 'terminal').tab, 'memory', 'unknown tabs are never selected');
  assert.equal(panel.toggleWorkspacePanelTab(closed, 'browser').view, 'browser');

  const two = panel.openWorkspacePanelTab(opened, 'changes');
  assert.deepEqual(two.openTabs, ['memory', 'changes']);
  assert.equal(two.view, 'changes');

  const home = panel.showWorkspacePanelHome(two);
  assert.equal(home.view, 'home');
  assert.deepEqual(home.openTabs, ['memory', 'changes']);

  const afterClose = panel.closeWorkspacePanelTab(two, 'changes');
  assert.deepEqual(afterClose.openTabs, ['memory']);
  assert.equal(afterClose.view, 'memory');

  const empty = panel.closeWorkspacePanelTab(afterClose, 'memory');
  assert.deepEqual(empty.openTabs, []);
  assert.equal(empty.view, 'home');
});

test('only implemented tabs are offered, and keyboard movement wraps', async (t) => {
  const { panel } = await fixture(t);
  assert.deepEqual(panel.WORKSPACE_PANEL_TABS.map((tab) => tab.id), ['files', 'changes', 'browser', 'memory']);
  assert.deepEqual(panel.availableWorkspacePanelTabs().map((tab) => tab.id), ['files', 'changes', 'browser', 'memory']);
  assert.equal(panel.adjacentWorkspacePanelTab('memory', 1), 'files');
  assert.equal(panel.adjacentWorkspacePanelTab('files', -1), 'memory');
  assert.equal(panel.adjacentWorkspacePanelTab('files', 1), 'changes');
  assert.equal(panel.adjacentWorkspacePanelTab('changes', 1), 'browser');
  assert.equal(panel.adjacentWorkspacePanelTab('browser', 1), 'memory');
  assert.equal(panel.adjacentWorkspacePanelTab('terminal', 1), 'files', 'an unknown tab moves to the first available one');
  assert.equal(panel.normalizeWorkspacePanelState({ open: true, tab: 'browser' }).tab, 'browser', 'the Browser tab is restored after a restart');
  assert.equal(panel.normalizeWorkspacePanelState({ open: true, tab: 'changes' }).tab, 'changes', 'the Changes tab is restored after a restart');
  assert.equal(panel.normalizeWorkspacePanelState({ open: true, tab: 'files' }).tab, 'files', 'the Files tab is restored after a restart');
});

test('chat link routing setting defaults on, announces changes, and collapsed sidebar expands reserved width', async (t) => {
  const { panel, saved, events } = await fixture(t);
  assert.equal(panel.readWorkspaceLinksEnabled(), true);
  panel.writeWorkspaceLinksEnabled(false);
  assert.equal(saved.get(panel.PREF_WORKSPACE_LINKS), '0');
  assert.equal(panel.readWorkspaceLinksEnabled(), false);
  assert.deepEqual(events, [panel.WORKSPACE_PANEL_SETTING_EVENT]);
  panel.writeWorkspaceLinksEnabled(true);
  assert.equal(panel.readWorkspaceLinksEnabled(), true);

  assert.equal(panel.workspacePanelReservedWidth(false), panel.WORKSPACE_PANEL_RESERVED_WIDTH);
  assert.equal(panel.workspacePanelReservedWidth(true), panel.WORKSPACE_PANEL_RESERVED_COLLAPSED_WIDTH);
  assert.ok(panel.workspacePanelMaxWidth(900, panel.workspacePanelReservedWidth(true)) > panel.workspacePanelMaxWidth(900, panel.workspacePanelReservedWidth(false)));
});
