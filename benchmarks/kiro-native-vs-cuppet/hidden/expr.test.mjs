import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './load.mjs';

const { evaluate } = await load('src/expr.js');

const VALUES = [
  ['1 + 2 * 3', 7], ['(1 + 2) * 3', 9], ['10 - 4 - 3', 3], ['2 * 3 / 4', 1.5], ['10 % 4 % 3', 2],
  ['-2^2', -4], ['2^-2', 0.25], ['2^3^2', 512], ['(-2)^2', 4], ['-3!', -6], ['2^3!', 64], ['3!^2', 36],
  ['3!!', 720], ['4!/3!', 4], ['0!', 1], ['2*-3', -6], ['--2', 2], ['2--2', 4], ['+-+2', -2], ['-7 % 3', -1],
  ['7 % -3', 1], ['.5 + 1.5e1', 15.5], ['1e-2', 0.01], ['1E+2', 100], ['2.5E-1', 0.25], ['  \n 42 \t', 42],
  ['abs(-3) + sqrt(16)', 7], ['min(3, 1, 2)', 1], ['max(-1)', -1], ['max(1, 2) ^ 2', 4], ['round(2.5)', 3],
  ['round(-2.5)', -3], ['round(1.2345, 2)', 1.23], ['round(-1.235, 2)', -1.24], ['round(1.005, 2)', 1],
  ['pi', Math.PI], ['e', Math.E], ['2 ^ 0.5', Math.SQRT2], ['1/(10^400)', 0], ['10^400 * 0 + 1', NaN],
];

test('evaluates according to the grammar', () => {
  const wrong = [];
  for (const [source, expected] of VALUES) {
    let got;
    try { got = evaluate(source); } catch (error) { got = `${error?.name}: ${error?.message}`; }
    if (Number.isNaN(expected)) { if (!(typeof got === 'string' && got === 'RangeError: Result is not finite')) wrong.push({ source, got }); continue; }
    if (typeof got !== 'number' || Math.abs(got - expected) > 1e-12) wrong.push({ source, expected, got });
  }
  assert.deepEqual(wrong, []);
});

test('variables use own properties only and shadow constants', () => {
  assert.equal(evaluate('x * y + 1', { x: 2, y: 3 }), 7);
  assert.equal(evaluate('pi', { pi: 3 }), 3);
  assert.equal(evaluate('e + 0', { e: 1 }), 1);
  assert.equal(evaluate('_a1 + B', { _a1: 1, B: 2 }), 3);
});

const ERRORS = [
  // [source, variables, error class, exact message]
  ['', {}, SyntaxError, 'Unexpected end of input'],
  ['   ', {}, SyntaxError, 'Unexpected end of input'],
  ['1 +', {}, SyntaxError, 'Unexpected end of input'],
  ['(1 + 2', {}, SyntaxError, 'Unexpected end of input'],
  ['max(1,', {}, SyntaxError, 'Unexpected end of input'],
  ['1 + 2)', {}, SyntaxError, 'Unexpected token ")" at column 6'],
  ['2(3)', {}, SyntaxError, 'Unexpected token "(" at column 2'],
  ['2x', { x: 1 }, SyntaxError, 'Unexpected token "x" at column 2'],
  ['2 foo', {}, SyntaxError, 'Unexpected token "foo" at column 3'],
  ['max(1,)', {}, SyntaxError, 'Unexpected token ")" at column 7'],
  ['max(,1)', {}, SyntaxError, 'Unexpected token "," at column 5'],
  ['1 * * 2', {}, SyntaxError, 'Unexpected token "*" at column 5'],
  ['1 ^ ^ 2', {}, SyntaxError, 'Unexpected token "^" at column 5'],
  ['1.2.3', {}, SyntaxError, 'Unexpected token ".3" at column 4'],
  ['1e', {}, SyntaxError, 'Unexpected token "e" at column 2'],
  ['!3', {}, SyntaxError, 'Unexpected token "!" at column 1'],
  ['3 ! 4', {}, SyntaxError, 'Unexpected token "4" at column 5'],
  ['( )', {}, SyntaxError, 'Unexpected token ")" at column 3'],
  ['1, 2', {}, SyntaxError, 'Unexpected token "," at column 2'],
  ['1 + 2 # 3', {}, SyntaxError, 'Unexpected character "#" at column 7'],
  ['1 +\n2 $', {}, SyntaxError, 'Unexpected character "$" at column 7'],
  ['1. + 2', {}, SyntaxError, 'Unexpected character "." at column 2'],
  ['1 + ) @', {}, SyntaxError, 'Unexpected character "@" at column 7'],
  ['1/0 +', {}, SyntaxError, 'Unexpected end of input'],
  ['nope / 0 )', {}, SyntaxError, 'Unexpected token ")" at column 10'],
  ['1 / 0', {}, RangeError, 'Division by zero'],
  ['5 % (2 - 2)', {}, RangeError, 'Division by zero'],
  ['1 / (10 ^ -400)', {}, RangeError, 'Division by zero'],
  ['(-3)!', {}, RangeError, 'Invalid factorial'],
  ['2.5!', {}, RangeError, 'Invalid factorial'],
  ['171!', {}, RangeError, 'Invalid factorial'],
  ['sqrt(-1)', {}, RangeError, 'Invalid sqrt'],
  ['round(1, 11)', {}, RangeError, 'Invalid digits'],
  ['round(1, 1.5)', {}, RangeError, 'Invalid digits'],
  ['10 ^ 400', {}, RangeError, 'Result is not finite'],
  ['x + 1', {}, ReferenceError, 'Unknown variable: x'],
  ['toString', {}, ReferenceError, 'Unknown variable: toString'],
  ['constructor + 1', {}, ReferenceError, 'Unknown variable: constructor'],
  ['min', {}, ReferenceError, 'Unknown variable: min'],
  ['x', { x: '2' }, TypeError, 'Variable x is not a number'],
  ['f(1)', { f: 1 }, ReferenceError, 'Unknown function: f'],
  ['toString(1)', {}, ReferenceError, 'Unknown function: toString'],
  ['foo(1 / 0)', {}, ReferenceError, 'Unknown function: foo'],
  ['abs(1 / 0, 2)', {}, TypeError, 'Wrong number of arguments for abs'],
  ['max()', {}, TypeError, 'Wrong number of arguments for max'],
  ['round(1, 2, 3)', {}, TypeError, 'Wrong number of arguments for round'],
  ['x + 1 / 0', { x: 'a' }, TypeError, 'Variable x is not a number'],
  ['1 / 0 + x', { x: 'a' }, RangeError, 'Division by zero'],
  ['max(y, 1 / 0)', {}, ReferenceError, 'Unknown variable: y'],
];

test('errors have the documented class and exact message', () => {
  const wrong = [];
  for (const [source, variables, Type, message] of ERRORS) {
    try {
      const value = evaluate(source, variables);
      wrong.push({ source, expected: `${Type.name}: ${message}`, got: `returned ${value}` });
    } catch (error) {
      if (!(error instanceof Type) || error.message !== message) {
        wrong.push({ source, expected: `${Type.name}: ${message}`, got: `${error?.constructor?.name}: ${error?.message}` });
      }
    }
  }
  assert.deepEqual(wrong, []);
});
