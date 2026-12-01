// Logic: not, empty, equal, unequal, and the comparison operators as functions (larger, largerEq,
// smaller, smallerEq). `if`, `ifs`, `and()` and `or()` are not here: they short-circuit, so the
// checker builds them as nodes like `?:` and `&&`.
import type { Computed, FType } from '../../database';
import { sameKind, typeName } from '../check';
import { compare } from '../eval';
import type { Registry } from '../types';
import { define, loose, truth, type Def } from './util';

/** Whether a value counts as empty: empty itself, 0, "", [] (and a groups result with no groups). */
export function isEmptyValue(v: Computed): boolean {
  switch (v.t) {
    case 'empty':
      return true;
    case 'number':
      return v.v === 0;
    case 'text':
      return v.v === '';
    case 'list':
    case 'groups':
      return v.v.length === 0;
    default:
      return false;
  }
}

const ordered = (t: FType) => loose(t) || t === 'number' || t === 'text' || t === 'date' || t === 'boolean';

function comparison(op: '==' | '!=' | '<' | '<=' | '>' | '>=', orderedOnly: boolean): Def {
  return {
    params: ['any', 'any'],
    returns: ([a, b], fail) => {
      if (orderedOnly && !ordered(a!)) return fail('number', a!);
      if (orderedOnly && !ordered(b!)) return fail('number', b!);
      if (!sameKind(a!, b!)) return fail(typeName(a!), b!);
      return 'boolean';
    },
    run: ([a, b], ctx) => compare(op, a!, b!, ctx.budget, ctx.tz),
  };
}

export function registerLogic(r: Registry): void {
  define(r, 'not', { params: ['boolean'], returns: 'boolean', run: ([v]) => ({ t: 'boolean', v: !truth(v!) }) });
  define(r, 'empty', { params: ['any'], returns: 'boolean', run: ([v]) => ({ t: 'boolean', v: isEmptyValue(v!) }) });
  define(r, 'equal', comparison('==', false));
  define(r, 'unequal', comparison('!=', false));
  define(r, 'larger', comparison('>', true));
  define(r, 'largerEq', comparison('>=', true));
  define(r, 'smaller', comparison('<', true));
  define(r, 'smallerEq', comparison('<=', true));
}
