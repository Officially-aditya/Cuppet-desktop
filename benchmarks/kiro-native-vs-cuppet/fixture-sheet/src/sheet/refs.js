// Cell reference helpers. Positions are zero-based: A1 is { col: 0, row: 0 }.

const REF = /^([A-Za-z]+)([1-9]\d*)$/;

/** Parses "B3" (any letter case) into { col: 1, row: 2 }. Returns null when text is not a reference. */
export function parseRef(text) {
  const match = REF.exec(String(text));
  if (!match) return null;
  let col = 0;
  for (const letter of match[1].toUpperCase()) col = col * 26 + (letter.charCodeAt(0) - 64);
  return { col: col - 1, row: Number(match[2]) - 1 };
}

/** Formats { col: 1, row: 2 } as "B3". */
export function formatRef({ col, row }) {
  let letters = '';
  for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return `${letters}${row + 1}`;
}

/** A string key for a position, usable in a Map. */
export function positionKey({ col, row }) {
  return `${col},${row}`;
}
