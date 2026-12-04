// Notion Formulas 2.0 (spec §5, parity §2.13): parser, type checker and evaluator. Pure code
// for the Workspace DO, the Worker and the browser; it walks its AST (no eval, CSP §7).
import type { Computed } from '../database';
import { check } from './check';
import { evaluate, isStackOverflow, TooComplex } from './eval';
import { registerFormulaFunctions } from './functions';
import { parse } from './parser';
import { defaultRegistry, type Compiled, type FormulaError, type Registry, type TypeEnv } from './types';

export * from './types';
export { createTypeEnv } from './check';
export { newEvalCtx } from './eval';
export { renameInFormula } from './rename';
export { lex as lexFormula, SyntaxFail as FormulaSyntaxFail, type Token as FormulaToken } from './lexer';
export { strictFormulaCheck, type FormulaConstruct, type StrictCheck } from './strict';
export { registerFormulaFunctions };

registerFormulaFunctions(defaultRegistry);

const TOO_COMPLEX: Computed = { t: 'error', code: 'too_complex' };

/** Parses and type-checks `src` for rows of `env.db`; the result runs once per row. */
export function compileFormula(
  src: string,
  env: TypeEnv,
  registry: Registry = defaultRegistry,
): { ok: true; formula: Compiled } | { ok: false; error: FormulaError } {
  const parsed = parse(src);
  if (!parsed.ok) return parsed;
  const checked = check(parsed.node, env, registry);
  if (!checked.ok) return checked;
  const { type, deps, tree, slots } = checked;
  return {
    ok: true,
    formula: {
      type,
      deps,
      run(ctx) {
        try {
          return evaluate(tree, slots, ctx);
        } catch (e) {
          if (e instanceof TooComplex || isStackOverflow(e)) return TOO_COMPLEX;
          throw e;
        }
      },
    },
  };
}
