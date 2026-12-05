import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { localCliDescriptor } from '../src/runtime/local-cli-descriptors.mjs';
import { classifyProviderError } from '../src/runtime/provider-error.mjs';
import { AcpProviderAdapter } from '../src/runtime/providers/backends/acp.mjs';
import { capabilitiesFromAcpSession } from '../src/runtime/providers/transports/acp/acp-capabilities.mjs';
import { discoverAcpRuntimeCatalog } from '../src/runtime/providers/transports/acp/acp-discovery.mjs';

const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
const kiroFixture = fileURLToPath(new URL('./fixtures/fake-kiro-acp-agent.mjs', import.meta.url));
const kiroV3Fixture = fileURLToPath(new URL('./fixtures/fake-kiro-v3-acp-agent.mjs', import.meta.url));

function fixtureHandlers(calls = [], permissions = []) {
  return {
    requestAgentPermission: async (request) => { permissions.push(request); return 'once'; },
    executeTool: async (call) => {
      calls.push(call);
      const args = JSON.parse(call.arguments);
      if (call.name === 'workspace_read') return { success: true, output: 'hello', paths: ['sample.txt'], mutation: false };
      if (call.name === 'workspace_write') return { success: true, output: `Wrote ${args.path}`, paths: ['sample.txt'], mutation: true };
      if (call.name === 'bash') return { success: true, output: 'stdout:\nok\nexit code: 0', paths: [], mutation: false };
      return { success: false, output: `unexpected ${call.name}`, paths: [], mutation: false };
    },
  };
}

test('shared ACP provider delegates filesystem and terminal operations through Cuppet', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cuppet-acp-'));
  await writeFile(join(root, 'sample.txt'), 'hello');
  const calls = [];
  const permissions = [];
  let streamed = '';
  const provider = new AcpProviderAdapter({ providerID: 'claude-code', cliCommand: process.execPath, cliArgs: [fixture] }, { descriptor: localCliDescriptor('claude-code') });
  try {
    const result = await provider.stream([{ role: 'user', content: 'Update the sample.' }], {
      projectRoot: root,
      onDelta: async (delta) => { streamed += delta; },
      ...fixtureHandlers(calls, permissions),
    });
    assert.equal(result.text, 'Working. Done.');
    assert.equal(streamed, 'Working. Done.');
    assert.deepEqual(calls.map((call) => call.name), ['workspace_read', 'workspace_write', 'bash']);
    assert.equal(permissions.length, 1);
    assert.equal(permissions[0].kind, 'edit');
    assert.equal(result.usage.totalTokens, 12);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('provider descriptors use their current official transport entrypoints', () => {
  assert.deepEqual(localCliDescriptor('github-copilot')?.args.slice(0, 2), ['--acp', '--stdio']);
  assert.equal(localCliDescriptor('mistral-vibe')?.command, 'vibe-acp');
  assert.deepEqual(localCliDescriptor('kiro')?.args, ['acp', '--agent-engine=v3']);
  assert.deepEqual(localCliDescriptor('kiro')?.sessionCommandSettings, [{
    id: 'effort',
    label: 'Effort',
    category: 'thought_level',
    command: 'effort',
    optionsMethod: '_kiro.dev/commands/options',
    executeMethod: '_kiro.dev/commands/execute',
  }]);
  assert.equal(localCliDescriptor('opencode')?.transport, 'acp');
  assert.deepEqual(localCliDescriptor('opencode')?.args, ['acp']);
  assert.equal(localCliDescriptor('antigravity')?.transport, 'managed-acp');
});

test('OpenCode ACP preserves user inline config without injecting artificial permissions', () => {
  const descriptor = localCliDescriptor('opencode');
  const originalConfig = '{"provider":{"anthropic":{"options":{"baseURL":"https://example.invalid"}}}}';
  const environment = descriptor.environment({
    HOME: '/Users/example',
    PATH: '/usr/bin:/bin',
    OPENCODE_CONFIG_CONTENT: originalConfig,
  });
  assert.equal(environment.OPENCODE_CONFIG_CONTENT, originalConfig);
  assert.equal(environment.CUPPET_OPENCODE_AGENT_ID, undefined);
  assert.equal(descriptor.requiredSessionSettings, undefined);
  assert.equal(environment.OPENCODE_DISABLE_AUTOUPDATE, '1');
  assert.equal(environment.OPENCODE_PERMISSION, undefined);
});

test('stale persisted ACP model and effort fall back to provider defaults instead of bricking startup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cuppet-acp-stale-selection-'));
  await writeFile(join(root, 'sample.txt'), 'hello');
  const provider = new AcpProviderAdapter({
    providerID: 'claude-code',
    cliCommand: process.execPath,
    cliArgs: [fixture],
    primary: { providerID: 'claude-code', modelID: 'provider/model-removed' },
    primaryEffort: 'removed-effort',
  }, { descriptor: localCliDescriptor('claude-code') });
  try {
    const result = await provider.stream([{ role: 'user', content: 'Use the provider default.' }], {
      projectRoot: root,
      ...fixtureHandlers(),
    });
    assert.equal(result.text, 'Working. Done.');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('shared ACP capability parser accepts grouped config options and legacy model state', () => {
  const stable = capabilitiesFromAcpSession({
    configOptions: [{
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'provider/model-b',
      options: [
        { group: 'Recommended', options: [{ value: 'provider/model-a', name: 'Model A' }] },
        { group: 'More', options: [{ value: 'provider/model-b', name: 'Model B' }] },
      ],
    }],
  });
  assert.deepEqual(stable.models.map((item) => item.id), ['provider/model-a', 'provider/model-b']);
  assert.equal(stable.settings.find((item) => item.category === 'model')?.value, 'provider/model-b');

  const legacy = capabilitiesFromAcpSession({
    models: {
      availableModels: [{ modelId: 'kiro/model-a', name: 'Kiro A' }, { modelId: 'kiro/model-b', name: 'Kiro B' }],
      currentModelId: 'kiro/model-a',
    },
  });
  assert.deepEqual(legacy.models.map((item) => item.id), ['kiro/model-a', 'kiro/model-b']);
  assert.equal(legacy.settings.find((item) => item.category === 'model')?.value, 'kiro/model-a');
});

test('Kiro ACP compatibility accepts standard prompt requests and session/notification updates', async () => {
  const provider = new AcpProviderAdapter({ providerID: 'kiro', cliCommand: process.execPath, cliArgs: [kiroFixture] }, { descriptor: localCliDescriptor('kiro') });
  let streamed = '';
  const result = await provider.stream([{ role: 'user', content: 'Hello Kiro' }], {
    projectRoot: tmpdir(),
    onDelta: async (delta) => { streamed += delta; },
    executeTool: async () => ({ success: false, output: 'unexpected tool call', paths: [], mutation: false }),
  });
  assert.equal(result.text, 'Kiro ready.');
  assert.equal(streamed, 'Kiro ready.');
});

test('ACP reports both Kiro notification versions and the Claude bridge rejection', { timeout: 5_000 }, async () => {
  for (const [providerID, prompt, retryAt] of [
    ['kiro', 'RATE_LIMIT_V2', null],
    ['kiro', 'RATE_LIMIT_V3', 2_000_000_000_000],
    ['claude-code', 'CLAUDE_FORWARDED_LIMIT', 2_000_000_000_000],
  ]) {
    const provider = new AcpProviderAdapter({ providerID, cliCommand: process.execPath, cliArgs: [kiroFixture] },
      { descriptor: localCliDescriptor(providerID) });
    await assert.rejects(provider.stream([{ role: 'user', content: prompt }], { projectRoot: tmpdir() }), error => {
      const failure = classifyProviderError(error, { providerID });
      assert.equal(failure.category, 'rate_limit');
      assert.equal(failure.retryAt, retryAt);
      return true;
    });
  }
});

test('Kiro legacy ACP models and model-dependent effort normalize into the shared catalog', async () => {
  const catalog = await discoverAcpRuntimeCatalog('kiro', {
    descriptor: localCliDescriptor('kiro'),
    configuration: {
      providerID: 'kiro',
      cliCommand: process.execPath,
      cliArgs: [kiroFixture],
      primary: { providerID: 'kiro', modelID: 'kiro/model-b' },
    },
    cwd: tmpdir(),
  });

  assert.deepEqual(catalog.models.map((item) => item.id), ['kiro/model-a', 'kiro/model-b']);
  assert.equal(catalog.defaultModel, 'kiro/model-a');
  assert.equal(catalog.currentModel, 'kiro/model-b');
  assert.equal(catalog.reasoning?.configId, 'effort');
  assert.equal(catalog.reasoning?.currentValue, 'medium');
  assert.deepEqual(catalog.reasoning?.options.map((item) => item.id), ['medium', 'xhigh', 'max']);
});

test('Kiro applies legacy session/set_model before its command-backed reasoning effort', async () => {
  const provider = new AcpProviderAdapter({
    providerID: 'kiro',
    cliCommand: process.execPath,
    cliArgs: [kiroFixture],
    primary: { providerID: 'kiro', modelID: 'kiro/model-b' },
    primaryEffort: 'max',
  }, { descriptor: localCliDescriptor('kiro') });

  const result = await provider.stream([{ role: 'user', content: 'ASSERT_CONFIG' }], { projectRoot: tmpdir() });
  assert.equal(result.text, 'Kiro ready.');
});

function kiroV3Configuration(scenario) {
  return {
    providerID: 'kiro',
    cliCommand: process.execPath,
    cliArgs: [kiroV3Fixture, scenario],
    primary: { providerID: 'kiro', modelID: 'kiro/model-b' },
    primaryEffort: 'max',
  };
}

test('Kiro V3 discovers models from ACP config updates before or after the session response', async () => {
  for (const scenario of ['early', 'delayed']) {
    const catalog = await discoverAcpRuntimeCatalog('kiro', { configuration: kiroV3Configuration(scenario), cwd: tmpdir() });
    assert.deepEqual(catalog.models.map(item => item.id), ['kiro/auto', 'kiro/model-b'], scenario);
    assert.equal(catalog.defaultModel, 'kiro/auto', scenario);
    assert.equal(catalog.currentModel, 'kiro/model-b', scenario);
    assert.equal(catalog.reasoning?.configId, 'effortLevel', scenario);
    assert.equal(catalog.reasoning?.currentValue, 'high', scenario);
  }
});

test('Kiro V3 applies the selected model and effort after its delayed model update', async () => {
  const provider = new AcpProviderAdapter(kiroV3Configuration('delayed'), { descriptor: localCliDescriptor('kiro') });
  const result = await provider.stream([{ role: 'user', content: 'Hello Kiro' }], { projectRoot: tmpdir() });
  assert.equal(result.text, 'Kiro V3 ready.');
});

test('Kiro V3 reports the actual context window and preserves a response stopped by the model request limit', async () => {
  const provider = new AcpProviderAdapter(kiroV3Configuration('turn-limit'));
  const activities = [];
  const result = await provider.stream([{ role: 'user', content: 'Hello Kiro' }], {
    projectRoot: tmpdir(),
    onActivity: activity => activities.push(activity),
  });
  assert.equal(result.text, 'Kiro V3 ready.');
  assert.equal(result.stopReason, 'max_turn_requests');
  assert.deepEqual(activities.filter(item => item.type === 'activity.usage').map(item => item.contextUsage), [
    { usedPercent: 2.4 },
    { usedPercent: 2.4, windowTokens: 1_000_000 },
  ]);
  assert.equal(activities.filter(item => item.code === 'provider_turn_limit').length, 1);
});

test('Kiro V3 keeps child streams out of the answer and reports parent compaction as status', async () => {
  const provider = new AcpProviderAdapter(kiroV3Configuration('compaction'));
  const activities = [];
  let streamed = '';
  const result = await provider.stream([{ role: 'user', content: 'Explore the project' }], {
    projectRoot: tmpdir(),
    onDelta: delta => { streamed += delta; },
    onActivity: activity => activities.push(activity),
  });
  assert.equal(result.text, 'Kiro V3 ready.');
  assert.equal(streamed, result.text);
  assert.deepEqual(activities.filter(item => item.type === 'activity.reasoning.delta').map(item => item.text), ['Parent thinking']);
  assert.deepEqual(activities.filter(item => item.type === 'activity.status'), [
    { type: 'activity.status', code: 'context_compaction_started', message: 'Compacting context…' },
    { type: 'activity.status', code: 'context_compaction_finished', message: 'Context compacted' },
  ]);
  const child = activities.find(item => item.type === 'activity.tool.closed' && item.callId === 'context-search');
  assert.equal(child?.tool, 'Sub-agent: context-gatherer');
  assert.equal(child?.details, 'Search findings.');
});

test('Kiro V3 ignores config updates for other sessions and completes with no models when the wait expires', async () => {
  const descriptor = { ...localCliDescriptor('kiro'), initialModelOptionsTimeoutMs: () => 80 };
  const catalog = await discoverAcpRuntimeCatalog('kiro', { descriptor, configuration: kiroV3Configuration('missing'), cwd: tmpdir() });
  assert.deepEqual(catalog.models, []);
  assert.equal(catalog.available, false);
});

test('Kiro V3 fails discovery if it exits before sending its model options', async () => {
  const descriptor = { ...localCliDescriptor('kiro'), initialModelOptionsTimeoutMs: () => 2_000 };
  await assert.rejects(discoverAcpRuntimeCatalog('kiro', {
    descriptor, configuration: kiroV3Configuration('exit'), cwd: tmpdir(),
  }), error => error.code === 'PROVIDER_PROCESS_EXITED');
});

test('shared ACP provider applies advertised model and reasoning effort and surfaces native activity', async () => {
  const configFixture = fileURLToPath(new URL('./fixtures/fake-acp-config-agent.mjs', import.meta.url));
  const provider = new AcpProviderAdapter({
    providerID: 'claude-code',
    cliCommand: process.execPath,
    cliArgs: [configFixture],
    primary: { providerID: 'claude-code', modelID: 'provider/model-b' },
    primaryEffort: 'max',
  }, { descriptor: localCliDescriptor('claude-code') });
  const activity = [];
  let streamed = '';
  const result = await provider.stream([{ role: 'user', content: 'Inspect.' }], {
    projectRoot: tmpdir(),
    onDelta: async (delta) => { streamed += delta; },
    onActivity: async (event) => { activity.push(event); },
  });
  assert.equal(result.text, 'Done.');
  assert.equal(streamed, 'Done.');
  assert.deepEqual(activity.map((event) => event.type), ['activity.reasoning.delta', 'activity.tool.opened', 'activity.tool.closed', 'activity.text.delta']);
  assert.equal(activity[0].text, 'Inspecting project.');
  assert.equal(activity[1].callId, 'tool-1');
  assert.equal(activity[1].tool, 'Search files');
  assert.equal(activity[2].status, 'success');
});
