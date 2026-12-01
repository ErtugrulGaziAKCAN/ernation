// Bottom and per-group calculations (parity §2.12 "Alt satır hesapları", Plan 5 Task 2, F5): Plan
// 4's rollup functions over the rows a query kept, read as the reader sees them. The Workspace DO
// runs them on masked rows: a `restricted` value is empty, a relation holds only the pages the
// reader can see.
import { rollup } from '../database/rollup';
import type { Computed, PropertyDef } from '../database';
import { shownValue } from './search';
import type { CalcFunction, QueryCtx, QueryRow } from './types';

const TITLE: PropertyDef = { id: 'title', name: '', type: 'title', config: {} } as PropertyDef;

/** `fn` over `prop`'s values on `rows` (the title counts as text). */
export function calculate(fn: CalcFunction, prop: PropertyDef | 'title', rows: readonly QueryRow[], ctx: QueryCtx): Computed {
  // A rollup's results are computed values, read as a formula's are (a number rollup's y, Task 7 review M9).
  const target = prop === 'title' ? TITLE : prop.type === 'rollup' ? ({ ...prop, type: 'formula' } as unknown as PropertyDef) : prop;
  // A related page counts only when the reader can see it (`ctx.titles`), as a relation filter matches.
  const value =
    target.type === 'relation'
      ? (r: QueryRow) => {
          const v = r.values[target.id];
          return Array.isArray(v) ? v.filter((id) => typeof id === 'string' && ctx.titles.has(id)) : v;
        }
      : (r: QueryRow) => shownValue(target, r);
  return rollup(fn, target, rows.map(value), { tz: ctx.tz });
}

/** Every calculation of `calcs` (property id → function) over `rows`; ids of properties the schema no longer has are left out. */
export function calculateAll(
  calcs: Readonly<Record<string, CalcFunction>>,
  props: ReadonlyMap<string, PropertyDef>,
  rows: readonly QueryRow[],
  ctx: QueryCtx,
): Record<string, Computed> {
  const out: Record<string, Computed> = {};
  for (const [id, fn] of Object.entries(calcs)) {
    const prop = props.get(id) ?? (id === 'title' ? 'title' : undefined);
    if (prop !== undefined) out[id] = calculate(fn, prop, rows, ctx);
  }
  return out;
}
