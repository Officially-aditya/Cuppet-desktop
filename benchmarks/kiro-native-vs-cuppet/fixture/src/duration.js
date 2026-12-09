/**
 * Parse a human-readable duration into milliseconds.
 *
 * Units: d (days), h (hours), m (minutes), s (seconds), ms (milliseconds).
 * - Components appear in descending unit order, each unit at most once:
 *   "1h30m", "45s", "2d4h", "1m500ms".
 * - Whitespace between components is allowed: "1h 30m".
 * - Only the last component may have a decimal value: "1.5h" is 5400000.
 * - The result is rounded to a whole number of milliseconds.
 *
 * Throws TypeError when input is not a string.
 * Throws SyntaxError for anything else that does not match the rules above, including
 * an empty string, a bare number ("10"), an unknown unit, wrong order ("30m1h"),
 * a repeated unit ("1h1h"), a negative value, or a decimal before the last component.
 */
export function parseDuration(input) {
  throw new Error('parseDuration is not implemented');
}
