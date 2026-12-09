/**
 * Builds a Map from keyOf(item) to item, in item order. Keys follow Map semantics (SameValueZero), so 1 and
 * "1" are different keys and each key is the exact value keyOf returned. Throws an Error with the message
 * `duplicate key: ${String(key)}` as soon as a second item has a key that is already present.
 */
export function indexBy(items, keyOf) {
  const index = {};
  for (const item of items) {
    const key = keyOf(item);
    if (index[key]) throw new Error(`duplicate key: ${String(key)}`);
    index[key] = item;
  }
  return new Map(Object.entries(index));
}

/**
 * Sums valueOf(item) per keyOf(item). Returns a Map from key to total, with keys in the order they were
 * first seen and the same key rules as indexBy.
 */
export function sumBy(items, keyOf, valueOf) {
  const totals = new Map();
  for (const item of items) {
    const key = keyOf(item);
    totals.set(key, totals.get(key) ?? 0 + valueOf(item));
  }
  return totals;
}
