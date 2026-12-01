// Rollup calculations (spec §5, P4-R28): one function over the target property's values on the
// related rows. Which functions apply and what they give come from result-types.ts; a function
// that does not apply to the target is a `type` error cell.
import { inlineText, zonedValue } from './display';
import { rollupResultType, type FType } from './result-types';
import { isObj } from './schema';
import { STATUS_GROUPS, type Computed, type DateValue, type PropertyDef, type RollupFunction } from './types';
import { parseDateValue } from './values';
import { dayOfWall, shownWall } from './dates';

const EMPTY: Computed = { t: 'empty' };
const num = (v: number): Computed => ({ t: 'number', v });
const text = (v: unknown): Computed[] => (typeof v === 'string' && v !== '' ? [{ t: 'text', v }] : []);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : []);

/** A formula's values: the type of the first one that is not empty or an error ('any' for none). */
function formulaType(values: readonly unknown[]): FType {
  for (const v of values) {
    if (!isObj(v)) continue;
    switch (v.t) {
      case 'number':
      case 'text':
      case 'boolean':
      case 'date':
      case 'person':
        return v.t;
      case 'page':
        return { page: '' };
      case 'list':
        return { list: 'any' };
    }
  }
  return 'any';
}

/** The non-empty Computed items one related row's value holds (lists flattened); created and edited times as dates in zone `tz` (P5-R75). */
function itemsOf(target: PropertyDef, v: unknown, tz: string): Computed[] {
  if (v === null || v === undefined) return [];
  switch (target.type) {
    case 'title':
    case 'url':
    case 'email':
    case 'phone':
      return text(v);
    case 'rich_text':
      return text(inlineText(v));
    case 'place':
      return isObj(v) ? text(typeof v.name === 'string' && v.name ? v.name : v.address) : [];
    case 'number':
    case 'unique_id':
      return typeof v === 'number' && Number.isFinite(v) ? [num(v)] : [];
    case 'select':
    case 'status':
      return text(target.config.options.find((o) => o.id === v)?.name);
    case 'multi_select':
      return strings(v).flatMap((id) => text(target.config.options.find((o) => o.id === id)?.name));
    case 'date': {
      const d = parseDateValue(v);
      return d ? [{ t: 'date', v: d }] : [];
    }
    case 'created_time':
    case 'last_edited_time':
      return typeof v === 'number' && Number.isFinite(v) ? [{ t: 'date', v: zonedValue(v, tz) }] : [];
    case 'people':
      return strings(v).map((id): Computed => ({ t: 'person', v: id }));
    case 'created_by':
    case 'last_edited_by':
      return typeof v === 'string' && v !== '' ? [{ t: 'person', v }] : [];
    case 'relation':
      return strings(v).map((id): Computed => ({ t: 'page', v: id }));
    case 'files':
      return Array.isArray(v) ? v.flatMap((f) => (isObj(f) ? text(f.name) : [])) : [];
    case 'checkbox':
      return typeof v === 'boolean' ? [{ t: 'boolean', v }] : [];
    case 'formula': {
      if (!isObj(v)) return [];
      const c = v as Computed;
      if (c.t === 'list') return Array.isArray(c.v) ? c.v.filter((x) => isObj(x) && VALUE_KINDS.has(x.t)) : [];
      return VALUE_KINDS.has(c.t) ? [c] : [];
    }
    case 'rollup':
      return [];
  }
}

/** Computed kinds that are a value (not empty, an error, a list or groups). */
const VALUE_KINDS: ReadonlySet<unknown> = new Set(['number', 'text', 'boolean', 'date', 'person', 'page']);

const keyOf = (c: Computed) => JSON.stringify(c);
function distinct(items: readonly Computed[]): Computed[] {
  const seen = new Set<string>();
  return items.filter((c) => {
    const k = keyOf(c);
    return !seen.has(k) && !!seen.add(k);
  });
}

/** A date point (start, or a range's end) at the wall time the viewer sees, with the point as a value. */
function points(items: readonly Computed[], tz: string): { start: { wall: number; v: DateValue }; end: { wall: number; v: DateValue } }[] {
  return items.flatMap((c) => {
    if (c.t !== 'date') return [];
    const d = c.v;
    const s = shownWall(d.start, d.tz, tz);
    const e = d.end ? shownWall(d.end, d.tz, tz) : s;
    if (s === null || e === null) return [];
    return [{ start: { wall: s, v: { start: d.start, end: null, tz: d.tz } }, end: { wall: e, v: { start: d.end ?? d.start, end: null, tz: d.tz } } }];
  });
}

// Loops, not Math.min(...list): a spread of ~120k values overflows the stack.
function lowest(list: readonly number[]): number {
  let m = Infinity;
  for (const x of list) if (x < m) m = x;
  return m;
}
function highest(list: readonly number[]): number {
  let m = -Infinity;
  for (const x of list) if (x > m) m = x;
  return m;
}

function median(sorted: number[]): number {
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * `fn` over `values`, the target property's value on each related row in the shape displayText
 * reads (stored value; the page column for title, unique_id, created_*, last_edited_*; a Computed
 * for a formula). Percentages are fractions (0.2 = 20 %); date_range is whole days; an empty
 * value is a missing one (an unset checkbox counts as unchecked).
 */
export function rollup(fn: RollupFunction, target: PropertyDef, values: readonly unknown[], ctx: { tz: string }): Computed {
  const type = rollupResultType(fn, target, target.type === 'formula' ? formulaType(values) : 'any');
  if (type === null) return { t: 'error', code: 'type' };
  const perRow = values.map((v) => itemsOf(target, v, ctx.tz));
  const items = perRow.flat();
  const count = values.length;
  const share = (n: number) => num(count === 0 ? 0 : n / count);
  const emptyRows = perRow.filter((x) => x.length === 0).length;
  const numbers = items.flatMap((c) => (c.t === 'number' ? [c.v] : []));

  switch (fn) {
    case 'show_original': return { t: 'list', v: items };
    case 'show_unique': return { t: 'list', v: distinct(items) };
    case 'count': return num(count);
    case 'count_values': return num(items.length);
    case 'unique': return num(distinct(items).length);
    case 'empty': return num(emptyRows);
    case 'not_empty': return num(count - emptyRows);
    case 'percent_empty': return share(emptyRows);
    case 'percent_not_empty': return share(count - emptyRows);
    case 'sum': return num(numbers.reduce((a, b) => a + b, 0));
    case 'average': return numbers.length ? num(numbers.reduce((a, b) => a + b, 0) / numbers.length) : EMPTY;
    case 'median': return numbers.length ? num(median([...numbers].sort((a, b) => a - b))) : EMPTY;
    case 'min': return numbers.length ? num(lowest(numbers)) : EMPTY;
    case 'max': return numbers.length ? num(highest(numbers)) : EMPTY;
    case 'range': return numbers.length ? num(highest(numbers) - lowest(numbers)) : EMPTY;
    case 'earliest_date':
    case 'latest_date':
    case 'date_range': {
      const ps = points(items, ctx.tz);
      if (ps.length === 0) return EMPTY;
      const first = ps.reduce((a, b) => (b.start.wall < a.start.wall ? b : a)).start;
      const last = ps.reduce((a, b) => (b.end.wall > a.end.wall ? b : a)).end;
      if (fn === 'earliest_date') return { t: 'date', v: first.v };
      if (fn === 'latest_date') return { t: 'date', v: last.v };
      return num(dayOfWall(last.wall) - dayOfWall(first.wall));
    }
    case 'checked':
    case 'unchecked':
    case 'percent_checked':
    case 'percent_unchecked': {
      const checked = perRow.filter((x) => x.some((c) => c.t === 'boolean' && c.v)).length;
      const n = fn === 'checked' || fn === 'percent_checked' ? checked : count - checked;
      return fn.startsWith('percent') ? share(n) : num(n);
    }
    case 'count_per_group':
    case 'percent_per_group': {
      if (target.type !== 'status') return { t: 'error', code: 'type' };
      const groupOf = new Map(target.config.groups.flatMap((g) => g.option_ids.map((o) => [o, g.id] as const)));
      const counts = new Map<string, number>(STATUS_GROUPS.map((g) => [g, 0]));
      for (const v of values) {
        const g = typeof v === 'string' ? groupOf.get(v) : undefined;
        if (g) counts.set(g, counts.get(g)! + 1);
      }
      const per = fn === 'count_per_group' ? (n: number) => n : (n: number) => (count === 0 ? 0 : n / count);
      return { t: 'groups', v: STATUS_GROUPS.map((key) => ({ key, n: per(counts.get(key)!) })) };
    }
  }
}
