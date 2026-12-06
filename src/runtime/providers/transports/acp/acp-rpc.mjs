import { isWorkingDirectoryAccessFailure, providerFailureError, providerProjectAccessError } from '../../provider-failure.mjs';

const DEFAULT_TIMEOUT_MS = 15_000;
const SESSION_NEW_RETRY_DELAY_MS = 250;

export class AcpRpcChannel {
  #process;
  #label;
  #pending = new Map();
  #nextId = 1;
  #closed = false;
  #diagnosticError;
  #failure = null;
  #notificationHandler = async () => {};
  #requestHandler = async (message) => {
    const error = new Error(`Unsupported ACP client request: ${message.method}`);
    error.rpcCode = -32601;
    throw error;
  };

  constructor({ processHandle, label = 'ACP provider', diagnosticError }) {
    this.#process = processHandle;
    this.#label = label;
    this.#diagnosticError = diagnosticError;
    processHandle.onStderrLine?.((line) => this.#onDiagnostic(line));
    processHandle.onLine((line) => this.#onLine(line));
    processHandle.onExit(({ code, signal, expected }) => {
      if (expected || this.#closed) return;
      const stderr = this.#process.stderr();
      if (isWorkingDirectoryAccessFailure(stderr)) {
        this.#failure = providerProjectAccessError(this.#label, this.#process.cwd, stderr);
        this.#failAll(this.#failure);
        return;
      }
      const isMissing = code === 9009 || /not recognized as an internal or external command|is not recognized|command not found|cannot find the path specified/i.test(stderr);
      this.#failAll(providerFailureError(
        isMissing
          ? `${this.#label} CLI executable was not found.`
          : `${this.#label} ACP exited${code !== null ? ` with code ${code}` : ''}${signal ? ` (${signal})` : ''}.`,
        {
          code: isMissing ? 'PROVIDER_EXECUTABLE_MISSING' : 'PROVIDER_PROCESS_EXITED',
          category: isMissing ? 'executable_missing' : 'process_exited',
          retryable: !isMissing,
          action: isMissing ? 'reconnect_provider' : 'retry',
          diagnostic: stderr,
        },
      ));
    });
    processHandle.onWriteError?.((error) => {
      if (this.#closed || this.#failure) return;
      this.#failure = error;
      this.#failAll(error);
      this.#process.terminate();
    });
  }

  ready() { return this.#process.ready(); }
  stderr() { return this.#process.stderr(); }
  processSnapshot() { return this.#process.snapshot?.() ?? null; }
  healthy() { return this.#closed === false && (this.#process.isRunning?.() ?? true); }
  setNotificationHandler(handler) { this.#notificationHandler = typeof handler === 'function' ? handler : async () => {}; }
  setRequestHandler(handler) { this.#requestHandler = typeof handler === 'function' ? handler : this.#requestHandler; }

  async request(method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
    try {
      return await this.#requestOnce(method, params, timeoutMs);
    } catch (error) {
      if (!isTransientSessionNewFailure(method, error) || this.#closed) throw error;
      await delay(SESSION_NEW_RETRY_DELAY_MS);
      return this.#requestOnce(method, params, timeoutMs);
    }
  }

  #requestOnce(method, params, timeoutMs) {
    if (this.#failure) return Promise.reject(this.#failure);
    if (this.#closed) {
      return Promise.reject(providerFailureError(`${this.#label} ACP channel is closed.`, {
        code: 'PROVIDER_TRANSPORT_CLOSED',
        category: 'transport_closed',
        retryable: true,
        action: 'retry',
      }));
    }
    const id = this.#nextId++;
    return new Promise((resolveRequest, rejectRequest) => {
      // A null timeout leaves the deadline to the caller, such as the prompt inactivity watchdog.
      const timer = timeoutMs === null ? null : setTimeout(() => {
        this.#pending.delete(id);
        rejectRequest(providerFailureError(`${method} timed out.`, {
          code: 'PROVIDER_TIMEOUT',
          category: 'timeout',
          retryable: true,
          action: 'retry',
          diagnostic: this.#process.stderr(),
        }));
      }, timeoutMs);
      const pending = {
        resolve(value) { clearTimeout(timer); resolveRequest(value); },
        reject(error) { clearTimeout(timer); rejectRequest(error); },
      };
      this.#pending.set(id, pending);
      try {
        this.#process.write({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        this.#pending.delete(id);
        clearTimeout(timer);
        rejectRequest(error);
      }
    });
  }

  notify(method, params) {
    if (this.#closed) return;
    try {
      this.#process.write({ jsonrpc: '2.0', method, params });
    } catch {
      // Notifications are best-effort; request paths carry transport failures to callers.
    }
  }

  terminate() { this.#process.terminate(); }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#failAll(providerFailureError(`${this.#label} ACP channel closed.`, {
      code: 'PROVIDER_TRANSPORT_CLOSED',
      category: 'transport_closed',
      retryable: false,
    }));
    await this.#process.close?.();
  }

  #onLine(line) {
    let message;
    try { message = JSON.parse(line); } catch { this.#onDiagnostic(line); return; }
    if (!message || typeof message !== 'object') return;

    if (Object.prototype.hasOwnProperty.call(message, 'id') && !message.method) {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error) pending.reject(acpRpcError(message.error));
      else pending.resolve(message.result ?? {});
      return;
    }

    if (message.method && Object.prototype.hasOwnProperty.call(message, 'id')) {
      void Promise.resolve(this.#requestHandler(message)).then(
        (result) => safeWrite(this.#process, { jsonrpc: '2.0', id: message.id, result: result ?? {} }),
        (error) => safeWrite(this.#process, {
          jsonrpc: '2.0',
          id: message.id,
          error: { code: error?.rpcCode ?? -32000, message: cleanError(error) },
        }),
      );
      return;
    }

    if (message.method) void Promise.resolve(this.#notificationHandler(message)).catch(() => undefined);
  }

  #onDiagnostic(line) {
    if (this.#closed || this.#failure || typeof this.#diagnosticError !== 'function') return;
    const error = this.#diagnosticError(String(line));
    if (!(error instanceof Error)) return;
    this.#failure = error;
    this.#failAll(error);
    this.#process.terminate();
  }

  #failAll(error) {
    for (const pending of this.#pending.values()) pending.reject(error instanceof Error ? error : new Error(String(error)));
    this.#pending.clear();
  }
}

function acpRpcError(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const baseMessage = typeof source.message === 'string' && source.message.trim()
    ? source.message.trim()
    : JSON.stringify(source);
  const detail = safeRpcData(source.data);
  const error = new Error(detail ? `${baseMessage || 'ACP request failed.'} (${detail})` : baseMessage || 'ACP request failed.');
  const code = Number(source.code);
  if (Number.isInteger(code)) error.rpcCode = code;
  if (Object.prototype.hasOwnProperty.call(source, 'data')) error.rpcData = source.data;
  return error;
}

function isTransientSessionNewFailure(method, error) {
  return method === 'session/new'
    && Number(error?.rpcCode) === -32603
    && /internal error/i.test(cleanError(error));
}

function safeWrite(processHandle, payload) {
  try { processHandle.write(payload); } catch {}
}
function safeRpcData(value) {
  if (value === undefined || value === null) return '';
  try {
    const rendered = typeof value === 'string' ? value : JSON.stringify(value);
    return rendered.replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [redacted]').slice(0, 800);
  } catch {
    return '';
  }
}

function delay(ms) { return new Promise((resolveDelay) => setTimeout(resolveDelay, ms)); }
function cleanError(error) { return error instanceof Error ? error.message : String(error ?? 'Unknown ACP error'); }
