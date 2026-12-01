// Lists: at, first, last, slice, concat, flat, sort, reverse, unique, includes, and the lambda
// functions find, findIndex, filter, some, every (`map` is Task 2's). A lambda's error is the
// call's value. sort orders numbers, text (by code point), dates and booleans; other values keep
// their order after those, and empty values come last.
import type { Computed, FType } from '../../database';
import { unify } from '../check';
import { pointMs, sameValue, spend, spendText, TooComplex } from '../eval';
import { FORMULA_MAX_LIST, type Registry, type StepBudget } from '../types';
import { define, EMPTY, isList, itemOf, items, num, truth } from './util';

const list = (v: Computed[]): Computed => ({ t: 'list', v });

/** A list of the item type of `t` (any list when `t` is not known to be one). */
const sameList = (t: FType): FType => (isList(t) ? t : { list: itemOf(t) });

/**
 * Text order by Unicode code point (JavaScript's `<` compares UTF-16 code units). With a budget,
 * the characters read spend from it (1 step per 64).
 */
export function byCodePoint(a: string, b: string, budget?: StepBudget): number {
  if (a === b) {
    // The engine's own comparison is much faster than the loop below.
    if (budget) spendText(budget, a.length);
    return 0;
  }
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  if (budget) spendText(budget, i);
  return i < n ? a.codePointAt(i)! - b.codePointAt(i)! : a.length - b.length;
}

const RANK: Partial<Record<Computed['t'], number>> = { number: 0, text: 1, date: 2, boolean: 3, empty: 5 };

/** The sort order of two values (see the file comment); text comparisons spend from `budget`. */
export function sortOrder(a: Computed, b: Computed, budget?: StepBudget, zone = 'UTC'): number {
  const ra = RANK[a.t] ?? 4;
  const rb = RANK[b.t] ?? 4;
  if (ra !== rb) return ra - rb;
  if (a.t === 'number' && b.t === 'number') return a.v - b.v;
  if (a.t === 'text' && b.t === 'text') return byCodePoint(a.v, b.v, budget);
  if (a.t === 'date' && b.t === 'date') return pointMs(a.v.start, a.v.tz, zone) - pointMs(b.v.start, b.v.tz, zone);
  if (a.t === 'boolean' && b.t === 'boolean') return Number(a.v) - Number(b.v);
  return 0;
}

/**
 * A key equal for values `sameValue` calls equal (text styles ignored), for unique(). Each node
 * visited costs a step (lists can share items, so a small formula can build N³ nodes, P4-R51).
 * The key is built once, from parts: no level copies its children's keys again, and every part,
 * then the joined key, is charged by length (re-review 2 N2).
 */
function valueKey(v: Computed, budget: StepBudget): string {
  const parts: string[] = [];
  const put = (part: string) => {
    spendText(budget, part.length);
    parts.push(part);
  };
  const walk = (x: Computed): void => {
    spend(budget);
    switch (x.t) {
      case 'list':
        put('[');
        x.v.forEach((item, i) => {
          if (i) put(',');
          walk(item);
        });
        put(']');
        return;
      case 'date':
        put(`date:${JSON.stringify([x.v.start, x.v.end ?? null, x.v.tz ?? null])}`);
        return;
      case 'groups':
        put(`groups:${JSON.stringify(x.v)}`);
        return;
      case 'empty':
        put('empty');
        return;
      case 'error':
        put(`error:${x.code}`);
        return;
      case 'text':
        spendText(budget, x.v.length); // read by JSON.stringify before the part exists
        put(`text:${JSON.stringify(x.v)}`);
        return;
      default:
        put(`${x.t}:${JSON.stringify(x.v)}`);
    }
  };
  walk(v);
  const key = parts.join('');
  spendText(budget, key.length);
  return key;
}

/** Runs a predicate lambda: true, false, or the lambda's error. */
function predicate(lambda: ((current: Computed, index: number) => Computed) | undefined, item: Computed, i: number): boolean | Computed {
  const v = lambda!(item, i);
  return v.t === 'error' ? v : truth(v);
}

export function registerList(r: Registry): void {
  const L: FType = { list: 'any' };
  define(r, 'at', {
    params: [L, 'number'],
    returns: ([t]) => itemOf(t!),
    run: ([l, i]) => items(l!).at(Math.trunc(num(i!))) ?? EMPTY,
  });
  define(r, 'first', { params: [L], returns: ([t]) => itemOf(t!), run: ([l]) => items(l!)[0] ?? EMPTY });
  define(r, 'last', { params: [L], returns: ([t]) => itemOf(t!), run: ([l]) => items(l!).at(-1) ?? EMPTY });
  define(r, 'slice', {
    params: [L, 'number'],
    optional: ['number'],
    returns: ([t]) => sameList(t!),
    run: ([l, start, end]) => list(items(l!).slice(num(start!), end ? num(end) : undefined)),
  });
  define(r, 'concat', {
    params: [L],
    rest: L,
    returns: (args) => ({ list: args.map(itemOf).reduce(unify) }),
    run: (args) => {
      const out: Computed[] = [];
      for (const a of args) {
        const v = items(a);
        if (out.length + v.length > FORMULA_MAX_LIST) throw new TooComplex();
        out.push(...v);
      }
      return list(out);
    },
  });
  define(r, 'flat', {
    params: [L],
    returns: ([t]) => {
      const item = itemOf(t!);
      return { list: isList(item) ? item.list : item };
    },
    run: ([l]) => {
      const out: Computed[] = [];
      for (const item of items(l!)) {
        const v = item.t === 'list' ? item.v : [item];
        if (out.length + v.length > FORMULA_MAX_LIST) throw new TooComplex();
        out.push(...v);
      }
      return list(out);
    },
  });
  // sort(list) or sort(list, key): the key expression sees `current` and `index`.
  define(r, 'sort', {
    params: [L],
    optional: ['any'],
    lambda: 1,
    returns: ([t]) => sameList(t!),
    run: ([l], ctx, lambda) => {
      const v = items(l!);
      const keyed: { item: Computed; key: Computed }[] = [];
      for (let i = 0; i < v.length; i++) {
        const key = lambda ? lambda(v[i]!, i) : v[i]!;
        if (key.t === 'error') return key;
        keyed.push({ item: v[i]!, key });
      }
      return list(keyed.sort((a, b) => sortOrder(a.key, b.key, ctx.budget, ctx.tz)).map((k) => k.item));
    },
  });
  define(r, 'reverse', { params: [L], returns: ([t]) => sameList(t!), run: ([l]) => list([...items(l!)].reverse()) });
  define(r, 'unique', {
    params: [L],
    returns: ([t]) => sameList(t!),
    run: ([l], ctx) => {
      const seen = new Set<string>();
      return list(
        items(l!).filter((item) => {
          const k = valueKey(item, ctx.budget);
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        }),
      );
    },
  });
  define(r, 'includes', {
    params: [L, 'any'],
    returns: 'boolean',
    run: ([l, x], ctx) => ({ t: 'boolean', v: items(l!).some((item) => sameValue(item, x!, ctx.budget)) }),
  });

  define(r, 'find', {
    params: [L, 'boolean'],
    lambda: 1,
    returns: ([t]) => itemOf(t!),
    run: ([l], _ctx, lambda) => {
      const v = items(l!);
      for (let i = 0; i < v.length; i++) {
        const ok = predicate(lambda, v[i]!, i);
        if (ok === true) return v[i]!;
        if (ok !== false) return ok;
      }
      return EMPTY;
    },
  });
  define(r, 'findIndex', {
    params: [L, 'boolean'],
    lambda: 1,
    returns: 'number',
    run: ([l], _ctx, lambda) => {
      const v = items(l!);
      for (let i = 0; i < v.length; i++) {
        const ok = predicate(lambda, v[i]!, i);
        if (ok === true) return { t: 'number', v: i };
        if (ok !== false) return ok;
      }
      return { t: 'number', v: -1 };
    },
  });
  define(r, 'filter', {
    params: [L, 'boolean'],
    lambda: 1,
    returns: ([t]) => sameList(t!),
    run: ([l], _ctx, lambda) => {
      const v = items(l!);
      const out: Computed[] = [];
      for (let i = 0; i < v.length; i++) {
        const ok = predicate(lambda, v[i]!, i);
        if (ok === true) out.push(v[i]!);
        else if (ok !== false) return ok;
      }
      return list(out);
    },
  });
  // some stops at the first true, every at the first false.
  const quantifier = (name: string, want: boolean) =>
    define(r, name, {
      params: [L, 'boolean'],
      lambda: 1,
      returns: 'boolean',
      run: ([l], _ctx, lambda) => {
        const v = items(l!);
        for (let i = 0; i < v.length; i++) {
          const ok = predicate(lambda, v[i]!, i);
          if (ok === want) return { t: 'boolean', v: want };
          if (ok !== !want) return ok as Computed;
        }
        return { t: 'boolean', v: !want };
      },
    });
  quantifier('some', true);
  quantifier('every', false);
}
