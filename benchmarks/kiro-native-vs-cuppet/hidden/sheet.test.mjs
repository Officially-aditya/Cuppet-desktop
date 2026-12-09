// Hidden acceptance tests for the sheet task. Every case follows src/sheet/SPEC.md.
import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './load.mjs';

const { Sheet } = await load('src/sheet/index.js');

function sheetWith(cells) {
  const sheet = new Sheet();
  for (const [ref, input] of Object.entries(cells)) sheet.set(ref, input);
  return sheet;
}
function check(cells, expectations) {
  const sheet = sheetWith(cells);
  for (const [ref, expected] of Object.entries(expectations)) {
    assert.deepEqual(sheet.get(ref), expected, `${ref} (${JSON.stringify(cells[ref] ?? '')})`);
  }
}
const formula = (text) => sheetWith({ Z99: text }).get('Z99');
function formulas(cases) {
  for (const [text, expected] of cases) assert.deepEqual(formula(text), expected, text);
}

test('references are validated and case-insensitive', () => {
  const sheet = new Sheet();
  for (const bad of ['A0', 'A01', '3B', 'A', '', ' A1', 'A1 ', 'A1:B2', '1']) {
    assert.throws(() => sheet.set(bad, '1'), RangeError, `set ${JSON.stringify(bad)}`);
    assert.throws(() => sheet.get(bad), RangeError, `get ${JSON.stringify(bad)}`);
  }
  sheet.set('b3', '5');
  assert.equal(sheet.get('B3'), 5);
  sheet.set('AA10', '7');
  assert.equal(sheet.get('aa10'), 7);
  assert.equal(sheet.get('Z1'), null);
});

test('literal input', () => {
  check(
    { A1: '42', A2: ' -1.5 ', A3: '.5', A4: '1e3', A5: '+2', A6: 'true', A7: 'False', A8: ' hi ', A9: '0x10', A10: '1,000', A11: '', A12: '3.', A13: 'Infinity', A14: '  ' },
    { A1: 42, A2: -1.5, A3: 0.5, A4: 1000, A5: 2, A6: true, A7: false, A8: ' hi ', A9: '0x10', A10: '1,000', A11: null, A12: 3, A13: 'Infinity', A14: '  ' },
  );
});

test('precedence and associativity', () => {
  formulas([
    ['=1+2*3', 7], ['=(1+2)*3', 9], ['=2^3^2', 512], ['=-2^2', 4], ['=2^-1', 0.5], ['=--3', 3], ['=+-+3', -3],
    ['=10-4-3', 3], ['=12/3/2', 2], ['=2*3^2', 18], ['= 1 +\t2 ', 3], ['=0.1+0.2', 0.30000000000000004],
    ['=1+2&3', '33'], ['=1&2+3', '15'], ['=1+1=2', true], ['="a"&"b"="ab"', true], ['=1<2=TRUE', true],
    ['=2.', 2], ['=.5*2', 1],
  ]);
});

test('strings, booleans and concatenation', () => {
  formulas([
    ['="say ""hi"""', 'say "hi"'], ['=""', ''], ['=TRUE', true], ['=false', false], ['=TRUE&1', 'TRUE1'],
    ['=1/4&""', '0.25'], ['=TRUE+TRUE', 2], ['=-TRUE', -1], ['="3"+1', '#VALUE!'], ['=-"a"', '#VALUE!'],
  ]);
  check({ A1: 'x', B1: '=A1&A2&"y"' }, { B1: 'xy' });
});

test('empty cells and formulas that yield empty', () => {
  check(
    { B1: '=A1', B2: '=B1&"x"', B3: '=A1&"x"', B4: '=A1+1', B5: '=A1=0', B6: '=A1=""', B7: '=IF(TRUE,A1)', B8: '=IF(TRUE,A1)&"x"', B9: '=COUNT(B1:B1)' },
    { B1: 0, B2: '0x', B3: 'x', B4: 1, B5: true, B6: '#VALUE!', B7: 0, B8: 'x', B9: 1 },
  );
});

test('comparisons', () => {
  formulas([
    ['="a"<"b"', true], ['="B"<"a"', true], ['="a"="A"', false], ['="abc"<>"abc"', false], ['=TRUE=1', true],
    ['=FALSE<TRUE', true], ['=2>=2', true], ['=3<=2', false], ['=1="1"', '#VALUE!'], ['="1"<2', '#VALUE!'],
  ]);
});

test('arithmetic errors and error precedence', () => {
  formulas([
    ['=1/0', '#DIV/0!'], ['=0/0', '#DIV/0!'], ['=10^400', '#NUM!'], ['=(-8)^(1/3)', '#NUM!'], ['=0^-1', '#NUM!'],
    ['=0^0', 1], ['="a"+1/0', '#DIV/0!'], ['=1/0+"a"', '#DIV/0!'], ['=foo+1/0', '#NAME?'], ['=1/0&foo', '#DIV/0!'],
    ['=(1/0)="a"', '#DIV/0!'],
  ]);
  check({ A1: '1e308', A2: '=A1*10', A3: '=-A2' }, { A2: '#NUM!', A3: '#NUM!' });
});

test('parse errors', () => {
  formulas([
    ['=', '#PARSE!'], ['=1+', '#PARSE!'], ['=(1', '#PARSE!'], ['=1)', '#PARSE!'], ['=1 2', '#PARSE!'],
    ['=A1:B2', '#PARSE!'], ['=SUM(A1:B2+1)', '#PARSE!'], ['=SUM((A1:B2))', '#PARSE!'], ['=SUM(A1:B2)+A1:B2', '#PARSE!'],
    ['=A0', '#PARSE!'], ['=SUM(1,)', '#PARSE!'], ['=SUM(,1)', '#PARSE!'], ['="abc', '#PARSE!'], ['=1+@', '#PARSE!'],
    ['=1 +* 2', '#PARSE!'], ['=FOO(1', '#PARSE!'],
  ]);
});

test('names', () => {
  formulas([['=foo', '#NAME?'], ['=foo(1)', '#NAME?'], ['=FOO(1/0)', '#NAME?'], ['=sum(1,2)', 3], ['=Sum(1)', 1]]);
});

test('SUM, COUNT, AVERAGE, MIN, MAX', () => {
  const cells = { A1: '1', A2: '2', A3: 'text', A4: 'TRUE', B1: '3', B2: '=A1+A2', C1: '=SUM(A1:B2)', C2: '=SUM(B2:A1)', C3: '=COUNT(A1:B4)', C4: '=AVERAGE(A1:B2)', C5: '=MIN(A1:B4)', C6: '=MAX(A1:B4)' };
  check(cells, { C1: 9, C2: 9, C3: 4, C4: 2.25, C5: 1, C6: 3 });
  formulas([
    ['=SUM()', 0], ['=COUNT()', 0], ['=AVERAGE()', '#DIV/0!'], ['=MIN()', 0], ['=MAX()', 0],
    ['=SUM(1,TRUE,2)', 4], ['=SUM(1,"a")', '#VALUE!'], ['=SUM("a",1/0)', '#DIV/0!'], ['=COUNT(1,TRUE,A1)', 3],
    ['=AVERAGE(A1)', 0], ['=AVERAGE(A1:A3)', '#DIV/0!'], ['=MIN(5,-2,9)', -2], ['=MAX(-5,-2)', -2],
    ['=SUM(A1:A3)', 0], ['=MAX(A1:A3)', 0],
  ]);
  check({ A1: '1', A2: '=1/0', A3: '=foo', B1: '=SUM(A1:A3)', B2: '=COUNT(A1:A3)', B3: '=SUM(A3,A2)', B4: '=SUM(A1:B1)' }, { B1: '#DIV/0!', B2: '#DIV/0!', B3: '#NAME?', B4: '#DIV/0!' });
  check({ A1: '1e308', A2: '1e308', B1: '=SUM(A1:A2)', B2: '=AVERAGE(A1:A2)', B3: '=MAX(A1:A2)' }, { B1: '#NUM!', B2: '#NUM!', B3: 1e308 });
});

test('range order decides which error wins', () => {
  check({ A1: '=1/0', B1: '=foo', A2: '=-"x"', C1: '=SUM(A1:B2)', C2: '=SUM(B1:A2)', C3: '=SUM(B1,A1)' }, { C1: '#DIV/0!', C2: '#DIV/0!', C3: '#NAME?' });
  check({ A1: '1', B1: '=foo', A2: '=1/0', C1: '=SUM(A1:B2)' }, { C1: '#NAME?' });
});

test('ABS and IF', () => {
  formulas([
    ['=ABS(-3)', 3], ['=ABS(TRUE)', 1], ['=ABS("a")', '#VALUE!'], ['=ABS()', '#VALUE!'], ['=ABS(1,2)', '#VALUE!'],
    ['=ABS(A1:A2)', '#VALUE!'], ['=IF(TRUE,1,2)', 1], ['=IF(0,1,2)', 2], ['=IF(2,"y","n")', 'y'], ['=IF(FALSE,1)', false],
    ['=IF(1,1/0,2)', '#DIV/0!'], ['=IF(0,1/0,2)', 2], ['=IF(1,2,foo)', 2], ['=IF("x",1,2)', '#VALUE!'], ['=IF(1/0,1,2)', '#DIV/0!'],
    ['=IF(1)', '#VALUE!'], ['=IF(1,2,3,4)', '#VALUE!'], ['=IF(A1:A2,1,2)', '#VALUE!'], ['=if(1<2,"lt","ge")', 'lt'],
    ['=IF(1,1/0,foo)', '#DIV/0!'], ['=IF(TRUE,"a")&"b"', 'ab'], ['=IF(Z50,1,2)', 2],
  ]);
});

test('cycles', () => {
  check({ A1: '=A1' }, { A1: '#CYCLE!' });
  check({ A1: '=B1+1', B1: '=A1+1', C1: '=A1*2', D1: '=5' }, { A1: '#CYCLE!', B1: '#CYCLE!', C1: '#CYCLE!', D1: 5 });
  check({ A1: '=B1', B1: '=C1', C1: '=A1' }, { A1: '#CYCLE!', B1: '#CYCLE!', C1: '#CYCLE!' });
  check({ A1: '=SUM(A1:A3)', A2: '1' }, { A1: '#CYCLE!' });
  check({ A1: '=IF(B1,A1,7)', B1: 'FALSE' }, { A1: 7 });
  check({ A1: '=IF(B1,A1,7)', B1: 'TRUE' }, { A1: '#CYCLE!' });
  check({ A1: '=COUNT(A1)' }, { A1: '#CYCLE!' });
  check({ A1: '=B1&"x"', B1: '=A1&"y"', C1: '=1/0+A1' }, { A1: '#CYCLE!', C1: '#DIV/0!' });
});

test('get always reflects the latest set', () => {
  const sheet = sheetWith({ A1: '1', A2: '=A1*10', A3: '=A2+A1' });
  assert.equal(sheet.get('A3'), 11);
  sheet.set('A1', '2');
  assert.equal(sheet.get('A3'), 22);
  assert.equal(sheet.get('A2'), 20);
  sheet.set('A2', 'text');
  assert.equal(sheet.get('A3'), '#VALUE!');
  sheet.set('A2', '');
  assert.equal(sheet.get('A3'), 2);
  assert.equal(sheet.get('A2'), null);

  const cyclic = sheetWith({ A1: '=B1', B1: '=A1' });
  assert.equal(cyclic.get('A1'), '#CYCLE!');
  cyclic.set('B1', '4');
  assert.equal(cyclic.get('A1'), 4);
  cyclic.set('B1', '=A1');
  assert.equal(cyclic.get('B1'), '#CYCLE!');
});

test('shared inputs are evaluated once per get', () => {
  const sheet = new Sheet();
  sheet.set('A1', '1');
  for (let row = 2; row <= 21; row += 1) sheet.set(`A${row}`, `=A${row - 1}+A${row - 1}`);
  const started = performance.now();
  assert.equal(sheet.get('A21'), 2 ** 20);
  assert.ok(performance.now() - started < 1000, 'get took too long');

  const wide = new Sheet();
  for (let row = 1; row <= 10; row += 1) wide.set(`A${row}`, String(row));
  for (let row = 1; row <= 300; row += 1) {
    const refs = Array.from({ length: 10 }, (_, index) => (row > 10 ? `B${row - 1 - index}` : `A${index + 1}`));
    wide.set(`B${row}`, `=MAX(${refs.join(',')})+1`);
  }
  const startedWide = performance.now();
  assert.equal(wide.get('B300'), 301);
  assert.ok(performance.now() - startedWide < 1000, 'wide get took too long');
});
