const imageProviders = new Set(['codex', 'claude-code', 'kiro', 'opencode', 'antigravity']);
export const supportsDesktopImages = providerID => imageProviders.has(providerID);
export const validDesktopApp = value => typeof value === 'string' && value.length <= 80 &&
  Boolean(value.trim()) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);

// Keep malformed requests away from the helper's fail-closed wire protocol.
// Permissions, freshness and the identity of each control remain native checks.
const actionFields = {
  press: ['ref'],
  set_value: ['ref', 'text'],
  scroll: ['ref', 'direction'],
  focus: [],
  key: ['key'],
  click: ['x', 'y'],
  double_click: ['x', 'y'],
  drag: ['x', 'y', 'endX', 'endY'],
};
export const desktopKeys = Object.freeze(['left', 'right', 'up', 'down', 'tab', 'escape', 'home', 'end', 'enter']);
const maxControlRef = 256; // LIMIT in native/desktop-use/src/main.rs

export function desktopActionError(args, frame) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'Provide a desktop action object.';
  const { action, snapshotId, ref, text } = args;
  if (typeof action !== 'string' || !Object.hasOwn(actionFields, action)) return 'Choose an advertised desktop action.';
  if (!Number.isSafeInteger(snapshotId) || snapshotId < 1) return 'Use the integer snapshotId from the latest observation.';
  const fields = ['snapshotId', 'action', ...actionFields[action]];
  if (fields.some(key => !Object.hasOwn(args, key)) || Object.keys(args).some(key => !fields.includes(key)))
    return 'For ' + action + ', provide exactly ' + fields.join(', ') + '.';
  if (fields.includes('ref') && (!Number.isInteger(ref) || ref < 1 || ref > maxControlRef))
    return 'Use a control ref from the latest observation that supports this action.';
  if (action === 'set_value' && (typeof text !== 'string' || /[\p{Cc}\p{Cs}]/u.test(text) || new TextEncoder().encode(text).length > 2048))
    return 'Provide valid Unicode text without control characters, up to 2048 UTF-8 bytes.';
  if (action === 'scroll' && !['up', 'down'].includes(args.direction)) return 'Use direction up or down.';
  if (action === 'key' && !desktopKeys.includes(args.key)) return 'Set key to one of ' + desktopKeys.join(', ') + '.';
  if (fields.includes('x')) {
    const inBounds = (x, y) => Number.isInteger(x) && x >= 0 && x <= 0xffffffff &&
      Number.isInteger(y) && y >= 0 && y <= 0xffffffff &&
      (frame?.snapshotId !== snapshotId || (x < frame.width && y < frame.height));
    if (!inBounds(args.x, args.y) || (action === 'drag' && !inBounds(args.endX, args.endY)))
      return 'Use nonnegative integer coordinates within the latest screenshot. Each x must be below width and each y below height.';
  }
  return '';
}
