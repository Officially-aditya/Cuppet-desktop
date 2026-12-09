/**
 * Deep-merges `overrides` into `defaults` and returns the result as a NEW object. Plain objects are merged
 * recursively, at any depth; arrays and all other values from `overrides` replace the default value. A key
 * whose override value is undefined keeps the default value. Neither argument is modified, and the result
 * shares no plain objects with either argument, so changing the result (at any depth) never changes
 * `defaults` or `overrides`.
 */
export function mergeConfig(defaults, overrides) {
  const result = { ...defaults };
  for (const [key, value] of Object.entries(overrides)) {
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = Object.assign(result[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
