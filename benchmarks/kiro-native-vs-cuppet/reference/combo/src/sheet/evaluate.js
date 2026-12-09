// Formula evaluator (reference solution). Values: null (empty), number, string, boolean, SheetError.
import { ERRORS } from './errors.js';

export class SheetError {
  constructor(code) { this.code = code; }
}
export const isError = (value) => value instanceof SheetError;
const err = (code) => new SheetError(code);

function toNumber(value) {
  if (value === null) return 0;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return value;
  return err(ERRORS.VALUE);
}
function toText(value) {
  if (value === null) return '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return String(value);
}
const finite = (number) => (Number.isFinite(number) ? number : err(ERRORS.NUM));

const AGGREGATES = {
  SUM: (values) => finite(values.reduce((total, value) => total + value, 0)),
  COUNT: (values) => values.length,
  AVERAGE: (values) => (values.length ? finite(values.reduce((total, value) => total + value, 0) / values.length) : err(ERRORS.DIV0)),
  MIN: (values) => (values.length ? Math.min(...values) : 0),
  MAX: (values) => (values.length ? Math.max(...values) : 0),
};

/** `valueOf(position)` returns the value of a cell (null when empty). */
export function evaluate(node, valueOf) {
  const run = (child) => evaluate(child, valueOf);
  switch (node.type) {
    case 'number': case 'string': case 'boolean': return node.value;
    case 'ref': return valueOf(node.value);
    case 'name': return err(ERRORS.NAME);
    case 'unary': {
      const operand = run(node.operand);
      if (isError(operand)) return operand;
      const number = toNumber(operand);
      if (isError(number)) return number;
      return finite(node.op === '-' ? -number : number);
    }
    case 'binary': {
      const left = run(node.left);
      if (isError(left)) return left;
      const right = run(node.right);
      if (isError(right)) return right;
      return binary(node.op, left, right);
    }
    case 'call': return call(node, run, valueOf);
    default: return err(ERRORS.PARSE);
  }
}

function binary(op, left, right) {
  if (op === '&') return toText(left) + toText(right);
  if (['=', '<>', '<', '<=', '>', '>='].includes(op)) {
    const leftString = typeof left === 'string';
    const rightString = typeof right === 'string';
    if (leftString !== rightString) return err(ERRORS.VALUE);
    const a = leftString ? left : toNumber(left);
    const b = rightString ? right : toNumber(right);
    switch (op) {
      case '=': return a === b;
      case '<>': return a !== b;
      case '<': return a < b;
      case '<=': return a <= b;
      case '>': return a > b;
      default: return a >= b;
    }
  }
  const a = toNumber(left);
  if (isError(a)) return a;
  const b = toNumber(right);
  if (isError(b)) return b;
  switch (op) {
    case '+': return finite(a + b);
    case '-': return finite(a - b);
    case '*': return finite(a * b);
    case '/': return b === 0 ? err(ERRORS.DIV0) : finite(a / b);
    default: return finite(a ** b);
  }
}

function call(node, run, valueOf) {
  const { name, args } = node;
  if (name === 'IF' || name === 'ABS') {
    const [min, max] = name === 'IF' ? [2, 3] : [1, 1];
    if (args.length < min || args.length > max || args.some((arg) => arg.type === 'range')) return err(ERRORS.VALUE);
    if (name === 'ABS') {
      const value = run(args[0]);
      if (isError(value)) return value;
      const number = toNumber(value);
      return isError(number) ? number : Math.abs(number);
    }
    const condition = run(args[0]);
    if (isError(condition)) return condition;
    if (typeof condition === 'string') return err(ERRORS.VALUE);
    if (toNumber(condition) !== 0) return run(args[1]);
    return args.length === 3 ? run(args[2]) : false;
  }
  const aggregate = AGGREGATES[name];
  if (!aggregate) return err(ERRORS.NAME);
  const values = [];
  let wrongType = false;
  for (const arg of args) {
    if (arg.type === 'range') {
      for (let row = arg.from.row; row <= arg.to.row; row += 1) {
        for (let col = arg.from.col; col <= arg.to.col; col += 1) {
          const value = valueOf({ col, row });
          if (isError(value)) return value;
          if (typeof value === 'number') values.push(value);
        }
      }
      continue;
    }
    const value = run(arg);
    if (isError(value)) return value;
    const number = toNumber(value);
    if (isError(number)) wrongType = true;
    else values.push(number);
  }
  return wrongType ? err(ERRORS.VALUE) : aggregate(values);
}
