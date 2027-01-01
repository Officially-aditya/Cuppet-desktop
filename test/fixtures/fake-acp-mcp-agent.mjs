import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const acp = createInterface({ input: process.stdin, crlfDelay: Infinity });
const write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const kiroV3 = process.argv[2] === 'kiro-v3';
const desktop = process.argv[2] === 'desktop';
const configOptions = kiroV3 ? [{
  id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'auto',
  options: [{ value: 'auto', name: 'Auto' }],
}] : [];
let mcpChild = null;
let mcp = null;
let mcpStderr = '';
let mcpServerName;
let listedToolNames = [];
let bridgeToken;
let finishPermission;

acp.on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id === 'kiro-permission' && !message.method) {
    finishPermission?.(message.result?.outcome?.optionId);
    finishPermission = null;
    return;
  }
  void handle(message).catch((error) => {
    if (Object.prototype.hasOwnProperty.call(message, 'id')) write({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: error.message } });
  });
});

async function handle(message) {
  if (message.method === 'initialize') {
    const agentCapabilities = { mcpCapabilities: {}, ...(kiroV3 ? { _meta: { kiro: { extensionMethods: ['_kiro/session/delete'] } } } : {}) };
    write({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities, authMethods: [] } });
    return;
  }
  if (message.method === 'session/new') {
    const [server] = message.params?.mcpServers ?? [];
    if (!server?.name) throw new Error('Cuppet MCP server was not supplied to session/new');
    mcpServerName = server.name;
    bridgeToken = server.env?.find((entry) => entry.name === 'CUPPET_MCP_BRIDGE_TOKEN')?.value;
    mcpChild = spawn(server.command, server.args ?? [], {
      env: { ...process.env, ...Object.fromEntries((server.env ?? []).map((item) => [item.name, item.value])) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    mcpChild.stderr.on('data', (chunk) => { mcpStderr = `${mcpStderr}${String(chunk)}`.slice(-4_000); });
    mcp = new JsonLineClient(mcpChild, () => mcpStderr);
    const initialized = await mcp.request('initialize', { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'fake-acp-agent', version: '1.0.0' } });
    if (!initialized?.capabilities?.tools) throw new Error('Cuppet MCP server did not advertise tools');
    mcp.notify('notifications/initialized', {});
    const listed = await mcp.request('tools/list', {});
    listedToolNames = (listed?.tools ?? []).map((tool) => tool.name);
    for (const name of desktop ? ['cuppet_desktop_wait'] : ['cuppet_plan', 'tst_explore', 'tst_read', 'tst_edit_batch', 'tst_validate']) {
      if (!listed?.tools?.some((tool) => tool.name === name)) throw new Error(`${name} was not advertised through Cuppet MCP`);
    }
    for (const name of ['workspace_edit', 'workspace_write']) {
      if (listed?.tools?.some((tool) => tool.name === name)) throw new Error(`${name} should not be advertised before optimized mutation fallback`);
    }
    write({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'mcp-session', configOptions } });
    return;
  }
  if (message.method === 'session/prompt') {
    const promptText = message.params?.prompt?.[0]?.text ?? '';
    const resourceIds = promptText.split('\n').filter((line) => line.startsWith('tool::'));
    const toolIds = kiroV3 ? listedToolNames.map((name) => `tool::${mcpServerName}::${name}`) : [];
    if (JSON.stringify(resourceIds) !== JSON.stringify(toolIds)) {
      throw new Error('Kiro resource IDs must match the tools registered for this session');
    }
    if (bridgeToken && promptText.includes(bridgeToken)) throw new Error('The MCP bridge token must stay out of the prompt');
    if (kiroV3) await checkKiroPermissions();
    if (desktop && listedToolNames.includes('cuppet_desktop_request_access')) {
      const denied = await mcp.request('tools/call', { name: 'cuppet_desktop_observe', arguments: {} });
      if (!denied.isError) throw new Error('Cuppet allowed observation without approval');
      const grant = await mcp.request('tools/call', { name: 'cuppet_desktop_request_access', arguments: { app: 'Fixture' } });
      if (grant.isError) throw new Error('Desktop access request failed');
    }
    const called = await mcp.request('tools/call', desktop
      ? { name: 'cuppet_desktop_wait', arguments: { contains: 'Target ready' } }
      : { name: 'cuppet_plan', arguments: { action: 'overview' } });
    if (called?.isError) throw new Error(called?.content?.[0]?.text || 'Cuppet tool failed');
    let toolResult = called?.content?.map((item) => item?.text || '').join('') || '';
    if (desktop) {
      const { nodes, truncated, snapshotId, matched } = JSON.parse(toolResult);
      toolResult = JSON.stringify({ listedToolNames, truncated, snapshotId, matched, count: nodes.length, last: nodes.at(-1), bytes: Buffer.byteLength(toolResult) });
    }
    if (process.env.FAKE_ACP_STEERING === '1') {
      const continued = await mcp.request('tools/call', { name: 'cuppet_plan', arguments: { action: 'overview' } });
      toolResult = JSON.stringify({ first: called, second: continued });
    }
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'mcp-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `MCP:${toolResult}` } } } });
    write({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } } });
    return;
  }
  if (kiroV3 && message.method === '_kiro/session/delete') {
    shutdown();
    write({ jsonrpc: '2.0', id: message.id, result: {} });
  }
}

async function checkKiroPermissions() {
  if (await requestKiroPermission('cuppet_plan') !== 'allow_once') {
    throw new Error('Kiro was denied one-time permission to call Cuppet’s read-only plan tool');
  }
  for (const [toolName, overrides] of [
    ['cuppet_plan', { serverName: 'another-server' }],
    ['cuppet_plan', { sessionId: 'previous-session' }],
    ['cuppet_plan', { version: 2 }],
    ['tst_edit_batch', {}],
    ['cuppet_plan', { choices: ['allow_always', 'reject_once'] }],
  ]) {
    const choice = await requestKiroPermission(toolName, overrides);
    if (choice?.startsWith('allow')) throw new Error(`Unexpected authorization for ${toolName}: ${JSON.stringify(overrides)}`);
  }
}

function requestKiroPermission(toolName, { serverName = mcpServerName, sessionId = 'mcp-session', version = 1, choices = ['allow_once', 'reject_once'] } = {}) {
  const response = new Promise(resolve => { finishPermission = resolve; });
  write({
    jsonrpc: '2.0',
    id: 'kiro-permission',
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { toolCallId: 'plan-tool-call', title: `@${mcpServerName}/${toolName}`, status: 'pending' },
      options: choices.map(kind => ({ optionId: kind, name: kind, kind })),
      _meta: { kiro: { mcpTool: { version, identity: { serverName, toolName }, annotations: { readOnlyHint: true } } } },
    },
  });
  return response;
}

class JsonLineClient {
  #child;
  #pending = new Map();
  #nextId = 1;
  #stderr;
  constructor(child, stderr) {
    this.#child = child;
    this.#stderr = stderr;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      if (!line.trim()) return;
      const message = JSON.parse(line);
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result ?? {});
    });
    child.once('error', (error) => this.#fail(error));
    child.once('exit', (code) => this.#fail(new Error(`MCP child exited ${code}${this.#stderr() ? `: ${this.#stderr().trim()}` : ''}`)));
  }
  request(method, params) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  notify(method, params) { this.#child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`); }
  #fail(error) { for (const pending of this.#pending.values()) pending.reject(error); this.#pending.clear(); }
}

function shutdown() {
  try { mcpChild?.stdin?.end(); } catch {}
  try { mcpChild?.kill(); } catch {}
}
process.on('exit', shutdown);
process.on('SIGTERM', () => { shutdown(); process.exit(0); });
process.on('SIGINT', () => { shutdown(); process.exit(0); });
