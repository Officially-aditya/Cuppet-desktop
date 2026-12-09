const CURRENCIES = Object.freeze({
  USD: { symbol: '$', decimals: 2 },
  EUR: { symbol: '€', decimals: 2 },
  GBP: { symbol: '£', decimals: 2 },
  JPY: { symbol: '¥', decimals: 0 },
});

export function formatMoney(cents, currency = 'USD') {
  if (!Number.isInteger(cents)) throw new TypeError('cents must be an integer');
  const spec = CURRENCIES[currency];
  if (!spec) throw new RangeError(`unknown currency ${currency}`);
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  if (spec.decimals === 0) return `${sign}${spec.symbol}${groupThousands(Math.round(abs / 100))}`;
  const whole = Math.floor(abs / 100);
  const fraction = String(abs % 100).padStart(2, '0');
  return `${sign}${spec.symbol}${groupThousands(whole)}.${fraction}`;
}

export function groupThousands(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
