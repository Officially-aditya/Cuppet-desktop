/**
 * Rounds `value` to the nearest integer. Exact halves round away from zero:
 * 2.5 → 3, -2.5 → -3, 0.5 → 1, -1.5 → -2.
 */
export function roundHalfAwayFromZero(value) {
  const rounded = Math.round(Math.abs(value));
  return value < 0 ? -rounded : rounded;
}

/**
 * Parses a decimal amount string into integer cents.
 * Accepted format: an optional leading "-", then either plain digits ("1234") or digits grouped in threes
 * with commas ("1,234,567", the first group having 1 to 3 digits), then optionally "." followed by exactly
 * one or two digits. Surrounding whitespace is not allowed.
 * Examples: "12" → 1200, "-0.5" → -50, "0.29" → 29, "1,234,567.89" → 123456789.
 * Anything else throws a TypeError, including "", "1.", ".5", "12abc", " 12", "1,23", "1234,567" and "1.234".
 */
export function toCents(text) {
  const match = /^(-?)(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/.exec(String(text));
  if (typeof text !== 'string' || !match) throw new TypeError(`invalid amount: ${text}`);
  const cents = Number(match[2].replaceAll(',', '')) * 100 + Number((match[3] ?? '').padEnd(2, '0'));
  return match[1] ? -cents : cents;
}

/**
 * Splits `totalCents` (a non-negative integer) into integer parts proportional to `weights` (non-negative
 * numbers). The parts always add up to exactly totalCents. Each part starts as
 * floor(totalCents * weight / sumOfWeights); the cents left over are then handed out one at a time to the
 * parts with the largest fractional remainder, ties going to the lower index.
 * Examples: allocate(100, [1, 1, 1]) → [34, 33, 33]; allocate(100, [1, 2]) → [33, 67]; allocate(10, [1, 3]) → [3, 7].
 * Throws a RangeError if weights is empty or every weight is zero.
 */
export function allocate(totalCents, weights) {
  const sum = weights.reduce((total, weight) => total + weight, 0);
  if (!weights.length || sum === 0) throw new RangeError('weights must contain a positive weight');
  const exact = weights.map((weight) => (totalCents * weight) / sum);
  const parts = exact.map(Math.floor);
  let left = totalCents - parts.reduce((total, part) => total + part, 0);
  const order = exact.map((value, index) => [value - Math.floor(value), index]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let position = 0; left > 0; position += 1, left -= 1) parts[order[position][1]] += 1;
  return parts;
}
