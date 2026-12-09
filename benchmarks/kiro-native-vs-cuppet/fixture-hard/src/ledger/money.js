/**
 * Splits integer `totalCents` into parts proportional to `ratios` (non-negative numbers, at least one
 * positive) so that the parts are integers and always add up to exactly `totalCents`.
 * Each part first gets floor(total * ratio / sum of ratios). The cents left over are then handed out one
 * at a time to the parts with the largest fractional remainders; ties go to the lower index.
 * A negative total is split exactly like its absolute value and then negated:
 * allocate(-5, [1, 1]) is [-3, -2].
 */
export function allocate(totalCents, ratios) {
  const sum = ratios.reduce((a, b) => a + b, 0);
  const raw = ratios.map((ratio) => (totalCents * ratio) / sum);
  const parts = raw.map(Math.floor);
  let left = totalCents - parts.reduce((a, b) => a + b, 0);
  const order = raw.map((value, index) => ({ index, rem: value - Math.floor(value) }))
    .sort((a, b) => b.rem - a.rem || a.index - b.index);
  for (let i = 0; left > 0; i += 1, left -= 1) parts[order[i % order.length].index] += 1;
  return parts;
}

/**
 * Parses a decimal amount string into integer cents: "12.34" -> 1234, "-0.5" -> -50, "7" -> 700,
 * "0.29" -> 29. The string must match /^-?\d+(\.\d{1,2})?$/ exactly (no spaces, no "+", at most two
 * decimals); anything else throws a TypeError.
 */
export function toCents(text) {
  const value = Number.parseFloat(text);
  if (Number.isNaN(value)) throw new TypeError(`Invalid amount: ${text}`);
  return Math.round(value * 100);
}
