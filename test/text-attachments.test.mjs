import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { validateAttachments, validateCommandInput } from '../src/main/command-input.mjs';
import { commandFingerprint } from '../src/runtime/command-receipts.mjs';
import { queueSafeSendParams, rehydrateQueuedSendParams } from '../src/runtime/queued-send.mjs';
import { RuntimeService } from '../src/runtime/service.mjs';
import { MAX_ATTACHMENT_TEXT_BYTES } from '../src/shared/attachment-text.mjs';

const document = {
  name: 'workflow.md',
  mime: 'text/markdown',
  text: '  # Workspace workflow\n\nUse the Files and Changes tabs — preserve every step.\n',
};
const image = { name: 'view.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AQID' };
const provider = { providerID: 'openai', primary: { providerID: 'openai', modelID: 'fixture' } };

test('send, steer, and the durable queue preserve complete document text beside images', () => {
  const attachments = [document, image];
  assert.deepEqual(validateAttachments(attachments), attachments);
  assert.deepEqual(validateCommandInput({ text: 'Review', attachments }, 'cuppet.steer.interrupt').attachments, attachments);
  const queued = queueSafeSendParams({ sessionId: 's1', text: 'Review', attachments, provider });
  const hydrated = rehydrateQueuedSendParams(JSON.parse(JSON.stringify(queued)), provider);
  assert.deepEqual(hydrated.attachments, attachments);
});

test('byte limits and malformed text fail explicitly without reducing a document to metadata', () => {
  const boundary = { name: 'limit.md', text: 'é'.repeat(MAX_ATTACHMENT_TEXT_BYTES / 2) };
  assert.deepEqual(validateAttachments([boundary]), [boundary]);
  const oversized = [boundary, { name: 'extra.md', text: 'x' }];
  assert.throws(() => validateAttachments(oversized), /256 KiB/);
  assert.throws(() => queueSafeSendParams({ attachments: oversized, provider }), /256 KiB/);
  assert.throws(() => validateAttachments([{ ...document, text: 'invalid\0text' }]), /valid text/);
  assert.throws(() => validateAttachments([{ ...document, text: 0 }]), /valid text/);
  assert.equal(validateAttachments([{ name: 'empty.md', text: '' }])[0].text, '');
  assert.deepEqual(queueSafeSendParams({
    attachments: [{ ...document, mime: 'text/markdown; charset=utf-8' }], provider,
  }).attachments, [{ name: document.name, text: document.text }]);
});

test('the same send id cannot be reused for another file body with the same metadata', () => {
  const request = { sessionId: 's1', text: 'Review', attachments: [{ ...document, text: 'First' }] };
  const changed = { ...request, attachments: [{ ...request.attachments[0], text: 'Other' }] };
  assert.notEqual(commandFingerprint('session.send', request), commandFingerprint('session.send', changed));
});

test('PE3 handoff delivers full text to the provider while desktop history keeps file metadata', async (t) => {
  const { runtime, path, traces, events, send } = await fixture(t);
  const root = join(path, 'project');
  await mkdir(root);
  const project = await runtime.handle('project.add-local', { path: root, name: 'Fixture' });
  const source = await runtime.handle('session.create', { projectId: project.id });
  await send(source.id, 'Implement auth in src/auth.ts', []);
  const prompt = 'New task: implement billing in src/billing.ts';
  const accepted = await send(source.id, prompt, validateAttachments([document, image]));
  assert.equal(accepted.pe3.action, 'create');
  assert.notEqual(accepted.sessionId, source.id);
  const modelMessage = traces.findLast((history) => history.some((message) => message.content?.startsWith(prompt)))
    .findLast((message) => message.role === 'user');
  assert.ok(modelMessage.content.includes(document.text));
  assert.ok(modelMessage.content.includes(document.name));
  assert.deepEqual(modelMessage.imageAttachments, [image]);
  assert.equal(JSON.stringify(accepted.pe3).includes(document.text), false);

  const history = await runtime.handle('session.get', { sessionId: accepted.sessionId });
  const saved = history.messages.find((message) => message.role === 'user');
  const event = events.find((entry) => entry.type === 'message.created' && entry.message.id === saved.id);
  assert.equal(event.message.attachments[0].text, undefined);
  assert.equal(event.message.attachments[0].hasText, true);
  assert.equal(saved.content, prompt);
  assert.deepEqual(saved.attachments[0], { name: document.name, mime: document.mime, hasText: true });
  const loaded = await runtime.handle('session.attachment', { sessionId: accepted.sessionId, messageId: saved.id, index: 0 });
  assert.deepEqual(loaded, document);
});

test('provider-owned prompt assembly receives document text in a projectless turn and on follow-up', async (t) => {
  const { runtime, traces, send } = await fixture(t);
  const session = await runtime.handle('session.create');
  const config = { providerID: 'claude-code' };
  await send(session.id, 'Review this plan', [document], config);
  await send(session.id, 'Revisit the plan', [], config);
  const messages = traces.findLast((history) => history.some((message) => message.content === 'Revisit the plan'));
  assert.ok(messages.some((message) => message.role === 'user' && message.content.includes(document.text)));
});

async function fixture(t) {
  const path = await mkdtemp(join(process.cwd(), '.text-attachment-test-'));
  const traces = [];
  const events = [];
  const runtime = new RuntimeService({
    databasePath: join(path, 'db.sqlite3'),
    dataDir: join(path, 'runtime'),
    emit: (event) => events.push(event),
    providerFactory: () => ({
      async stream(messages, { onDelta }) {
        traces.push(messages);
        await onDelta('done');
        return { text: 'done' };
      },
    }),
  });
  t.after(async () => {
    await runtime.close();
    await rm(path, { recursive: true, force: true });
  });
  const send = async (sessionId, text, attachments, config = provider) => {
    const accepted = await runtime.handle('session.send', { sessionId, text, attachments, provider: config });
    const deadline = Date.now() + 3000;
    while (!events.some((event) => event.type === 'run.finished' && event.messageId === accepted.messageId)) {
      if (Date.now() >= deadline) throw new Error('The attachment fixture did not finish its turn.');
      await delay(10);
    }
    return accepted;
  };
  return { runtime, path, traces, events, send };
}
