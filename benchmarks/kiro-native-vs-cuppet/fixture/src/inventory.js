/** Stock bookkeeping helpers. Stock is a Map of sku -> quantity. */
export function createStock(entries = []) {
  return new Map(entries.map(({ sku, qty }) => [sku, qty]));
}

export function reserve(stock, items) {
  for (const item of items) {
    const available = stock.get(item.sku) ?? 0;
    if (available < item.qty) throw new Error(`insufficient stock for ${item.sku}`);
  }
  for (const item of items) stock.set(item.sku, stock.get(item.sku) - item.qty);
  return stock;
}

export function lowStock(stock, threshold = 5) {
  return [...stock.entries()].filter(([, qty]) => qty <= threshold).map(([sku]) => sku).sort();
}
