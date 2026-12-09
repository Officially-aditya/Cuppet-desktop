import { calcTotal } from './cart.js';
import { formatMoney } from './money.js';

/**
 * Build a text report for a list of orders.
 * orders: [{ id, items, discountCode? }]
 */
export function buildReport(orders, { taxRate = 0 } = {}) {
  const lines = [];
  let totalCents = 0;
  for (const order of orders) {
    const total = calcTotal(order.items, { taxRate, discountCode: order.discountCode ?? null });
    totalCents += total;
    lines.push(`${order.id}: ${formatMoney(total)}`);
  }
  lines.push(`TOTAL (${orders.length} orders): ${formatMoney(totalCents)}`);
  return { lines, totalCents, orderCount: orders.length, text: lines.join('\n') };
}
