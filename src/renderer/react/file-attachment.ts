import type { Attachment } from '../types';
import { assertAttachmentTexts, ATTACHMENT_TEXT_LIMIT_MESSAGE, MAX_ATTACHMENT_TEXT_BYTES } from '../../shared/attachment-text.mjs';

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml']);
const MAX_IMAGE_DATA_URL_LENGTH = 20 * 1024 * 1024;
const MAX_PDF_BYTES = 20 * 1024 * 1024;
const BINARY_CONTROLS = /[\u0000-\u0008\u000b\u000e-\u001a\u001c-\u001f]/;

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
};

export async function readComposerAttachment(file: File): Promise<Attachment> {
  const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
  const declaredMime = file.type.split(';', 1)[0].trim().toLowerCase();
  const mime = (!declaredMime || declaredMime === 'application/octet-stream')
    ? IMAGE_MIME_BY_EXTENSION[extension] : declaredMime;
  const metadata = { name: file.name.slice(0, 240), size: file.size };

  if (mime === 'application/pdf' || extension === 'pdf') {
    if (file.size > MAX_PDF_BYTES) throw new Error('PDF attachments can be up to 20 MiB.');
    const { readPdfText } = await import('./pdf-attachment');
    const text = await readPdfText(new Uint8Array(await file.arrayBuffer()));
    return { ...metadata, mime: 'application/pdf', text };
  }

  if (mime?.startsWith('image/')) {
    if (!IMAGE_MIMES.has(mime)) throw new Error('Use a PNG, JPEG, WebP, GIF or SVG image.');
    if (file.size > (MAX_IMAGE_DATA_URL_LENGTH - 64) * 3 / 4) throw new Error('This image is too large to attach.');
    const dataUrl = await readImage(file.type === mime ? file : new Blob([file], { type: mime }));
    if (dataUrl.length > MAX_IMAGE_DATA_URL_LENGTH) throw new Error('This image is too large to attach.');
    return { ...metadata, mime, dataUrl };
  }

  // UTF-16 uses up to two bytes of input per byte of decoded UTF-8 text.
  if (file.size > MAX_ATTACHMENT_TEXT_BYTES * 2 + 2) throw new Error(ATTACHMENT_TEXT_LIMIT_MESSAGE);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  let text: string;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    if (BINARY_CONTROLS.test(text)) throw new Error('Binary data.');
  } catch {
    throw new Error('This file could not be read as UTF-8 or UTF-16 text.');
  }
  const attachment = { ...metadata, mime: mime || 'text/plain', text };
  assertAttachmentTexts([attachment]);
  return attachment;
}

function readImage(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result.length > 0 && blob.size > 0) resolve(reader.result);
      else reject(new Error('The image is empty or could not be read.'));
    };
    reader.onerror = () => reject(new Error('The image could not be read.'));
    reader.onabort = () => reject(new Error('The image could not be read.'));
    reader.readAsDataURL(blob);
  });
}
