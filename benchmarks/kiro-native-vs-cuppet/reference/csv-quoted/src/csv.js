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
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inQuotes) {
      if (char === '"' && text[index + 1] === '"') { field += '"'; index += 1; }
      else if (char === '"') inQuotes = false;
      else field += char;
    } else if (char === '"') inQuotes = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n' || (char === '\r' && text[index + 1] === '\n')) {
      if (char === '\r') index += 1;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += char;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** Parse CSV with a header row into objects keyed by header names. */
export function parseCsvObjects(text) {
  const [header = [], ...rows] = parseCsv(text);
  return rows.map((row) => Object.fromEntries(header.map((name, index) => [name, row[index] ?? ''])));
}
