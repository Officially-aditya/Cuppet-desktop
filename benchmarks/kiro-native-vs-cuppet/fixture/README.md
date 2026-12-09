# shop-ledger

A tiny order ledger library.

- `src/money.js` – `formatMoney(cents)` renders integer cents as `$1,234.56`.
- `src/cart.js` – `calcTotal(items, { taxRate, discountCode })` computes an order total in cents.
- `src/discount.js` – discount code table and `applyDiscount`.
- `src/report.js` – `buildReport(orders, options)` builds a per-order text report using `calcTotal`.
- `src/cli.js` – `node src/cli.js report <orders.json> [--tax <rate>]`.
- `src/csv.js` – `parseCsv` / `parseCsvObjects` for importing orders.
- `src/pagination.js` – `paginate(items, page, pageSize)` with 1-based pages.
- `src/duration.js` – `parseDuration` for human-readable durations.
- `src/inventory.js` – stock bookkeeping helpers.

Run the tests with `npm test`.
