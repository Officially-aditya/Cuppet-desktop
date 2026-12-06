import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as attachmentText from '../src/shared/attachment-text.mjs';

const source = await readFile(new URL('../src/renderer/react/ChatComposer.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

const paletteSource = await readFile(new URL('../src/renderer/react/use-chat-palette.tsx', import.meta.url), 'utf8');
const paletteCompiled = ts.transpileModule(paletteSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

const attachmentSource = await readFile(new URL('../src/renderer/react/file-attachment.ts', import.meta.url), 'utf8');
const attachmentCompiled = ts.transpileModule(attachmentSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText;

function fixture(messages = [], initiallyOnline = true) {
  const navigator = { onLine: initiallyOnline };
  const connectionListeners = new Map();
  const states = [], refs = [], effects = [], frames = [], copied = [], sends = [], readers = [];
  let stateIndex = 0, refIndex = 0, tree, selection = null, selectionReads = 0;
  const listeners = new Map();
  const props = { session: { id: 'chat', messages }, draft: null, project: null, commands: [], running: false };
  const react = {
    useState(initial) {
      const index = stateIndex++;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [states[index], (next) => { states[index] = typeof next === 'function' ? next(states[index]) : next; }];
    },
    useRef(initial) { return refs[refIndex++] ?? (refs[refIndex - 1] = { current: initial }); },
    useMemo: (compute) => compute(),
    useImperativeHandle: (ref, create) => { if (ref) ref.current = create(); },
    useEffect: (effect) => effects.push(effect),
  };
  const jsx = (type, props) => ({ type, props });
  const exports = {}, paletteExports = {}, attachmentExports = {};
  const context = {
    navigator,
    require(name) {
      if (name === 'react') return react;
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (name === './use-chat-palette') return paletteExports;
      if (name === './file-attachment') return attachmentExports;
      if (name === '../../shared/attachment-text.mjs') return attachmentText;
      if (name === './client-transcript') return { useClientTranscript: () => ({}) };
      if (name === './chat-transcript') return { orderedTranscriptItems: (items) => items };
      if (name === './behavior-preferences') return { readSendBehavior: () => 'queue' };
      if (name === './PlatformPicker') return { PlatformPicker: 'platform-picker' };
      if (name === './ModelPicker') return { ModelPicker: 'model-picker' };
      return {};
    },
    window: {
      innerWidth: 800, innerHeight: 600, getSelection: () => { selectionReads++; return selection; },
      addEventListener: (name, listener) => connectionListeners.set(name, listener),
      removeEventListener: (name) => connectionListeners.delete(name),
      cuppet: { native: { copyText: async (text) => { copied.push(text); } } },
    },
    document: {
      activeElement: null,
      addEventListener: (name, listener) => listeners.set(name, listener),
      removeEventListener: (name) => listeners.delete(name),
    },
    requestAnimationFrame: (frame) => { frames.push(frame); return frames.length; },
    cancelAnimationFrame: () => {},
    TextDecoder,
    Blob,
    Error,
    FileReader: class {
      readAsDataURL() { readers.push(this); }
    },
  };
  vm.runInNewContext(attachmentCompiled, { ...context, exports: attachmentExports });
  vm.runInNewContext(paletteCompiled, { ...context, exports: paletteExports });
  vm.runInNewContext(compiled, { ...context, exports });
  function nodes(node = tree) {
    if (!node) return [];
    if (Array.isArray(node)) return node.flatMap((child) => child == null ? [] : nodes(child));
    return [node, ...nodes(node.props?.children ?? null)];
  }
  function render() {
    stateIndex = refIndex = 0;
    effects.length = 0;
    const sessionId = props.session?.id ?? null;
    tree = exports.ChatComposer({ ...props, onSend: async (text, deliveryMode, attachments) => {
      sends.push({ sessionId, text, deliveryMode, attachments });
      return props.onSend ? props.onSend(text, deliveryMode, attachments) : { clear: true };
    } });
    return tree;
  }
  render();
  const node = { value: '', selectionStart: 0, selectionEnd: 0, style: {}, scrollHeight: 54,
    focus() {}, setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; } };
  refs[0].current = node;
  refs[2].current = { contains: (child) => child?.inside === true };
  const textarea = () => nodes().find((item) => item.type === 'textarea');
  function flush() {
    render();
    node.value = textarea().props.value;
    while (frames.length) frames.shift()();
  }
  return {
    props, copied, node, refs, render, nodes, sends, readers,
    watchConnection() {
      return effects.find((effect) => effect.toString().includes("updateOnline"))();
    },
    setOnline(online) {
      navigator.onLine = online;
      connectionListeners.get(online ? 'online' : 'offline')?.();
      flush();
    },
    connectionListeners,
    value: () => textarea().props.value,
    attachmentNames: () => nodes().filter((item) => item.props?.className === 'composer-attachment-name').map((item) => item.props.children),
    attach(files) { nodes().find((item) => item.type === 'input' && item.props.type === 'file').props.onChange({ currentTarget: { files, value: '' } }); },
    async settle() { await new Promise(setImmediate); flush(); },
    type(text) { node.value = text; node.setSelectionRange(text.length, text.length); textarea().props.onChange({ target: node }); flush(); },
    key(key, extra = {}) {
      let prevented = false;
      textarea().props.onKeyDown({ key, currentTarget: node, nativeEvent: {}, preventDefault: () => { prevented = true; }, ...extra });
      flush();
      return prevented;
    },
    selectionReads: () => selectionReads,
    select(text, inside = true, inComposer = false) {
      effects[0]();
      context.document.activeElement = inComposer ? node : null;
      selection = { isCollapsed: false, rangeCount: 1, anchorNode: { inside }, focusNode: { inside },
        toString: () => text, getRangeAt: () => ({ getBoundingClientRect: () => ({ left: 750, top: 570, bottom: 590 }) }),
        removeAllRanges: () => { selection = null; } };
      listeners.get('selectionchange')();
      flush();
    },
    click(label) { nodes().find((item) => item.type === 'button' && item.props.children === label).props.onClick(); flush(); },
    resetSession(id) {
      props.session = { id, messages: [] };
      props.draft = null;
      render();
      effects.find((effect) => effect.toString().includes('historyRef.current = null'))();
      flush();
    },
    startDraft(projectId = null) {
      props.session = null;
      props.draft = { projectId, mode: 'build' };
      render();
      effects.find((effect) => effect.toString().includes('historyRef.current = null'))();
      flush();
    },
  };
}

test('platform picker sits beside the model picker and prevents model changes and sends during switching', () => {
  const chat = fixture();
  chat.props.loading = false;
  chat.type('Keep this draft');
  let items = chat.nodes();
  const platform = items.find((node) => node.type === 'platform-picker');
  assert.ok(platform);
  assert.equal(items[items.indexOf(platform) + 1].type, 'model-picker');
  assert.equal(platform.props.disabled, false);
  platform.props.onBusyChange(true);
  chat.render();
  assert.equal(chat.nodes().find((node) => node.type === 'model-picker').props.disabled, true);
  assert.equal(chat.nodes().find((node) => node.props?.['aria-label'] === 'Send').props.disabled, true);
  chat.key('Enter');
  assert.equal(chat.sends.length, 0);
  assert.equal(chat.value(), 'Keep this draft');
  chat.nodes().find((node) => node.type === 'platform-picker').props.onBusyChange(false);
  chat.render();
  assert.equal(chat.nodes().find((node) => node.type === 'model-picker').props.disabled, false);
  chat.key('Enter');
  assert.equal(chat.sends.length, 1);

  for (const prop of ['running', 'loading']) {
    chat.props[prop] = true;
    chat.render();
    assert.equal(chat.nodes().find((node) => node.type === 'platform-picker').props.disabled, true);
    chat.props[prop] = false;
  }
});

test('complete slash commands execute once on Enter and display their result', async () => {
  for (const text of ['/status', '/doctor', '/memory', '/background', '/compact', '/undo']) {
    const chat = fixture();
    const name = text.slice(1);
    chat.props.commands = [{ id: name, slash: name }];
    chat.props.onSend = async () => ({ clear: true, commandResult: { id: name, presentation: 'Runtime result' } });
    chat.type(text);
    assert.equal(chat.key('Enter'), true);
    chat.key('Enter');
    await chat.settle();
    assert.equal(chat.sends.length, 1, text);
    assert.equal(chat.sends[0].text, text);
    assert.equal(chat.nodes().find(node => node.type?.name === 'CommandResultView').props.result.presentation, 'Runtime result');
  }
});

test('clicking a slash command executes its canonical name through the composer', async () => {
  const chat = fixture();
  const status = { id: 'status', slash: 'status' };
  chat.props.commands = [status];
  chat.type('/sta');
  await chat.nodes().find(node => node.type?.name === 'CommandPalette').props.onChoose(status);
  await chat.settle();
  assert.equal(chat.sends.length, 1);
  assert.equal(chat.sends[0].text, '/status');
  assert.equal(chat.value(), '');
});

test('slash command arguments, Shift+Enter, and IME composition follow normal submission rules', async () => {
  const chat = fixture();
  chat.props.commands = [{ id: 'memory', slash: 'memory', takesText: true }];
  chat.type('/memory build instructions');
  chat.key('Enter', { shiftKey: true });
  chat.key('Enter', { nativeEvent: { isComposing: true } });
  assert.equal(chat.sends.length, 0);
  chat.key('Enter');
  await chat.settle();
  assert.equal(chat.sends[0].text, '/memory build instructions');
});

test('a command result remains visible when its draft becomes a chat', async () => {
  const chat = fixture();
  chat.startDraft('project');
  let finish;
  chat.props.onSend = () => new Promise(resolve => { finish = resolve; });
  chat.type('/memory tests');
  chat.key('Enter');
  chat.resetSession('created');
  finish({ clear: true, commandResult: { id: 'memory', sessionId: 'created', presentation: 'Found memory' } });
  await chat.settle();
  assert.equal(chat.nodes().find(node => node.type?.name === 'CommandResultView').props.result.presentation, 'Found memory');
});

test('composer connection status tracks connection loss, recovery, and cleans up listeners', () => {
  const chat = fixture();
  const status = () => {
    const composer = chat.nodes().find(node => node.type === 'form');
    return chat.nodes(composer).find(node => node.props?.className === 'composer-connection-status');
  };
  const cleanup = chat.watchConnection();
  assert.equal(status(), undefined);
  chat.setOnline(false);
  assert.equal(status().props.role, 'status');
  assert.equal(status().props.children[1].props.children, 'No connection');
  assert.equal(chat.nodes().some(node => node.props?.className === 'chat-offline-banner'), false);
  chat.setOnline(true);
  assert.equal(status(), undefined);
  cleanup();
  assert.equal(chat.connectionListeners.size, 0);
  assert.ok(fixture([], false).nodes().some((node) => node.props?.className === 'composer-connection-status'));
});

const sent = [
  { id: 'first', role: 'user', content: 'first message' },
  { id: 'response', role: 'assistant', content: 'answer' },
  { id: 'second', role: 'user', content: 'second message', attachments: [{ name: 'sent.png', dataUrl: 'data:image/png;base64,AQID' }] },
];

test('Up and Down recall only sent messages and restore the unsent draft and attachments', async () => {
  const chat = fixture(sent);
  chat.type('draft');
  chat.attach([new File(['draft notes'], 'draft.txt', { type: 'text/plain' })]);
  await chat.settle();
  assert.equal(chat.key('ArrowUp'), true);
  assert.equal(chat.value(), 'second message');
  assert.deepEqual(chat.attachmentNames(), ['sent.png']);
  chat.key('ArrowUp');
  assert.equal(chat.value(), 'first message');
  chat.key('ArrowUp');
  assert.equal(chat.value(), 'first message');
  chat.key('ArrowDown');
  assert.equal(chat.value(), 'second message');
  chat.key('ArrowDown');
  assert.equal(chat.value(), 'draft');
  assert.deepEqual(chat.attachmentNames(), ['draft.txt']);
  assert.equal(chat.key('ArrowDown'), false);
});

test('history recall leaves multiline cursor movement, selected text, and composing input alone', () => {
  const chat = fixture(sent);
  chat.type('line one\nline two\nline three');
  chat.node.setSelectionRange(12, 12);
  assert.equal(chat.key('ArrowUp'), false);
  assert.equal(chat.key('ArrowDown'), false);
  chat.node.setSelectionRange(0, 3);
  assert.equal(chat.key('ArrowUp'), false);
  chat.node.setSelectionRange(0, 0);
  assert.equal(chat.key('ArrowUp', { nativeEvent: { isComposing: true } }), false);
  assert.equal(chat.key('ArrowUp', { shiftKey: true }), false);
});

test('chat drafts and attachments stay isolated and sending clears only the sent chat', async () => {
  const chat = fixture();
  chat.type('first draft');
  chat.attach([new File(['first notes'], 'first.txt', { type: 'text/plain' })]);
  await chat.settle();
  chat.resetSession('other');
  assert.equal(chat.value(), '');
  assert.deepEqual(chat.attachmentNames(), []);
  chat.key('Enter');
  assert.equal(chat.sends.length, 0);

  chat.type('second draft');
  chat.attach([new File(['second notes'], 'second.txt', { type: 'text/plain' })]);
  await chat.settle();
  chat.resetSession('chat');
  assert.equal(chat.value(), 'first draft');
  assert.deepEqual(chat.attachmentNames(), ['first.txt']);
  chat.key('Enter');
  await chat.settle();
  assert.equal(chat.sends[0].sessionId, 'chat');
  assert.equal(chat.sends[0].text, 'first draft');
  assert.equal(chat.sends[0].attachments[0].name, 'first.txt');
  assert.equal(chat.sends[0].attachments[0].text, 'first notes');
  assert.equal(chat.value(), '');
  assert.deepEqual(chat.attachmentNames(), []);

  chat.resetSession('other');
  assert.equal(chat.value(), 'second draft');
  assert.deepEqual(chat.attachmentNames(), ['second.txt']);
  chat.key('Enter');
  await chat.settle();
  assert.equal(chat.sends[1].sessionId, 'other');
  assert.equal(chat.sends[1].text, 'second draft');
  assert.equal(chat.sends[1].attachments[0].name, 'second.txt');
  assert.equal(chat.sends[1].attachments[0].text, 'second notes');
});

test('new project and general drafts stay separate from existing chats and preserve mode changes', () => {
  const chat = fixture();
  chat.type('existing chat');
  chat.startDraft();
  assert.equal(chat.value(), '');
  chat.type('general draft');
  chat.startDraft('project-a');
  assert.equal(chat.value(), '');
  chat.type('project draft');
  chat.props.draft.mode = 'plan';
  chat.render();
  assert.equal(chat.value(), 'project draft');
  chat.startDraft('project-b');
  assert.equal(chat.value(), '');
  chat.type('other project draft');
  chat.resetSession('chat');
  assert.equal(chat.value(), 'existing chat');
  chat.startDraft();
  assert.equal(chat.value(), 'general draft');
  chat.startDraft('project-a');
  assert.equal(chat.value(), 'project draft');
  chat.startDraft('project-b');
  assert.equal(chat.value(), 'other project draft');
});

test('a send completing after a chat switch clears its original draft without changing the visible chat', async () => {
  const chat = fixture();
  let finishSend;
  chat.props.onSend = () => new Promise((resolve) => { finishSend = resolve; });
  chat.type('first prompt');
  chat.key('Enter');
  chat.resetSession('other');
  chat.type('second draft');
  chat.attach([new File(['second notes'], 'second.txt', { type: 'text/plain' })]);
  await chat.settle();
  finishSend({ clear: true, commandResult: { id: 'old-command', title: 'Old command' } });
  await chat.settle();
  assert.equal(chat.sends[0].sessionId, 'chat');
  assert.equal(chat.value(), 'second draft');
  assert.deepEqual(chat.attachmentNames(), ['second.txt']);
  assert.equal(chat.nodes().some((item) => item.type?.name === 'CommandResultView'), false);
  chat.resetSession('chat');
  assert.equal(chat.value(), '');
});

test('a send completing in the same chat preserves edits made while it was pending', async () => {
  const chat = fixture();
  let finishSend;
  chat.props.onSend = () => new Promise((resolve) => { finishSend = resolve; });
  chat.type('submitted prompt');
  chat.key('Enter');
  chat.type('next prompt');
  finishSend({ clear: true });
  await chat.settle();
  assert.equal(chat.value(), 'next prompt');
});

for (const [trigger, newChat] of [['Enter', false], ['form', false], ['Enter', true], ['form', true]]) {
  test(`${trigger} clears the submitted text and attachments before the send resolves (${newChat ? 'new chat' : 'existing chat'})`, async () => {
    const chat = fixture();
    if (newChat) chat.startDraft();
    let finishSend;
    chat.props.onSend = () => new Promise(resolve => { finishSend = resolve; });
    chat.type('first prompt');
    chat.attach([new File(['note'], 'notes.txt', { type: 'text/plain' })]);
    await chat.settle();
    if (trigger === 'Enter') chat.key('Enter');
    else {
      chat.nodes().find(item => item.type === 'form').props.onSubmit({ preventDefault() {} });
      chat.render();
    }
    assert.equal(chat.value(), '');
    assert.deepEqual(chat.attachmentNames(), []);
    assert.equal(chat.sends[0].text, 'first prompt');
    assert.equal(chat.sends[0].attachments[0].name, 'notes.txt');
    chat.key('Enter');
    assert.equal(chat.sends.length, 1, 'the cleared prompt cannot be sent twice');
    finishSend({ clear: true });
    await chat.settle();
  });
}

test('a failed send restores its original text and attachments for retry', async () => {
  const chat = fixture();
  let finishSend;
  chat.props.onSend = () => new Promise(resolve => { finishSend = resolve; });
  chat.type('  keep this prompt  ');
  chat.attach([new File(['note'], 'notes.txt', { type: 'text/plain' })]);
  await chat.settle();
  chat.key('Enter');
  assert.equal(chat.value(), '');
  finishSend({ clear: false });
  await chat.settle();
  assert.equal(chat.value(), '  keep this prompt  ');
  assert.deepEqual(chat.attachmentNames(), ['notes.txt']);
});

test('a rejected send restores the prompt and reports the error', async () => {
  const chat = fixture();
  let failSend;
  chat.props.onSend = () => new Promise((_resolve, reject) => { failSend = reject; });
  chat.type('retry me');
  chat.key('Enter');
  assert.equal(chat.value(), '');
  failSend(new Error('send failed'));
  await chat.settle();
  assert.equal(chat.value(), 'retry me');
  const result = chat.nodes().find(item => item.type?.name === 'CommandResultView').props.result;
  assert.equal(result.error, true);
  assert.match(result.presentation, /send failed/);
});

test('a failed send does not overwrite newer typing or another chat draft', async () => {
  for (const switchChat of [false, true]) {
    const chat = fixture();
    let finishSend;
    chat.props.onSend = () => new Promise(resolve => { finishSend = resolve; });
    chat.type('submitted prompt');
    chat.key('Enter');
    if (switchChat) chat.resetSession('other');
    chat.type('next prompt');
    finishSend({ clear: false });
    await chat.settle();
    assert.equal(chat.value(), 'next prompt');
    if (switchChat) {
      chat.resetSession('chat');
      assert.equal(chat.value(), 'submitted prompt');
    }
  }
});

test('an older failed send cannot restore over a newer submitted prompt', async () => {
  const chat = fixture();
  const pending = [];
  chat.props.onSend = () => new Promise(resolve => pending.push(resolve));
  chat.type('first prompt');
  chat.key('Enter');
  chat.type('second prompt');
  chat.key('Enter');
  pending[1]({ clear: true });
  await chat.settle();
  pending[0]({ clear: false });
  await chat.settle();
  assert.equal(chat.value(), '');
});

test('the composer waits for an in-progress text read and sends the decoded file', async () => {
  const chat = fixture();
  const pending = Promise.withResolvers();
  const body = '# Keep the entire attachment\n';
  const bytes = new TextEncoder().encode(body);
  chat.type('Review');
  chat.attach([{ name: 'plan.md', type: 'text/markdown', size: bytes.byteLength, arrayBuffer: () => pending.promise }]);
  chat.render();
  chat.key('Enter');
  assert.equal(chat.sends.length, 0);
  assert.equal(chat.value(), 'Review');
  pending.resolve(bytes.buffer);
  await chat.settle();

  chat.key('Enter');
  assert.equal(chat.sends.length, 1);
  assert.equal(chat.sends[0].attachments[0].text, body);
});

test('image reads that finish after switching chats attach only to their original draft', async () => {
  const chat = fixture();
  chat.type('image prompt');
  chat.attach([{ name: 'first.png', type: 'image/png', size: 3 }]);
  assert.equal(chat.readers.length, 1);
  chat.resetSession('other');
  chat.type('other draft');
  chat.readers[0].result = 'data:image/png;base64,AQID';
  chat.readers[0].onload();
  await chat.settle();
  assert.equal(chat.value(), 'other draft');
  assert.deepEqual(chat.attachmentNames(), []);
  chat.resetSession('chat');
  assert.equal(chat.value(), 'image prompt');
  assert.deepEqual(chat.attachmentNames(), ['first.png']);
  chat.key('Enter');
  await chat.settle();
  assert.equal(chat.sends[0].sessionId, 'chat');
  assert.equal(chat.sends[0].attachments[0].dataUrl, 'data:image/png;base64,AQID');
});

test('changing chats resets recalled history', () => {
  const chat = fixture(sent);
  chat.key('ArrowUp');
  chat.resetSession('other');
  assert.equal(chat.key('ArrowDown'), false);
  assert.equal(chat.refs[3].current, null);
});

test('selected chat text can be copied or appended to the draft, and outside selections are ignored', async () => {
  const chat = fixture(sent);
  chat.type('existing draft');
  chat.select('selected text');
  const menu = chat.nodes().find((item) => item.props?.className === 'chat-selection-menu');
  assert.ok(menu);
  assert.ok(menu.props.style.left < 750 && menu.props.style.top < 570);
  chat.click('Copy');
  await Promise.resolve();
  assert.deepEqual(chat.copied, ['selected text']);
  chat.select('selected text');
  chat.click('Add to chat');
  assert.equal(chat.value(), 'existing draft\n\nselected text');
  assert.equal(chat.nodes().some((item) => item.props?.className === 'chat-selection-menu'), false);
  chat.select('outside text', false);
  assert.equal(chat.nodes().some((item) => item.props?.className === 'chat-selection-menu'), false);
});

test('composer caret changes do not query the document selection or keep chat selection actions open', () => {
  const chat = fixture();
  chat.select('selected answer');
  const before = chat.selectionReads();
  chat.select('draft text', true, true);
  assert.equal(chat.selectionReads(), before, 'reading the document selection can force transcript layout');
  assert.equal(chat.nodes().some(item => item.props?.className === 'chat-selection-menu'), false);
  chat.select('selected answer again');
  assert.ok(chat.nodes().some(item => item.props?.className === 'chat-selection-menu'));
});
