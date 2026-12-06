const INLINE_ATTACHMENT_LIMIT = 32 * 1024;

// Full attachment data stays in SQLite/provider history; desktop history loads it on demand.
export function projectSessionPayload(session) {
  return { ...session, messages: session.messages.map(projectMessagePayload) };
}

export function projectMessagePayload(message) {
  return {
    ...message,
    attachments: message.attachments?.map((attachment) => {
      if (!attachment || typeof attachment !== 'object') return attachment;
      if (typeof attachment.text !== 'string' && (!attachment.dataUrl || attachment.dataUrl.length <= INLINE_ATTACHMENT_LIMIT)) return attachment;
      const { text, dataUrl, ...metadata } = attachment;
      return {
        ...metadata,
        ...(typeof text === 'string' ? { hasText: true } : {}),
        ...(dataUrl && (dataUrl.length > INLINE_ATTACHMENT_LIMIT ? { hasData: true } : { dataUrl })),
      };
    }),
  };
}
