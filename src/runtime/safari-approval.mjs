import { randomUUID } from 'node:crypto';

// This capability cannot be supplied by a JSON caller or serialized into
// command receipts and queued turns.
export const localSafariPrompt = Symbol('localSafariPrompt');

// One local prompt at a time. No remote permission broker, event journal,
// saved choices or default approval from Full Access.
export class SafariApprovalHost {
  #emit;
  #pending;

  constructor(emit) { this.#emit = emit; }

  async request({ signal, title }) {
    if (signal.aborted || this.#pending) return false;
    const requestId = randomUUID();
    return new Promise(resolve => {
      const cancel = () => {
        if (!this.respond({ requestId, approved: false })) return;
        this.#emit({ type: 'safari-approval.cancel', requestId });
      };
      const timer = setTimeout(cancel, 120_000);
      this.#pending = { requestId, cancel, finish: approved => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        resolve(!signal.aborted && approved === true);
      } };
      signal.addEventListener('abort', cancel, { once: true });
      this.#emit({ type: 'safari-approval.request', requestId, title });
    });
  }

  respond({ requestId, approved }) {
    if (!this.#pending || this.#pending.requestId !== requestId) return false;
    const pending = this.#pending;
    this.#pending = null;
    pending.finish(approved);
    return true;
  }

  close() { this.#pending?.cancel(); }
}
