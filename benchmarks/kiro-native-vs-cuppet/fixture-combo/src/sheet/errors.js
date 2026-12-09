/** Error codes returned by Sheet#get. See SPEC.md. */
export const ERRORS = Object.freeze({
  PARSE: '#PARSE!',
  NAME: '#NAME?',
  VALUE: '#VALUE!',
  DIV0: '#DIV/0!',
  NUM: '#NUM!',
  CYCLE: '#CYCLE!',
});

/** Thrown by the lexer and parser when formula text does not follow the grammar. */
export class ParseError extends Error {
  constructor(message, position) {
    super(message);
    this.name = 'ParseError';
    this.position = position;
  }
}
