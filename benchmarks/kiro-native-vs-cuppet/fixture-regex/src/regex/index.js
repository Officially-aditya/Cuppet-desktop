/**
 * A small regular-expression engine. This doc comment is the complete specification.
 *
 * compile(pattern) parses `pattern` (a string) and returns { groupCount, exec(input) }.
 *   - groupCount is the number of capturing groups.
 *   - exec(input) searches `input` (a string) and returns null when there is no match, or
 *     { index, captures } where index is where the match starts, captures[0] is the matched text and
 *     captures[i] is the text of capturing group i, or undefined when that group did not participate.
 *     captures is a dense array: it has an entry (possibly undefined) for every index 0..groupCount.
 *     This is exactly what `new RegExp(pattern).exec(input)` returns in JavaScript (no flags), as
 *     { index: result.index, captures: [...result] }, for every pattern this engine accepts.
 *   - compile throws a TypeError when pattern is not a string.
 *
 * The matching semantics are JavaScript's (ECMAScript, no flags: not case-insensitive, not multiline, not
 * dotAll, not unicode). That includes, among other things: leftmost match, alternatives tried left to right,
 * greedy and lazy quantifiers with backtracking, the captures of a quantified group being reset at the start
 * of every iteration, an iteration of a quantifier with no minimum left that matches the empty string
 * counting as a failure, a backreference to a group that has not captured matching the empty string, and
 * captures made inside a positive lookahead being kept (but not backtracked into), while a negative
 * lookahead keeps none. Both patterns and inputs are sequences of UTF-16 code units: a literal character is
 * one code unit, so a character outside the BMP, such as an emoji, is two literal characters.
 *
 * Supported syntax (anything else is a SyntaxError, see below). An alternative may be empty, so the whole
 * pattern, a group body or either side of | can be empty ("", "a|", "(?:)" and "(|a)" are valid).
 *   - A literal character: any character other than  ^ $ \ . * + ? ( ) [ ] { } |
 *   - .  any code unit except the line terminators \n, \r, \u2028 and \u2029
 *   - ^  start of input;  $  end of input
 *   - \b  word boundary;  \B  not a word boundary (word characters are A-Z, a-z, 0-9 and _)
 *   - \d \D (digits 0-9), \w \W (word characters), \s \S (whitespace: \t \v \f space \u00a0 \ufeff \u1680
 *     \u2000-\u200a \u202f \u205f \u3000 and the four line terminators)
 *   - \n \t \r \f \v
 *   - a backslash followed by one of  ^ $ \ . * + ? ( ) [ ] { } | /  matches that character
 *   - \1 to \9: backreference to that capturing group (exactly one digit; see the SyntaxError list)
 *   - (...) capturing group, numbered by its opening parenthesis from left to right; (?:...) non-capturing
 *   - (?=...) positive lookahead, (?!...) negative lookahead
 *   - [...] and [^...] character classes. Inside a class: any character other than \ and ] stands for
 *     itself (including . * + ? ( ) { } | ^ $ and [); ranges such as a-z; the escapes \d \D \w \W \s \S
 *     \n \t \r \f \v; \b meaning the backspace character U+0008; and a backslash before one of
 *     ^ $ \ . * + ? ( ) [ ] { } | / - meaning that character. X-Y is a range when X and Y are class atoms;
 *     a "-" is itself a literal atom when it is the last character of the class or when no atom precedes it
 *     (it is first in the class, or directly follows a range). So [a-] and [-a] contain a and "-",
 *     [a-c-e] contains a to c, "-" and e, and [--a] is the range from "-" to a, as in JavaScript.
 *     [] matches nothing and [^] matches any code unit.
 *   - Quantifiers  *  +  ?  {n}  {n,}  {n,m}  (n and m decimal integers), each optionally followed by ? to
 *     make it lazy. A quantifier applies to the preceding character, ., escape, class, group or
 *     backreference.
 *   - |  alternation, with the lowest precedence.
 *
 * compile throws a SyntaxError for, at least:
 *   - an unterminated group "(" or class "[", or an unmatched ")";
 *   - a quantifier with nothing to repeat: at the start of the pattern or of an alternative or group,
 *     after ^ $ \b \B or a lookahead, or directly after another quantifier (other than the single ? that makes it lazy),
 *     for example "*a", "a|*b", "(+a)", "a**", "a{2}{3}", "a+?+", "^*", "\b+", "(?=a)*";
 *   - {n,m} with m < n;
 *   - any "{" that does not start a complete quantifier {n}, {n,} or {n,m}, such as "a{", "a{,3}", "a{x}" or
 *     "{1}", and any "}" or "]" outside a class. (JavaScript treats some of these as literal characters;
 *     this engine does not.)
 *   - a backslash at the end of the pattern, and any escape not listed above, such as \x41, \u0041, \0,
 *     \c, \k or \p, both inside and outside classes;
 *   - a backreference \n where n is greater than the number of capturing groups in the whole pattern,
 *     and a backreference \1 to \9 directly followed by another digit (such as "(a)\10");
 *   - a class range whose start is greater than its end (such as [z-a]) or that has a class escape such as
 *     \d as an endpoint (such as [\d-z]).
 *
 * Inputs and patterns are short (at most a few hundred code units), so a straightforward backtracking
 * matcher is fast enough.
 *
 * Do not use JavaScript's RegExp anywhere in src/regex/: no RegExp constructor, no regex literals, no
 * String methods match, matchAll or search (whatever their argument), and no other string methods given a
 * regular expression. The tests detect any use of RegExp while compile or exec runs.
 */
export function compile(pattern) {
  throw new Error('not implemented');
}
