# sheet

A tiny in-memory spreadsheet engine with no dependencies.

- `src/sheet/refs.js`: cell reference parsing and formatting.
- `src/sheet/lexer.js`: formula tokenizer.
- `src/sheet/parser.js`: formula parser (work in progress).
- `src/sheet/evaluate.js`: formula evaluator (work in progress).
- `src/sheet/sheet.js`: the `Sheet` class.
- `src/sheet/SPEC.md`: the behaviour `Sheet` must have.

Run the tests with `npm test`.
