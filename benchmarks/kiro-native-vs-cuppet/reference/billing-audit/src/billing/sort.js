/**
 * Returns a new array with `items` sorted ascending by item[key]; the input array is not modified.
 * Numbers compare numerically and strings by UTF-16 code units (the plain < operator). Items whose key is
 * null or undefined go last, in their original order. The sort is stable: items with equal keys keep their
 * original order.
 */
export function sortBy(items, key) {
  return [...items].sort((a, b) => {
    const left = a[key];
    const right = b[key];
    if (left == null || right == null) return (left == null) - (right == null);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

/**
 * Returns the `n` items with the largest numeric item[key], largest first. Items with equal keys keep their
 * original order. If n is larger than the number of items, all items are returned. `items` is not modified.
 */
export function topN(items, n, key) {
  return [...items].sort((a, b) => b[key] - a[key]).slice(0, n);
}
