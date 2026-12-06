// Keep attachments in the user's message and keep their contents out of the
// transcript text and the routing metadata.
export function withAttachmentText(content, attachments) {
  if (!Array.isArray(attachments)) return content;
  const documents = attachments.filter((attachment) => typeof attachment?.text === 'string');
  if (!documents.length) return content;

  const blocks = documents.map(({ name, path, text }) => {
    const label = `Attached file ${JSON.stringify(name || path || 'Untitled')}`;
    if (!text.length) return `${label} (empty file)`;
    // A Markdown file can have fences of its own.
    const fenceLength = (text.match(/`{3,}/g) ?? []).reduce((length, run) => Math.max(length, run.length + 1), 3);
    if (fenceLength > 32) return `${label} (JSON string)\n${JSON.stringify(text)}`;
    const fence = '`'.repeat(fenceLength);
    return `${label}\n${fence}\n${text}\n${fence}`;
  });

  return [content, 'The attached files below are reference material for the user’s request.', ...blocks].filter(Boolean).join('\n\n');
}
