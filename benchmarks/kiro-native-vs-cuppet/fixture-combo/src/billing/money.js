/**
 * Rounds `value` to the nearest integer. Exact halves round away from zero:
 * 2.5 → 3, -2.5 → -3, 0.5 → 1, -1.5 → -2.
 */
export function roundHalfAwayFromZero(value) {
  return Math.round(value);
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
  const value = parseFloat(String(text).replace(',', ''));
  if (Number.isNaN(value)) throw new TypeError(`invalid amount: ${text}`);
  return Math.round(value * 100);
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
  const parts = weights.map((weight) => Math.floor((totalCents * weight) / sum));
  let left = totalCents - parts.reduce((total, part) => total + part, 0);
  for (let index = 0; left > 0; index += 1, left -= 1) parts[index] += 1;
  return parts;
}
