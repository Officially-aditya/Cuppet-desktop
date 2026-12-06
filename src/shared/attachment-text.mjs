// Keep the renderer and both send paths on the same byte budget. Reject excess
// text instead of leaving a file name with only part of the document behind it.
export const MAX_ATTACHMENT_TEXT_BYTES = 256 * 1024;
export const ATTACHMENT_TEXT_LIMIT_MESSAGE = 'Text attachments can contain up to 256 KiB per message.';
const encoder = new TextEncoder();

export function attachmentTextBytes(text) {
  return encoder.encode(text).byteLength;
}

export function assertAttachmentTexts(attachments) {
  let total = 0;
  for (const attachment of attachments) {
    if (attachment?.text === undefined) continue;
    if (typeof attachment.text !== 'string' || attachment.text.includes('\0')) {
      throw new TypeError('Attachment contents must be valid text.');
    }
    if (attachment.text.length > MAX_ATTACHMENT_TEXT_BYTES) throw new Error(ATTACHMENT_TEXT_LIMIT_MESSAGE);
    total += attachmentTextBytes(attachment.text);
    if (total > MAX_ATTACHMENT_TEXT_BYTES) throw new Error(ATTACHMENT_TEXT_LIMIT_MESSAGE);
  }
}
