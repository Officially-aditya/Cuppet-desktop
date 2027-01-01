import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDesktopTool } from '../../../desktop-use.mjs';
import { executeOpenCodeNativeTool, OPENCODE_NATIVE_TOOLS } from '../../../opencode-native-mask.mjs';
import { createCuppetMcpBridgeEndpoint } from './cuppet-mcp-endpoint.mjs';

const MAX_BRIDGE_LINE_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_BYTES = 128 * 1024;
const MASKED_TOOLS = new Set(['tst_read', 'tst_explore', 'tst_edit_batch', 'tst_validate', 'cuppet_execute', 'workspace_read', 'workspace_edit', 'workspace_write', 'bash']);
const SERVER_RELATIVE_PATH = join('src', 'runtime', 'providers', 'transports', 'acp', 'cuppet-mcp-stdio.mjs');
const SOURCE_SERVER_SCRIPT = fileURLToPath(new URL('./cuppet-mcp-stdio.mjs', import.meta.url));

// A local Build turn may offer desktop tools without enabling orchestration.
// For desktop-only providers an ordinary turn still gets no MCP server.
export function acpBridgeTools(descriptor, tools) {
  if (!Array.isArray(tools)) return [];
  if (descriptor.mcpToolBridge === true) return tools;
  if (descriptor.desktopToolBridge === true) return tools.filter(tool => isDesktopTool(tool?.function?.name));
  return [];
}

export class CuppetMcpToolSession {
  #sessionId;
  #backendId;
  #serverName;
  #server = null;
  #endpoint = '';
  #token = randomBytes(32).toString('hex');
  #connections = new Set();
  #definitions = [];
  #executeTool = null;
  #signal = null;
  #queue = Promise.resolve();
  #closed = false;
  #steeringSocket = null;
  #steeringToken = randomBytes(32).toString('hex');
  #steeringConnections = new Set();
  #steeringRequests = new Map();
  #nextSteeringId = 0;
  #projectRoot;
  #maskRequested = false;
  #maskSocket = null;
  #nativeSessionId = '';
  #nativeRequests = new Map();
  #requestAgentPermission = null;

  constructor({ sessionId, backendId, projectRoot = null }) {
    this.#sessionId = requiredText(sessionId, 'sessionId');
    this.#backendId = requiredText(backendId, 'backendId');
    this.#projectRoot = projectRoot;
    // Kiro permission requests identify an MCP server by name. A unique name avoids collisions with user-configured servers.
    this.#serverName = this.#backendId === 'kiro' ? `cuppet-runtime-${randomBytes(8).toString('hex')}` : 'cuppet-runtime';
  }

  async start() {
    if (this.#server) return this;
    if (this.#closed) throw new Error('Cuppet MCP tool session is closed.');
    this.#endpoint = createCuppetMcpBridgeEndpoint();
    if (process.platform !== 'win32') await rm(this.#endpoint, { force: true }).catch(() => undefined);
    this.#server = createServer((socket) => this.#accept(socket));
    await new Promise((resolveListen, rejectListen) => {
      const onError = (error) => { this.#server?.off('listening', onListening); rejectListen(error); };
      const onListening = () => { this.#server?.off('error', onError); resolveListen(); };
      this.#server.once('error', onError);
      this.#server.once('listening', onListening);
      this.#server.listen(this.#endpoint);
    });
    return this;
  }

  setTurn({ tools = [], executeTool, signal = null, nativeMasking = false, requestAgentPermission = null } = {}) {
    if (this.#closed) throw new Error('Cuppet MCP tool session is closed.');
    this.#revokeNativeRequests();
    this.#definitions = normalizeTools(tools);
    this.#executeTool = typeof executeTool === 'function' ? executeTool : null;
    this.#signal = signal ?? null;
    this.#requestAgentPermission = requestAgentPermission;
    this.#maskRequested = Boolean(nativeMasking && this.#backendId === 'opencode' && this.#projectRoot && this.#executeTool);
    if (!this.#executeTool) {
      // Retain native input across warm OpenCode turns, while revoking every
      // previous MCP client and its token before another turn can start.
      this.#token = randomBytes(32).toString('hex');
      for (const socket of this.#connections) if (!this.#steeringConnections.has(socket)) socket.destroy();
    }
  }

  descriptor() {
    if (!this.#server || !this.#endpoint) throw new Error('Cuppet MCP tool session must be started before creating its descriptor.');
    return {
      name: this.#serverName,
      command: process.execPath,
      args: [resolveCuppetMcpServerScript()],
      // Host-only metadata, stripped by normalizeMcpServers before ACP delivery.
      ...(this.#backendId === 'opencode' ? { steering: {
        endpoint: this.#endpoint, token: this.#steeringToken,
        ...(this.#maskRequested ? { nativeTools: OPENCODE_NATIVE_TOOLS, hiddenTools: [...MASKED_TOOLS] } : {}),
      } } : {}),
      env: [
        { name: 'CUPPET_MCP_BRIDGE_ENDPOINT', value: this.#endpoint },
        { name: 'CUPPET_MCP_BRIDGE_TOKEN', value: this.#token },
        { name: 'CUPPET_MCP_SESSION_ID', value: this.#sessionId },
        { name: 'CUPPET_MCP_BACKEND_ID', value: this.#backendId },
        // Electron's executable can be used as a Node runtime for the bundled bridge.
        { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
      ],
    };
  }

  // Only the host can bind a freshly opened ACP session to this turn. The
  // authenticated plugin survives warm turns, while its old calls must not.
  async bindNativeSession(sessionId) {
    if (!this.#maskRequested || !this.#maskSocket || !this.canSteer() || !text(sessionId)) return false;
    const name = this.#visibleTools()[0]?.name;
    if (name) await this.#pluginRequest('native/catalog', { name });
    this.#nativeSessionId = text(sessionId);
    return true;
  }

  #revokeNativeRequests() {
    this.#nativeSessionId = '';
    for (const request of this.#nativeRequests.values()) request.abort();
    this.#nativeRequests.clear();
  }

  #visibleTools() {
    return this.#maskRequested && this.#maskSocket
      ? this.#definitions.filter(tool => !MASKED_TOOLS.has(tool.name))
      : this.#definitions;
  }

  toolCatalog() {
    if (!this.#server || !this.#executeTool || this.#signal?.aborted) return null;
    return { serverName: this.#serverName, toolNames: this.#visibleTools().map((tool) => tool.name) };
  }

  permissionToolName(identity) {
    if (identity?.serverName !== this.#serverName || !this.#executeTool || this.#signal?.aborted) return null;
    return this.#visibleTools().find(tool => tool.name === identity.toolName)?.name ?? null;
  }

  canSteer() { return Boolean(this.#steeringSocket && !this.#steeringSocket.destroyed && this.#executeTool && !this.#signal?.aborted); }

  steer(params) {
    if (!this.canSteer()) throw new Error('OpenCode native steering is unavailable.');
    return this.#pluginRequest('session.steer', params);
  }

  #pluginRequest(method, params) {
    const socket = this.#steeringSocket;
    const id = `steer_${++this.#nextSteeringId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#steeringRequests.delete(id);
        reject(new Error(`OpenCode did not acknowledge ${method}.`));
      }, 15_000);
      this.#steeringRequests.set(id, { socket, resolve, reject, timer });
      this.#write(socket, { id, method, params });
    });
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#revokeNativeRequests();
    this.#definitions = [];
    this.#executeTool = null;
    this.#requestAgentPermission = null;
    this.#signal = null;
    for (const pending of this.#steeringRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('OpenCode steering connection closed.'));
    }
    this.#steeringRequests.clear();
    this.#steeringSocket = null;
    for (const socket of this.#connections) {
      try { socket.destroy(); } catch {}
    }
    this.#connections.clear();
    this.#steeringConnections.clear();
    const server = this.#server;
    this.#server = null;
    if (server) await new Promise((resolveClose) => server.close(() => resolveClose())).catch(() => undefined);
    if (this.#endpoint && process.platform !== 'win32') await rm(this.#endpoint, { force: true }).catch(() => undefined);
    this.#endpoint = '';
  }

  #accept(socket) {
    this.#connections.add(socket);
    socket.setEncoding('utf8');
    let authenticated = null;
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_BRIDGE_LINE_BYTES) {
        socket.destroy(new Error('Cuppet MCP bridge frame exceeded limit.'));
        return;
      }
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { socket.destroy(new Error('Invalid Cuppet MCP bridge JSON.')); return; }
        void this.#handleBridgeMessage(socket, message, () => authenticated, (role) => { authenticated = role; });
      }
    });
    socket.on('close', () => {
      this.#connections.delete(socket);
      this.#steeringConnections.delete(socket);
      if (this.#steeringSocket === socket) this.#steeringSocket = null;
      if (this.#maskSocket === socket) {
        this.#maskSocket = null;
        this.#revokeNativeRequests();
      }
      for (const [id, pending] of this.#steeringRequests) {
        if (pending.socket !== socket) continue;
        clearTimeout(pending.timer);
        pending.reject(new Error('OpenCode steering connection closed.'));
        this.#steeringRequests.delete(id);
      }
    });
    socket.on('error', () => this.#connections.delete(socket));
  }

  async #handleBridgeMessage(socket, message, isAuthenticated, markAuthenticated) {
    const id = message?.id;
    if (!isAuthenticated()) {
      const native = this.#backendId === 'opencode' && sameToken(message?.token, this.#steeringToken);
      if (message?.method !== 'hello' || (!native && !sameToken(message?.token, this.#token))) {
        this.#write(socket, { id, error: { message: 'Cuppet MCP bridge authentication failed.' } });
        socket.destroy();
        return;
      }
      markAuthenticated(native ? 'steering' : 'tools');
      if (native) this.#steeringConnections.add(socket);
      this.#write(socket, { id, result: { ok: true } });
      return;
    }

    if (message?.method === 'steering/register' && isAuthenticated() === 'steering') {
      this.#revokeNativeRequests();
      this.#steeringSocket = socket;
      this.#maskSocket = this.#maskRequested && message.params?.nativeMasking === true ? socket : null;
      this.#write(socket, { id, result: { ok: true } });
      return;
    }
    if (socket === this.#maskSocket && message?.method === 'native/cancel') {
      this.#nativeRequests.get(id)?.abort();
      return;
    }
    if (socket === this.#maskSocket && message?.method === 'native/call') {
      const { sessionId, tool, args, permission } = record(message.params);
      if (!this.#nativeSessionId || sessionId !== this.#nativeSessionId || !this.canSteer()
        || !OPENCODE_NATIVE_TOOLS.includes(tool) || !text(id) || this.#nativeRequests.has(id)) {
        this.#write(socket, { id, error: { message: 'OpenCode native tool unavailable for this session.' } });
        return;
      }
      const controller = new AbortController();
      this.#nativeRequests.set(id, controller);
      const signal = this.#signal ? AbortSignal.any([this.#signal, controller.signal]) : controller.signal;
      const execute = this.#executeTool;
      const task = this.#queue.then(async () => {
        signal.throwIfAborted();
        if (permission) {
          const { action, resources } = permission;
          const kind = action === 'shell' ? 'execute' : action === 'edit' ? 'edit' : 'read';
          const decision = await this.#requestAgentPermission?.({
            kind, title: `OpenCode ${action}: ${resources.join(', ')}`, rawInput: args, signal, forcePrompt: true,
            locations: action === 'read' || action === 'edit' ? resources.map(path => ({ path })) : [],
          });
          if (decision !== 'once' && decision !== 'always') throw new Error('OpenCode permission denied.');
          signal.throwIfAborted();
        }
        return executeOpenCodeNativeTool({
          tool, args: record(args), projectRoot: this.#projectRoot, signal,
          execute: call => { signal.throwIfAborted(); return execute({ ...call, nativeSignal: signal }); },
        });
      });
      this.#queue = task.catch(() => undefined);
      try {
        const result = await task;
        signal.throwIfAborted();
        const { success, output, nativeOutput, metadata } = result;
        this.#write(socket, { id, result: { success: success === true, output: capText(output), nativeOutput, metadata } });
      } catch (error) {
        this.#write(socket, { id, error: { message: cleanError(error) } });
      } finally {
        if (this.#nativeRequests.get(id) === controller) this.#nativeRequests.delete(id);
      }
      return;
    }
    const steering = this.#steeringRequests.get(id);
    if (steering?.socket === socket && !message?.method) {
      this.#steeringRequests.delete(id);
      clearTimeout(steering.timer);
      if (message.error) steering.reject(new Error(cleanError(message.error.message)));
      else if (message.result?.accepted === true) steering.resolve(true);
      else steering.reject(new Error('OpenCode did not accept the steering prompt.'));
      return;
    }

    if (message?.method === 'tools/list' && isAuthenticated() === 'tools') {
      this.#write(socket, { id, result: { tools: this.#visibleTools() } });
      return;
    }
    if (message?.method === 'tools/call' && isAuthenticated() === 'tools') {
      const task = this.#queue.then(() => this.#callTool(message?.params, id));
      this.#queue = task.catch(() => undefined);
      try { this.#write(socket, { id, result: await task }); }
      catch (error) { this.#write(socket, { id, error: { message: cleanError(error) } }); }
      return;
    }
    this.#write(socket, { id, error: { message: `Unsupported Cuppet MCP bridge method: ${String(message?.method ?? '')}` } });
  }

  async #callTool(params, requestId) {
    const name = text(params?.name);
    if (!name || !this.#visibleTools().some((tool) => tool.name === name)) {
      return toolFailure(`Unknown Cuppet tool: ${name || '(missing)'}`);
    }
    if (!this.#executeTool) return toolFailure('Cuppet tool execution is unavailable outside an active turn.');
    if (this.#signal?.aborted) return toolFailure('Cuppet tool execution was cancelled.');
    const args = record(params?.arguments);
    try {
      const result = await this.#executeTool({
        id: `mcp_${safeId(this.#backendId)}_${safeId(this.#sessionId)}_${safeId(requestId)}`.slice(0, 180),
        name,
        arguments: JSON.stringify(args),
      });
      return mcpResult(result);
    } catch (error) {
      return toolFailure(cleanError(error));
    }
  }

  #write(socket, value) {
    if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`);
  }
}

export function resolveCuppetMcpServerScript({
  resourcesPath = text(process.env.CUPPET_RESOURCES_PATH) || text(process.resourcesPath),
  sourcePath = SOURCE_SERVER_SCRIPT,
  exists = existsSync,
} = {}) {
  const resources = text(resourcesPath);
  if (resources) {
    const unpacked = join(resources, 'app.asar.unpacked', SERVER_RELATIVE_PATH);
    if (exists(unpacked)) return unpacked;
  }

  const marker = `${sep}app.asar${sep}`;
  if (sourcePath.includes(marker)) {
    const unpacked = sourcePath.replace(marker, `${sep}app.asar.unpacked${sep}`);
    if (exists(unpacked)) return unpacked;
  }
  return sourcePath;
}

function normalizeTools(definitions) {
  const tools = [];
  const seen = new Set();
  for (const definition of Array.isArray(definitions) ? definitions : []) {
    const fn = record(definition?.function);
    const name = text(fn.name);
    if (!name || !/^[A-Za-z0-9_-]{1,128}$/.test(name) || seen.has(name)) continue;
    seen.add(name);
    tools.push({
      name,
      description: String(fn.description ?? '').slice(0, 8_000),
      inputSchema: Object.keys(record(fn.parameters)).length ? record(fn.parameters) : { type: 'object', properties: {} },
    });
    if (tools.length >= 128) break;
  }
  return tools;
}

function mcpResult(result) {
  const content = [];
  for (const item of Array.isArray(result?.contentItems) ? result.contentItems.slice(0, 8) : []) {
    if (item?.type === 'inputText' && typeof item.text === 'string') {
      content.push({ type: 'text', text: capText(item.text) });
      continue;
    }
    if (item?.type === 'inputImage' && typeof item.imageUrl === 'string') {
      const match = item.imageUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (match) content.push({ type: 'image', mimeType: match[1], data: match[2] });
    }
  }
  if (!content.length) content.push({ type: 'text', text: capText(result?.output ?? '') });
  return { content, isError: result?.success !== true };
}
function toolFailure(message) { return { content: [{ type: 'text', text: capText(message) }], isError: true }; }
function capText(value) { const textValue = String(value ?? ''); return Buffer.byteLength(textValue) <= MAX_RESULT_BYTES ? textValue : `${Buffer.from(textValue).subarray(0, MAX_RESULT_BYTES - 64).toString('utf8')}\n… Cuppet tool result truncated.`; }
function sameToken(value, expected) { const left = Buffer.from(String(value ?? '')); const right = Buffer.from(String(expected ?? '')); return left.length === right.length && timingSafeEqual(left, right); }
function safeId(value) { return String(value ?? '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'unknown'; }
function requiredText(value, label) { const result = text(value); if (!result) throw new TypeError(`${label} is required.`); return result; }
function text(value) { return typeof value === 'string' ? value.trim() : ''; }
function record(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function cleanError(error) { return (error instanceof Error ? error.message : String(error ?? 'Unknown tool error')).replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [redacted]').slice(0, 2_000); }
