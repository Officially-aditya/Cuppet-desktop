// In-memory spreadsheet. Work in progress; SPEC.md is the target behaviour.
import { evaluate } from './evaluate.js';
import { tokenize } from './lexer.js';
import { parse } from './parser.js';
import { parseRef, positionKey } from './refs.js';

export class Sheet {
  #cells = new Map();

  set(ref, input) {
    this.#cells.set(positionKey(parseRef(ref)), String(input));
  }

  get(ref) {
    return this.#valueAt(parseRef(ref));
  }

  #valueAt(position) {
    const input = this.#cells.get(positionKey(position)) ?? '';
    if (input === '') return null;
    if (input.startsWith('=')) {
      return evaluate(parse(tokenize(input.slice(1))), (other) => this.#valueAt(other));
    }
    const number = Number(input);
    return Number.isNaN(number) ? input : number;
  }
}
