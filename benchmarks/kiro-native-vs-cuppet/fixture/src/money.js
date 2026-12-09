/**
 * Format integer cents as a US dollar string, e.g. 123456 -> "$1,234.56".
 * Negative amounts render as "-$1.00".
 */
export function formatMoney(cents) {
  if (!Number.isInteger(cents)) throw new TypeError('cents must be an integer');
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const fraction = String(abs % 100).padStart(2, '0');
  return `${sign}$${groupThousands(whole)}.${fraction}`;
}

export function groupThousands(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
