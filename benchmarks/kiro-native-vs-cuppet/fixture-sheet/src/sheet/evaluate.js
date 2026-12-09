// Formula evaluator. Work in progress: plain arithmetic only, no error values, no functions.

/**
 * Evaluates an AST from parse(). `valueOf(position)` returns the value of the cell at that position.
 */
export function evaluate(node, valueOf) {
  switch (node.type) {
    case 'number':
      return node.value;
    case 'ref':
      return valueOf(node.value) ?? 0;
    case 'unary':
      return -evaluate(node.operand, valueOf);
    case 'binary': {
      const left = evaluate(node.left, valueOf);
      const right = evaluate(node.right, valueOf);
      if (node.op === '+') return left + right;
      if (node.op === '-') return left - right;
      if (node.op === '*') return left * right;
      return left / right;
    }
    default:
      throw new Error(`cannot evaluate ${node.type}`);
  }
}
