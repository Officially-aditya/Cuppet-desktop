export function formatPercent(ratio, digits = 1) {
  const text = (ratio * 100).toFixed(digits);
  return `${Number(text) === 0 ? text.replace('-', '') : text}%`;
}

export function truncate(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
