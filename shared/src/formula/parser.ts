// Tokens → AST with source spans (Pratt parser). Precedence, loosest first: `? :` (right),
// `or ||`, `and &&`, `== !=`, `< <= > >=`, `+ -`, `* / %`, unary `- + ! not`, `^` (right, so
// `-2 ^ 2` is -4), then `.method()` calls. `and(…)` and `or(…)` in operand position are calls.
// Comparisons and equalities do not chain (`1 < 2 == true` is a syntax error, as in Notion);
// parentheses allow it.
import { lex, SyntaxFail, type Token } from './lexer';
import { FORMULA_MAX_CHARS, FORMULA_MAX_DEPTH, FORMULA_MAX_HEIGHT, type FormulaError } from './types';

export type BinaryOp = '+' | '-' | '*' | '/' | '%' | '^' | '==' | '!=' | '<' | '<=' | '>' | '>=' | '&&' | '||';

type Span = { start: number; end: number };
export type Node = Span &
  (
    | { k: 'num'; v: number }
    | { k: 'str'; v: string }
    | { k: 'bool'; v: boolean }
    | { k: 'list'; items: Node[] }
    | { k: 'ident'; name: string }
    /** `f(a, b)`, or `a.f(b)` (`method`, receiver first in `args`). */
    | { k: 'call'; name: string; args: Node[]; method: boolean }
    | { k: 'unary'; op: '-' | '+' | '!'; arg: Node }
    | { k: 'binary'; op: BinaryOp; left: Node; right: Node }
    | { k: 'cond'; test: Node; then: Node; else: Node }
  );

class TooDeep {}

const INFIX: Record<string, [lbp: number, op: BinaryOp | '?']> = {
  '?': [1, '?'],
  '||': [2, '||'],
  or: [2, '||'],
  '&&': [3, '&&'],
  and: [3, '&&'],
  '==': [4, '=='],
  '!=': [4, '!='],
  '<': [5, '<'],
  '<=': [5, '<='],
  '>': [5, '>'],
  '>=': [5, '>='],
  '+': [6, '+'],
  '-': [6, '-'],
  '*': [7, '*'],
  '/': [7, '/'],
  '%': [7, '%'],
  '^': [9, '^'],
};
const UNARY_BP = 8;
const POSTFIX_BP = 10;
const COMPARISONS: ReadonlySet<string> = new Set(['==', '!=', '<', '<=', '>', '>=']);

function infixOf(t: Token): [number, BinaryOp | '?'] | null {
  if (t.k === 'op' || (t.k === 'ident' && (t.v === 'and' || t.v === 'or'))) return INFIX[t.v] ?? null;
  return null;
}

class Parser {
  private i = 0;
  private depth = 0;
  /** Comparison nodes not wrapped in parentheses → the offset of their operator. */
  private readonly bareComparisons = new WeakMap<Node, number>();
  constructor(private readonly toks: Token[]) {}

  private peek(): Token {
    return this.toks[this.i]!;
  }
  private next(): Token {
    return this.toks[this.i++]!;
  }
  private isOp(v: string, t = this.peek()): boolean {
    return t.k === 'op' && t.v === v;
  }
  private expectOp(v: string): Token {
    const t = this.next();
    if (!this.isOp(v, t)) throw new SyntaxFail(t.start);
    return t;
  }
  /** Runs `f` one nesting level deeper; past FORMULA_MAX_DEPTH the formula is too complex. */
  private nested<T>(f: () => T): T {
    if (++this.depth > FORMULA_MAX_DEPTH) throw new TooDeep();
    try {
      return f();
    } finally {
      this.depth--;
    }
  }

  parseAll(): Node {
    const node = this.expr(0);
    const t = this.peek();
    if (t.k !== 'eof') throw new SyntaxFail(t.start);
    return node;
  }

  private expr(rbp: number): Node {
    let left = this.operand();
    for (;;) {
      const t = this.peek();
      if (this.isOp('.', t)) {
        if (POSTFIX_BP <= rbp) break;
        left = this.method(left);
        continue;
      }
      const inf = infixOf(t);
      if (!inf || inf[0] <= rbp) break;
      this.next();
      const [lbp, op] = inf;
      if (op === '?') {
        const yes = this.nested(() => this.expr(0));
        this.expectOp(':');
        const no = this.nested(() => this.expr(lbp - 1));
        left = { k: 'cond', test: left, then: yes, else: no, start: left.start, end: no.end };
      } else {
        // `^` is right-associative: its right side may hold another `^`.
        const right = this.nested(() => this.expr(op === '^' ? lbp - 1 : lbp));
        if (COMPARISONS.has(op)) {
          if (this.bareComparisons.has(left)) throw new SyntaxFail(t.start);
          const inner = this.bareComparisons.get(right);
          if (inner !== undefined) throw new SyntaxFail(inner);
        }
        left = { k: 'binary', op, left, right, start: left.start, end: right.end };
        if (COMPARISONS.has(op)) this.bareComparisons.set(left, t.start);
      }
    }
    return left;
  }

  private args(close: string): { args: Node[]; end: number } {
    return this.nested(() => {
      const args: Node[] = [];
      if (!this.isOp(close)) {
        for (;;) {
          args.push(this.expr(0));
          if (!this.isOp(',')) break;
          this.next();
        }
      }
      return { args, end: this.expectOp(close).end };
    });
  }

  private method(receiver: Node): Node {
    this.next(); // .
    const name = this.next();
    if (name.k !== 'ident') throw new SyntaxFail(name.start);
    this.expectOp('(');
    const { args, end } = this.args(')');
    return { k: 'call', name: name.v, args: [receiver, ...args], method: true, start: receiver.start, end };
  }

  private operand(): Node {
    const t = this.next();
    const { start } = t;
    switch (t.k) {
      case 'num':
        return { k: 'num', v: t.v, start, end: t.end };
      case 'str':
        return { k: 'str', v: t.v, start, end: t.end };
      case 'ident': {
        if (t.v === 'true' || t.v === 'false') return { k: 'bool', v: t.v === 'true', start, end: t.end };
        if (t.v === 'not') {
          const arg = this.nested(() => this.expr(UNARY_BP));
          return { k: 'unary', op: '!', arg, start, end: arg.end };
        }
        if (this.isOp('(')) {
          this.next();
          const { args, end } = this.args(')');
          return { k: 'call', name: t.v, args, method: false, start, end };
        }
        if (t.v === 'and' || t.v === 'or') throw new SyntaxFail(start);
        return { k: 'ident', name: t.v, start, end: t.end };
      }
      case 'op': {
        if (t.v === '-' || t.v === '+' || t.v === '!') {
          const arg = this.nested(() => this.expr(UNARY_BP));
          return { k: 'unary', op: t.v, arg, start, end: arg.end };
        }
        if (t.v === '(') {
          const inner = this.nested(() => this.expr(0));
          this.expectOp(')');
          this.bareComparisons.delete(inner);
          return inner;
        }
        if (t.v === '[') {
          const { args, end } = this.args(']');
          return { k: 'list', items: args, start, end };
        }
        throw new SyntaxFail(start);
      }
      default:
        throw new SyntaxFail(start);
    }
  }
}

function children(n: Node): Node[] {
  switch (n.k) {
    case 'list':
      return n.items;
    case 'call':
      return n.args;
    case 'unary':
      return [n.arg];
    case 'binary':
      return [n.left, n.right];
    case 'cond':
      return [n.test, n.then, n.else];
    default:
      return [];
  }
}

/**
 * Whether the AST is at most FORMULA_MAX_HEIGHT nodes tall. Walked with an explicit stack: the
 * checker and evaluator recurse once per level, so this cap (not the host's stack size) bounds them.
 */
function withinHeight(root: Node): boolean {
  const stack: [Node, number][] = [[root, 1]];
  while (stack.length) {
    const [n, h] = stack.pop()!;
    if (h > FORMULA_MAX_HEIGHT) return false;
    for (const c of children(n)) stack.push([c, h + 1]);
  }
  return true;
}

export type Parsed = { ok: true; node: Node } | { ok: false; error: FormulaError };

/** Parsing recursion is bounded by FORMULA_MAX_DEPTH (chains are loops), so no stack overflow can reach here. */
export function parse(src: string): Parsed {
  if (src.length > FORMULA_MAX_CHARS) return { ok: false, error: { code: 'too_complex' } };
  try {
    const node = new Parser(lex(src)).parseAll();
    return withinHeight(node) ? { ok: true, node } : { ok: false, error: { code: 'too_complex' } };
  } catch (e) {
    if (e instanceof SyntaxFail) return { ok: false, error: { code: 'syntax', params: { at: e.at } } };
    if (e instanceof TooDeep) return { ok: false, error: { code: 'too_complex' } };
    throw e;
  }
}
