// Formula parser (reference solution).
import { ParseError } from './errors.js';

const COMPARISONS = ['=', '<>', '<', '<=', '>', '>='];

/**
 * AST nodes: number, string, boolean, ref, range (call arguments only), name, call, unary, binary.
 */
export function parse(tokens) {
  let index = 0;
  const peek = (offset = 0) => tokens[index + offset];
  const isOp = (...values) => peek()?.type === 'op' && values.includes(peek().value);
  const next = () => tokens[index++];
  const fail = () => { throw new ParseError('unexpected token', peek()?.pos ?? -1); };

  function comparison() {
    let left = concat();
    while (isOp(...COMPARISONS)) left = { type: 'binary', op: next().value, left, right: concat() };
    return left;
  }
  function concat() {
    let left = additive();
    while (isOp('&')) left = { type: 'binary', op: next().value, left, right: additive() };
    return left;
  }
  function additive() {
    let left = multiplicative();
    while (isOp('+', '-')) left = { type: 'binary', op: next().value, left, right: multiplicative() };
    return left;
  }
  function multiplicative() {
    let left = power();
    while (isOp('*', '/')) left = { type: 'binary', op: next().value, left, right: power() };
    return left;
  }
  function power() {
    const base = unary();
    if (isOp('^')) { next(); return { type: 'binary', op: '^', left: base, right: power() }; }
    return base;
  }
  function unary() {
    if (isOp('-', '+')) return { type: 'unary', op: next().value, operand: unary() };
    return primary();
  }
  function primary() {
    const token = next();
    if (!token) { index -= 1; fail(); }
    if (token.type === 'number') return { type: 'number', value: token.value };
    if (token.type === 'string') return { type: 'string', value: token.value };
    if (token.type === 'ref') return { type: 'ref', value: token.value };
    if (token.type === 'name') {
      if (isOp('(')) {
        next();
        const args = [];
        if (isOp(')')) { next(); return { type: 'call', name: token.value, args }; }
        for (;;) {
          args.push(argument());
          if (isOp(',')) { next(); continue; }
          if (isOp(')')) { next(); break; }
          fail();
        }
        return { type: 'call', name: token.value, args };
      }
      if (token.value === 'TRUE' || token.value === 'FALSE') return { type: 'boolean', value: token.value === 'TRUE' };
      return { type: 'name', value: token.value };
    }
    if (token.type === 'op' && token.value === '(') {
      const inner = comparison();
      if (!isOp(')')) fail();
      next();
      return inner;
    }
    index -= 1;
    return fail();
  }
  function argument() {
    if (peek()?.type === 'ref' && peek(1)?.type === 'op' && peek(1).value === ':' && peek(2)?.type === 'ref') {
      const from = next().value; next(); const to = next().value;
      if (!isOp(',', ')')) fail();
      return {
        type: 'range',
        from: { col: Math.min(from.col, to.col), row: Math.min(from.row, to.row) },
        to: { col: Math.max(from.col, to.col), row: Math.max(from.row, to.row) },
      };
    }
    return comparison();
  }

  const ast = comparison();
  if (index < tokens.length) fail();
  return ast;
}
