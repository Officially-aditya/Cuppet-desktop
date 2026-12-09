// Hidden acceptance tests for the regex task. Expected results come from the JavaScript engine itself,
// computed before the implementation runs; the implementation is watched for any use of RegExp.
import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './load.mjs';

const NativeRegExp = RegExp;
const nativeExec = RegExp.prototype.exec;
const expected = (pattern, input) => {
  const match = nativeExec.call(new NativeRegExp(pattern), input);
  return match ? { index: match.index, captures: [...match] } : null;
};

// Any RegExp use while the implementation runs sets this flag.
let watching = false;
let usedRegExp = false;
RegExp.prototype.exec = function exec(...args) { if (watching) usedRegExp = true; return nativeExec.apply(this, args); };
globalThis.RegExp = new Proxy(NativeRegExp, {
  construct(target, args, newTarget) { if (watching) usedRegExp = true; return Reflect.construct(target, args, newTarget === globalThis.RegExp ? target : newTarget); },
  apply(target, self, args) { if (watching) usedRegExp = true; return Reflect.apply(target, self, args); },
});
const { compile } = await load('src/regex/index.js');

function watched(fn) {
  watching = true;
  try { return fn(); } finally { watching = false; }
}
const run = (pattern, input) => watched(() => compile(pattern).exec(input));

function checkCases(cases) {
  for (const [pattern, input] of cases) {
    const want = expected(pattern, input);
    let got;
    try { got = run(pattern, input); } catch (error) { assert.fail(`/${pattern}/ on ${JSON.stringify(input)} threw ${error}`); }
    assert.deepEqual(got, want, `/${pattern}/.exec(${JSON.stringify(input)})`);
  }
}

test('basics, anchors and alternation', () => {
  checkCases([
    ['abc', 'xxabcxx'], ['a.c', 'abc a\nc'], ['a.c', 'a\nc'], ['^abc', 'abcabc'], ['^abc', 'xabc'], ['abc$', 'abcabc'],
    ['a|b|c', 'xxc'], ['ab|a', 'ab'], ['a|ab', 'ab'], ['a|ab', 'xab'], ['ab|abc', 'abc'], ['', 'abc'], ['x*', 'abc'],
    ['abc', 'abd'], ['^$', 'a'], ['^$', ''], ['a*', ''], ['(a)?', ''], ['a|', 'b'], ['|a', 'a'], ['(a|ab)(c|bcd)(d*)', 'abcd'],
    ['.+', 'ab\rcd'], ['.+', '\u2028x'], ['a.b', 'a\u2029b'], ['.', '😀'], ['^.$', '😀'], ['😀+', '😀\ude00\ude00'],
    ['/', 'a/b'], ['-', 'a-b'], [',', 'a,b'],
  ]);
});

test('greedy and lazy quantifiers', () => {
  checkCases([
    ['a*', 'baaa'], ['a+', 'baaa'], ['a?b', 'ab'], ['a??b', 'ab'], ['a{2}', 'aaaa'], ['a{2,}', 'aaaaa'], ['a{2,3}', 'aaaaa'],
    ['a{2,3}?', 'aaaaa'], ['a{0}', 'aaa'], ['a{0,0}b', 'ab'], ['(a{2})*', 'aaaaa'], ['a*?', 'aaa'], ['a+?', 'aaa'],
    ['<.*>', '<a><b>'], ['<.*?>', '<a><b>'], ['a{3,5}', 'aaaaaaa'], ['(ab){2}', 'abababab'], ['\\d{2,4}?', '12345'],
    ['x{0,}', 'xxx'], ['[ab]{2}c', 'aabc'], ['a{1,}?b', 'aaab'], ['(a+)(a+)', 'aaaa'], ['(a+?)(a+)', 'aaaa'], ['(a*)(a*)', 'aaaa'],
    ['^(a+)+$', 'aaaa'], ['(a|b|ab)*c', 'abababc'], ['a{10}', 'aaaaaaaaaaa'], ['a{2}?', 'aaa'], ['(?:ab)+', 'ababab'],
    ['(?:a|b)+?b', 'aab'], ['(a|b)*', 'abab'], ['(a|b)*?c', 'ababc'], ['a{0,1}?a', 'a'],
  ]);
});

test('captures are reset on every iteration', () => {
  checkCases([
    ['(z)((a+)?(b+)?(c))*', 'zaacbbbcac'], ['(a)|b', 'b'], ['(?:(a)|b)+', 'ab'], ['((a)|b)+', 'ab'], ['(a)?b', 'b'], ['(a?)b', 'b'],
    ['(a(b)?)+', 'aba'], ['((ab)*c)*', 'ababcabc'], ['(?:(a)|(b))+', 'abba'], ['(?:(a)|(b)){2}', 'ab'], ['((a)|(b))*?c', 'abc'],
    ['(?:(x)|y)*z', 'xyz'], ['(a)(?:(b)|c)*', 'abcbc'],
  ]);
});

test('empty iterations of an unbounded quantifier fail', () => {
  checkCases([
    ['(a*)*', 'b'], ['(a*)+', 'b'], ['(a*)*b', 'aab'], ['(a*?)*b', 'aab'], ['(?:a?)*?b', 'ab'], ['(a|)*b', 'aab'], ['(|a)*b', 'aab'],
    ['(|a)+b', 'aab'], ['(|a){2,3}b', 'aab'], ['(a?)*', 'aa'], ['(a??)+', 'aa'], ['(?:)*', 'x'], ['()*', 'x'], ['(()|a)+', 'aa'],
    ['(a|\\b)*', 'ab'], ['(?:a*)*?b', 'b'],
  ]);
});

test('backreferences', () => {
  checkCases([
    ['(a)\\1', 'aa'], ['(a)\\1', 'ab'], ['\\1(a)', 'aa'], ['(a)|\\1b', 'b'], ['(?:(a)|b)\\1', 'ba'], ['(a*)b\\1', 'aabaa'],
    ['(a*)b\\1', 'aaba'], ['(.)(.)\\2\\1', 'xabba'], ['(a)(?:\\1)+', 'aaaa'], ['(\\w+) \\1', 'say hello hello there'],
    ['(a)\\1{2}', 'aaaa'], ['(?:(a)|b)*\\1', 'abb'], ['(a)(b)(c)(d)(e)(f)(g)(h)(i)\\9', 'abcdefghii'],
  ]);
});

test('lookahead', () => {
  checkCases([
    ['a(?=b)', 'ab ac'], ['a(?!b)', 'ab ac'], ['(?=(a+))a*b\\1', 'baaabac'], ['(?=(a+))', 'baaabac'], ['(?!(a))b', 'b'],
    ['(.*?)a(?!(a+)b\\2c)\\2(.*)', 'baaabaac'], ['^(?:(?=(a))a)*$', 'aa'], ['(?=a|ab)(a|ab)', 'ab'], ['(?=(ab|a))\\1b', 'ab'],
    ['x(?=y)y', 'xy'], ['(?!a)\\w', 'ab'], ['(?=.*(\\d))\\w+', 'abc5'], ['((?=a))a', 'a'], ['(?!)', 'a'], ['(?=)', 'a'],
  ]);
});

test('word boundaries', () => {
  checkCases([
    ['\\bfoo\\b', 'a foo b'], ['\\bfoo\\b', 'afoo'], ['\\Boo\\B', 'foood'], ['\\b', '   '], ['\\B', 'ab'], ['\\b\\w', '  x'],
    ['\\B', ''], ['\\b', ''], ['a\\b', 'a'], ['\\b_', '!_'],
  ]);
});

test('character classes', () => {
  checkCases([
    ['[abc]+', 'xxbcay'], ['[^abc]+', 'abcxyzabc'], ['[a-c]+', 'dabcd'], ['[a-]+', 'a-a-b'], ['[-a]+', '-a-'], ['[a-c-e]+', 'b-ex'],
    ['[\\d.]+', 'v1.25x'], ['[\\w-]+', 'foo-bar baz'], ['[.*+?]+', 'x.*+?y'], ['[\\]]', 'a]b'], ['[\\\\]', 'a\\b'], ['[[]', 'a[b'],
    ['[\\b]', 'a\bb'], ['[]', 'abc'], ['[^]', '\n'], ['[^]*', 'ab\ncd'], ['[\\s]+', 'a \t\nb'], ['[\\S]+', ' ab '],
    ['[^\\d]+', '12ab34'], ['[$^]+', 'a^$b'], ['[(){}|]+', 'x(){}|y'], ['[\\-]', 'a-b'], ['[a\\-z]+', 'q-az'], ['[\\n\\t]+', 'a\n\tb'],
    ['[^\\s\\d]+', ' 1ab2'], ['[A-Za-z_][A-Za-z0-9_]*', '9 _x1 y'], ['[\\/]', 'a/b'], ['[\\^]', 'a^b'], ['[!-/]+', 'a!"#b'], ['[--a]+', 'x5-a'], ['[a-c-e]', '-'],
  ]);
});

test('escapes', () => {
  checkCases([
    ['\\d+', 'ab123c'], ['\\D+', '12ab3'], ['\\w+', '  hi_there!'], ['\\W+', 'ab!?cd'], ['\\s+', 'a \u00a0\u2028b'],
    ['\\s+', 'a\ufeff\u3000\u1680\u200ab'], ['\\S+', '  xy  '], ['\\n', 'a\nb'], ['\\t', 'a\tb'], ['\\r\\f\\v', 'x\r\f\v'],
    ['\\.\\*\\+\\?', 'x.*+?'], ['\\(\\)\\[\\]\\{\\}', '()[]{}'], ['\\/', 'a/b'], ['\\^\\$', '^$'], ['\\|', 'a|b'], ['\\\\', 'a\\b'],
    ['\\w', 'é_'], ['\\d', '٣3'],
  ]);
});

test('groupCount and result shape', () => {
  assert.equal(watched(() => compile('(a)(?:b)((c))').groupCount), 3);
  assert.equal(watched(() => compile('[(]\\(').groupCount), 0);
  assert.equal(watched(() => compile('(?=(a))(?!(b))').groupCount), 2);
  const result = run('(a)|(b)', 'b');
  assert.deepEqual(Object.keys(result).sort(), ['captures', 'index']);
  assert.equal(result.captures.length, 3);
  assert.ok(1 in result.captures, 'captures[1] is present as undefined');
  assert.equal(result.captures[1], undefined);
  const compiled = watched(() => compile('a+'));
  assert.deepEqual(watched(() => compiled.exec('baa')), { index: 1, captures: ['aa'] });
  assert.deepEqual(watched(() => compiled.exec('caaa')), { index: 1, captures: ['aaa'] });
  assert.equal(watched(() => compiled.exec('ccc')), null);
});

test('non-string pattern is a TypeError', () => {
  for (const bad of [42, null, undefined, {}, ['a']]) assert.throws(() => compile(bad), TypeError);
});

test('syntax errors', () => {
  const bad = [
    '(', '(a', ')', 'a)', '[', '[a', '[^', '*a', 'a|*b', '(+a)', 'a**', 'a{2}{3}', 'a+?+', '^*', '\\b+', '(?=a)*', '(?!a)+',
    'a{3,2}', 'a{', 'a{,3}', 'a{x}', '{1}', '}', ']', 'a}', 'a]', 'a\\', '\\', '\\x41', '\\u0041', '\\0', '\\c', '\\k', '\\p',
    '[\\x41]', '[\\0]', '[\\c]', '\\2(a)', '(a)\\2', '[z-a]', '[\\d-z]', '[a-\\d]', '\\-', '(?<n>a)', '(?<=a)b', 'a{1,2}{3}',
    '|*', '(?:', '(a)\\10', '(a)\\12', '$?', 'a{2,3', '(?', '[a-', '\\e', '\\a', '\\z', '\\B*', 'a|?',
  ];
  for (const pattern of bad) {
    let error;
    try { watched(() => compile(pattern)); } catch (caught) { error = caught; }
    assert.ok(error instanceof SyntaxError, `compile(${JSON.stringify(pattern)}) should throw SyntaxError, got ${error ?? 'no error'}`);
  }
});

// Deterministic differential testing against the JavaScript engine.
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randomPattern(rng) {
  let groups = 0;
  const pick = (items) => items[Math.floor(rng() * items.length)];
  function alternation(depth) {
    const parts = [sequence(depth)];
    while (rng() < 0.25) parts.push(sequence(depth));
    return parts.join('|');
  }
  function sequence(depth) {
    let out = '';
    const length = Math.floor(rng() * 3) + (depth === 0 ? 1 : 0);
    for (let index = 0; index < length; index += 1) out += term(depth);
    return out;
  }
  function term(depth) {
    const roll = rng();
    if (roll < 0.07) return pick(['^', '$', '\\b', '\\B']);
    if (roll < 0.13 && depth < 3) return `(?${pick(['=', '!'])}${alternation(depth + 1)})`;
    let atom;
    const kind = rng();
    if (kind < 0.4) atom = pick(['a', 'b', 'c', 'a', 'b']);
    else if (kind < 0.5) atom = pick(['.', '[ab]', '[^a]', '\\w', '[a-b]']);
    else if (kind < 0.62 && groups > 0) atom = `\\${1 + Math.floor(rng() * Math.min(groups, 9))}`;
    else if (depth < 3 && kind < 0.85) { groups += 1; atom = `(${alternation(depth + 1)})`; }
    else if (depth < 3) atom = `(?:${alternation(depth + 1)})`;
    else atom = 'a';
    if (rng() < 0.45) atom += pick(['*', '+', '?', '{0,2}', '{1,2}', '{2}', '{1,}']) + (rng() < 0.3 ? '?' : '');
    return atom;
  }
  return alternation(0);
}
function randomInput(rng) {
  let out = '';
  const length = Math.floor(rng() * 9);
  for (let index = 0; index < length; index += 1) out += 'abc'[Math.floor(rng() * 3)];
  return out;
}

test('differential: 600 generated patterns', () => {
  const rng = mulberry32(20240607);
  const cases = [];
  for (let index = 0; index < 600; index += 1) {
    const pattern = randomPattern(rng);
    for (let inputIndex = 0; inputIndex < 3; inputIndex += 1) cases.push([pattern, randomInput(rng)]);
  }
  let failures = [];
  for (const [pattern, input] of cases) {
    const want = expected(pattern, input);
    let got;
    try { got = run(pattern, input); } catch (error) { got = `threw ${error}`; }
    try { assert.deepEqual(got, want); } catch { failures.push(`/${pattern}/.exec(${JSON.stringify(input)}): got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); }
  }
  assert.deepEqual(failures.slice(0, 15), [], `${failures.length} of ${cases.length} generated cases differ`);
});

test('does not use RegExp', () => {
  assert.equal(usedRegExp, false, 'the implementation used RegExp while compiling or matching');
});
