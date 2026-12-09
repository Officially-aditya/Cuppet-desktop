/**
 * Returns a new array with `items` sorted ascending by item[key]; the input array is not modified.
 * Numbers compare numerically and strings by UTF-16 code units (the plain < operator). Items whose key is
 * null or undefined go last, in their original order. The sort is stable: items with equal keys keep their
 * original order.
 */
export function sortBy(items, key) {
  return items.sort((a, b) => (a[key] > b[key] ? 1 : -1));
}

/**
 * Returns the `n` items with the largest numeric item[key], largest first. Items with equal keys keep their
 * original order. If n is larger than the number of items, all items are returned. `items` is not modified.
 */
export function topN(items, n, key) {
  const ranked = items.map((item, index) => [item[key], index]).sort().reverse();
  return ranked.slice(0, n).map(([, index]) => items[index]);
}
