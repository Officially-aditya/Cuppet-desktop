const UNITS = [['d', 86_400_000], ['h', 3_600_000], ['m', 60_000], ['s', 1_000], ['ms', 1]];

/** Parse a human-readable duration into milliseconds (reference solution). */
export function parseDuration(input) {
  if (typeof input !== 'string') throw new TypeError('duration must be a string');
  const text = input.trim();
  if (!text) throw new SyntaxError('empty duration');
  const component = /(\d+(?:\.\d+)?)(ms|d|h|m|s)\s*/y;
  let lastRank = -1;
  let sawDecimal = false;
  let total = 0;
  while (component.lastIndex < text.length) {
    const match = component.exec(text);
    if (!match) throw new SyntaxError(`invalid duration: ${input}`);
    if (sawDecimal) throw new SyntaxError('only the last component may be decimal');
    const rank = UNITS.findIndex(([unit]) => unit === match[2]);
    if (rank <= lastRank) throw new SyntaxError('units must be in descending order without repeats');
    lastRank = rank;
    if (match[1].includes('.')) sawDecimal = true;
    total += Number(match[1]) * UNITS[rank][1];
  }
  return Math.round(total);
}
