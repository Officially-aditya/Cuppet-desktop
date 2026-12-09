/**
 * Returns a predicate that tells whether a string contains `needle`, ignoring ASCII case.
 * Every character of needle is matched literally, so "a.b" does not match "axb" and needles such as "("
 * or "c++" are fine. The predicate is pure: it gives the same answer every time it is called with the same
 * string.
 */
export function containsIgnoringCase(needle) {
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  return (text) => pattern.test(text);
}
