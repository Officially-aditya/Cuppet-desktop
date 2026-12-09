/**
 * Shortens `text` to at most `max` Unicode code points (max is an integer ≥ 1). Text that already fits is
 * returned unchanged. Longer text keeps its first max − 1 code points followed by "…", so the result has
 * exactly max code points. Surrogate pairs (such as most emoji) count as one code point and are never split.
 */
export function truncate(text, max) {
  const points = Array.from(text);
  if (points.length <= max) return text;
  return `${points.slice(0, max - 1).join('')}…`;
}

/**
 * Turns text into a URL slug: lower-cases it (String#toLowerCase), then replaces every run of characters
 * other than a–z and 0–9 with a single "-", then removes a leading and a trailing "-".
 * Examples: "  Hello, World!  " → "hello-world"; "ÄBC Déjà" → "bc-d-j"; "Q3 Report" → "q3-report".
 */
export function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
