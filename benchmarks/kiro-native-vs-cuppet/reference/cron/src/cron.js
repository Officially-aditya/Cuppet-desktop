// Reference solution for the cron task (used only by self-check.mjs).
const FIELDS = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, names: ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'], base: 1 },
  { min: 0, max: 7, names: ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'], base: 0 },
];

function value(text, field) {
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    if (n < field.min || n > field.max) throw new SyntaxError(`value out of range: ${text}`);
    return n;
  }
  const index = field.names ? field.names.indexOf(text.toUpperCase()) : -1;
  if (index < 0) throw new SyntaxError(`invalid value: ${text}`);
  return index + field.base;
}

function parseField(text, field) {
  const values = new Set();
  for (const item of text.split(',')) {
    const m = /^(\*|[^-/]+(?:-[^-/]+)?)(?:\/(.*))?$/.exec(item);
    if (!m || !item) throw new SyntaxError(`invalid item: "${item}"`);
    const [, base, stepText] = m;
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) === 0) throw new SyntaxError(`invalid step: "${stepText}"`);
      step = Number(stepText);
    }
    let start;
    let end;
    if (base === '*') { start = field.min; end = field.max; }
    else if (base.includes('-')) {
      const [a, b] = base.split('-');
      start = value(a, field);
      end = value(b, field);
      if (start > end) throw new SyntaxError(`invalid range: ${base}`);
    } else {
      start = value(base, field);
      end = stepText === undefined ? start : field.max;
    }
    for (let n = start; n <= end; n += step) values.add(n);
  }
  return values;
}

export function nextRun(expression, after) {
  if (typeof expression !== 'string') throw new TypeError('expression must be a string');
  if (!(after instanceof Date) || Number.isNaN(after.getTime())) throw new TypeError('after must be a valid Date');
  const parts = expression.trim().split(/[ \t]+/);
  if (parts.length !== 5) throw new SyntaxError('expected 5 fields');
  const [minutes, hours, doms, months, dowsRaw] = parts.map((part, i) => parseField(part, FIELDS[i]));
  const dows = new Set([...dowsRaw].map((d) => d % 7));
  const domStar = parts[2] === '*';
  const dowStar = parts[4] === '*';
  const dayMatches = (date) => {
    const dom = doms.has(date.getUTCDate());
    const dow = dows.has(date.getUTCDay());
    return domStar || dowStar ? dom && dow : dom || dow;
  };

  const limit = new Date(after.getTime());
  limit.setUTCFullYear(limit.getUTCFullYear() + 8);
  const start = new Date(after.getTime());
  start.setUTCSeconds(0, 0);
  start.setUTCMinutes(start.getUTCMinutes() + 1);

  const day = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  const sortedHours = [...hours].sort((a, b) => a - b);
  const sortedMinutes = [...minutes].sort((a, b) => a - b);
  for (; day.getTime() <= limit.getTime(); day.setUTCDate(day.getUTCDate() + 1)) {
    if (!months.has(day.getUTCMonth() + 1) || !dayMatches(day)) continue;
    for (const h of sortedHours) {
      for (const m of sortedMinutes) {
        const candidate = new Date(day.getTime());
        candidate.setUTCHours(h, m, 0, 0);
        if (candidate.getTime() < start.getTime()) continue;
        return candidate.getTime() <= limit.getTime() ? candidate : null;
      }
    }
  }
  return null;
}
