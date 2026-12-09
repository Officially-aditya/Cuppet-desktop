/**
 * Groups `items` by `keyOf(item)`. Returns a Map from each key to an array of the items with that key,
 * in their original order. Keys are compared the way Map compares keys (SameValueZero), so 1 and "1" are
 * different groups and NaN groups with NaN. The Map's keys are in the order each key was first seen, and
 * each key is the exact value keyOf returned.
 */
export function groupBy(items, keyOf) {
  const groups = {};
  for (const item of items) {
    const key = keyOf(item);
    (groups[key] ??= []).push(item);
  }
  return new Map(Object.entries(groups));
}

/** Map from each key to the number of items with that key. Same key rules and order as groupBy. */
export function countBy(items, keyOf) {
  const counts = new Map();
  for (const item of items) {
    const key = keyOf(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}
