const DAY_MS = 86_400_000;

/**
 * Parses a "YYYY-MM-DD" calendar date and returns a Date at 00:00:00.000 UTC on that day, whatever the
 * local time zone is. Throws a RangeError if the text is not in exactly that format or the day does not
 * exist (for example "2023-02-29", "2024-04-31" or "2024-13-01").
 */
export function parseISODate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) throw new RangeError(`invalid date: ${text}`);
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCFullYear(year);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new RangeError(`invalid date: ${text}`);
  }
  return date;
}

/** Formats a Date as "YYYY-MM-DD" (zero-padded) using its UTC calendar date. */
export function formatISODate(date) {
  const pad = (value, width) => String(value).padStart(width, '0');
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}`;
}

/**
 * Returns a new Date that is `days` business days after `date` (before it when `days` is negative).
 * Business days are Monday to Friday in UTC; there are no holidays. The time of day is kept.
 * When days is 0 the result is a copy of date, even if date is on a weekend. `date` is not modified.
 * Days are counted by stepping one calendar day at a time and counting each business day reached.
 * Examples: Friday 2024-03-08 + 1 → Monday 2024-03-11; Monday 2024-03-11 + (-1) → Friday 2024-03-08;
 * Saturday 2024-03-09 + 1 → Monday 2024-03-11; Saturday 2024-03-09 + (-1) → Friday 2024-03-08.
 */
export function addBusinessDays(date, days) {
  const result = new Date(date);
  const step = days < 0 ? -1 : 1;
  let left = Math.abs(days);
  while (left > 0) {
    result.setUTCDate(result.getUTCDate() + step);
    const day = result.getUTCDay();
    if (day !== 0 && day !== 6) left -= 1;
  }
  return result;
}

/** Whole days from `from` to `to` (both Dates at UTC midnight). Negative when `to` is before `from`. */
export function daysBetween(from, to) {
  return Math.round((to - from) / DAY_MS);
}
