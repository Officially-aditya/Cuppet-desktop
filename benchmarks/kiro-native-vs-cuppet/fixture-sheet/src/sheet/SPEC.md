# Sheet specification

`Sheet` (exported from `src/sheet/index.js`) is an in-memory spreadsheet. This file is the complete
specification. Where it gives a rule, follow it exactly, even where a well-known spreadsheet program behaves
differently.

## API

- `new Sheet()` creates an empty sheet.
- `sheet.set(ref, input)` stores the string `input` in the cell `ref`, replacing what was there.
- `sheet.get(ref)` returns the current value of the cell `ref` (see "Values returned by get"). It is always
  computed from the current contents of every cell, so it reflects every earlier `set` call.

## Cell references

A reference is one or more ASCII letters naming the column, followed by the row number. Columns are A to Z,
then AA, AB, ... AZ, BA, and so on (A is column 1, Z is 26, AA is 27). Row numbers start at 1 and have no
leading zeros. Letters are case-insensitive: `b3` and `B3` are the same cell.

`set` and `get` throw a `RangeError` when `ref` is not exactly a reference, for example `"A0"`, `"A01"`,
`"3B"`, `"A"`, `""`, `" A1"` or `"A1:B2"`.

## Cell input

- `""` (the empty string) makes the cell empty.
- An input starting with `=` is a formula; the rest of the input is the formula text.
- Otherwise, let `t` be the input with leading and trailing whitespace removed (`String#trim`):
  - if `t` matches `/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/`, the value is the number `Number(t)`;
  - else if `t` is `TRUE` or `FALSE` in any letter case, the value is that boolean;
  - else the value is the input string itself, unchanged (not trimmed).

## Values

A value is one of: empty, a number, a string, a boolean, or an error. The errors are:

| error     | meaning                                              |
|-----------|------------------------------------------------------|
| `#PARSE!` | the formula text does not follow the grammar         |
| `#NAME?`  | unknown function or bare name                        |
| `#VALUE!` | an operand or argument has the wrong type            |
| `#DIV/0!` | division by zero, or AVERAGE of no values            |
| `#NUM!`   | an arithmetic result is not a finite number          |
| `#CYCLE!` | the cell's value depends on itself                   |

## Values returned by get

- An empty cell returns `null`.
- A number, string or boolean is returned as the JavaScript value. Numbers are plain JavaScript numbers
  with no rounding (`=0.1+0.2` returns `0.30000000000000004`).
- An error is returned as its code string, for example `"#DIV/0!"`.
- A formula cell whose formula results in an empty value has the value `0`, both for `get` and for other
  formulas that refer to it (directly or through a range). So with A1 empty and B1 `=A1`, `get('B1')` is `0`
  and `=B1&"x"` is `"0x"`, while `=A1&"x"` is `"x"`. This 0 rule applies only to a formula cell's final
  value; inside a formula, an empty value stays empty (see "Empty values" below).

## Formula grammar

Spaces and tabs between tokens are ignored. Tokens:

- number: `/\d+(\.\d*)?|\.\d+/` (no sign, no exponent), e.g. `3`, `0.5`, `2.`, `.5`
- string: text in double quotes; `""` inside the quotes stands for one `"`, e.g. `"say ""hi"""`
- reference: as in "Cell references"; letters immediately followed by digits must form a valid reference,
  otherwise the formula is a parse error (`=A0` is `#PARSE!`)
- name: letters only, case-insensitive, e.g. `sum`, `TRUE`, `Foo`
- operators and punctuation: `+ - * / ^ & = <> < <= > >= ( ) , :`

Operators from lowest to highest precedence:

1. comparison `=  <>  <  <=  >  >=` (left-associative)
2. concatenation `&` (left-associative)
3. `+ -` (left-associative)
4. `* /` (left-associative)
5. `^` (right-associative: `2^3^2` is `2^9` = 512)
6. prefix `-` and `+`, which can repeat (`--3` is 3). They bind tighter than `^`, so `-2^2` is
   `(-2)^2` = 4, and `2^-1` is 0.5.

Primary expressions: a number, a string, `TRUE` or `FALSE` (any case), a reference, a function call
`NAME(arg, arg, ...)` with zero or more comma-separated arguments, a bare name, or a parenthesised
expression.

A range `A1:B3` is allowed only as a whole argument of a function call. It means every cell of the rectangle
with those two corners (in either order: `B3:A1` is the same range), taken row by row from the top, left to
right within a row. A range anywhere else is a parse error: `=A1:B2`, `=SUM(A1:B2+1)` and `=SUM((A1:B2))`
are all `#PARSE!`.

Any formula text that does not follow the grammar, including an empty formula (`=`) and a formula with
leftover tokens (`=1 2`), gives `#PARSE!`.

## Evaluation

### Empty values

Inside a formula, an *empty value* is the value of a reference to an empty cell, or the result of an IF whose
chosen branch is an empty value (`IF(TRUE,A1)` with A1 empty). Below, "empty" always means an empty value.

### Conversions

- To number (used by `+ - * / ^`, prefix `-` and `+`, and ABS): a number stays as is, `TRUE` is 1,
  `FALSE` is 0, empty is 0, and a string is a `#VALUE!` error (even `"3"`).
- To text (used by `&`): a number becomes `String(n)` (JavaScript), `TRUE`/`FALSE` become `"TRUE"`/`"FALSE"`,
  empty becomes `""`, and a string stays as is.

### Error precedence

Errors in operands always win over an operator's own errors. For a binary operator, if the left operand is
an error the result is that error; otherwise if the right operand is an error the result is that error;
only then does the operator apply its own checks (`#VALUE!`, `#DIV/0!`, `#NUM!`). `="a"+1/0` is `#DIV/0!`.

### Operators

- `+ - * / ^` and prefix `-`/`+`: convert the operands to numbers, then compute with the JavaScript
  operators `+ - * / **` (so `0^0` is 1). `x/0` is `#DIV/0!` (including `0/0`).
  Any other result that is `Infinity`, `-Infinity` or `NaN` is `#NUM!` (`10^400`, `(-8)^(1/3)`, `0^-1`).
- `&`: convert both operands to text and join them.
- Comparisons return a boolean. If both operands are strings they are compared by UTF-16 code units, case
  sensitive (like JavaScript's `<` and `===` on strings). If neither operand is a string they are converted
  to numbers and compared numerically (so `TRUE=1` is TRUE and empty equals 0). A string compared
  with a non-string is `#VALUE!` (empty is a non-string, so `A1=""` is `#VALUE!` when A1 is empty).

### Names

`TRUE` and `FALSE` are booleans. Any other bare name, such as `=foo`, is `#NAME?`. A call to an unknown
function is `#NAME?` and its arguments are not evaluated.

### Functions

Function names are case-insensitive.

**Argument values for SUM, COUNT, AVERAGE, MIN and MAX.** Arguments are evaluated left to right. If any
argument, or any cell inside a range argument, is an error, the result is the first such error (in argument
order, and in range order within a range). Otherwise each argument contributes values:

- a range contributes the numbers it contains; empty cells, strings and booleans inside a range are skipped;
- any other argument is converted to a number (so `TRUE` is 1, a reference to an empty cell is 0), and a
  string argument makes the result `#VALUE!`.

Then:

- `SUM(...)`: the total of the values; `SUM()` is 0.
- `COUNT(...)`: how many values there are; `COUNT()` is 0.
- `AVERAGE(...)`: the JavaScript sum of the values (added in order, as for SUM) divided by the count;
  `#DIV/0!` when there are no values. If that sum or the quotient is not finite, the result is `#NUM!`.
- `MIN(...)`, `MAX(...)`: smallest / largest value; 0 when there are no values.
- A SUM result that is not finite is `#NUM!`.

**ABS(x)**: exactly one argument, which must not be a range; convert it to a number and return its
absolute value.

**IF(condition, then)** and **IF(condition, then, else)**: two or three arguments, none of which may be a
range. The condition is evaluated first. If it is an error, the result is that error. A string condition is
`#VALUE!`. Otherwise it is converted to a number and is true when that number is not 0. Then only the chosen
branch is evaluated and its value is the result; the other branch is never evaluated, so errors or cycles in
it do not matter. A missing else branch gives `FALSE`. The chosen branch's value is returned as is (it is not
converted).

A call to a known function with the wrong number of arguments, or with a range where a range is not
allowed, is `#VALUE!`, and its arguments are not evaluated.

### Cycles

If computing a cell's value needs the value of a cell that is still being computed (including itself), that
needed value is `#CYCLE!`. That error then propagates under the normal rules, including error precedence,
so every cell on a cycle is `#CYCLE!`, and so is a cell that uses a cycle cell's value unless an earlier error
wins (`=1/0+A1` is `#DIV/0!` even when A1 is on a cycle). Only references that are actually evaluated count: a reference in an IF
branch that is not chosen cannot cause a cycle. When a later `set` breaks the cycle, the cells get normal
values again.

### Performance

`get` must return within well under a second for sheets with a few hundred formula cells, each referring
to up to 10 cells, even when many formulas share the same inputs (each cell's formula should be evaluated at
most once per `get` call; for example a chain of 20 cells where each adds the previous cell to itself: A2 is `=A1+A1`, A3 is
`=A2+A2`, and so on).
