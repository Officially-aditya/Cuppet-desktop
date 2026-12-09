// Formula tokenizer. Complete: it produces every token the grammar in SPEC.md needs.
import { ParseError } from './errors.js';
import { parseRef } from './refs.js';

const OPERATORS = ['<=', '>=', '<>', '+', '-', '*', '/', '^', '&', '=', '<', '>', '(', ')', ',', ':'];

/**
 * Splits formula text (without the leading "=") into tokens:
 *   { type: 'number', value: 1.5, pos }
 *   { type: 'string', value: 'text', pos }
 *   { type: 'ref', value: { col, row }, text: 'B3', pos }
 *   { type: 'name', value: 'SUM', pos }        (upper-cased)
 *   { type: 'op', value: '<=', pos }
 * Throws ParseError for anything else.
 */
export function tokenize(text) {
  const tokens = [];
  let pos = 0;
  while (pos < text.length) {
    const char = text[pos];
    if (char === ' ' || char === '\t') { pos += 1; continue; }

    const number = /^(\d+(\.\d*)?|\.\d+)/.exec(text.slice(pos));
    if (number) {
      tokens.push({ type: 'number', value: Number(number[0]), pos });
      pos += number[0].length;
      continue;
    }

    if (char === '"') {
      let value = '';
      let index = pos + 1;
      for (;;) {
        if (index >= text.length) throw new ParseError('unterminated string', pos);
        if (text[index] === '"') {
          if (text[index + 1] === '"') { value += '"'; index += 2; continue; }
          break;
        }
        value += text[index];
        index += 1;
      }
      tokens.push({ type: 'string', value, pos });
      pos = index + 1;
      continue;
    }

    const word = /^[A-Za-z]+\d*/.exec(text.slice(pos));
    if (word) {
      if (/\d/.test(word[0])) {
        const ref = parseRef(word[0]);
        if (!ref) throw new ParseError(`invalid reference ${word[0]}`, pos);
        tokens.push({ type: 'ref', value: ref, text: word[0].toUpperCase(), pos });
      } else {
        tokens.push({ type: 'name', value: word[0].toUpperCase(), pos });
      }
      pos += word[0].length;
      continue;
    }

    const operator = OPERATORS.find((candidate) => text.startsWith(candidate, pos));
    if (operator) {
      tokens.push({ type: 'op', value: operator, pos });
      pos += operator.length;
      continue;
    }

    throw new ParseError(`unexpected character ${char}`, pos);
  }
  return tokens;
}
