import { applyDiscount } from './discount.js';

/**
 * Compute an order total in cents.
 * items: [{ sku, priceCents, qty }]
 * The discount is applied to the subtotal first, then tax; the result is rounded to whole cents.
 */
export function calcTotal(items, { taxRate = 0, discountCode = null } = {}) {
  let subtotal = 0;
  for (const item of items) subtotal += item.priceCents * item.qty;
  const discounted = applyDiscount(subtotal, discountCode);
  return Math.round(discounted * (1 + taxRate));
}

export function itemCount(items) {
  return items.reduce((sum, item) => sum + item.qty, 0);
}
