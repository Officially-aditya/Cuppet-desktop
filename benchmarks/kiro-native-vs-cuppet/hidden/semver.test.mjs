import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from './load.mjs';

const { compareVersions, satisfies, maxSatisfying } = await load('src/semver.js');

// [version, range, expected]. Every row was cross-checked against npm's node-semver.
export const SATISFIES = [
  // exact, operators, whitespace, prefixes, build metadata
  ['1.2.3', '1.2.3', true], ['1.2.3', '=1.2.3', true], ['v1.2.3', '1.2.3', true], [' 1.2.3 ', 'v1.2.3', true],
  ['1.2.3+build.5', '1.2.3', true], ['1.2.4', '1.2.3', false],
  ['1.2.3', '>= 1.2.3', true], ['1.2.3', '>  1.2.3', false], ['1.2.4', '> 1.2.3 <  1.3.0', true],
  ['1.2.3', '<=1.2.3', true], ['1.2.2', '<1.2.3', true], ['2.0.0', '>=1.0.0 <2.0.0', false],
  // or-sets and empty sets
  ['1.5.0', '1.x || >=2.5.0', true], ['2.4.0', '1.x || >=2.5.0', false], ['3.0.0', '1.x || >=2.5.0', true],
  ['9.9.9', '', true], ['9.9.9', '   ', true], ['0.0.0', '*', true], ['3.0.0', '<1.0.0 ||', true],
  // plain wildcards
  ['1.9.9', '1', true], ['2.0.0', '1', false], ['1.0.0', '1.x', true], ['1.2.9', '1.2', true], ['1.3.0', '1.2.x', false],
  ['1.2.0', '1.2.*', true], ['5.6.7', 'X', true],
  // wildcards with operators
  ['1.9.9', '>1', false], ['2.0.0', '>1', true], ['1.2.9', '>1.2', false], ['1.3.0', '>1.2', true],
  ['1.0.0', '>=1', true], ['0.9.9', '>=1', false], ['0.9.9', '<1', true], ['1.0.0', '<1', false],
  ['1.1.9', '<1.2', true], ['1.2.0', '<1.2', false], ['1.9.9', '<=1', true], ['2.0.0', '<=1', false],
  ['1.2.9', '<=1.2', true], ['1.3.0', '<=1.2', false], ['1.2.0', '>=1.2', true], ['0.0.0', '>*', false],
  ['0.0.0', '<*', false], ['7.0.0', '>=*', true], ['7.0.0', '<=*', true],
  // tilde
  ['1.2.3', '~1.2.3', true], ['1.2.9', '~1.2.3', true], ['1.3.0', '~1.2.3', false], ['1.2.2', '~1.2.3', false],
  ['1.2.0', '~1.2', true], ['1.3.0', '~1.2', false], ['1.9.0', '~1', true], ['2.0.0', '~1', false],
  ['0.2.5', '~0.2.3', true], ['0.3.0', '~0.2.3', false], ['1.2.3-beta.4', '~1.2.3-beta.2', true],
  ['1.2.3-beta.1', '~1.2.3-beta.2', false], ['1.2.4', '~1.2.3-beta.2', true], ['1.2.4-beta.5', '~1.2.3-beta.2', false],
  ['1.2.3', '~ 1.2.3', true], ['3.0.0', '~*', true],
  // caret
  ['1.9.9', '^1.2.3', true], ['2.0.0', '^1.2.3', false], ['1.2.2', '^1.2.3', false], ['0.2.9', '^0.2.3', true],
  ['0.3.0', '^0.2.3', false], ['0.0.3', '^0.0.3', true], ['0.0.4', '^0.0.3', false], ['0.0.2', '^0.0.3', false],
  ['1.2.3-beta.4', '^1.2.3-beta.2', true], ['1.2.3', '^1.2.3-beta.2', true], ['1.2.4-beta.1', '^1.2.3-beta.2', false],
  ['0.0.3-beta.1', '^0.0.3-beta', true], ['0.0.3', '^0.0.3-beta', true], ['0.0.4', '^0.0.3-beta', false],
  ['1.5.0', '^1.2', true], ['1.1.9', '^1.2', false], ['1.9.0', '^1.2.x', true], ['0.2.9', '^0.2', true],
  ['0.3.0', '^0.2', false], ['0.0.9', '^0.0', true], ['0.1.0', '^0.0', false], ['0.0.5', '^0.0.x', true],
  ['0.1.0', '^0.0.x', false], ['1.9.9', '^1', true], ['2.0.0', '^1', false], ['0.9.9', '^0', true],
  ['1.0.0', '^0', false], ['0.5.0', '^0.x', true], ['9.0.0', '^*', true], ['1.2.3', '^ 1.2.3', true],
  // hyphen ranges
  ['1.2.3', '1.2.3 - 2.3.4', true], ['2.3.4', '1.2.3 - 2.3.4', true], ['2.3.5', '1.2.3 - 2.3.4', false],
  ['1.2.0', '1.2 - 2.3.4', true], ['1.1.9', '1.2 - 2.3.4', false], ['2.3.9', '1.2.3 - 2.3', true],
  ['2.4.0', '1.2.3 - 2.3', false], ['2.9.9', '1.2.3 - 2', true], ['3.0.0', '1.2.3 - 2', false],
  ['0.0.1', '* - 2', true], ['99.0.0', '1 - *', true], ['0.9.0', '1 - *', false],
  ['1.2.3', '1.2.3 -   2.3.4 ', true], ['3.0.0', '1.0.0 - 2.0.0 || 3.0.0 - 4.0.0', true],
  // prerelease rule
  ['1.2.3-alpha.7', '>1.2.3-alpha.3', true], ['3.4.5-alpha.9', '>1.2.3-alpha.3', false],
  ['3.4.5', '>1.2.3-alpha.3', true], ['1.0.0-rc.1', '*', false], ['1.0.0-rc.1', '', false],
  ['1.0.0-rc.1', '>=0.9.0', false], ['1.0.0-rc.1', '>=1.0.0-rc.0', true], ['1.0.0-rc.1', '1.0.0-rc.1', true],
  ['2.0.0-beta', '^1.2.3', false], ['1.2.3-alpha', '1.2.3-alpha - 1.2.4', true], ['1.2.4-alpha', '1.2.3-alpha - 1.2.4', false],
  ['1.2.4-alpha', '1.2.3 - 1.2.4-beta', true], ['1.2.3-pre', '<1.2.3', false], ['1.2.3-pre', '<1.2.3-z', true],
  ['1.2.3-pre', '>=1.0.0 <2.0.0 || >=1.2.3-a <1.2.4', true],
  // prerelease precedence inside ranges
  ['1.0.0-alpha.1', '>1.0.0-alpha', true], ['1.0.0-alpha.beta', '>1.0.0-alpha.1', true],
  ['1.0.0-beta.11', '>1.0.0-beta.2', true], ['1.0.0-beta', '>1.0.0-alpha.beta', true], ['1.0.0-2', '>1.0.0-10', false],
  ['1.0.0-a', '>1.0.0-999', true],
  // invalid versions are false
  ['01.2.3', '*', false], ['1.2', '*', false], ['1.2.3-01', '*', false], ['1.2.3.4', '*', false], ['', '', false],
  ['vv1.2.3', '*', false], ['1.2.3-', '*', false], ['1.2.3+', '*', false],
];

test('satisfies follows the documented rules', () => {
  const wrong = SATISFIES.filter(([version, range, expected]) => satisfies(version, range) !== expected);
  assert.deepEqual(wrong, []);
});

test('satisfies returns false for non-string versions', () => {
  assert.equal(satisfies(null, '*'), false);
  assert.equal(satisfies(123, '*'), false);
});

test('invalid ranges throw TypeError', () => {
  for (const range of ['>>1.2.3', 'not a range', '1.2.3.4', '~>', '1.x-beta', '^01.2.3']) {
    assert.throws(() => satisfies('1.2.3', range), TypeError, range);
  }
  assert.throws(() => satisfies('1.2.3', null), TypeError);
  assert.throws(() => maxSatisfying([], 'garbage!'), TypeError);
});

test('compareVersions orders by precedence', () => {
  const ordered = ['0.0.1', '1.0.0-0', '1.0.0-1', '1.0.0-2', '1.0.0-10', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.1.0', '1.10.0', '2.0.0'];
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = 0; j < ordered.length; j += 1) {
      assert.equal(compareVersions(ordered[i], ordered[j]), Math.sign(i - j), `${ordered[i]} vs ${ordered[j]}`);
    }
  }
  assert.equal(compareVersions('v1.2.3+a', '=1.2.3+b'), 0);
  assert.throws(() => compareVersions('1.2', '1.2.0'), TypeError);
  assert.throws(() => compareVersions('1.2.3', '1.02.3'), TypeError);
});

test('maxSatisfying', () => {
  const list = ['1.2.3', 'v1.4.0', '1.9.0-beta', 'nope', '2.0.0', '1.10.1', '1.4.0-rc.1'];
  assert.equal(maxSatisfying(list, '^1.2.0'), '1.10.1');
  assert.equal(maxSatisfying(list, '~1.4'), 'v1.4.0');
  assert.equal(maxSatisfying(list, '>=1.4.0-rc.0 <1.4.0'), '1.4.0-rc.1');
  assert.equal(maxSatisfying(list, '>3'), null);
  assert.equal(maxSatisfying([], '*'), null);
});
