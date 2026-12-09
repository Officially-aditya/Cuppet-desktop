export function allocate(totalCents, ratios) {
  if (totalCents < 0) return allocate(-totalCents, ratios).map((part) => -part || 0);
  const sum = ratios.reduce((a, b) => a + b, 0);
  const raw = ratios.map((ratio) => (totalCents * ratio) / sum);
  const parts = raw.map(Math.floor);
  let left = totalCents - parts.reduce((a, b) => a + b, 0);
  const order = raw.map((value, index) => ({ index, rem: value - Math.floor(value) }))
    .sort((a, b) => b.rem - a.rem || a.index - b.index);
  for (let i = 0; left > 0; i += 1, left -= 1) parts[order[i % order.length].index] += 1;
  return parts;
}

export function toCents(text) {
  if (typeof text !== 'string' || !/^-?\d+(\.\d{1,2})?$/.test(text)) throw new TypeError(`Invalid amount: ${text}`);
  const negative = text.startsWith('-');
  const [whole, fraction = ''] = (negative ? text.slice(1) : text).split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return negative ? -cents : cents;
}
