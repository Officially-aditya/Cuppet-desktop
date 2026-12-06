import type { Attachment } from '../types';

// One small LRU for every lazily loaded transcript image: message attachments and browser screenshots.
const MAX_IMAGES = 12;
const MAX_DATA_LENGTH = 16 * 1024 * 1024;
const images = new Map<string, Attachment>();
const pending = new Map<string, Promise<Attachment>>();
let dataLength = 0;
const keyFor = (sessionId: string, messageId: string, index: number) => JSON.stringify([sessionId, messageId, index]);
const toolKeyFor = (sessionId: string, executionId: string, index: number) => JSON.stringify(['tool', sessionId, executionId, index]);

export function cachedAttachment(sessionId: string, messageId: string, index: number) {
  return cached(keyFor(sessionId, messageId, index));
}

export async function loadAttachment(sessionId: string, messageId: string, index: number): Promise<Attachment> {
  return load(keyFor(sessionId, messageId, index), () => window.cuppet.sessions.attachment(sessionId, messageId, index), 'This image is no longer available.');
}

export function cachedToolImage(sessionId: string, executionId: string, index: number) {
  return cached(toolKeyFor(sessionId, executionId, index));
}

/** A screenshot a browserControl tool returned. The runtime keeps only each chat's newest screenshots. */
export async function loadToolImage(sessionId: string, executionId: string, index: number): Promise<Attachment> {
  return load(toolKeyFor(sessionId, executionId, index), () => window.cuppet.sessions.toolImage(sessionId, executionId, index),
    'This screenshot is no longer kept. Cuppet keeps the latest 40 per chat.');
}

function cached(key: string) {
  const image = images.get(key);
  if (image) { images.delete(key); images.set(key, image); }
  return image;
}

function load(key: string, fetch: () => Promise<Attachment | null>, missing: string): Promise<Attachment> {
  const hit = cached(key);
  if (hit) return Promise.resolve(hit);
  const existing = pending.get(key);
  if (existing) return existing;
  const request = fetch().then(image => {
    if (!image?.dataUrl) throw new Error(missing);
    const length = image.dataUrl.length;
    if (length <= MAX_DATA_LENGTH) {
      images.set(key, image);
      dataLength += length;
      while (images.size > MAX_IMAGES || dataLength > MAX_DATA_LENGTH) {
        const oldest = images.keys().next().value!;
        dataLength -= images.get(oldest)?.dataUrl?.length ?? 0;
        images.delete(oldest);
      }
    }
    return image;
  }).finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}
