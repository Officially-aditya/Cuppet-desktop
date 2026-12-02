import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AcpProviderAdapter } from '../src/runtime/providers/backends/acp.mjs';
import { ProviderRuntimeManager } from '../src/runtime/providers/runtime-manager.mjs';
import { localCliDescriptor } from '../src/runtime/local-cli-descriptors.mjs';

const fixture = fileURLToPath(new URL('./fixtures/fake-acp-session-meta-agent.mjs', import.meta.url));

test('production runtime manager does not inject external MCP into ACP providers unless explicitly supported', async () => {
  const descriptor = localCliDescriptor('mistral-vibe');
  assert.equal(descriptor.mcpToolBridge, undefined);
  const adapter = new AcpProviderAdapter({
    providerID: descriptor.id,
    cliCommand: process.execPath,
    cliArgs: [fixture],
  }, { descriptor });
  const manager = new ProviderRuntimeManager({
    usageRecorder: async () => {},
    toolSessionFactory: () => assert.fail('The provider did not opt into the Cuppet MCP bridge'),
  });
  let output = '';
  try {
    const result = await manager.adapterFor({ sessionId: 'vibe-chat', projectRoot: tmpdir(), adapter }).stream(
      [{ role: 'user', content: 'Hello Vibe' }],
      {
        tools: [{ type: 'function', function: { name: 'cuppet_plan', description: 'Plan', parameters: { type: 'object', properties: {} } } }],
        executeTool: async () => ({ success: true, output: 'unused' }),
        onDelta: async (delta) => { output += delta; },
      },
    );
    assert.equal(result.text, 'Done.');
    assert.equal(output, 'Done.');
  } finally {
    await manager.close();
  }
});
