// Formula parser. Work in progress: only numbers, references, + - * /, prefix minus and parentheses so far.
import { ParseError } from './errors.js';

/**
 * Parses a token list from tokenize() into an AST:
 *   { type: 'number', value }
 *   { type: 'ref', value: { col, row } }
 *   { type: 'unary', op, operand }
 *   { type: 'binary', op, left, right }
 * Throws ParseError when the tokens do not form a formula.
 */
export function parse(tokens) {
  let index = 0;
  const peek = () => tokens[index];
  const isOp = (...values) => peek()?.type === 'op' && values.includes(peek().value);
  const next = () => tokens[index++];

  function additive() {
    let left = multiplicative();
    while (isOp('+', '-')) {
      const op = next().value;
      left = { type: 'binary', op, left, right: multiplicative() };
    }
    return left;
  }

  function multiplicative() {
    let left = unary();
    while (isOp('*', '/')) {
      const op = next().value;
      left = { type: 'binary', op, left, right: unary() };
    }
    return left;
  }

  function unary() {
    if (isOp('-')) {
      next();
      return { type: 'unary', op: '-', operand: unary() };
    }
    return primary();
  }

  function primary() {
    const token = next();
    if (!token) throw new ParseError('unexpected end of formula', -1);
    if (token.type === 'number') return { type: 'number', value: token.value };
    if (token.type === 'ref') return { type: 'ref', value: token.value };
    if (token.type === 'op' && token.value === '(') {
      const inner = additive();
      if (!isOp(')')) throw new ParseError('expected )', peek()?.pos ?? -1);
      next();
      return inner;
    }
    throw new ParseError(`unexpected token ${token.value}`, token.pos);
  }

  const ast = additive();
  if (index < tokens.length) throw new ParseError(`unexpected token ${peek().value}`, peek().pos);
  return ast;
}
