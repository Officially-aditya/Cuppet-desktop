/**
 * Reference solution: a backtracking matcher that follows the ECMAScript pattern semantics
 * (continuation-passing, as in ECMA-262 22.2.2) for the subset described in the fixture's doc comment.
 */

const LINE_TERMINATORS = new Set(['\n', '\r', '\u2028', '\u2029']);
const WHITESPACE = new Set(['\t', '\v', '\f', ' ', '\u00a0', '\ufeff', '\u1680', '\u2000', '\u2001', '\u2002', '\u2003', '\u2004',
  '\u2005', '\u2006', '\u2007', '\u2008', '\u2009', '\u200a', '\u202f', '\u205f', '\u3000', ...LINE_TERMINATORS]);
const isDigit = (c) => c >= '0' && c <= '9';
const isWord = (c) => c !== undefined && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || isDigit(c) || c === '_');
const CLASS_ESCAPES = {
  d: isDigit,
  D: (c) => !isDigit(c),
  w: isWord,
  W: (c) => !isWord(c),
  s: (c) => WHITESPACE.has(c),
  S: (c) => !WHITESPACE.has(c),
};
const CONTROL_ESCAPES = { n: '\n', t: '\t', r: '\r', f: '\f', v: '\v' };
const SYNTAX_CHARS = '^$\\.*+?()[]{}|/';

function parse(pattern) {
  let pos = 0;
  let groupCount = 0;
  const backrefs = [];
  const fail = (message) => { throw new SyntaxError(`Invalid regular expression: /${pattern}/: ${message}`); };
  const peek = (offset = 0) => pattern[pos + offset];
  const eat = (text) => { if (pattern.startsWith(text, pos)) { pos += text.length; return true; } return false; };

  function disjunction() {
    const alternatives = [alternative()];
    while (eat('|')) alternatives.push(alternative());
    return alternatives.length === 1 ? alternatives[0] : { type: 'alt', alternatives };
  }
  function alternative() {
    const terms = [];
    while (pos < pattern.length && peek() !== '|' && peek() !== ')') terms.push(term());
    return { type: 'seq', terms };
  }
  function term() {
    if (eat('^')) return { type: 'bol' };
    if (eat('$')) return { type: 'eol' };
    if (eat('\\b')) return { type: 'wordBoundary', negate: false };
    if (eat('\\B')) return { type: 'wordBoundary', negate: true };
    if (eat('(?=')) { const body = disjunction(); if (!eat(')')) fail('Unterminated group'); return { type: 'look', negate: false, body }; }
    if (eat('(?!')) { const body = disjunction(); if (!eat(')')) fail('Unterminated group'); return { type: 'look', negate: true, body }; }
    const parenIndex = groupCount;
    const body = atom();
    const parenCount = groupCount - parenIndex;
    let min; let max;
    if (eat('*')) { min = 0; max = Infinity; }
    else if (eat('+')) { min = 1; max = Infinity; }
    else if (eat('?')) { min = 0; max = 1; }
    else if (peek() === '{') {
      pos += 1;
      const readInt = () => { const from = pos; while (isDigit(peek())) pos += 1; return from === pos ? null : Number(pattern.slice(from, pos)); };
      min = readInt();
      if (min === null) fail('Lone quantifier brackets');
      max = min;
      if (eat(',')) max = readInt() ?? Infinity;
      if (!eat('}')) fail('Incomplete quantifier');
      if (max < min) fail('numbers out of order in {} quantifier');
    } else return body;
    const greedy = !eat('?');
    const after = peek();
    if (after === '*' || after === '+' || after === '?' || after === '{') fail('Nothing to repeat');
    return { type: 'repeat', body, min, max, greedy, parenIndex, parenCount };
  }
  function atom() {
    const char = peek();
    if (char === undefined) fail('Unexpected end');
    if (char === '.') { pos += 1; return { type: 'char', test: (c) => !LINE_TERMINATORS.has(c) }; }
    if (char === '(') {
      if (eat('(?:')) { const body = disjunction(); if (!eat(')')) fail('Unterminated group'); return body; }
      pos += 1;
      groupCount += 1;
      const index = groupCount;
      const body = disjunction();
      if (!eat(')')) fail('Unterminated group');
      return { type: 'group', index, body };
    }
    if (char === '[') return characterClass();
    if (char === '\\') {
      pos += 1;
      const next = peek();
      if (next === undefined) fail('\\ at end of pattern');
      pos += 1;
      if (CLASS_ESCAPES[next]) return { type: 'char', test: CLASS_ESCAPES[next] };
      if (next >= '1' && next <= '9') { if (isDigit(peek())) fail('Backreference followed by a digit'); const node = { type: 'backref', index: Number(next) }; backrefs.push(node); return node; }
      if (CONTROL_ESCAPES[next]) return literal(CONTROL_ESCAPES[next]);
      if (SYNTAX_CHARS.includes(next)) return literal(next);
      return fail('Unsupported escape');
    }
    if ('*+?'.includes(char)) fail('Nothing to repeat');
    if (char === ')') fail("Unmatched ')'");
    if (char === '{' || char === '}' || char === ']') fail('Unsupported literal');
    pos += 1;
    return literal(char);
  }
  function literal(value) {
    return { type: 'char', test: (c) => c === value };
  }
  function classAtom() {
    if (eat('\\')) {
      const next = peek();
      if (next === undefined) fail('\\ at end of pattern');
      pos += 1;
      if (CLASS_ESCAPES[next]) return { test: CLASS_ESCAPES[next] };
      if (CONTROL_ESCAPES[next]) return { char: CONTROL_ESCAPES[next] };
      if (next === 'b') return { char: '\b' };
      if (SYNTAX_CHARS.includes(next) || next === '-') return { char: next };
      return fail('Unsupported escape');
    }
    const char = peek();
    if (char === undefined) fail('Unterminated character class');
    pos += 1;
    return { char };
  }
  function characterClass() {
    pos += 1;
    const negate = eat('^');
    const tests = [];
    while (peek() !== ']') {
      if (peek() === undefined) fail('Unterminated character class');
      const start = classAtom();
      if (peek() === '-' && peek(1) !== ']' && peek(1) !== undefined) {
        pos += 1;
        const end = classAtom();
        if (start.char === undefined || end.char === undefined) fail('Invalid character class');
        if (start.char > end.char) fail('Range out of order in character class');
        tests.push((c) => c >= start.char && c <= end.char);
      } else {
        tests.push(start.test ?? ((c) => c === start.char));
      }
    }
    pos += 1;
    return { type: 'char', test: (c) => tests.some((test) => test(c)) !== negate };
  }

  const ast = disjunction();
  if (pos < pattern.length) fail("Unmatched ')'");
  if (backrefs.some((node) => node.index > groupCount)) fail('Invalid escape');
  return { ast, groupCount };
}

function build(node, input) {
  switch (node.type) {
    case 'seq': {
      const parts = node.terms.map((term) => build(term, input));
      return parts.reduceRight((next, part) => (state, cont) => part(state, (after) => next(after, cont)), (state, cont) => cont(state));
    }
    case 'alt': {
      const parts = node.alternatives.map((alternative) => build(alternative, input));
      return (state, cont) => {
        for (const part of parts) {
          const result = part(state, cont);
          if (result) return result;
        }
        return null;
      };
    }
    case 'char':
      return (state, cont) => (state.end < input.length && node.test(input[state.end]) ? cont({ end: state.end + 1, caps: state.caps }) : null);
    case 'bol':
      return (state, cont) => (state.end === 0 ? cont(state) : null);
    case 'eol':
      return (state, cont) => (state.end === input.length ? cont(state) : null);
    case 'wordBoundary':
      return (state, cont) => {
        const boundary = isWord(input[state.end - 1]) !== isWord(input[state.end]);
        return boundary !== node.negate ? cont(state) : null;
      };
    case 'look': {
      const body = build(node.body, input);
      return (state, cont) => {
        const result = body(state, (inner) => inner);
        if (node.negate) return result ? null : cont(state);
        return result ? cont({ end: state.end, caps: result.caps }) : null;
      };
    }
    case 'group': {
      const body = build(node.body, input);
      return (state, cont) => body(state, (after) => {
        const caps = after.caps.slice();
        caps[node.index] = input.slice(state.end, after.end);
        return cont({ end: after.end, caps });
      });
    }
    case 'backref':
      return (state, cont) => {
        const captured = state.caps[node.index];
        if (captured === undefined) return cont(state);
        if (!input.startsWith(captured, state.end)) return null;
        return cont({ end: state.end + captured.length, caps: state.caps });
      };
    case 'repeat': {
      const body = build(node.body, input);
      const { min, max, greedy, parenIndex, parenCount } = node;
      const repeat = (state, cont, low, high) => {
        if (high === 0) return cont(state);
        const next = (after) => {
          if (low === 0 && after.end === state.end) return null;
          return repeat(after, cont, low === 0 ? 0 : low - 1, high === Infinity ? Infinity : high - 1);
        };
        const caps = state.caps.slice();
        for (let index = parenIndex + 1; index <= parenIndex + parenCount; index += 1) caps[index] = undefined;
        const cleared = { end: state.end, caps };
        if (low !== 0) return body(cleared, next);
        if (!greedy) return cont(state) ?? body(cleared, next);
        return body(cleared, next) ?? cont(state);
      };
      return (state, cont) => repeat(state, cont, min, max);
    }
    default:
      throw new Error(`unknown node ${node.type}`);
  }
}

export function compile(pattern) {
  if (typeof pattern !== 'string') throw new TypeError('pattern must be a string');
  const { ast, groupCount } = parse(pattern);
  return {
    groupCount,
    exec(input) {
      const text = String(input);
      const matcher = build(ast, text);
      for (let start = 0; start <= text.length; start += 1) {
        const result = matcher({ end: start, caps: new Array(groupCount + 1).fill(undefined) }, (state) => state);
        if (result) return { index: start, captures: [text.slice(start, result.end), ...result.caps.slice(1)] };
      }
      return null;
    },
  };
}
