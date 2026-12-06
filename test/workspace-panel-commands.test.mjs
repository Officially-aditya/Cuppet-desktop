import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { loadModule } from './helpers/load-tsx.mjs';

const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const source = (name) => new URL(`../src/renderer/react/${name}`, import.meta.url).pathname;
const {
  WORKSPACE_PANEL_TOGGLE_COMMAND,
  applyWorkspacePanelCommand,
  workspacePanelAriaShortcut,
  workspacePanelCommandFor,
  workspacePanelCommands,
  workspacePanelShortcut,
  workspacePanelShortcutLabel,
} = loadModule(source('workspace-panel-commands.ts'));
const { treeRowLabel } = loadModule(source('files-model.ts'));
const { changeEntryLabel } = loadModule(source('changes-model.ts'));
const { RENDERER_COMMAND_EVENT, dispatchRendererCommand } = loadModule(source('palette-actions.ts'), {
  './dialog-store': { askChoice: async () => null, askForm: async () => null, askText: async () => null },
});
const { TstMemorySidebar } = loadModule(source('TstMemorySidebar.tsx'));
const { WorkspacePanel } = loadModule(source('WorkspacePanel.tsx'));

const press = (extra) => ({ key: '', code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, ...extra });

test('macOS shortcuts use Cmd+Option and the physical key, because Option changes the typed character', () => {
  assert.deepEqual(workspacePanelShortcut(press({ key: '∫', code: 'KeyB', metaKey: true, altKey: true }), true), { type: 'toggle' });
  assert.deepEqual(workspacePanelShortcut(press({ key: '¡', code: 'Digit1', metaKey: true, altKey: true }), true), { type: 'tab', tab: 'files' });
  assert.deepEqual(workspacePanelShortcut(press({ key: 'ª', code: 'Digit4', metaKey: true, altKey: true }), true), { type: 'tab', tab: 'memory' });
  assert.equal(workspacePanelShortcut(press({ key: '1', code: 'Digit1', ctrlKey: true, altKey: true }), true), null, 'Ctrl+Option is not Cmd+Option');
  assert.equal(workspacePanelShortcut(press({ key: '1', code: 'Digit1', metaKey: true }), true), null, 'Cmd+1 alone is left alone');
  assert.equal(workspacePanelShortcut(press({ key: '1', code: 'Digit1', metaKey: true, altKey: true, repeat: true }), true), null, 'a held key does not flicker the panel');
  assert.equal(workspacePanelShortcut(press({ key: '!', code: 'Digit1', metaKey: true, altKey: true, shiftKey: true }), true), null);
});

test('Windows and Linux shortcuts use Ctrl+Alt and must type the expected character, so AltGr keeps working', () => {
  assert.deepEqual(workspacePanelShortcut(press({ key: 'b', code: 'KeyB', ctrlKey: true, altKey: true }), false), { type: 'toggle' });
  assert.deepEqual(workspacePanelShortcut(press({ key: '2', code: 'Digit2', ctrlKey: true, altKey: true }), false), { type: 'tab', tab: 'changes' });
  assert.deepEqual(workspacePanelShortcut(press({ key: '3', code: 'Digit3', ctrlKey: true, altKey: true }), false), { type: 'tab', tab: 'browser' });
  // AltGr reports Ctrl+Alt. On German keyboards AltGr+7 types {, and AltGr+2 types ².
  assert.equal(workspacePanelShortcut(press({ key: '{', code: 'Digit7', ctrlKey: true, altKey: true }), false), null);
  assert.equal(workspacePanelShortcut(press({ key: '²', code: 'Digit2', ctrlKey: true, altKey: true }), false), null);
  assert.equal(workspacePanelShortcut(press({ key: '1', code: 'Digit1', metaKey: true, altKey: true }), false), null, 'the Windows key is not Ctrl');
  assert.equal(workspacePanelShortcut(press({ key: '5', code: 'Digit5', ctrlKey: true, altKey: true }), false), null, 'only tabs that exist have shortcuts');
});

test('labels name the shortcut for each platform', () => {
  assert.equal(workspacePanelShortcutLabel({ type: 'toggle' }, true), '⌥⌘B');
  assert.equal(workspacePanelShortcutLabel({ type: 'tab', tab: 'browser' }, false), 'Ctrl+Alt+3');
  assert.equal(workspacePanelAriaShortcut({ type: 'tab', tab: 'files' }, true), 'Meta+Alt+1');
  assert.equal(workspacePanelAriaShortcut({ type: 'toggle' }, false), 'Control+Alt+B');
});

test('palette actions cover the panel and each tab, and run in the renderer', () => {
  const commands = workspacePanelCommands(false);
  assert.deepEqual(commands.map((command) => command.id), [
    WORKSPACE_PANEL_TOGGLE_COMMAND,
    'cuppet.workspace.tab.files',
    'cuppet.workspace.tab.changes',
    'cuppet.workspace.tab.browser',
    'cuppet.workspace.tab.memory',
  ]);
  for (const command of commands) {
    assert.equal(command.paletteOnly, true);
    assert.equal(command.requiresSession, false);
    assert.equal(command.authority, 'renderer', `${command.id} is handled by the window`);
    assert.match(command.description, /\(Ctrl\+Alt\+[B1-4]\)$/);
  }
  assert.match(workspacePanelCommands(true)[1].description, /\(⌥⌘1\)$/);

  assert.deepEqual(workspacePanelCommandFor(WORKSPACE_PANEL_TOGGLE_COMMAND), { type: 'toggle' });
  assert.deepEqual(workspacePanelCommandFor('cuppet.workspace.tab.changes'), { type: 'tab', tab: 'changes' });
  assert.equal(workspacePanelCommandFor('cuppet.workspace.tab.nope'), null);
  assert.equal(workspacePanelCommandFor('cuppet.memory.remember'), null);
});

test('a shortcut for the tab already showing hides the panel, the palette always shows it', () => {
  const state = { open: true, view: 'files', tab: 'files', openTabs: ['files'], width: 420 };
  assert.deepEqual(applyWorkspacePanelCommand(state, { type: 'toggle' }), { ...state, open: false });
  assert.deepEqual(applyWorkspacePanelCommand(state, { type: 'tab', tab: 'files' }), { ...state, open: false });
  assert.deepEqual(applyWorkspacePanelCommand(state, { type: 'tab', tab: 'files' }, { toggleTab: false }), state);
  assert.deepEqual(
    applyWorkspacePanelCommand({ ...state, open: false }, { type: 'tab', tab: 'browser' }),
    { open: true, view: 'browser', tab: 'browser', openTabs: ['files', 'browser'], width: 420 },
  );
});

test('renderer palette actions are announced as a window event', () => {
  const previous = globalThis.window;
  const target = new EventTarget();
  globalThis.window = target;
  try {
    const seen = [];
    target.addEventListener(RENDERER_COMMAND_EVENT, (event) => seen.push(event.detail.id));
    dispatchRendererCommand('cuppet.workspace.tab.memory');
    assert.deepEqual(seen, ['cuppet.workspace.tab.memory']);
  } finally {
    globalThis.window = previous;
  }
});

test('tree rows and changed files have spoken names that carry what the icons show', () => {
  assert.equal(treeRowLabel({ entry: { name: 'src', kind: 'directory' }, changed: true, ignored: false }), 'src, folder, contains changes from this chat');
  assert.equal(treeRowLabel({ entry: { name: 'app.ts', kind: 'file' }, changed: true, ignored: false }), 'app.ts, changed in this chat');
  assert.equal(treeRowLabel({ entry: { name: 'dist', kind: 'directory' }, changed: false, ignored: true }), 'dist, folder, ignored by git');
  assert.equal(treeRowLabel({ entry: { name: 'shared', kind: 'external' }, changed: false, ignored: false }), 'shared, links outside the project');

  const entry = { path: 'src/app.ts', status: 'modified', binary: false, additions: 3, deletions: 1, shell: false };
  assert.equal(changeEntryLabel(entry), 'src/app.ts, modified, 3 lines added, 1 line removed');
  assert.equal(changeEntryLabel({ ...entry, path: 'src/b.ts', oldPath: 'src/a.ts', status: 'renamed', additions: 0, deletions: 0 }), 'src/b.ts, renamed from src/a.ts');
  assert.equal(changeEntryLabel({ ...entry, path: 'logo.png', status: 'added', binary: true, additions: 0, deletions: 0 }), 'logo.png, added, binary');
  assert.equal(changeEntryLabel({ ...entry, additions: 0, deletions: 0, shell: true }), 'src/app.ts, modified, changed by a shell command');
});

test('WorkspacePanel starts on the list hub and renders only opened tabs once selected', () => {
  const previousWindow = globalThis.window;
  globalThis.window = {
    innerWidth: 1280,
    cuppet: {
      native: { platform: 'darwin' },
      sessions: { editedFiles: async () => ({ files: [], undone: [] }) },
      onEvent: () => () => {},
    },
  };
  try {
    const baseProps = {
      session: null,
      projectId: 'p1',
      projectName: 'Cuppet',
      onSelectView: () => {},
      onCloseTab: () => {},
      onWidthChange: () => {},
      onClose: () => {},
    };
    const homeHtml = renderToStaticMarkup(React.createElement(WorkspacePanel, {
      ...baseProps,
      state: { open: true, view: 'home', tab: 'memory', openTabs: [], width: 420 },
    }));
    assert.match(homeHtml, /workspace-home-list/);
    assert.match(homeHtml, /workspace-nav-item/);
    assert.match(homeHtml, />Files</);
    assert.match(homeHtml, />Changes</);
    assert.match(homeHtml, />Browser</);
    assert.match(homeHtml, />Memory</);
    assert.doesNotMatch(homeHtml, /workspace-home-subtitle/);
    assert.doesNotMatch(homeHtml, /workspace-panel-tabs/);

    const tabHtml = renderToStaticMarkup(React.createElement(WorkspacePanel, {
      ...baseProps,
      state: { open: true, view: 'changes', tab: 'changes', openTabs: ['changes'], width: 420 },
    }));
    assert.match(tabHtml, /workspace-panel-tabs/);
    assert.match(tabHtml, /aria-label="All workspace tools"/);
    assert.match(tabHtml, /aria-label="Close Changes tab"/);
    assert.doesNotMatch(tabHtml, /aria-label="Close Browser tab"/);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test('embedded Memory tab renders memories and semantic index tabs instead of duplicating the file tree', () => {
  const draftHtml = renderToStaticMarkup(React.createElement(TstMemorySidebar, {
    variant: 'embedded',
    sessionId: null,
    open: true,
  }));
  assert.match(draftHtml, /Start a chat to access Memory/);

  const activeHtml = renderToStaticMarkup(React.createElement(TstMemorySidebar, {
    variant: 'embedded',
    sessionId: 's1',
    open: true,
  }));
  assert.match(activeHtml, />Memories</);
  assert.match(activeHtml, />Semantic index</);
  assert.match(activeHtml, /\+ Remember/);
  assert.doesNotMatch(activeHtml, /<canvas/);
});
