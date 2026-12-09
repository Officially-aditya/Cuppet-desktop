// In-memory spreadsheet (reference solution).
import { ERRORS, ParseError } from './errors.js';
import { evaluate, isError, SheetError } from './evaluate.js';
import { tokenize } from './lexer.js';
import { parse } from './parser.js';
import { parseRef, positionKey } from './refs.js';

const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

function strictRef(ref) {
  const position = typeof ref === 'string' ? parseRef(ref) : null;
  if (!position) throw new RangeError(`invalid cell reference: ${ref}`);
  return position;
}

function compile(input) {
  if (input === '') return { kind: 'value', value: null };
  if (input.startsWith('=')) {
    try {
      return { kind: 'formula', ast: parse(tokenize(input.slice(1))) };
    } catch (error) {
      if (error instanceof ParseError) return { kind: 'value', value: new SheetError(ERRORS.PARSE) };
      throw error;
    }
  }
  const trimmed = input.trim();
  if (NUMBER.test(trimmed)) return { kind: 'value', value: Number(trimmed) };
  const upper = trimmed.toUpperCase();
  if (upper === 'TRUE' || upper === 'FALSE') return { kind: 'value', value: upper === 'TRUE' };
  return { kind: 'value', value: input };
}

export class Sheet {
  #cells = new Map();

  set(ref, input) {
    this.#cells.set(positionKey(strictRef(ref)), compile(String(input)));
  }

  get(ref) {
    const position = strictRef(ref);
    const value = this.#valueAt(position, new Map(), new Set());
    return isError(value) ? value.code : value;
  }

  #valueAt(position, memo, active) {
    const key = positionKey(position);
    if (memo.has(key)) return memo.get(key);
    if (active.has(key)) return new SheetError(ERRORS.CYCLE);
    const cell = this.#cells.get(key);
    if (!cell) return null;
    if (cell.kind === 'value') return cell.value;
    active.add(key);
    const value = evaluate(cell.ast, (other) => this.#valueAt(other, memo, active)) ?? 0;
    active.delete(key);
    memo.set(key, value);
    return value;
  }
}
