import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DesktopHost } from '../src/runtime/desktop-use.mjs';
import { JournaledToolRuntime } from '../src/runtime/journaled-tool-runtime.mjs';
import { localCliDescriptor } from '../src/runtime/local-cli-descriptors.mjs';
import { AcpProviderAdapter } from '../src/runtime/providers/backends/acp.mjs';
import { ProviderRuntimeManager } from '../src/runtime/providers/runtime-manager.mjs';
import { acpBridgeTools } from '../src/runtime/providers/transports/acp/cuppet-mcp-tool-session.mjs';

const fixture = fileURLToPath(new URL('./fixtures/fake-acp-mcp-agent.mjs', import.meta.url));
const observe = ['cuppet_desktop_observe', 'cuppet_desktop_wait'];
const discovery = ['cuppet_desktop_request_access', ...observe, 'cuppet_desktop_act'];
const plan = { type: 'function', function: { name: 'cuppet_plan' } };

for (const providerID of ['grok-build', 'mistral-vibe']) {
  test(providerID + ' keeps other tools out of the desktop-only bridge', () => {
    const descriptor = localCliDescriptor(providerID);
    assert.deepEqual(acpBridgeTools(descriptor, [plan]), []);
    const orchestrated = new AcpProviderAdapter({ providerID, cuppetOrchestrationBridge: true });
    assert.deepEqual(acpBridgeTools(orchestrated.cuppetManagedRuntime().descriptor, [plan]), [plan]);
  });

  for (const offered of [true, false]) {
    test(providerID + ' exposes only desktop tools and sends complete JSON over ' +
      (offered ? 'managed ACP discovery' : 'stateless ACP with a preselected window'), { timeout: 10_000 }, async t => {
      const descriptor = { ...localCliDescriptor(providerID), sessionPersistence: false, cleanupSessions: undefined };
      const adapter = new AcpProviderAdapter({ providerID, cliCommand: process.execPath, cliArgs: [fixture, 'desktop'] }, { descriptor });
      const sessionId = 'desktop-test';
      const messages = [{ role: 'user', content: 'Read Fixture' }];
      const signal = new AbortController().signal;
      const ops = [];
      const nodes = Array.from({ length: 256 }, (_, i) => ({
        ref: i + 1, role: 'AXStaticText', label: i === 255 ? 'Target ready' : 'Row', value: '語'.repeat(160),
      }));
      const host = new DesktopHost(event => {
        if (event.type !== 'desktop.request') return;
        ops.push(event.request.op);
        const result = event.request.op === 'access' ? {} : { nodes, snapshotId: 17, truncated: false };
        host.respond({ ...event, reply: { ok: true, result } });
      });
      const options = { providerID, sessionId, signal, allowed: () => true };
      const desktop = offered ? host.offer(options) : host.begin({ ...options, token: 'fixture', mode: 'observe', screenshots: false });
      t.after(() => desktop.close());
      let output = '';
      const onDelta = text => { output += text; };
      if (offered) {
        const providerRuntimeManager = new ProviderRuntimeManager({ usageRecorder: async () => {} });
        const runtime = new JournaledToolRuntime({ db: {}, providerRuntimeManager });
        t.after(() => runtime.close());
        await runtime.run({ adapter, sessionId, desktop, signal, messages, onDelta });
      } else {
        await adapter.stream(messages, { tools: [...desktop.definitions(), plan], executeTool: call => desktop.execute(call), signal, onDelta });
      }
      assert.deepEqual(ops, offered ? ['access', 'observe'] : ['observe']);
      const result = JSON.parse(output.slice('MCP:'.length));
      assert.deepEqual(result.listedToolNames, offered ? discovery : observe);
      assert.equal(result.snapshotId, 17);
      assert.equal(result.matched, true);
      assert.equal(result.truncated, true);
      assert.ok(result.count > 0 && result.count < nodes.length);
      assert.deepEqual(result.last, nodes.at(-1));
      assert.ok(result.bytes <= 128 * 1024);
    });
  }
}
