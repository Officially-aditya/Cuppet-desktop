import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { workWords } from '../src/renderer/react/trace-presentation.ts';
import { hydrateTranscript, mergeTranscriptState, reduceTranscriptEvent } from '../src/renderer/react/chat-transcript.ts';
import { AcpActivityNormalizer } from '../src/runtime/providers/transports/acp/acp-activity.mjs';
import { loadModule } from './helpers/load-tsx.mjs';

const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const parsed = [];
const { ChatTranscript } = loadModule(new URL('../src/renderer/react/ChatTranscript.tsx', import.meta.url).pathname, {
  './markdown': {
    renderMarkdown: (value) => { parsed.push(value); return value; },
  },
  './DiffViewerModal': { CopyIcon: () => null, CheckIcon: () => null },
  './brand': { CUPPET_LOGO_URL: 'logo.png' },
  './reasoning-renderer': { createReasoningRenderer: () => assert.fail('Server rendering must not start a worker') },
});
const render = (props) => renderToStaticMarkup(React.createElement(ChatTranscript, {
  session: null, project: null, running: false, transcript: {}, onInspectDiff() {}, onOpenLightbox() {}, ...props,
}));
const attachments = [{ name: 'shot.png', dataUrl: 'data:image/png;base64,AAAA' }, { name: 'notes.txt' }];
const message = (id, role, content, status = 'complete') => ({ id, sessionId: 's1', role, content, status, attachments: role === 'user' ? attachments : [] });

test('history exposes earlier messages while unloaded conversations show a skeleton', () => {
  const session = { id: 's1', messages: [message('u1', 'user', 'hello')], history: { hasMore: true, beforeSequence: 50 } };
  assert.match(render({ session }), /Show earlier messages/);
  const loading = render({ session, loading: true });
  assert.match(loading, /Loading conversation/);
  assert.doesNotMatch(loading, /Show earlier messages|empty-state/);
  assert.doesNotMatch(render({ session: { ...session, history: { hasMore: false, beforeSequence: 1 } } }), /Show earlier messages/);
});

test('only the latest rate-limited response has a Continue button, gated by its reset', () => {
  const failed = { ...message('a1', 'assistant', 'Partial answer', 'error'), rateLimit: { message: 'Codex paused this turn.', retryAt: Date.now() + 60_000 } };
  const renderPause = (messages, options = {}) => render({
    session: { id: 's1', messages }, onContinue: async () => {}, ...options,
  });
  const waiting = renderPause([failed]);
  assert.match(waiting, /Partial answer/);
  assert.match(waiting, /Rate limit reached/);
  assert.match(waiting, /<time dateTime=/i);
  assert.match(waiting, /<button[^>]*aria-describedby="rate-limit-a1"[^>]*disabled[^>]*>Continue<\/button>/);
  for (const retryAt of [null, Date.now() - 1]) {
    const html = renderPause([{ ...failed, rateLimit: { ...failed.rateLimit, retryAt } }]);
    assert.match(html, /<button[^>]*aria-describedby="rate-limit-a1"[^>]*>Continue<\/button>/);
    assert.doesNotMatch(html, /\bdisabled/);
  }
  assert.doesNotMatch(renderPause([failed, message('a2', 'assistant', 'New answer')]), />Continue<\/button>/);
  assert.doesNotMatch(renderPause([failed], { session: { id: 's1', archivedAt: 1, messages: [failed] } }), />Continue<\/button>/);
});

test('confirmed and pending prompts show file chips and image previews in history', () => {
  for (const pending of [false, true]) {
    const html = render(pending ? {
      session: { id: 's1', messages: [] },
      pending: [{ id: 'pending_1', sessionId: 's1', kind: 'steer', content: 'review these', attachments, afterSequence: 0 }],
    } : { session: { id: 's1', messages: [message('u1', 'user', 'review these')] } });
    assert.match(html, /review these/);
    assert.match(html, /message-attachment-name[^>]*>notes.txt/);
    assert.match(html, /src="data:image\/png;base64,AAAA"/);
    assert.doesNotMatch(html, /empty-state/);
    if (pending) assert.match(html, /Adding to the current turn/);
  }
});

test('an earlier completed answer stays above the next prompt before its response starts', () => {
  const html = render({ running: true, session: { id: 's1', messages: [
    message('u1', 'user', 'first question'), message('a1', 'assistant', 'first answer'), message('u2', 'user', 'second question'),
  ] } });
  assert.ok(html.indexOf('first answer') < html.indexOf('second question'));
  assert.doesNotMatch(html, /message-preview/);
});

test('steered history and the live response retain their conversation order', () => {
  const html = render({ running: true, session: { id: 's1', messages: [
    message('u1', 'user', 'original task'), message('a1', 'assistant', 'first answer'),
    message('u2', 'user', 'additional guidance'), message('a2', 'assistant', 'continuing now', 'streaming'),
  ] } });
  // Streaming content is rendered by the worker after mount; its message shell keeps its place.
  const order = ['original task', 'first answer', 'additional guidance', 'data-message-id="a2"'].map((text) => html.indexOf(text));
  assert.ok(order.every((index) => index >= 0));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal((html.match(/message-preview/g) ?? []).length, 1);
});

test('a long tool loop does not parse any collapsed thinking content', () => {
  parsed.length = 0;
  const items = Array.from({ length: 100 }, (_, i) => i % 2 === 0
    ? { id: `r${i}`, type: 'reasoning', text: `Thought ${i} `.repeat(500), sequence: i, startedAt: 1, completedAt: 2 }
    : { id: `t${i}`, type: 'tool', tool: 'read_file', status: 'complete', argumentsJson: '{"path":"a.ts"}', sequence: i });
  const html = render({ running: true, session: { id: 's1', messages: [message('a1', 'assistant', '', 'streaming')] }, transcript: { a1: { items } } });
  assert.equal((html.match(/message-reasoning-toggle/g) ?? []).length, 0);
  assert.match(html, /message-cuppet-toggle[^>]*aria-expanded="true"/);
  assert.match(html, /Thought for 1s/);
  assert.match(html, /title="Read a.ts"/);
  assert.equal(parsed.some((value) => value.includes('Thought')), false);
  assert.doesNotMatch(html, /message-reasoning-content|trace-card/);
});

test('live work disclosures hide reasoning and tools but expose failures', () => {
  const html = render({ running: true, session: { id: 's1', messages: [message('a1', 'assistant', '', 'streaming')] }, transcript: {
    a1: { items: [
      { id: 'r', type: 'reasoning', text: '**Checking the fix**\nHidden detailed thought.', sequence: 1 },
      { id: 'read', type: 'tool', tool: 'read_file', argumentsJson: '{"path":"a.ts"}', status: 'complete', sequence: 2 },
      { id: 'cmd', type: 'tool', tool: 'bash', argumentsJson: '{"command":"npm test"}', status: 'error', sequence: 3 },
    ] },
  } });
  assert.doesNotMatch(html, /Checking the fix/);
  assert.match(html, /Command failed: npm test/);
  assert.match(html, /trace-failure-count[^>]*>1<!-- --> failed|trace-failure-count[^>]*>1 failed/);
  assert.doesNotMatch(html, /Hidden detailed thought|thread-tool-row/);
});

test('live computer use is visible only in the owning chat and escapes the native app name', () => {
  const desktopActivity = { sessionId: 's1', appName: 'File Manager', observeOnly: false };
  const props = { session: { id: 's1', messages: [message('a1', 'assistant', '', 'streaming')] }, running: true, desktopActivity };
  const live = render(props);
  assert.match(live, /role="status"[^>]*>.*Computer use.*Using File Manager/);
  assert.equal((live.match(/Computer use/g) ?? []).length, 1);
  assert.match(render({ ...props, desktopActivity: { ...desktopActivity, observeOnly: true, appName: '<Safari>' } }), /Viewing &lt;Safari&gt;/);
  assert.match(render({ ...props, desktopActivity: { ...desktopActivity, appName: '' } }), /Using the shared window/);
  assert.match(render({ ...props, session: { id: 's1', messages: [] } }), /Using File Manager/);
  for (const change of [{ running: false }, { desktopActivity: null }, { session: { id: 's2', messages: [] } }, { session: null }]) {
    assert.doesNotMatch(render({ ...props, ...change }), /Computer use|File Manager/);
  }
});

test('a response waiting for its first event shows the live elapsed indicator', () => {
  const html = render({ running: true, session: { id: 's1', messages: [message('a1', 'assistant', '', 'streaming')] } });
  assert.ok(html.includes(workWords('a1').active + ' for '));
  assert.match(html, /message-cuppet-toggle[^>]*aria-expanded="true"/);
});

test('finished cards show stable duration and stopped turns say Stopped after', () => {
  for (const [status, label] of [['complete', workWords('a1').done + ' for 12s'], ['stopped', 'Stopped after 12s'], ['interrupted', 'Stopped after 12s']]) {
    const html = render({ session: { id: 's1', messages: [{ ...message('a1', 'assistant', 'Final answer', status), createdAt: 1000, updatedAt: 13000 }] },
      transcript: { a1: { items: [{ id: 'r', type: 'reasoning', text: 'Detailed thought.', sequence: 1 }] } } });
    assert.ok(html.includes(label));
    assert.match(html, /Final answer/);
    assert.doesNotMatch(html, /Detailed thought/);
  }
});

test('progress text and collapsed work intervals stay in chronological order', () => {
  const html = render({ running: true, session: { id: 's1', messages: [message('a1', 'assistant', '', 'streaming')] }, transcript: { a1: { items: [
    { id: 'first', type: 'reasoning', kind: 'commentary', text: 'Some previous text', sequence: 1, completedAt: 100 },
    { id: 'read', type: 'tool', tool: 'read_file', argumentsJson: '{"path":"secret-tool-target.ts"}', status: 'complete', sequence: 2 },
    { id: 'next', type: 'reasoning', kind: 'commentary', text: 'This should be done like this', sequence: 3, completedAt: 200 },
    { id: 'thinking', type: 'reasoning', text: 'Private reasoning', sequence: 4 },
  ] } } });
  const positions = ['Some previous text', '>' + workWords('work-a1-read').done + ' for ', 'This should be done like this', '>Thinking for '].map(text => html.indexOf(text));
  assert.ok(positions.every(index => index >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.equal((html.match(/message-work-toggle/g) ?? []).length, 2);
  assert.match(html, /Read secret-tool-target\.ts/);
  assert.doesNotMatch(html, /Private reasoning|trace-card|thread-tool-row/);
});

test('Kiro compaction status replaces its progress label and is visible after reopening the chat', () => {
  const normalizer = new AcpActivityNormalizer();
  const row = (sequence, kiro) => ({
    messageId: 'a1', source: 'provider', sequence,
    activity: normalizer.normalize({ sessionUpdate: 'session_info_update', _meta: { kiro } }),
  });
  const start = row(1, { kind: 'summarization_started' });
  const view = (rows, running) => render({
    running,
    session: { id: 's1', messages: [message('a1', 'assistant', running ? '' : 'Final answer', running ? 'streaming' : 'complete')] },
    transcript: hydrateTranscript(rows),
  });
  assert.match(view([start], true), /Compacting context…/);
  assert.doesNotMatch(view([start], false), /Compacting context/);
  const completed = row(2, { kind: 'summarization_completed', conversationSummary: 'Internal checkpoint' });
  for (const running of [true, false]) {
    const html = view([start, completed], running);
    assert.equal((html.match(/Context compacted/g) ?? []).length, 1);
    assert.doesNotMatch(html, /Compacting context|Internal checkpoint/);
  }
  const merged = mergeTranscriptState(hydrateTranscript([start]), hydrateTranscript([start, completed]));
  assert.equal(merged.a1.compaction.text, 'Context compacted');
  assert.match(view([start, row(2, { kind: 'summarization_failed', reason: 'error' })], false), /Context compaction failed/);
});

test('saved Kiro context-gatherer output stays out of the trace even after its tool row is trimmed', () => {
  const report = '<result> <answer>Large child report</answer> <search_summary>Internal search summary</search_summary> <relevant_files></relevant_files> <relevant_file_ranking></relevant_file_ranking> </result>';
  const row = (sequence, activity) => ({ messageId: 'a1', source: 'provider', sequence, activity });
  const commentary = row(2, { type: 'activity.reasoning.delta', kind: 'commentary', text: `Parent commentary <result>example</result>\n\n${report}`, completedAt: 200 });
  const tool = row(1, { type: 'activity.tool.closed', callId: 't', tool: 'Sub-agent: context-gatherer', argumentsJson: '{}', status: 'success', details: 'Search findings' });
  const view = (rows) => render({
    running: true,
    session: { id: 's1', messages: [message('a1', 'assistant', '', 'streaming')] },
    transcript: hydrateTranscript(rows),
  });
  assert.match(view([tool, commentary]), /Context Gatherer/);
  const moreTools = Array.from({ length: 119 }, (_, index) => row(index + 3, {
    type: 'activity.tool.closed', callId: `read-${index}`, tool: 'read_file', status: 'success',
  }));
  const html = view([tool, commentary, ...moreTools]);
  assert.match(html, /Parent commentary <result>example<\/result>/);
  assert.doesNotMatch(html, /Context Gatherer|Large child report|Internal search summary|Context compacted/);
});

test('the elapsed indicator also covers the gap before an assistant message exists and clears when idle', () => {
  const session = { id: 's1', messages: [{ ...message('u1', 'user', 'Start'), createdAt: Date.now() - 12000 }] };
  const live = render({ session, running: true });
  assert.match(live, /message-run-status/);
  assert.ok(live.includes(workWords('u1').active + ' for 12s'));
  assert.doesNotMatch(render({ session, running: false }), /message-run-status/);
});

test('OpenCode ACP thoughts stay hidden and become timed thoughts before the turn finishes', () => {
  const normalizer = new AcpActivityNormalizer();
  let transcript = {};
  let sequence = 0;
  const emit = (update, createdAt) => {
    transcript = reduceTranscriptEvent(transcript, { type: 'runtime.activity', source: 'provider', messageId: 'a1', sequence: ++sequence, createdAt, activity: normalizer.normalize(update) });
  };
  const props = () => ({ running: true, session: { id: 's1', messages: [message('a1', 'assistant', '', 'streaming')] }, transcript });
  emit({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Internal model reasoning ' } }, 1000);
  emit({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'continues here.' } }, 2000);
  parsed.length = 0;
  let html = render(props());
  assert.equal((html.match(/message-work-toggle/g) ?? []).length, 1);
  assert.match(html, /Thinking for /);
  assert.doesNotMatch(html, /Internal model reasoning|continues here|message-commentary|message-reasoning-content/);
  assert.equal(parsed.length, 0, 'collapsed thoughts must not start parsing their content');

  emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Here is the answer.' } }, 4000);
  html = render(props());
  assert.match(html, /Thought for 3s/);
  assert.doesNotMatch(html, /Thinking for |Internal model reasoning/);

  emit({ sessionUpdate: 'tool_call', toolCallId: 'read', title: 'read_file', status: 'in_progress', rawInput: { path: 'a.ts' } }, 6000);
  html = render(props());
  assert.equal((html.match(/message-work-toggle/g) ?? []).length, 2, 'tools cannot absorb the Thought disclosure');
  assert.match(html, /Thought for 3s/);
  assert.doesNotMatch(html, /Internal model reasoning|continues here/);
});
