// Reference solution for the semver task (used only by self-check.mjs).
const NUM = '0|[1-9]\\d*';
const PRE_ID = `(?:${NUM}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const BUILD_ID = '[0-9A-Za-z-]+';
const FULL = new RegExp(`^[v=]?(${NUM})\\.(${NUM})\\.(${NUM})(?:-(${PRE_ID}(?:\\.${PRE_ID})*))?(?:\\+(${BUILD_ID}(?:\\.${BUILD_ID})*))?$`);
const XP = `${NUM}|x|X|\\*`;
const PARTIAL = new RegExp(`^[v=]?(${XP})(?:\\.(${XP})(?:\\.(${XP})(?:-(${PRE_ID}(?:\\.${PRE_ID})*))?(?:\\+(${BUILD_ID}(?:\\.${BUILD_ID})*))?)?)?$`);

function parse(text) {
  if (typeof text !== 'string') return null;
  const m = FULL.exec(text.trim());
  return m ? { major: +m[1], minor: +m[2], patch: +m[3], prerelease: m[4] ? m[4].split('.') : [] } : null;
}

function compareIds(a, b) {
  const an = /^\d+$/.test(a);
  const bn = /^\d+$/.test(b);
  if (an && bn) return Math.sign(Number(a) - Number(b));
  if (an) return -1;
  if (bn) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function cmp(a, b) {
  for (const key of ['major', 'minor', 'patch']) if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  const pa = a.prerelease;
  const pb = b.prerelease;
  if (!pa.length || !pb.length) return pa.length === pb.length ? 0 : pa.length ? -1 : 1;
  for (let i = 0; ; i += 1) {
    if (i >= pa.length && i >= pb.length) return 0;
    if (i >= pa.length) return -1;
    if (i >= pb.length) return 1;
    const c = compareIds(pa[i], pb[i]);
    if (c) return c;
  }
}

export function compareVersions(a, b) {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) throw new TypeError('Invalid version');
  return cmp(x, y);
}

const v = (major, minor, patch, prerelease = []) => ({ major, minor, patch, prerelease });
const c = (op, version) => ({ op, version });
const ANY = [];
const NONE = [{ op: 'none' }];
const isX = (part) => part === undefined || part === 'x' || part === 'X' || part === '*';

function partial(text) {
  const m = PARTIAL.exec(text);
  if (!m) throw new TypeError(`Invalid comparator: ${text}`);
  const [, M, m2, p, pre] = m;
  const xM = isX(M);
  const xm = xM || isX(m2);
  const xp = xm || isX(p);
  if (pre && xp) throw new TypeError(`Invalid comparator: ${text}`);
  return { M: xM ? 0 : +M, m: xm ? 0 : +m2, p: xp ? 0 : +p, pre: pre ? pre.split('.') : [], xM, xm, xp };
}

function desugar(token) {
  if (token.startsWith('~')) {
    const r = partial(token.slice(1));
    if (r.xM) return ANY;
    if (r.xm) return [c('>=', v(r.M, 0, 0)), c('<', v(r.M + 1, 0, 0, ['0']))];
    return [c('>=', v(r.M, r.m, r.p, r.pre)), c('<', v(r.M, r.m + 1, 0, ['0']))];
  }
  if (token.startsWith('^')) {
    const r = partial(token.slice(1));
    if (r.xM) return ANY;
    if (r.xm) return [c('>=', v(r.M, 0, 0)), c('<', v(r.M + 1, 0, 0, ['0']))];
    if (r.xp) return [c('>=', v(r.M, r.m, 0)), c('<', r.M === 0 ? v(0, r.m + 1, 0, ['0']) : v(r.M + 1, 0, 0, ['0']))];
    const upper = r.M > 0 ? v(r.M + 1, 0, 0, ['0']) : r.m > 0 ? v(0, r.m + 1, 0, ['0']) : v(0, 0, r.p + 1, ['0']);
    return [c('>=', v(r.M, r.m, r.p, r.pre)), c('<', upper)];
  }
  const [, op = '', rest] = /^(<=|>=|<|>|=)?(.*)$/.exec(token);
  const r = partial(rest);
  if (op === '' || op === '=') {
    if (r.xM) return ANY;
    if (r.xm) return [c('>=', v(r.M, 0, 0)), c('<', v(r.M + 1, 0, 0, ['0']))];
    if (r.xp) return [c('>=', v(r.M, r.m, 0)), c('<', v(r.M, r.m + 1, 0, ['0']))];
    return [c('=', v(r.M, r.m, r.p, r.pre))];
  }
  if (!r.xp) return [c(op, v(r.M, r.m, r.p, r.pre))];
  if (r.xM) return op === '<' || op === '>' ? NONE : ANY;
  if (op === '>') return [c('>=', r.xm ? v(r.M + 1, 0, 0) : v(r.M, r.m + 1, 0))];
  if (op === '>=') return [c('>=', v(r.M, r.m, 0))];
  if (op === '<=') return [c('<', r.xm ? v(r.M + 1, 0, 0, ['0']) : v(r.M, r.m + 1, 0, ['0']))];
  return [c('<', v(r.M, r.m, 0, ['0']))];
}

function parseSet(text) {
  const set = text.trim();
  if (!set) return ANY;
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(set);
  if (hyphen) {
    const a = partial(hyphen[1]);
    const b = partial(hyphen[2]);
    const out = [];
    if (!a.xM) out.push(c('>=', v(a.M, a.m, a.p, a.pre)));
    if (!b.xM) {
      if (b.xm) out.push(c('<', v(b.M + 1, 0, 0, ['0'])));
      else if (b.xp) out.push(c('<', v(b.M, b.m + 1, 0, ['0'])));
      else out.push(c('<=', v(b.M, b.m, b.p, b.pre)));
    }
    return out;
  }
  return set.replace(/(<=|>=|<|>|=|~|\^)\s+/g, '$1').split(/\s+/).flatMap(desugar);
}

function parseRange(range) {
  if (typeof range !== 'string') throw new TypeError('Range must be a string');
  return range.split('||').map(parseSet);
}

function test(comp, ver) {
  if (comp.op === 'none') return false;
  const r = cmp(ver, comp.version);
  switch (comp.op) {
    case '=': return r === 0;
    case '<': return r < 0;
    case '<=': return r <= 0;
    case '>': return r > 0;
    default: return r >= 0;
  }
}

function testSet(set, ver) {
  if (!set.every((comp) => test(comp, ver))) return false;
  if (!ver.prerelease.length) return true;
  return set.some((comp) => comp.version && comp.version.prerelease.length
    && comp.version.major === ver.major && comp.version.minor === ver.minor && comp.version.patch === ver.patch);
}

export function satisfies(version, range) {
  const sets = parseRange(range);
  const ver = parse(version);
  return Boolean(ver) && sets.some((set) => testSet(set, ver));
}

export function maxSatisfying(versions, range) {
  const sets = parseRange(range);
  let best = null;
  let bestVer = null;
  for (const text of versions) {
    const ver = parse(text);
    if (!ver || !sets.some((set) => testSet(set, ver))) continue;
    if (!bestVer || cmp(ver, bestVer) > 0) { best = text; bestVer = ver; }
  }
  return best;
}
