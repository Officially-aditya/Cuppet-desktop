import type { Attachment } from '../types';

/**
 * Lets other parts of the window, such as the Browser tab, add files and text to the chat
 * composer of a session. The composer listening for that session answers synchronously.
 */
export const COMPOSER_ATTACH_EVENT = 'cuppet:composer-attach';

export type ComposerAttachResult = 'attached' | 'full' | 'unavailable';
export type ComposerAttachRequest = {
  sessionId: string;
  attachments: Attachment[];
  /** Added after any text already typed, on its own paragraph. */
  text?: string;
  result: ComposerAttachResult;
};

/** Asks the composer of `sessionId` (or `draft:<projectId>`) to take the attachments. 'unavailable' means no composer answered. */
export function requestComposerAttach(sessionId: string, attachments: Attachment[], text = ''): ComposerAttachResult {
  const detail: ComposerAttachRequest = { sessionId, attachments, text, result: 'unavailable' };
  window.dispatchEvent(new CustomEvent(COMPOSER_ATTACH_EVENT, { detail }));
  return detail.result;
}

/** Inserts text (such as a file reference, diff hunk, or console context) into the active composer. */
export function requestComposerInsert(targetId: string, text: string): ComposerAttachResult {
  return requestComposerAttach(targetId, [], text);
}

/** Text with `addition` appended as a new paragraph. */
export function appendComposerText(current: string, addition: string): string {
  const extra = addition.trim();
  if (!extra) return current;
  const base = current.replace(/\s+$/, '');
  return base ? `${base}\n\n${extra}` : extra;
}
