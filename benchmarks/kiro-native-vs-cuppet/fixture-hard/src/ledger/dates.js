const DAY_MS = 86_400_000;

/**
 * Number of calendar days from `start` to `end` (both Dates), counting both the first and the last day,
 * using UTC calendar dates. The time of day does not matter: 2024-01-01T23:00Z to 2024-01-02T01:00Z is
 * 2 days, and two times on the same UTC day are 1 day apart. If `end` falls on an earlier UTC day than
 * `start`, the result is 0.
 */
export function daysInclusive(start, end) {
  const diff = Math.floor((end.getTime() - start.getTime()) / DAY_MS);
  return diff < 0 ? 0 : diff + 1;
}

/**
 * Returns a new Date that is `months` calendar months after `date` (negative goes back), keeping the
 * UTC time of day. If the day of month does not exist in the target month, the last day of that month
 * is used: 2024-01-31 + 1 month = 2024-02-29, 2023-01-31 + 1 = 2023-02-28, 2024-03-31 - 1 = 2024-02-29.
 * `date` is not modified.
 */
export function addMonths(date, months) {
  const result = new Date(date.getTime());
  result.setUTCMonth(result.getUTCMonth() + months);
  return result;
}

/** True if the UTC day of `date` is a Saturday or Sunday. */
export function isWeekend(date) {
  const day = date.getUTCDay();
  return day === 0 || day === 6;
}
