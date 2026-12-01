// The Formulas 2.0 language's public shapes (spec §5): result types, compile errors, the type
// environment, the evaluation context, the limits, and the function registry (P4-R29: a value,
// so tests build their own; Task 3 fills `defaultRegistry`, Task 2 adds only `map`).
import type { Computed, FormulaErrorCode, FType, PropertyDef, Schema } from '../database';

export type { FType };

export const FORMULA_MAX_CHARS = 10_000;
/** Nesting of parentheses, lists, call arguments, unary operators and operator right sides. */
export const FORMULA_MAX_DEPTH = 64;
/** Nodes on the longest root-to-leaf path of the AST (long `+` chains and method chains included). */
export const FORMULA_MAX_HEIGHT = 1_000;
/** Steps per run: AST nodes evaluated (lambda bodies included), value nodes walked, regex work. */
export const FORMULA_STEP_BUDGET = 100_000;
export const FORMULA_MAX_TEXT = 100_000;
export const FORMULA_MAX_LIST = 10_000;

/** A compile error; `at` (syntax only) is the character offset where the text stops making sense. */
export type FormulaError = { code: FormulaErrorCode; params?: { name?: string; expected?: string; got?: string; at?: number } };

/**
 * What a formula of database `db` can see: every schema it may reach through relations, and the
 * formula type of a property (`createTypeEnv` builds the standard one).
 */
export type TypeEnv = { db: string; schemas: ReadonlyMap<string, Schema>; propType(db: string, prop: PropertyDef): FType };

export type EvalRow = { id: string; db: string };

/**
 * The work one formula run may still do (P4-R51). Every evaluated node, every value node a
 * function walks (sum, unique, ==, format …) and every regex machine step spends from it; past
 * zero the run ends with too_complex.
 */
export type StepBudget = { left: number };

/**
 * One run's world. `propValue` gives a property of a row as a Computed (stored values converted,
 * formulas and rollups evaluated on demand by the caller); `page` is null for a row the reader
 * cannot open, which then reads as empty. Build it with `newEvalCtx` for every run: the budget
 * belongs to one run.
 */
export type EvalCtx = {
  row: EvalRow;
  now: number;
  tz: string;
  page(id: string): EvalRow | null;
  /** A person's name (name(), a person as text); null for an unknown id. Names are shown to every reader (P4-R65). */
  user(id: string): { name: string } | null;
  /**
   * A person's email (email()); null for an unknown id. Unlike names, an email is shown only to
   * readers who may list that person (P4-R67): the host records whom it was asked about, unknown
   * ids included, and masks the value for any other reader.
   */
  email(id: string): string | null;
  propValue(row: EvalRow, propId: string): Computed;
  budget: StepBudget;
};

/**
 * A function. `params` are matched one to one ('any' matches anything, a list matches a list
 * whose items match, a page any page), or 'variadic' leaves every check to `returns`. With
 * `lambda`, that argument is an expression evaluated per item of the first argument with
 * `current` and `index` bound; `run` gets `{ t: 'empty' }` in its place and calls `lambda`.
 * Arguments that are errors never reach `run`: the call's value is the first of them. A
 * lambda's value can be an error; `run` returns it (as `map` does) unless it means otherwise.
 * `volatile` marks a time-dependent function (`now`, `today`): its formulas are recomputed at read.
 */
export type FnSpec = {
  params: FType[] | 'variadic';
  lambda?: number;
  volatile?: boolean;
  /** Reads a person's email (`email`): the formula's value is not shown to every reader (P4-R67, P4-R70). */
  readsEmail?: boolean;
  returns: (args: FType[]) => FType | FormulaError;
  run(args: Computed[], ctx: EvalCtx, lambda?: (current: Computed, index: number) => Computed): Computed;
};

export type Registry = { register(name: string, spec: FnSpec): void; get(name: string): FnSpec | undefined };

/**
 * One step from rows of a database to the pages a property of theirs holds. `relation` is a
 * page-typed property (relation, a show_original/show_unique rollup over pages, a formula
 * returning pages) of the previous hop's database (hop 0: the formula's own database); `db` is
 * the database of the pages its value holds.
 */
export type Hop = { relation: string; db: string };

export type Deps = {
  /** Property ids of the formula's own row it reads. */
  props: string[];
  /**
   * Property ids of pages of `path[path.length - 1].db` it reads, reached from its own row along
   * `path`. Reads of a hop's own property are the shorter path's entry.
   */
  via: { path: Hop[]; props: string[] }[];
  /** Calls a volatile function: recompute at read time. */
  volatile: boolean;
  /** Calls `email()` (present only then): a static fact, for checks that must not look at values (P4-R70). */
  emails?: true;
};

export type Compiled = { type: FType; deps: Deps; run(ctx: EvalCtx): Computed };

/** `map(list, expr)`: `expr` per item with `current` and `index` (from 0). */
const MAP: FnSpec = {
  params: [{ list: 'any' }, 'any'],
  lambda: 1,
  returns: ([, item]) => ({ list: item ?? 'any' }),
  run: ([list], _ctx, lambda) => {
    const items = list?.t === 'list' ? list.v : [];
    const out: Computed[] = [];
    for (let i = 0; i < items.length; i++) {
      const v = lambda!(items[i]!, i);
      if (v.t === 'error') return v;
      out.push(v);
    }
    return { t: 'list', v: out };
  },
};

/** A registry holding only `map`; registering a name twice throws. */
export function createRegistry(): Registry {
  const fns = new Map<string, FnSpec>([['map', MAP]]);
  return {
    register(name, spec) {
      if (fns.has(name)) throw new Error(`formula function ${name} is already registered`);
      fns.set(name, spec);
    },
    get: (name) => fns.get(name),
  };
}

/** The registry formulas compile against unless a caller passes its own; Task 3 fills it on import. */
export const defaultRegistry: Registry = createRegistry();
