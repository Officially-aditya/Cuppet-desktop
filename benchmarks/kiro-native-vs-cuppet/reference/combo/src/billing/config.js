/** Default invoice options. Treat as read-only. */
export const DEFAULTS = { currency: 'USD', memo: 'Thank you', tax: { rate: 0.2, inclusive: false } };

/**
 * Returns the effective invoice options: DEFAULTS overridden by `options` (which may be omitted), merged one
 * level deep for `tax`, so { tax: { rate: 0 } } keeps the default tax.inclusive. A property that is missing
 * or undefined uses the default; every other value, including 0, false and "", is kept. The result always
 * has exactly the keys currency, memo and tax, and tax has exactly rate and inclusive. Neither DEFAULTS nor
 * options is modified, and the result shares no objects with either of them.
 */
export function resolveOptions(options = {}) {
  const tax = options.tax ?? {};
  return {
    currency: options.currency ?? DEFAULTS.currency,
    memo: options.memo ?? DEFAULTS.memo,
    tax: { rate: tax.rate ?? DEFAULTS.tax.rate, inclusive: tax.inclusive ?? DEFAULTS.tax.inclusive },
  };
}
