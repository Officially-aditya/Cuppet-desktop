const imageProviders = new Set(['codex', 'claude-code', 'kiro', 'opencode', 'antigravity']);
export const supportsDesktopImages = providerID => imageProviders.has(providerID);
export const validDesktopApp = value => typeof value === 'string' && value.length <= 80 &&
  Boolean(value.trim()) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
