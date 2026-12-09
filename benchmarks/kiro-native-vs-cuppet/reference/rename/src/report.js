import { computeCartTotal } from './cart.js';
import { formatMoney } from './money.js';

export function buildReport(orders, { taxRate = 0 } = {}) {
  const lines = [];
  let totalCents = 0;
  for (const order of orders) {
    const total = computeCartTotal(order.items, { taxRate, discountCode: order.discountCode ?? null });
    totalCents += total;
    lines.push(`${order.id}: ${formatMoney(total)}`);
  }
  lines.push(`TOTAL (${orders.length} orders): ${formatMoney(totalCents)}`);
  return { lines, totalCents, orderCount: orders.length, text: lines.join('\n') };
}
