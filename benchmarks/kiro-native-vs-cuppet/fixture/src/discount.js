export const DISCOUNT_CODES = Object.freeze({
  SAVE10: { kind: 'percent', value: 10 },
  SAVE25: { kind: 'percent', value: 25 },
  FLAT500: { kind: 'flat', value: 500 },
});

/** Apply a discount code to a subtotal in cents. Unknown or empty codes leave the subtotal unchanged. */
export function applyDiscount(subtotalCents, code) {
  if (!code) return subtotalCents;
  const rule = DISCOUNT_CODES[String(code).toUpperCase()];
  if (!rule) return subtotalCents;
  if (rule.kind === 'percent') return Math.round(subtotalCents * (100 - rule.value) / 100);
  return Math.max(0, subtotalCents - rule.value);
}
