import { resolveOptions } from './config.js';
import { roundHalfAwayFromZero } from './money.js';

/**
 * Totals invoice lines. Each line is { qty, unitCents, discountPct } where discountPct defaults to 0.
 * A line's net amount is roundHalfAwayFromZero(qty * unitCents * (1 - discountPct / 100)), and subtotal is
 * the sum of the line net amounts. With the options resolved by resolveOptions(options):
 *   - tax.inclusive false: tax = roundHalfAwayFromZero(subtotal * rate) and total = subtotal + tax;
 *   - tax.inclusive true: total = subtotal and tax = total - roundHalfAwayFromZero(total / (1 + rate)).
 * Tax is rounded once, on the subtotal, never per line. Returns { subtotal, tax, total } in integer cents.
 */
export function invoiceTotals(lines, options) {
  const { tax: { rate, inclusive } } = resolveOptions(options);
  let subtotal = 0;
  let tax = 0;
  for (const { qty, unitCents, discountPct = 0 } of lines) {
    const net = roundHalfAwayFromZero(qty * unitCents * (1 - discountPct / 100));
    subtotal += net;
    tax += inclusive ? net - roundHalfAwayFromZero(net / (1 + rate)) : roundHalfAwayFromZero(net * rate);
  }
  return { subtotal, tax, total: inclusive ? subtotal : subtotal + tax };
}
