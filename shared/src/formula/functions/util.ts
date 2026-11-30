// Shared parts of the function library: `define` (signatures with optional and repeated
// parameters on top of Task 2's FnSpec) and the argument readers every family uses.
import type { Computed, DateValue, FType } from '../../database';
import { assignable, typeName } from '../check';
import type { EvalCtx, FnSpec, FormulaError, Registry } from '../types';

export const EMPTY: Computed = { t: 'empty' };

/**
 * Thrown by an argument reader when a value whose type was only known at run time (`any`) is of
 * the wrong type; `define` turns it into the call's `type` error.
 */
export class ArgType {
  constructor(
    readonly expected: string,
    readonly got: string,
  ) {}
}

/** A compile-time type error of the function being defined. */
export type Fail = (expected: string, got: FType) => FormulaError;

export type Def = {
  /** Required parameters, in order. */
  params: FType[];
  /** Parameters that may follow the required ones, in order. */
  optional?: FType[];
  /** Any number of further parameters of this type. */
  rest?: FType;
  lambda?: number;
  volatile?: boolean;
  readsEmail?: boolean;
  returns: FType | ((args: FType[], fail: Fail) => FType | FormulaError);
  run(args: Computed[], ctx: EvalCtx, lambda?: (current: Computed, index: number) => Computed): Computed;
};

/**
 * Registers `name`. A fixed signature goes to the checker as is; optional or repeated parameters
 * make it variadic, and the arity and parameter checks move into `returns` with the same error
 * shape the checker uses.
 */
export function define(registry: Registry, name: string, def: Def): void {
  const fixed = !def.optional && def.rest === undefined;
  const fail: Fail = (expected, got) => ({ code: 'type', params: { name, expected, got: typeName(got) } });
  const min = def.params.length;
  const max = def.rest !== undefined ? Infinity : min + (def.optional?.length ?? 0);
  const spec: FnSpec = {
    params: fixed ? def.params : 'variadic',
    returns(args) {
      if (!fixed) {
        if (args.length < min || args.length > max) {
          const expected = max === Infinity ? `${min}+` : `${min}-${max}`;
          return { code: 'type', params: { name, expected, got: String(args.length) } };
        }
        for (let i = 0; i < args.length; i++) {
          const want = def.params[i] ?? def.optional?.[i - min] ?? def.rest!;
          if (!assignable(args[i]!, want)) return fail(typeName(want), args[i]!);
        }
      }
      return typeof def.returns === 'function' ? def.returns(args, fail) : def.returns;
    },
    run(args, ctx, lambda) {
      try {
        return def.run(args, ctx, lambda);
      } catch (e) {
        if (e instanceof ArgType) return { t: 'error', code: 'type', params: { name, expected: e.expected, got: e.got } };
        throw e;
      }
    },
  };
  if (def.lambda !== undefined) spec.lambda = def.lambda;
  if (def.volatile) spec.volatile = true;
  if (def.readsEmail) spec.readsEmail = true;
  registry.register(name, spec);
}

export const loose = (t: FType) => t === 'any' || t === 'empty';
export const isList = (t: FType): t is { list: FType } => typeof t === 'object' && 'list' in t;
/** The item type of a list type (any when the type is not known to be a list). */
export const itemOf = (t: FType): FType => (isList(t) ? t.list : t === 'empty' ? 'empty' : 'any');

// Argument readers. Empty reads as 0, "", false and []; dates, people and pages have no zero.
export function num(v: Computed): number {
  if (v.t === 'number') return v.v;
  if (v.t === 'empty') return 0;
  throw new ArgType('number', v.t);
}
export function text(v: Computed): string {
  if (v.t === 'text') return v.v;
  if (v.t === 'empty') return '';
  throw new ArgType('text', v.t);
}
export function truth(v: Computed): boolean {
  if (v.t === 'boolean') return v.v;
  if (v.t === 'empty') return false;
  throw new ArgType('boolean', v.t);
}
export function items(v: Computed): Computed[] {
  if (v.t === 'list') return v.v;
  if (v.t === 'empty') return [];
  throw new ArgType('list', v.t);
}
/** A date argument, or null for empty. */
export function dateArg(v: Computed): DateValue | null {
  if (v.t === 'date') return v.v;
  if (v.t === 'empty') return null;
  throw new ArgType('date', v.t);
}

/** A finite number, or empty (NaN and ±Infinity have no cell value). */
export const finite = (x: number): Computed => (Number.isFinite(x) ? { t: 'number', v: x } : EMPTY);
