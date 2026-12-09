import { applyDiscount } from './discount.js';

export function computeCartTotal(items, { taxRate = 0, discountCode = null } = {}) {
  let subtotal = 0;
  for (const item of items) subtotal += item.priceCents * item.qty;
  const discounted = applyDiscount(subtotal, discountCode);
  return Math.round(discounted * (1 + taxRate));
}

export function itemCount(items) {
  return items.reduce((sum, item) => sum + item.qty, 0);
}
