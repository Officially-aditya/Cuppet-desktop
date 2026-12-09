/**
 * Returns a NEW array of `items` sorted by `key(item)` (numbers or strings, compared with < and >).
 * The sort is stable: items with equal keys keep their original relative order, in both directions.
 * Items whose key is null or undefined always go last (in their original relative order), for both
 * ascending and descending. `items` is not modified.
 */
export function sortBy(items, key, { descending = false } = {}) {
  const sorted = items.slice().sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    if (ka == null) return 1;
    if (kb == null) return -1;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return descending ? sorted.reverse() : sorted;
}
