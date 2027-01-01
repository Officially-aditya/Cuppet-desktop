import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ChatTranscript } from '../../../src/renderer/react/ChatTranscript';
import { ChatComposer } from '../../../src/renderer/react/ChatComposer';
import { ChatPane } from '../../../src/renderer/react/ChatPane';
import '../../../src/renderer/index.css';
import { appendMarkdownText, updateMarkdownTail } from '../../../src/renderer/react/markdown-tail';
import { renderMarkdown } from '../../../src/renderer/react/markdown';
import { workWords } from '../../../src/renderer/react/trace-presentation';
import { reduceTranscriptEvent, type TranscriptState } from '../../../src/renderer/react/chat-transcript';

const root = createRoot(document.getElementById('root')!);
const noop = () => {};

(window as any).exerciseHistoryScroll = async () => {
  const messages = Array.from({ length: 120 }, (_, index) => ({
    id: `history-${index}`, sessionId: 'scroll-long', role: index % 2 ? 'assistant' : 'user', status: 'complete',
    content: index % 2 ? `## Answer ${index}\n\n${'Historical content with **formatting** and a file reference.\n\n'.repeat(12)}` : `Prompt ${index}`,
  }));
  const long = { id: 'scroll-long', messages };
  const render = (session: any) => flushSync(() => root.render(<div className="app-shell react-app"><main className="main-pane react-main-pane">
    <ChatTranscript session={session} project={null} running={false} transcript={{}} onInspectDiff={noop} onOpenLightbox={noop} />
  </main></div>));
  const settle = async () => {
    const deadline = performance.now() + 10000;
    // Older rows are intentionally placeholders until they approach the viewport.
    // Wait for visible history to render and for the scroll follower to settle.
    const log = document.querySelector<HTMLElement>('.messages')!;
    let stableFrames = 0;
    while (stableFrames < 2) {
      if (performance.now() > deadline) throw new Error('Visible history did not finish loading');
      const height = log.scrollHeight;
      const scroll = log.scrollTop;
      await new Promise(resolve => requestAnimationFrame(resolve));
      const bounds = log.getBoundingClientRect();
      const loading = [...log.querySelectorAll('article[aria-busy="true"]')].some(row => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > bounds.top && rect.top < bounds.bottom;
      });
      stableFrames = !loading && height === log.scrollHeight && scroll === log.scrollTop ? stableFrames + 1 : 0;
    }
  };
  const gap = (node: HTMLElement) => node.scrollHeight - node.clientHeight - node.scrollTop;
  localStorage.setItem('cuppet.desktop.scroll.scroll-long', '0');
  render(long);
  await settle();
  const node = document.querySelector('.messages') as HTMLElement;
  if (node.scrollHeight < node.clientHeight * 10 || gap(node) > 2) throw new Error(`Long history did not open at the latest message: ${gap(node)}px from the bottom`);
  node.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
  node.scrollTop = Math.floor(node.scrollHeight / 2);
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  render({ ...long, messages: [...messages, { id: 'new-history', role: 'assistant', content: 'New response.', status: 'complete' }] });
  await settle();
  if (gap(node) < node.clientHeight) throw new Error('New content pulled the reader away from older messages');
  render({ id: 'scroll-short', messages: [{ id: 'short', role: 'user', content: 'Short chat', status: 'complete' }] });
  await settle();
  render(long);
  await settle();
  if (gap(node) > 2) throw new Error(`Reopening history restored an old position: ${gap(node)}px from the bottom`);
  return { latestOnOpen: true, followsDeferredHistory: true, preservesManualScroll: true, latestOnReopen: true };
};

function openTrace() {
  const toggle = document.querySelector('.message-cuppet-toggle') as HTMLButtonElement;
  if (toggle.getAttribute('aria-expanded') === 'false') flushSync(() => toggle.click());
}

const inlineStartedAt = Date.now() - 12000;
const inlineItems = () => [
  { id: 'commentary-1', type: 'reasoning', kind: 'commentary', text: 'I’ll check the transcript renderer and how activity is grouped.', sequence: 1, startedAt: inlineStartedAt, completedAt: inlineStartedAt + 2000 },
  { id: 'read', type: 'tool', tool: 'read_file', argumentsJson: '{"path":"src/renderer/react/ChatTranscript.tsx"}', status: 'complete', sequence: 2, startedAt: inlineStartedAt + 2000, completedAt: inlineStartedAt + 3000 },
  { id: 'test', type: 'tool', tool: 'bash', argumentsJson: '{"command":"npm test"}', status: 'complete', sequence: 3, startedAt: inlineStartedAt + 3000, completedAt: inlineStartedAt + 3500 },
  { id: 'commentary-2', type: 'reasoning', kind: 'commentary', text: 'The output can stay inline, with tool calls tucked under each work step.', sequence: 4, startedAt: inlineStartedAt + 4000, completedAt: inlineStartedAt + 5000 },
  { id: 'thought', type: 'reasoning', text: 'Private reasoning with **formatting** and `src/app.ts`.', sequence: 5, startedAt: inlineStartedAt + 5000 },
];
function renderInline(items: any[], live = true, id = 'inline-activity') {
  flushSync(() => root.render(<main className="main-pane react-main-pane"><ChatTranscript key={id} session={{ id, messages: [{
    id, role: 'assistant', content: live ? '' : 'The transcript layout is updated.', status: live ? 'streaming' : 'complete', createdAt: inlineStartedAt, updatedAt: inlineStartedAt + 12000,
  }] } as any} project={null} running={live} transcript={{ [id]: { items, preview: '' } }} onInspectDiff={noop} onOpenLightbox={noop} /></main>));
}
(window as any).exerciseInlineActivity = () => {
  localStorage.removeItem('cuppet.desktop.trace.inline-activity');
  let items: any[] = inlineItems();
  renderInline(items);
  const cuppet = () => document.querySelector('.message-cuppet-toggle') as HTMLButtonElement;
  if (document.querySelector('.trace-card') || cuppet().getAttribute('aria-expanded') !== 'true') throw new Error('The original Cuppet disclosure was not restored');
  const rows = [...document.querySelector('.message-trace')!.children];
  if (rows.length !== 4 || !rows[0].textContent?.includes('I’ll check') || rows[1].querySelector('.work-duration')?.textContent !== workWords('work-inline-activity-read').done + ' for 2s' || !rows[2].textContent?.includes('The output can stay inline') || !rows[3].textContent?.startsWith('Thinking for ')) throw new Error('Text and work intervals are out of order');
  if (document.querySelector('.thread-tool-row') || document.querySelector('.message-reasoning-content')) throw new Error('A collapsed work step exposed its internals');
  const first = rows[1].querySelector('button') as HTMLButtonElement;
  flushSync(() => first.click());
  const firstTool = rows[1].querySelector('.thread-tool-row');
  if (rows[1].querySelectorAll('.thread-tool-row').length !== 2 || rows[3].querySelector('.thread-tool-row')) throw new Error('Work expansion included another interval');
  items = items.map(item => item.id === 'thought' ? { ...item, completedAt: inlineStartedAt + 6000 } : item);
  items = [...items, { id: 'next-tool', type: 'tool', tool: 'read_file', argumentsJson: '{"path":"src/app.ts"}', status: 'running', sequence: 6, startedAt: inlineStartedAt + 6000 }];
  renderInline(items);
  if (rows[1].querySelector('.thread-tool-row') !== firstTool || first.getAttribute('aria-expanded') !== 'true' || !rows[3].querySelector('button')?.textContent?.startsWith('Thought for 1s') || !document.querySelector('.message-work:last-child .work-duration')?.textContent?.startsWith(workWords('work-inline-activity-next-tool').active + ' for ')) throw new Error('Streaming reset an interval or its label');
  flushSync(() => first.click());
  items = items.map(item => item.id === 'test' ? { ...item, status: 'error', details: 'Test failure' } : item);
  renderInline(items);
  if (!first.textContent?.includes('1 failed')) throw new Error('A collapsed step hid a failure');
  flushSync(() => cuppet().click());
  renderInline(items);
  if (document.querySelector('.message-trace') || !document.querySelector('.message-role .trace-failure-count')) throw new Error('Cuppet did not fold the trace or hid a failure');
  renderInline(items, true, 'another-message');
  renderInline(items);
  if (cuppet().getAttribute('aria-expanded') !== 'false') throw new Error('A manually closed live trace did not stay closed');
  openTrace();
  renderInline(items, false);
  if (cuppet().getAttribute('aria-expanded') !== 'false' || !cuppet().textContent?.includes(workWords('inline-activity').done + ' for 12s') || !document.querySelector('.message-content')?.textContent?.includes('The transcript layout is updated')) throw new Error('Completion changed the Cuppet summary behavior');
  openTrace();
  renderInline(items, false, 'another-message');
  renderInline(items, false);
  if (cuppet().getAttribute('aria-expanded') !== 'true') throw new Error('Finished Cuppet disclosure did not restore');
  return { originalCuppetToggle: true, inlineProgress: true, orderedIntervals: true, toolsHiddenByDefault: true, independentExpansion: true, stableStreaming: true, visibleFailures: true, persistedDisclosure: true };
};
(window as any).exerciseWorkClock = async () => {
  let items: any[] = [{ id: 'clock-tool', type: 'tool', tool: 'read_file', argumentsJson: '{"path":"src/app.ts"}', status: 'complete', sequence: 1, startedAt: inlineStartedAt + 1000, completedAt: inlineStartedAt + 2000 }];
  renderInline(items, true, 'timed-activity');
  const clock = document.querySelector('.message-run-status .work-duration')!;
  const interval = document.querySelector('.message-work-toggle .work-duration')!;
  const words = workWords('timed-activity');
  if (!clock.textContent?.startsWith(words.active + ' for ') || interval.getAttribute('data-active') !== 'true') throw new Error('A finished tool incorrectly ended live agent work');
  const pause = document.createElement('button');
  pause.className = 'composer-pause-button';
  document.querySelector('main')!.appendChild(pause);
  if (getComputedStyle(document.querySelector('.message-preview')!, '::after').content.includes('Working')) throw new Error('Static working indicator remains');
  pause.remove();
  const before = clock.textContent;
  const intervalBefore = interval.textContent;
  await new Promise(resolve => setTimeout(resolve, 1200));
  if (clock.textContent === before || interval.textContent === intervalBefore || !clock.textContent?.startsWith(words.active + ' for ')) throw new Error('Elapsed work time did not tick or changed its word');
  items = [{ ...items[0], status: 'running' }];
  renderInline(items, false, 'timed-activity');
  openTrace();
  if (document.querySelector('.message-run-status')) throw new Error('Live work indicator remained after completion');
  const done = document.querySelector('.message-work-toggle .work-duration')!;
  if (done.getAttribute('data-active') !== 'false' || !done.textContent?.startsWith(workWords('work-timed-activity-clock-tool').done + ' for ')) throw new Error('Stale tool status kept an ended turn active');
  const finished = done.textContent;
  await new Promise(resolve => setTimeout(resolve, 1200));
  if (done.textContent !== finished) throw new Error('Finished work duration kept ticking');
  return { liveElapsedTimer: true, stableArchitectureWord: true, completedToolsRemainLive: true, stoppedClock: true, noStaleIndicator: true };
};
(window as any).restoreInlineDisclosure = () => {
  renderInline(inlineItems(), false);
  if (document.querySelector('.message-cuppet-toggle')?.getAttribute('aria-expanded') !== 'true') throw new Error('Cuppet disclosure did not survive a reload');
  return { persistedAcrossReload: true };
};
(window as any).showInlinePreview = () => {
  localStorage.removeItem('cuppet.desktop.trace.inline-preview');
  renderInline(inlineItems(), true, 'inline-preview');
};

(window as any).exerciseProviderThought = async () => {
  let transcript: TranscriptState = {};
  let sequence = 0;
  const start = Date.now() - 12000;
  let live = true;
  let answer = '';
  const emit = (activity: any, offset: number) => {
    transcript = reduceTranscriptEvent(transcript, { type: 'runtime.activity', source: 'provider', messageId: 'provider-thought', sequence: ++sequence, createdAt: start + offset, activity });
  };
  const render = () => flushSync(() => root.render(<main className="main-pane react-main-pane"><ChatTranscript key="provider-thought" session={{ id: 'provider-thought', messages: [{
    id: 'provider-thought', role: 'assistant', content: answer, status: live ? 'streaming' : 'complete', createdAt: start, updatedAt: start + 12000,
  }] } as any} project={null} running={live} transcript={transcript} onInspectDiff={noop} onOpenLightbox={noop} /></main>));
  const wait = async (predicate: () => boolean) => {
    const deadline = performance.now() + 5000;
    while (!predicate()) {
      if (performance.now() > deadline) throw new Error('Provider thought disclosure timed out');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  emit({ type: 'activity.reasoning.delta', text: 'Internal reasoning with **formatting**.' }, 1000);
  render();
  const toggle = document.querySelector('.message-work-toggle') as HTMLButtonElement;
  if (!toggle.textContent?.startsWith('Thinking for ') || document.querySelector('.message-reasoning-content') || document.querySelector('.message-commentary')) throw new Error('Provider reasoning was not collapsed');
  flushSync(() => toggle.click());
  await wait(() => Boolean(document.querySelector('.message-reasoning-content strong')));
  emit({ type: 'activity.reasoning.delta', text: '\n\nNew streamed thought.' }, 2000);
  render();
  await wait(() => Boolean(document.querySelector('.message-reasoning-content')?.textContent?.includes('New streamed thought.')));
  emit({ type: 'activity.tool.opened', callId: 'read', tool: 'read_file', argumentsJson: '{"path":"a.ts"}' }, 4000);
  render();
  if (document.querySelector('.message-work-toggle') !== toggle || !toggle.textContent?.startsWith('Thought for 3s') || toggle.getAttribute('aria-expanded') !== 'true') throw new Error('Tool activity replaced the thought disclosure or its duration');
  const tools = document.querySelectorAll('.message-work-toggle');
  if (tools.length !== 2 || tools[1].getAttribute('aria-expanded') !== 'false') throw new Error('Thoughts and tools were not kept in separate disclosures');
  flushSync(() => toggle.click());
  emit({ type: 'activity.tool.closed', callId: 'read', tool: 'read_file', status: 'success' }, 5000);
  emit({ type: 'activity.text.delta', text: 'The answer is ready.' }, 7000);
  answer = 'The answer is ready.';
  render();
  if (!toggle.textContent?.startsWith('Thought for 3s') || document.querySelector('.message-reasoning-content:not([hidden])')) throw new Error('The answer reopened or extended model thinking');
  live = false; render(); openTrace();
  if (!document.querySelector('.message-work-toggle')?.textContent?.startsWith('Thought for 3s') || !document.querySelector('.message-content')?.textContent?.includes(answer)) throw new Error('History lost the thought duration or answer');
  return { providerThoughtsCollapsed: true, expandedThoughtStreams: true, separateThoughtAndTools: true, frozenThoughtDuration: true };
};

let updateThought: (text: string, complete: boolean) => void;
(window as any).setThought = (count: number, live = false) => {
  const text = Array.from({ length: count }, (_, i) => `### Investigation ${i}\n\nReviewing the **current implementation** and how it changes the user prompt, tool result and transcript state. Check \`src/renderer/react/ChatTranscript.tsx\` and preserve links to [the source](https://example.com/source).\n\n\`\`\`typescript\nconst item${i} = { content: 'some value', sequence: ${i} };\nconsole.log(item${i});\n\`\`\`\n`).join('\n');
  let items: any[] = Array.from({ length: 100 }, (_, i) => i === 0
    ? { id: 'reasoning', type: 'reasoning', text, sequence: 1, startedAt: 1, completedAt: live ? undefined : 2 }
    : { id: `tool-${i}`, type: 'tool', tool: 'read_file', status: 'complete', argumentsJson: JSON.stringify({ path: `file${i}.ts` }), sequence: i + 1 });
  if (live) items = [...items.slice(1), { ...items[0], sequence: 101 }];
  const session: any = { id: `chat-${count}-${live}`, messages: [{ id: 'answer', sessionId: 'chat', role: 'assistant', content: '', status: live ? 'streaming' : 'stopped', createdAt: 1, updatedAt: 2 }] };
  const render = () => flushSync(() => root.render(<main className="main-pane react-main-pane"><ChatTranscript key={session.id} session={session} project={null} running={live} transcript={{ answer: { items, preview: '' } }} onInspectDiff={noop} onOpenLightbox={noop} /></main>));
  updateThought = (text, complete) => {
    items = items.map(item => item.type === 'reasoning' ? { ...item, text: item.text + text, completedAt: complete ? 2 : undefined } : item);
    render();
  };
  render();
  return text.length;
};
(window as any).runToggle = async () => {
  openTrace();
  const button = [...document.querySelectorAll<HTMLButtonElement>('.message-work-toggle')].find(button => /^(Thinking|Thought)/.test(button.textContent ?? ''))!;
  const longTasks: number[] = [];
  const observer = new PerformanceObserver((list) => longTasks.push(...list.getEntries().map(entry => entry.duration)));
  observer.observe({ type: 'longtask' });
  const gaps: number[] = [];
  let last = performance.now();
  const timer = setInterval(() => { const now = performance.now(); gaps.push(now - last); last = now; }, 10);
  const start = performance.now();
  button.click();
  const dispatchMs = performance.now() - start;
  const deadline = performance.now() + 20_000;
  while (!document.querySelector('.message-reasoning-content:not([hidden])') || document.querySelector('.message-reasoning-content')!.getAttribute('aria-busy') === 'true') {
    if (performance.now() > deadline) throw new Error('Reasoning render timed out');
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  document.querySelector('.messages')!.getBoundingClientRect();
  await new Promise(resolve => setTimeout(resolve, 30));
  const shownMs = performance.now() - start;
  await new Promise(resolve => setTimeout(resolve, 80));
  clearInterval(timer);
  observer.disconnect();
  const elements = document.querySelectorAll('*').length;
  button.click();
  // Finish this collapse before a separate profile starts timing the next open.
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return { dispatchMs, shownMs, maxGap: Math.max(...gaps), longTasks, elements };
};

(window as any).updateThought = (text: string, complete = false) => updateThought(text, complete);
(window as any).exerciseStreaming = async () => {
  const wait = async (predicate: () => boolean) => {
    const deadline = performance.now() + 20_000;
    while (!predicate()) {
      if (performance.now() > deadline) throw new Error('Reasoning update timed out');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  (window as any).setThought(200, true);
  openTrace();
  const toggle = [...document.querySelectorAll<HTMLButtonElement>('.message-work-toggle')].find(button => /^(Thinking|Thought)/.test(button.textContent ?? ''))!;
  toggle.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  toggle.click();
  await wait(() => toggle.getAttribute('aria-expanded') === 'false');
  await new Promise(resolve => setTimeout(resolve, 80));
  if (!document.querySelector('.message-reasoning-content[hidden]')) throw new Error('Collapsed thought became visible');
  toggle.click();
  await wait(() => document.querySelector('.message-reasoning-content')?.getAttribute('aria-busy') === 'false');
  const range = document.createRange();
  range.selectNodeContents(document.querySelector('.message-reasoning-content code')!);
  getSelection()!.removeAllRanges();
  getSelection()!.addRange(range);
  const selection = getSelection()!.toString();
  for (let index = 0; index < 80; index++) {
    updateThought(`\n\nAdditional guidance ${index}.`, false);
    if (index % 10 === 9) await new Promise(resolve => setTimeout(resolve, 0));
  }
  updateThought('\n\n## Final guidance\n\nUse `src/final.ts` and **retain formatting**.\n', true);
  await wait(() => document.querySelector('.message-reasoning-content')?.getAttribute('aria-busy') === 'false');
  const content = document.querySelector('.message-reasoning-content')!;
  if (!content.textContent?.includes('Additional guidance 79.')) throw new Error('Latest streamed content was lost');
  if (!content.querySelector('strong') || !content.querySelector('code[data-cuppet-project-file="src/final.ts"]')) throw new Error('Final markdown lost formatting or links');
  if (!content.querySelector('.md-code-copy')) throw new Error('Code copy buttons were lost');
  if (getSelection()!.toString() !== selection) throw new Error('Streaming replaced selected text');
  return { collapseWhileLoading: true, latestStreamedContent: true, finalFormatting: true, projectLinks: true, codeCopyButtons: true, retainedSelection: true };
};

(window as any).exerciseMarkdownTail = () => {
  const cases: [string, string, boolean][] = [
    ['<p>Text <code>src/app.ts</code> suffix</p>', '<p>Text <code>src/app.ts</code> suffix next &amp; &lt;tag&gt; 😀</p>', true],
    ['<div><pre><code>line one</code></pre></div>', '<div><pre><code>line one\nline two &lt;x&gt;\n</code></pre></div>', true],
    ['<ul><li>first</li><li>last</li></ul>', '<ul><li>first</li><li>last appended</li></ul>', true],
    ['<p>Before <strong>bold</strong></p>', '<p>Before <strong>bold</strong> &amp; <code>src/new.ts</code></p>', true],
    ['<p>**bold</p>', '<p><strong>bold</strong></p>', true],
    ['<p>longer</p>', '<p>short</p>', true],
    ['<p>https://exa</p>', '<p><a href="https://example.com">https://example.com</a></p>', true],
    ['<table><tbody><tr><td>one</td></tr></tbody></table>', '<table><tbody><tr><td>one</td></tr><tr><td>two</td></tr></tbody></table>', true],
    ['<p>Value</p>', '<p>Value &lt;script&gt;bad()&lt;/script&gt;</p>', true],
    ['<p>Heading</p>', '<h2>Heading</h2>', false],
    ['<p><code class="before">text</code></p>', '<p><code class="after">text</code></p>', false],
  ];
  for (const [previous, next, fast] of cases) {
    const node = document.createElement('div');
    node.innerHTML = previous;
    const existing = [...node.querySelectorAll('*')];
    const appended = appendMarkdownText(node, previous, next);
    if (appended !== fast) throw new Error('Unexpected mutable-tail update path');
    if (appended && !existing.every(element => node.contains(element))) throw new Error('Appending text replaced existing markup');
    if (!appended) node.innerHTML = next;
    const expected = document.createElement('div');
    expected.innerHTML = next;
    if (!node.isEqualNode(expected)) throw new Error('Mutable-tail update changed text or structure');
    node.innerHTML = previous;
    updateMarkdownTail(node, previous, next);
    if (!node.isEqualNode(expected)) throw new Error('Tail reconciliation changed text or structure');
  }
  const node = document.createElement('div');
  let previous = '<p>Selected prefix <code>src/old.ts</code> **up</p>';
  node.innerHTML = previous;
  document.body.appendChild(node);
  const code = node.querySelector('code');
  const range = document.createRange();
  range.setStart(node.querySelector('p')!.firstChild!, 0);
  range.setEnd(node.querySelector('p')!.firstChild!, 8);
  getSelection()!.removeAllRanges(); getSelection()!.addRange(range);
  for (const next of [
    '<p>Selected prefix <code>src/old.ts</code> <strong>update</strong> and `src/live</p>',
    '<p>Selected prefix <code>src/old.ts</code> <strong>update</strong> and <code>src/live.ts</code></p>',
  ]) {
    updateMarkdownTail(node, previous, next);
    const expected = document.createElement('div'); expected.innerHTML = next;
    if (!node.isEqualNode(expected) || node.querySelector('code') !== code || getSelection()!.toString() !== 'Selected') throw new Error('Partial formatting replaced the existing prefix');
    previous = next;
  }
  // Growing past a paragraph section boundary must preserve existing links and
  // selected text, and copied text must include sections outside the viewport.
  const response = document.createElement('article');
  response.className = 'message assistant message-preview';
  const responseContent = document.createElement('div');
  responseContent.className = 'message-content markdown-rendered';
  response.appendChild(responseContent);
  document.body.appendChild(response);
  responseContent.appendChild(node);
  node.className = 'markdown-block';
  let source = 'Selected prefix `src/old.ts` and **formatted text**. '.repeat(20);
  previous = renderMarkdown(source);
  node.innerHTML = previous;
  const retainedCode = node.querySelector('code');
  range.setStart(node.querySelector('p')!.firstChild!, 0);
  range.setEnd(node.querySelector('p')!.firstChild!, 8);
  getSelection()!.removeAllRanges(); getSelection()!.addRange(range);
  for (const delta of [' More text and [a link](https://example.com). '.repeat(180), ' More **format', 'ting** and `src/new.ts`.']) {
    source += delta;
    const next = renderMarkdown(source);
    updateMarkdownTail(node, previous, next);
    const expected = document.createElement('div'); expected.innerHTML = next;
    if (node.innerHTML !== expected.innerHTML || node.querySelector('code') !== retainedCode || getSelection()!.toString() !== 'Selected') throw new Error('Paragraph section growth replaced content or selection');
    response.classList.remove('message-preview');
    if (node.innerText.replace(/\s+/g, ' ').trim() !== expected.textContent!.replace(/\s+/g, ' ').trim()) throw new Error('Copying a long paragraph omitted offscreen sections');
    response.classList.add('message-preview');
    previous = next;
  }
  response.remove();
  return { tailCases: cases.length, escapedText: true, retainedNodes: true, partialFormatting: true, paragraphSections: true };
};

// Check intrinsic sizing in Chromium. A transcript must not become a horizontal scroller
// when one child needs more room, even with the workspace panels open.
(window as any).exerciseChatLayout = async () => {
  const previous = (window as any).cuppet;
  const long = 'VeryLongName'.repeat(32);
  const settings = { primary: { providerID: 'codex', modelID: long, variant: 'extra-high' }, savedProviderIDs: ['codex', 'kiro'] };
  (window as any).cuppet = {
    permissions: { autoSet: async () => {} },
    settings: {
      get: async () => settings,
      models: async () => ({ providerID: 'codex', available: true, models: [{ id: long, label: long, description: long }] }),
    },
  };
  const columns = (value: string) => '| ' + Array(48).fill(value).join(' | ') + ' |';
  const markdown = [
    '## ' + long, '[https://example.org/' + long + '](https://example.org)', '- `' + long + '`',
    '```js\nconst value = "' + long + '";\n```',
    [columns('heading'), columns('---'), columns('cell')].join('\n'),
  ].join('\n\n');
  const canvas = document.createElement('canvas');
  canvas.width = 1600;
  canvas.height = 900;
  const dataUrl = canvas.toDataURL();
  const sessionId = 'layout';
  const items = [
    { id: 'comment', type: 'reasoning', kind: 'commentary', sequence: 1, text: markdown, completedAt: 2 },
    { id: 'edit', type: 'tool', tool: 'workspace_edit', sequence: 2, status: 'complete',
      argumentsJson: JSON.stringify({ path: long + '.txt', old_text: 'before', new_text: 'after' }) },
    { id: 'tool', type: 'tool', tool: long, sequence: 3, status: 'complete', argumentsJson: JSON.stringify({ command: long }) },
    { id: 'thought', type: 'reasoning', sequence: 4, text: markdown, completedAt: 5 },
  ];
  const session = { id: sessionId, messages: [
    { id: 'prompt', role: 'user', sessionId, content: long, attachments: [{ name: long }, { name: 'large.png', dataUrl }] },
    { id: 'reply', role: 'assistant', sessionId, status: 'complete', content: markdown },
  ] };
  flushSync(() => root.render(<div className="app-shell react-app"><main className="main-pane react-main-pane">
    <ChatTranscript session={session as any} project={null} running={false} transcript={{ reply: { items: items as any, preview: '' } }}
      onInspectDiff={noop} onOpenLightbox={noop} />
    <ChatComposer session={session as any} project={null} draft={null} mode="build" activeMode="orchestrate"
      running={false} commands={[]} activity={[]} onOpenLightbox={noop} onModeChange={noop}
      onStop={noop} onSend={async () => ({ clear: false })} />
  </main></div>));
  openTrace();
  for (const button of document.querySelectorAll<HTMLButtonElement>('.message-work-toggle')) flushSync(() => button.click());
  for (const button of document.querySelectorAll<HTMLButtonElement>('.thread-tool-summary')) flushSync(() => button.click());
  const attachment = document.querySelector<HTMLImageElement>('.message-image-thumb-btn img')!;
  attachment.scrollIntoView();
  await attachment.decode();
  const deadline = performance.now() + 5000;
  while (!document.querySelector('.message-reasoning-content pre') || !document.querySelector('.turn-diff-card')) {
    if (performance.now() > deadline) throw new Error('Missing expanded activity or diff: ' + document.querySelector('.assistant')?.textContent?.slice(-300));
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const shell = document.querySelector<HTMLElement>('.react-app')!;
  const prompt = document.querySelector<HTMLTextAreaElement>('.composer textarea')!;
  flushSync(() => prompt.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })));
  if (!document.querySelector('.composer-attachment')) throw new Error('Attachment recall failed');
  if (document.querySelector('.model-picker-name')?.textContent !== long || !document.querySelector('.model-picker-effort')) {
    throw new Error('Expected long model name and effort');
  }
  const issues: string[] = [];
  const widths = [274, 320, 380, 540, 1100];
  for (const width of widths) {
    shell.style.width = width + 'px';
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    for (const element of document.querySelectorAll<HTMLElement>(
      '.react-main-pane, .messages, .message, .message-content, .message-image-thumb-btn, .message-trace, .message-work, .thread-tool-row, .thread-tool-detail, .turn-diff-card, .markdown-block, ' +
      '.react-composer-wrap, .react-composer, .react-composer-actions, .model-picker, .model-picker-trigger'
    )) {
      if (element.scrollWidth > element.clientWidth + 1) issues.push(width + ' ' + element.className + ' ' + element.scrollWidth + ' > ' + element.clientWidth);
    }
    const attachments = document.querySelector<HTMLElement>('.composer-attachments')!;
    if (attachments.clientWidth < 80) issues.push(width + ' no room for attachments: ' + attachments.clientWidth);
    if (document.querySelector('.turn-diff-card')!.getBoundingClientRect().height > 60) issues.push(width + ' oversized file preview');
    const bar = document.querySelector('.react-composer-actions')!.getBoundingClientRect();
    for (const selector of ['.composer-attach-button', '.composer-mode-trigger', '.platform-picker', '.model-picker-trigger', '.send-button']) {
      const rect = document.querySelector(selector)!.getBoundingClientRect();
      if (!rect.width || rect.left < bar.left - 1 || rect.right > bar.right + 1) issues.push(width + ' overflow on ' + selector);
    }
    if (document.querySelector('.model-picker-name')!.getBoundingClientRect().width < 32) issues.push(width + ' missing model name');
    for (const selector of ['.composer-mode-picker', '.platform-picker', '.model-picker']) {
      const picker = document.querySelector(selector)!;
      const trigger = picker.querySelector('button')!;
      flushSync(() => trigger.click());
      const menu = picker.querySelector<HTMLElement>('[role="listbox"]')!;
      const rect = menu.getBoundingClientRect();
      const pane = document.querySelector('.react-main-pane')!.getBoundingClientRect();
      if (rect.left < pane.left || rect.right > pane.right || menu.scrollWidth > menu.clientWidth + 1) {
        issues.push(width + ' overflowing menu on ' + selector);
      }
      flushSync(() => trigger.click());
    }
    for (const selector of ['.assistant > .message-content pre', '.assistant > .message-content .md-table-wrap']) {
      const node = document.querySelector<HTMLElement>(selector)!;
      node.scrollLeft = 20;
      if (!node.scrollLeft) issues.push(width + ' no local scrolling on ' + selector);
    }
  }
  // The composer can be very narrow even on a wide display when both panels are open.
  const queue = [{ id: 'queued', params: { text: long, attachments: Array(8).fill({ name: 'shot.png', dataUrl }) } }];
  const question = { id: 'question', questions: [{ header: 'File', question: long, options: [{ label: long, description: long }] }] };
  flushSync(() => root.render(<div className="app-shell react-app" style={{ width: 274 }}><main className="main-pane react-main-pane">
    <div />
    <ChatComposer session={session as any} project={null} draft={null} mode="build" activeMode="orchestrate"
      running commands={[]} activity={[]} queuedTurns={queue as any} question={question as any}
      onOpenLightbox={noop} onModeChange={noop} onStop={noop} onSend={async () => ({ clear: false })} />
  </main></div>));
  for (const selector of ['.queued-turn-copy', '.queued-turn-bar', '.question-inline-bar', '.question-inline-body', '.react-composer-wrap', '.react-main-pane']) {
    const element = document.querySelector<HTMLElement>(selector)!;
    if (element.scrollWidth > element.clientWidth + 1) issues.push(selector + ' ' + element.scrollWidth + ' > ' + element.clientWidth);
  }
  if (document.querySelector('.send-button')!.getBoundingClientRect().bottom > window.innerHeight) {
    issues.push('Wrapping a long question pushed the composer out of view');
  }
  if (window.innerWidth > 860) {
    // Both panels at their largest allowed widths used to squeeze chat down to 140px.
    flushSync(() => root.render(<div className="cuppet-shell-header">
      <div className="app-shell react-app workspace-panel-open">
        <aside className="sidebar react-sidebar" style={{ '--sidebar-width': '420px' } as React.CSSProperties} />
        <main className="main-pane react-main-pane" />
        <aside className="workspace-panel" style={{ width: window.innerWidth - 560 }} />
      </div>
    </div>));
    const sidebar = document.querySelector('.react-sidebar')!.getBoundingClientRect();
    const chat = document.querySelector('.react-main-pane')!.getBoundingClientRect();
    const panel = document.querySelector('.workspace-panel')!.getBoundingClientRect();
    if (chat.width < 274 || sidebar.right > chat.left || chat.right > panel.left || panel.right > window.innerWidth) {
      issues.push('Side panels overlap chat or leave too little room');
    }
  }
  // Exercise the actual chat and picker subscription, including a slow initial IPC reply.
  const initial = Promise.withResolvers();
  let notify: (state: unknown) => void;
  const idle = { enabled: true, ready: true, images: false, sharing: '', activity: null };
  const live = { ...idle, sharing: 'Finder · private title', activity: { sessionId: 'owner', appName: 'Finder', observeOnly: false } };
  const disabled = { ...idle, enabled: false, accessibility: false, screen: false };
  const sends: string[] = [];
  const requests: boolean[] = [];
  Object.assign(window.cuppet, {
    onEvent: () => noop,
    desktop: {
      state: () => initial.promise,
      status: async () => disabled,
      permission: async (screen: boolean) => { requests.push(screen); return disabled; },
      onState: (listener: typeof notify) => { notify = listener; return noop; },
      stop: async () => notify(idle),
    },
  });
  const showChat = (id: string, running = true) => flushSync(() => root.render(
    <div className="app-shell react-app" style={{ width: 320 }}>
      <ChatPane session={{ id, messages: [{ id, sessionId: id, role: 'assistant', status: 'streaming', content: '' }] } as any}
        project={null} draft={null} mode="build" activeMode="build" running={running} commands={[]} activity={[]}
        onModeChange={noop} onStop={noop} onSend={async text => { sends.push(text); return { clear: true }; }} />
    </div>
  ));
  const status = () => document.querySelector<HTMLElement>('.computer-use-status');
  showChat('owner');
  flushSync(() => notify(live));
  if (!status()?.textContent?.includes('Using Finder') || status()?.textContent?.includes('private title')) throw new Error('Missing or unsafe computer use status');
  showChat('other');
  if (status()) throw new Error('Computer use appeared in another chat');
  showChat('owner');
  flushSync(() => notify({ ...live, activity: { ...live.activity, appName: long } }));
  const row = status()!;
  if (row.scrollWidth > row.clientWidth || row.getBoundingClientRect().right > 320) throw new Error('Computer use overflowed narrow chat');
  flushSync(() => document.querySelector<HTMLButtonElement>('.desktop-stop')!.click());
  initial.resolve(live);
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (status() || document.querySelector('.desktop-stop')) throw new Error('Late state revived stopped desktop use');
  // The disabled integration's permission controls sit inside the chat form.
  // Exercise native button defaults in Chromium, including the real send callback.
  showChat('draft', false);
  flushSync(() => notify(disabled));
  const draft = document.querySelector<HTMLTextAreaElement>('.composer textarea')!;
  const text = 'Unsent Safari draft';
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(draft, text);
  flushSync(() => draft.dispatchEvent(new Event('input', { bubbles: true })));
  flushSync(() => document.querySelector<HTMLButtonElement>('.desktop-suggestion')!.click());
  const picker = document.querySelector<HTMLDialogElement>('dialog.desktop-picker')!;
  const until = performance.now() + 3000;
  while (picker.querySelectorAll('.desktop-permissions button').length < 3) {
    if (performance.now() > until) throw new Error('Missing desktop permission controls');
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
  for (const button of picker.querySelectorAll<HTMLButtonElement>('.desktop-permissions button')) {
    flushSync(() => button.click());
    if (sends.length || draft.value !== text || !picker.open) throw new Error(button.textContent + ' submitted or cleared the draft');
  }
  if (requests.join() !== 'false,true') throw new Error('Desktop permissions were not requested');
  picker.close();
  flushSync(() => document.querySelector<HTMLButtonElement>('.composer [aria-label="Send"]')!.click());
  if (sends.length !== 1 || sends[0] !== text) throw new Error('Explicit Send did not deliver the preserved draft once');
  flushSync(() => root.render(null));
  (window as any).cuppet = previous;
  if (issues.length) throw new Error('Chat overflow: ' + issues.join(', '));
  return { boundedChatWidths: widths, computerUse: true, desktopDraftPreserved: true };
};

(window as any).exerciseScreenshots = async () => {
  const id = 'capture-timeline';
  localStorage.removeItem('cuppet.desktop.trace.' + id);
  const canvas = document.createElement('canvas');
  canvas.width = 1920;
  canvas.height = 1080;
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#ccdfef';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#174365';
  context.fillRect(0, 0, canvas.width, 130);
  const wide = canvas.toDataURL();
  canvas.width = 480;
  canvas.height = 1200;
  context.fillStyle = '#ccdfef';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#174365';
  context.fillRect(0, 0, canvas.width, 80);
  const tall = canvas.toDataURL();
  let opened = '';
  let attempts = 0;
  const previous = (window as any).cuppet;
  (window as any).cuppet = { sessions: { toolImage: async (session: string, execution: string, index: number) => {
    if (session !== id || execution !== 'capture') throw new Error('Incorrect image request');
    if (index === 1 && !attempts++) return null;
    return { dataUrl: index ? tall : wide };
  } } };
  const items: any[] = [
    { type: 'reasoning', id: 'before', kind: 'commentary', text: 'Inspecting the page.', sequence: 1, completedAt: 2 },
    { type: 'tool', id: 'capture', executionId: 'capture', tool: 'browser_observe', argumentsJson: '{}', status: 'complete', sequence: 2, imageSequence: 3, imageCount: 2 },
  ];
  const render = (live: boolean) => flushSync(() => root.render(<div className="app-shell react-app"><main className="main-pane react-main-pane">
    <ChatTranscript session={{ id, messages: [{ id, sessionId: id, role: 'assistant', content: live ? '' : 'Final response', status: live ? 'streaming' : 'complete' }] } as any}
      project={null} running={live} transcript={{ [id]: { items: [...items], preview: '' } }}
      onInspectDiff={noop} onOpenLightbox={image => { opened = image.src; }} />
  </main></div>));
  const wait = async (condition: () => boolean) => {
    const deadline = performance.now() + 5000;
    while (!condition()) {
      if (performance.now() > deadline) throw new Error('Screenshot loading or retry timed out');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  try {
    render(true);
    const buttons = document.querySelectorAll<HTMLButtonElement>('.message-trace .tool-screenshot');
    if (buttons.length !== 2) throw new Error('Screenshots should be visible inline without expanding tool details');
    await wait(() => Boolean(buttons[0].querySelector('img')?.naturalWidth && buttons[1].querySelector('[role="alert"]')));
    buttons[0].click();
    if (opened !== wide) throw new Error('The full screenshot did not open');
    buttons[1].click();
    await wait(() => Boolean(buttons[1].querySelector('img')?.naturalWidth));
    if (opened !== tall || attempts !== 2) throw new Error('Retry failed to open the correct image');
    for (const button of buttons) {
      const { width, height } = button.getBoundingClientRect();
      const img = button.querySelector('img')!;
      if (!width || !height || width > 120 || height > 80 || Math.abs(width / height - img.naturalWidth / img.naturalHeight) > 0.03) {
        throw new Error('Oversized or distorted screenshot: ' + width + 'x' + height);
      }
    }
    items.push({ type: 'reasoning', id: 'after', kind: 'commentary', text: 'The page loaded.', sequence: 4, completedAt: 5 });
    render(true);
    const checkOrder = () => {
      const row = document.querySelector<HTMLElement>('.message-trace > .tool-screenshots');
      if (!row?.previousElementSibling?.matches('.message-work') || !row.nextElementSibling?.matches('.message-commentary') ||
          row.offsetWidth > 250 || document.querySelectorAll('.tool-screenshot').length !== 2) throw new Error('Incorrect screenshot placement or size');
    };
    checkOrder();
    if (!buttons[0].isConnected) throw new Error('Streaming replaced an earlier screenshot');
    render(false);
    if (document.querySelector('.tool-screenshot') || !document.querySelector('.message-cuppet-toggle')?.textContent?.includes('2 screenshots') ||
        !document.querySelector('.assistant > .message-content')?.textContent?.includes('Final response')) throw new Error('Screenshots should fold with finished activity');
    openTrace();
    checkOrder();
    return { inlineScreenshots: true, fullSizeRetry: true };
  } finally {
    (window as any).cuppet = previous;
  }
};
