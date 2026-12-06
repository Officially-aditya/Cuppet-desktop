/// <reference types="vite/client" />
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { attachmentTextBytes, ATTACHMENT_TEXT_LIMIT_MESSAGE, MAX_ATTACHMENT_TEXT_BYTES } from '../../shared/attachment-text.mjs';

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export async function readPdfText(data: Uint8Array): Promise<string> {
  const task = getDocument({ data, disableFontFace: true, useSystemFonts: false, useWasm: false, stopAtErrors: true });
  try {
    const pdf = await task.promise;
    const pages = [];
    let hasText = false;
    let bytes = 0;
    for (let number = 1; number <= pdf.numPages; number += 1) {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      const text = content.items.map((item) => 'str' in item ? item.str + (item.hasEOL ? '\n' : '') : '').join('');
      const pageHasText = Boolean(text.trim());
      hasText ||= pageHasText;
      const pageText = pageHasText ? text : `[Page ${number} has no selectable text.]`;
      bytes += attachmentTextBytes(pageText) + (pages.length ? 2 : 0);
      if (bytes > MAX_ATTACHMENT_TEXT_BYTES) throw new Error(ATTACHMENT_TEXT_LIMIT_MESSAGE);
      pages.push(pageText);
    }
    if (!hasText) throw new Error('This PDF has no selectable text. Attach a text export or screenshots of the relevant pages.');
    return pages.join('\n\n');
  } catch (error) {
    if (error instanceof Error && error.name === 'PasswordException') {
      throw new Error('This PDF is password-protected. Attach an unlocked copy.');
    }
    throw error;
  } finally {
    await task.destroy().catch(() => undefined);
  }
}
