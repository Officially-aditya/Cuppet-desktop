/**
 * evaluate(source, variables = {}) -> number
 *
 * Parses and evaluates an arithmetic expression. The whole source is processed in three separate
 * phases, in this order, and each phase only starts if the previous one succeeded:
 *   1. tokenize the entire source,  2. parse the entire token list,  3. evaluate.
 * So "1/0 +" throws the syntax error (phase 2), not the division error (phase 3), and "1 + ) @" throws
 * the bad-character error (phase 1), not the unexpected ")" (phase 2).
 *
 * TOKENS (whitespace = space, tab, \n, \r; ignored between tokens)
 *   number      digits with an optional fraction, or a fraction alone, then an optional exponent:
 *               /(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?/  ("12", "1.5", ".5", "1e3", "2.5E-2"). The longest
 *               match is taken, so "1.2.3" is the number "1.2" followed by the number ".3", and "1e" is
 *               the number "1" followed by the identifier "e". A "." not followed by a digit is a bad character.
 *   identifier  /[A-Za-z_][A-Za-z0-9_]*\/
 *   operators   +  -  *  /  %  ^  !  (  )  ,
 *   Any other character: SyntaxError `Unexpected character "<char>" at column <n>`.
 *
 * GRAMMAR (lowest to highest precedence)
 *   expression := additive
 *   additive   := multiplicative (("+" | "-") multiplicative)*        left-associative
 *   multiplicative := unary (("*" | "/" | "%") unary)*                left-associative
 *   unary      := ("+" | "-") unary | power
 *   power      := postfix ("^" unary)?                                 right-associative
 *   postfix    := primary "!"*                                         factorial
 *   primary    := number | identifier | call | "(" expression ")"
 *   call       := identifier "(" [expression ("," expression)*] ")"
 *   Consequences: -2^2 = -4, 2^-2 = 0.25, 2^3^2 = 512, -3! = -6, 2^3! = 64, 3!^2 = 36, 2*-3 = -6,
 *   -7 % 3 = -1. There is no implicit multiplication: "2(3)" and "2x" are syntax errors.
 *
 * SYNTAX ERRORS (phase 2)
 *   A token that cannot appear where it is: SyntaxError `Unexpected token "<token text>" at column <n>`,
 *   where <token text> is the full source text of the token (e.g. ".3", "foo", ")").
 *   Running out of tokens when more are required (including empty or whitespace-only source):
 *   SyntaxError `Unexpected end of input`.
 *   <n> is the 1-based position of the token's (or character's) first character in `source`, counting
 *   every character including newlines.
 *
 * EVALUATION (phase 3). Operands and arguments are evaluated left to right.
 *   +  -  *  /  ^ are the usual JavaScript operations (^ is Math.pow). % is the JavaScript remainder.
 *   / and % with a right operand of 0 throw RangeError `Division by zero`.
 *   n! requires n to be an integer from 0 to 170, otherwise RangeError `Invalid factorial`.
 *   Identifiers: an OWN property of `variables` (inherited properties such as "toString" are ignored)
 *   whose value must be a number (otherwise TypeError `Variable <name> is not a number`); if there is no
 *   such own property, the constants pi (Math.PI) and e (Math.E); otherwise ReferenceError
 *   `Unknown variable: <name>`.
 *   Calls only ever refer to these built-in functions (variables are never callable):
 *     abs(x)   sqrt(x) (x < 0 throws RangeError `Invalid sqrt`)   min(x, ...) and max(x, ...) (one or
 *     more arguments)   round(x) or round(x, digits) where digits must be an integer from 0 to 10
 *     (otherwise RangeError `Invalid digits`), computed as
 *     Math.sign(x) * Math.round(Math.abs(x) * 10 ** digits) / 10 ** digits   (so round(-2.5) = -3).
 *   For a call, BEFORE evaluating any argument: an unknown name throws ReferenceError
 *   `Unknown function: <name>`, and a wrong argument count throws TypeError
 *   `Wrong number of arguments for <name>`.
 *   If the final result is not finite (Infinity or NaN), throw RangeError `Result is not finite`.
 *   Intermediate values may be infinite.
 */
export function evaluate(source, variables = {}) {
  throw new Error('not implemented');
}
