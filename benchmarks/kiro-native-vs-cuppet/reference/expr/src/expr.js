// Reference solution for the expr task (used only by self-check.mjs).
const TOKEN = /(\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?|[A-Za-z_][A-Za-z0-9_]*|[-+*/%^!(),]/y;

function tokenize(source) {
  const tokens = [];
  let i = 0;
  while (i < source.length) {
    if (' \t\n\r'.includes(source[i])) { i += 1; continue; }
    TOKEN.lastIndex = i;
    const m = TOKEN.exec(source);
    if (!m) throw new SyntaxError(`Unexpected character "${source[i]}" at column ${i + 1}`);
    const text = m[0];
    const type = /^[\d.]/.test(text) ? 'num' : /^[A-Za-z_]/.test(text) ? 'id' : text;
    tokens.push({ type, text, col: i + 1 });
    i += text.length;
  }
  return tokens;
}

function parse(tokens) {
  let pos = 0;
  const peek = () => tokens[pos];
  const fail = () => {
    const t = tokens[pos];
    throw new SyntaxError(t ? `Unexpected token "${t.text}" at column ${t.col}` : 'Unexpected end of input');
  };
  const expect = (type) => { if (peek()?.type !== type) fail(); return tokens[pos++]; };

  function additive() {
    let left = multiplicative();
    while (peek() && (peek().type === '+' || peek().type === '-')) left = { k: 'bin', op: tokens[pos++].type, left, right: multiplicative() };
    return left;
  }
  function multiplicative() {
    let left = unary();
    while (peek() && '*/%'.includes(peek().type)) left = { k: 'bin', op: tokens[pos++].type, left, right: unary() };
    return left;
  }
  function unary() {
    if (peek() && (peek().type === '+' || peek().type === '-')) return { k: 'neg', op: tokens[pos++].type, arg: unary() };
    return power();
  }
  function power() {
    const base = postfix();
    if (peek()?.type === '^') { pos += 1; return { k: 'bin', op: '^', left: base, right: unary() }; }
    return base;
  }
  function postfix() {
    let node = primary();
    while (peek()?.type === '!') { pos += 1; node = { k: 'fact', arg: node }; }
    return node;
  }
  function primary() {
    const t = peek();
    if (!t) fail();
    if (t.type === 'num') { pos += 1; return { k: 'num', value: Number(t.text) }; }
    if (t.type === 'id') {
      pos += 1;
      if (peek()?.type !== '(') return { k: 'var', name: t.text };
      pos += 1;
      const args = [];
      if (peek()?.type === ')') { pos += 1; return { k: 'call', name: t.text, args }; }
      for (;;) {
        args.push(additive());
        if (peek()?.type === ',') { pos += 1; continue; }
        expect(')');
        return { k: 'call', name: t.text, args };
      }
    }
    if (t.type === '(') { pos += 1; const inner = additive(); expect(')'); return inner; }
    return fail();
  }

  const tree = additive();
  if (pos < tokens.length) fail();
  return tree;
}

const FUNCTIONS = {
  abs: { arity: (n) => n === 1, fn: (x) => Math.abs(x) },
  sqrt: { arity: (n) => n === 1, fn: (x) => { if (x < 0) throw new RangeError('Invalid sqrt'); return Math.sqrt(x); } },
  min: { arity: (n) => n >= 1, fn: (...xs) => Math.min(...xs) },
  max: { arity: (n) => n >= 1, fn: (...xs) => Math.max(...xs) },
  round: {
    arity: (n) => n === 1 || n === 2,
    fn: (x, digits = 0) => {
      if (!Number.isInteger(digits) || digits < 0 || digits > 10) throw new RangeError('Invalid digits');
      return Math.sign(x) * Math.round(Math.abs(x) * 10 ** digits) / 10 ** digits;
    },
  },
};

function run(node, variables) {
  switch (node.k) {
    case 'num': return node.value;
    case 'var': {
      if (Object.prototype.hasOwnProperty.call(variables, node.name)) {
        const value = variables[node.name];
        if (typeof value !== 'number') throw new TypeError(`Variable ${node.name} is not a number`);
        return value;
      }
      if (node.name === 'pi') return Math.PI;
      if (node.name === 'e') return Math.E;
      throw new ReferenceError(`Unknown variable: ${node.name}`);
    }
    case 'neg': { const v = run(node.arg, variables); return node.op === '-' ? -v : v; }
    case 'fact': {
      const n = run(node.arg, variables);
      if (!Number.isInteger(n) || n < 0 || n > 170) throw new RangeError('Invalid factorial');
      let r = 1;
      for (let i = 2; i <= n; i += 1) r *= i;
      return r;
    }
    case 'call': {
      const f = Object.prototype.hasOwnProperty.call(FUNCTIONS, node.name) ? FUNCTIONS[node.name] : null;
      if (!f) throw new ReferenceError(`Unknown function: ${node.name}`);
      if (!f.arity(node.args.length)) throw new TypeError(`Wrong number of arguments for ${node.name}`);
      return f.fn(...node.args.map((arg) => run(arg, variables)));
    }
    default: {
      const a = run(node.left, variables);
      const b = run(node.right, variables);
      switch (node.op) {
        case '+': return a + b;
        case '-': return a - b;
        case '*': return a * b;
        case '/': if (b === 0) throw new RangeError('Division by zero'); return a / b;
        case '%': if (b === 0) throw new RangeError('Division by zero'); return a % b;
        default: return Math.pow(a, b);
      }
    }
  }
}

export function evaluate(source, variables = {}) {
  const tree = parse(tokenize(String(source)));
  const result = run(tree, variables ?? {});
  if (!Number.isFinite(result)) throw new RangeError('Result is not finite');
  return result;
}
