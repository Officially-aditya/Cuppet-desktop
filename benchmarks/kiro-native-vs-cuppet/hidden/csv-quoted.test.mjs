import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './load.mjs';

const { parseCsv, parseCsvObjects } = await load('src/csv.js');

test('plain fields and empty fields', () => {
  assert.deepEqual(parseCsv('a,b,c\n1,2,3\n'), [['a', 'b', 'c'], ['1', '2', '3']]);
  assert.deepEqual(parseCsv('a,,b'), [['a', '', 'b']]);
  assert.deepEqual(parseCsv('a,b,'), [['a', 'b', '']]);
});

test('quoted commas', () => {
  assert.deepEqual(parseCsv('name,city\n"Smith, Jane","Paris, FR"\n'), [['name', 'city'], ['Smith, Jane', 'Paris, FR']]);
});

test('escaped quotes', () => {
  assert.deepEqual(parseCsv('q\n"she said ""hi"""\n'), [['q'], ['she said "hi"']]);
  assert.deepEqual(parseCsv('""""'), [['"']]);
  assert.deepEqual(parseCsv('"",x'), [['', 'x']]);
});

test('quoted line breaks and CRLF rows', () => {
  assert.deepEqual(parseCsv('a,b\r\n"line1\nline2",z\r\n'), [['a', 'b'], ['line1\nline2', 'z']]);
  assert.deepEqual(parseCsv('"x\r\ny",2'), [['x\r\ny', '2']]);
});

test('parseCsvObjects uses the fixed parser', () => {
  assert.deepEqual(parseCsvObjects('id,note\n1,"a, b"\n2,\n'), [{ id: '1', note: 'a, b' }, { id: '2', note: '' }]);
});
