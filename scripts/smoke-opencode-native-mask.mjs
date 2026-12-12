// Exercise the actual OpenCode 2 ACP binary with a private home and an offline model.
// node scripts/smoke-opencode-native-mask.mjs [CUPPET_OPENCODE_BIN via environment]
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeTstManager } from '../src/runtime/runtime-tst-manager.mjs';
import { MutationJournal } from '../src/runtime/mutation-journal.mjs';
import { TstBatchEditManager } from '../src/runtime/tst-edit-batches.mjs';
import { ProjectWriter } from '../src/runtime/project-writer.mjs';
import { JournaledToolRuntime } from '../src/runtime/journaled-tool-runtime.mjs';
import { AcpProviderAdapter } from '../src/runtime/providers/backends/acp.mjs';
import { ProviderRuntimeManager } from '../src/runtime/providers/runtime-manager.mjs';

const cliCommand = process.env.CUPPET_OPENCODE_BIN || 'opencode';
const reportDir = process.env.CUPPET_OPENCODE_SMOKE_OUTPUT;
const root = await realpath(await mkdtemp(join(tmpdir(), 'cuppet-opencode-mask-')));
const projectRoot = join(root, 'project');
const sessionId = 'mask-smoke';
const source = 'const a = 1;\nconst b = 2;\nconst c = 3;\n';
const created = 'const created = true;\n';
const batch = ['tst_read', 'tst_edit_batch', 'tst_edit_batch'];
const read = { name: 'read', args: { path: 'fixture.js' }, calls: ['tst_read'], expect: /1: const a = 1;/ };
const search = { name: 'grep', args: { pattern: 'const b' }, calls: ['tst_explore'], expect: /Line 2: const b = 2;/ };
const common = [
  read,
  { ...read, args: { path: 'fixture.js', offset: 2, limit: 1 }, expect: /2: const b = 2;\n\[Output truncated.*offset: 3\]/ },
  { ...read, args: { path: '.' }, calls: ['tst_explore'], expect: /Read directory .*fixture.js/s },
  { name: 'glob', args: { pattern: '*.js' }, calls: ['tst_explore'], expect: /fixture.js/ },
  search, search,
  { ...search, args: { pattern: '^const b', include: '*.js' }, calls: ['bash'] },
  { name: 'shell', args: { command: 'cat fixture.js' }, calls: ['tst_read'], expect: /const b = 2;/ },
  { name: 'edit', args: { path: 'fixture.js', oldString: 'b = 2', newString: 'b = 4' }, calls: batch, expect: /Edited fixture.js/ },
  { name: 'write', args: { path: 'created.js', content: created }, calls: batch.slice(1), expect: /Created file successfully/ },
  { name: 'shell', args: { command: 'node --test' }, calls: ['tst_validate'], expect: /# pass 1/ },
];
const denials = [
  { ...read, args: { path: 'denied.txt' }, deny: 'read' },
  { name: 'write', args: { path: 'denied.txt', content: 'should not apply' }, deny: 'edit', calls: batch },
];
// OpenCode presents patch instead of edit and write for GPT model identifiers.
const patch = { name: 'patch', calls: batch, expect: /M fixture.js\nA created.js/,
  args: { patchText: '*** Begin Patch\n*** Update File: fixture.js\n@@\n-const b = 2;\n+const b = 4;\n*** Add File: created.js\n+const created = true;\n*** End Patch' } };
let turn;
const server = createServer(async (request, response) => {
  try {
    request.setEncoding('utf8');
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    const last = body.messages.at(-1);
    const main = Boolean(body.tools?.length);
    const call = main && last.role === 'user';
    if (main) turn.requests.push(body);
    // Give the unmasked cold start time to finish MCP discovery for warm turns.
    if (call && !body.messages[0].content.includes('- cuppet-runtime (')) await new Promise(resolve => setTimeout(resolve, 350));
    const delta = call
      ? { tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: turn.args.name, arguments: JSON.stringify(turn.args.args) } }] }
      : { content: main ? 'Fixture complete.' : 'Read fixture' };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta, finish_reason) => {
      const chunk = { id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta, finish_reason }] };
      response.write('data: ' + JSON.stringify(chunk) + '\n\n');
    };
    send({ role: 'assistant', ...delta }, null);
    send({}, call ? 'tool_calls' : 'stop');
    response.end('data: [DONE]\n\n');
  } catch (error) {
    response.writeHead(400).end(String(error));
  }
});

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseline = await run('optimized', common);
  const masked = await run('masked', [...common, ...denials]);
  await run('patch', [patch, common.at(-1)], 'gpt-5.4');
  // Compare only like-for-like requests with both catalogs ready. The first
  // request precedes tool execution, so test timing and outputs cannot skew it.
  const comparable = common.map((_, i) => i).filter(i => baseline[i].messages[0].content.includes('- cuppet-runtime ('));
  assert.ok(comparable.length, 'OpenCode did not discover the baseline MCP catalog');
  for (const i of comparable) {
    assert.deepEqual(masked[i].tools, baseline[i].tools, 'OpenCode input schemas changed');
    assert.match(baseline[i].messages[0].content, /cuppet_execute/);
  }
  const sizes = {};
  for (const [name, samples] of Object.entries({ optimized: baseline, masked })) {
    sizes[name] = Math.round(comparable.reduce((sum, i) => sum + Buffer.byteLength(JSON.stringify(samples[i])), 0) / comparable.length);
    if (reportDir) {
      await mkdir(reportDir, { recursive: true });
      for (const i of comparable) await writeFile(join(reportDir, `${name}-${i}.json`), JSON.stringify(samples[i]));
    }
  }
  assert.ok(sizes.masked < sizes.optimized, 'Expected a smaller request with masking enabled');
  console.log('OpenCode offline comparison passed', { pairedRequests: comparable.length, meanInputBytes: sizes });
} finally {
  server.close();
  server.closeAllConnections();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}

async function run(mode, turns, model = 'fixture') {
  await rm(projectRoot, { recursive: true, force: true });
  await mkdir(projectRoot);
  await mkdir(join(projectRoot, 'subdir'));
  await writeFile(join(projectRoot, 'fixture.js'), source);
  await writeFile(join(projectRoot, 'denied.txt'), 'must-stay-private\n');
  await writeFile(join(projectRoot, 'check.test.cjs'), `const fs = require('node:fs');
    require('node:assert/strict').equal(fs.readFileSync('fixture.js','utf8').split('\\n')[1], 'const b = 4;');
    require('node:assert/strict').ok(fs.existsSync('created.js'));`);
  const modelID = 'maskprobe/' + model;
  const home = join(root, mode);
  await mkdir(home);
  const proxy = 'http://127.0.0.1:1';
  // Keep credentials, inherited provider configuration and the user's local CLI state out of both runs.
  for (const key of Object.keys(process.env)) {
    if (!['SHELL', 'TMPDIR', 'PATH', 'USER', 'SystemRoot', 'TEMP', 'TMP', 'PATHEXT', 'COMSPEC'].includes(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
    XDG_STATE_HOME: join(home, 'state'), XDG_CACHE_HOME: join(home, 'cache'),
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: '127.0.0.1,localhost',
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      providers: { maskprobe: {
        name: 'Fixture', package: '@ai-sdk/openai-compatible',
        settings: { baseURL: 'http://127.0.0.1:' + server.address().port + '/v1', apiKey: 'fixture' },
        models: { [model]: { name: model, limit: { context: 64000, output: 8000 } } },
      } },
    }),
  });
  if (mode === 'optimized') process.env.CUPPET_NATIVE_MASKING = '0';
  const manager = new ProviderRuntimeManager({ usageRecorder: async () => {} });
  const adapter = new AcpProviderAdapter({ providerID: 'opencode', cliCommand, model: modelID, primary: { providerID: 'opencode', modelID } });
  const tst = new RuntimeTstManager({ dataDir: join(home, 'tst'), resolveProjectForSession: () => ({ projectId: 'fixture',projectRoot }) });
  const journal = new MutationJournal(join(home, 'journal'));
  const writer = new ProjectWriter();
  const batchEdits = new TstBatchEditManager({tst,journal,writer});
  const runtime = new JournaledToolRuntime({
    providerRuntimeManager: manager, dataDir: join(home, 'runtime'), journal, writer, batchEdits, tst,
    db: { createToolExecution: event => turn.calls.push(event.toolName), finishToolExecution() {} },
    permissions: { authorize: async request => {
      turn.permissions.push(request.action);
      if (turn.args.deny === request.action) {
        throw Object.assign(new Error('fixture denied'), { name: 'PermissionDeniedError' });
      }
      return { source: 'fixture' };
    } },
  });
  const samples = [];
  try {
    for (const args of turns) {
      turn = { args, requests: [], permissions: [], calls: [] };
      let answer = '';
      await runtime.run({
        sessionId, projectId: 'fixture', projectRoot, adapter, mode: 'build',
        messages: [{ role: 'system', content: 'Keep the fixture instructions.' }, { role: 'user', content: 'Use ' + args.name + ' in the offline fixture.' }],
        signal: AbortSignal.timeout(30000), onDelta(s) { answer += s; },
      });
      const { requests, permissions, calls } = turn;
      const label = mode + ' ' + args.name;
      assert.equal(answer, 'Fixture complete.', label);
      // Initial MCP discovery can add a system-update request in the control.
      if (mode !== 'optimized') assert.equal(requests.length, 2, label);
      const { messages, tools } = requests[0];
      const last = requests.at(-1).messages.at(-1);
      const output = last.content;
      assert.equal(last.role, 'tool', label);
      assert.ok(tools.some(t => t.function.name === args.name), label);
      assert.equal(JSON.stringify(messages).includes('CUPPET_TOOL_POLICY'), mode === 'optimized', label);
      assert.match(JSON.stringify(messages), /Keep the fixture instructions/);
      if (mode !== 'optimized') {
        assert.deepEqual(calls, args.calls, label + ' ' + output);
        for (const request of requests) {
          const catalog = request.messages[0].content;
          assert.doesNotMatch(catalog, /cuppet_execute|tst_read|tst_edit_batch|tst_validate|tst_explore/);
          for (const name of ['cuppet_plan', 'cuppet_memory_search', 'git_push']) assert.ok(catalog.includes(name), label + ' missing ' + name);
        }
      }
      if (args.deny) {
        assert.ok(permissions.includes(args.deny));
        assert.match(output, /Permission denied/);
        assert.doesNotMatch(output, /must-stay-private/);
      } else assert.match(output, args.expect);
      samples.push({ messages, tools });
    }
    assert.equal(manager.conversationSnapshot(sessionId).warmRuntimeCount, 1);
    assert.equal(await readFile(join(projectRoot, 'fixture.js'), 'utf8'), source.replace('b = 2', 'b = 4'));
    assert.equal(await readFile(join(projectRoot, 'created.js'), 'utf8'), created);
    assert.equal(await readFile(join(projectRoot, 'denied.txt'), 'utf8'), 'must-stay-private\n');
    return samples;
  } finally {
    await runtime.close(); await tst.close();
  }
}
