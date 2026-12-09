/**
 * Formats a ratio as a percentage with `digits` decimals (default 1): 0.1234 -> "12.3%", 1 -> "100.0%",
 * -0.05 -> "-5.0%". A value that rounds to zero at the requested precision is shown without a minus
 * sign: -0.0001 -> "0.0%", and formatPercent(-0.00001, 2) -> "0.00%".
 */
export function formatPercent(ratio, digits = 1) {
  return `${(ratio * 100).toFixed(digits)}%`;
}

/** Shortens `text` to at most `max` characters, replacing the end with "…" when it has to be cut. */
export function truncate(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
