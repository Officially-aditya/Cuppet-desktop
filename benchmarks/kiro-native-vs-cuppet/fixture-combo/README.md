# toolbox

Three small libraries with no dependencies:

- `src/billing/`: helpers for invoices (money, dates, text, matching, sorting, collections, options, totals,
  CSV export), re-exported from `src/billing/index.js`.
- `src/sheet/`: a tiny in-memory spreadsheet engine (work in progress). `src/sheet/SPEC.md` is the target
  behaviour.
- `src/queue.js`: a promise-based task queue (not implemented yet). Its doc comment is the specification.

Run the tests with `npm test`.
