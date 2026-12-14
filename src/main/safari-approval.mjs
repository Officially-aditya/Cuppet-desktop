// The title is for identifying the chat only. The request cannot supply
// the application name, the permission text or any button labels.
export class SafariApprovalDialog {
  #pending;

  cancel(requestId) {
    if (!this.#pending || (requestId && this.#pending.requestId !== requestId)) return;
    this.#pending.controller.abort();
  }

  async ask({ requestId, title }, window, dialog) {
    if (!requestId || this.#pending || !window || window.isDestroyed()) return false;
    const controller = new AbortController();
    this.#pending = { requestId, controller };
    try {
      const chat = String(title || 'Untitled chat').replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 100);
      const result = await dialog.showMessageBox(window, {
        type: 'question',
        message: 'Allow Codex to use Safari for this turn?',
        detail: `Chat “${chat}”\n\nComputer Use can read and control Safari, including other tabs and signed-in pages. Stop the chat to end access early.`,
        buttons: ['Cancel', 'Allow for This Turn'],
        defaultId: 0,
        cancelId: 0,
        signal: controller.signal,
      });
      return !controller.signal.aborted && !window.isDestroyed() && result.response === 1;
    } catch {
      return false;
    } finally {
      this.#pending = null;
    }
  }
}
