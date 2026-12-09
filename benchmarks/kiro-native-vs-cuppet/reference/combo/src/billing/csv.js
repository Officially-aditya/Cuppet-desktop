/**
 * Formats one CSV row (RFC 4180). Fields are joined with ",". null and undefined become empty fields and
 * other values are converted with String(). A field is wrapped in double quotes when it contains a comma, a
 * double quote, a carriage return or a line feed, and then every double quote inside it is doubled.
 * The row has no line ending.
 */
export function toCsvRow(fields) {
  return fields.map((field) => {
    const text = field == null ? '' : String(field);
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  }).join(',');
}
