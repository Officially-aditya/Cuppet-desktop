const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = (value) => (isPlainObject(value) ? mergeConfig(value, {}) : value);

export function mergeConfig(defaults, overrides) {
  const result = {};
  for (const [key, value] of Object.entries(defaults)) result[key] = clone(value);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    result[key] = isPlainObject(value) && isPlainObject(result[key]) ? mergeConfig(result[key], value) : clone(value);
  }
  return result;
}
