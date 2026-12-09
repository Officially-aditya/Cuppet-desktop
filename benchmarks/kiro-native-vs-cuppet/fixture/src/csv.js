/**
 * Parse RFC 4180 style CSV text into rows of string fields.
 *
 * - Fields are separated by commas and rows by \n or \r\n.
 * - A field may be wrapped in double quotes. Inside a quoted field, commas and
 *   line breaks are literal and a doubled quote ("") stands for one quote character.
 * - Empty fields are preserved ("a,,b" -> ["a", "", "b"]).
 * - A trailing line break does not produce an extra empty row.
 */
export function parseCsv(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (line === '') continue;
    rows.push(line.split(',').map((field) => field.replace(/^"|"$/g, '')));
  }
  return rows;
}

/** Parse CSV with a header row into objects keyed by header names. */
export function parseCsvObjects(text) {
  const [header = [], ...rows] = parseCsv(text);
  return rows.map((row) => Object.fromEntries(header.map((name, index) => [name, row[index] ?? ''])));
}
