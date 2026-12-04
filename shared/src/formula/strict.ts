// The strict formula check (Plan 8 F14): what a formula would show as a cell error in ErNation,
// named before it is stored — the parser and the type checker (not the rename's lenient mode),
// chained comparisons told apart from other syntax errors, and every literal regex pattern
// compiled with ErNation's engine (back-references, lookaround and the rest are refused there).
import type { Schema } from '../database';
import { check, createTypeEnv } from './check';
import { compileRegex, RegexUnsupported } from './functions/regex-engine';
import { REGEX_MAX_PATTERN, REGEX_MAX_PROGRAM, REGEX_MAX_REPEAT } from './functions/regex';
import { lex, SyntaxFail } from './lexer';
import { parse, type Node } from './parser';
import { defaultRegistry, type Registry } from './types';

export type FormulaConstruct = 'syntax' | 'unknown_function' | 'regex_unsupported' | 'chained_comparison' | 'unknown_property' | 'type' | 'too_complex';
export type StrictCheck = { ok: true } | { ok: false; construct: FormulaConstruct };

const COMPARISONS: ReadonlySet<string> = new Set(['==', '!=', '<', '<=', '>', '>=']);
/** Functions whose second argument is a pattern. */
const REGEX_FUNCTIONS: ReadonlySet<string> = new Set(['test', 'match', 'replace', 'replaceAll']);

/** A syntax error at a comparison operator that follows an operand: `a < b < c` (comparisons do not chain). */
function chainedAt(src: string, at: number): boolean {
  let toks;
  try {
    toks = lex(src);
  } catch (e) {
    if (e instanceof SyntaxFail) return false;
    throw e;
  }
  const i = toks.findIndex((t) => t.start === at);
  if (i <= 0) return false;
  const t = toks[i]!;
  const prev = toks[i - 1]!;
  const operand = prev.k === 'num' || prev.k === 'str' || prev.k === 'ident' || (prev.k === 'op' && (prev.v === ')' || prev.v === ']'));
  return t.k === 'op' && COMPARISONS.has(t.v) && operand;
}

/** Whether a regex call has a literal pattern ErNation's engine refuses. */
function refusedPattern(node: Node): boolean {
  const stack: Node[] = [node];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.k === 'call') {
      const pattern = n.args[1];
      if (REGEX_FUNCTIONS.has(n.name) && pattern?.k === 'str') {
        if (pattern.v.length > REGEX_MAX_PATTERN) return true;
        try {
          compileRegex(pattern.v, { maxProgram: REGEX_MAX_PROGRAM, maxRepeat: REGEX_MAX_REPEAT }, () => {});
        } catch (e) {
          if (e instanceof RegexUnsupported) return true;
          throw e;
        }
      }
      stack.push(...n.args);
    } else if (n.k === 'list') stack.push(...n.items);
    else if (n.k === 'unary') stack.push(n.arg);
    else if (n.k === 'binary') stack.push(n.left, n.right);
    else if (n.k === 'cond') stack.push(n.test, n.then, n.else);
  }
  return false;
}

/**
 * Checks formula `src` for rows of `env.db` with every schema it may read through relations
 * (`env.schemas`, which holds `env.db`'s own). Refusals name the construct, never the text.
 */
export function strictFormulaCheck(src: string, env: { db: string; schemas: ReadonlyMap<string, Schema> }, registry: Registry = defaultRegistry): StrictCheck {
  const parsed = parse(src);
  if (!parsed.ok) {
    const { code, params } = parsed.error;
    if (code === 'syntax' && params?.at !== undefined && chainedAt(src, params.at)) return { ok: false, construct: 'chained_comparison' };
    return { ok: false, construct: code === 'too_complex' ? 'too_complex' : 'syntax' };
  }
  if (refusedPattern(parsed.node)) return { ok: false, construct: 'regex_unsupported' };
  const checked = check(parsed.node, createTypeEnv(env.db, env.schemas, registry), registry);
  if (checked.ok) return { ok: true };
  const code = checked.error.code;
  return { ok: false, construct: code === 'unknown_function' || code === 'unknown_property' || code === 'type' || code === 'too_complex' || code === 'regex_unsupported' ? code : 'syntax' };
}
