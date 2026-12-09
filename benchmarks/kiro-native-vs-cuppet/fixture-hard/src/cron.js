/**
 * nextRun(expression, after) -> Date | null
 *
 * Returns the earliest time STRICTLY AFTER `after` that matches the cron `expression`, evaluated in UTC,
 * with seconds and milliseconds set to 0. Returns a new Date; `after` is not modified. If no matching
 * time exists within 8 years after `after` (compare with `after` plus 8 calendar years, inclusive),
 * returns null (for example "0 0 30 2 *").
 *
 * EXPRESSION
 *   Exactly five fields separated by one or more spaces or tabs (leading/trailing whitespace ignored):
 *     minute        0-59
 *     hour          0-23
 *     day-of-month  1-31
 *     month         1-12, or the names JAN-DEC
 *     day-of-week   0-7, or the names SUN-SAT (0 and 7 both mean Sunday)
 *   Names are case-insensitive and may be used anywhere a number may be used for that field, including
 *   range ends ("MON-FRI", "jan-mar/2"), but never as a step value.
 *
 *   Each field is a comma-separated list of one or more items. An item is one of:
 *     *        every value of the field
 *     n        that single value
 *     a-b      every value from a to b inclusive; a must be <= b ("5-7" in day-of-week is Fri,Sat,Sun)
 *     STAR/s   every s-th value starting at the field minimum (STAR means the "*" character; "*" then "/15")
 *     a-b/s    every s-th value starting at a, up to and including b at most
 *     a/s      every s-th value starting at a, up to the field maximum (day-of-week maximum is 7, so
 *              "1/2" in day-of-week is Mon, Wed, Fri and Sun)
 *   s is a positive decimal integer. All numbers are plain decimal digits.
 *
 * DAY MATCHING
 *   If the day-of-month field or the day-of-week field is exactly "*", a day matches when both fields
 *   match (the "*" field always matches). Otherwise (both are restricted, and that includes a STAR/s
 *   form such as "*" then "/2", or "1-31"), a day matches when EITHER field matches. Example: "0 0 13 * FRI" runs on every
 *   13th of the month and on every Friday.
 *   A day-of-month value that does not exist in a month (31 in April, 30 in February) never matches in
 *   that month. February 29 only exists in leap years (divisible by 4, except centuries not divisible by
 *   400, so 2100 is not a leap year).
 *
 * ERRORS
 *   TypeError   if `expression` is not a string, or `after` is not a Date with a valid time.
 *   SyntaxError for any malformed expression: wrong field count, empty items ("1,,2"), unknown names,
 *               values out of the field's range, a range whose start is greater than its end, a step that
 *               is 0 or not a positive integer, a name used as a step, or any other unexpected text.
 */
export function nextRun(expression, after) {
  throw new Error('not implemented');
}
