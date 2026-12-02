// Sorts: a key per row and sort, compared by type. Empty values sort last in both directions;
// select and multi_select by option order, status by group then option order, people by name,
// text with the viewer's collation; ties fall back to position, then created_at, then id.
import { isObj } from '../database/schema';
import type { PropertyDef, StatusConfig } from '../database';
import { dayKey, dayOfWall } from '../database/dates';
import { cellOf, rollupKind, type Cell } from './filter';
import type { QueryCtx, QueryRow, Sort } from './types';

/** A sort key: rank orders keys of different types (a formula can mix them); null is empty. */
type Key = { r: number; n?: number; s?: string; a?: number[] } | null;
/** One sort's key of a row (plain JSON: a keyset cursor carries it, Plan 7 Task 3). */
export type SortKey = Key;

const collators = new Map<string, Intl.Collator>();
/** Text order of the viewer's locale: case- and accent-insensitive, digits as numbers. */
export function collatorFor(locale: 'tr' | 'en'): Intl.Collator {
  let c = collators.get(locale);
  if (!c) {
    c = new Intl.Collator(locale, { sensitivity: 'base', numeric: true });
    collators.set(locale, c);
  }
  return c;
}

/** A sort that refers to a missing property, a relation, or a list or per-group rollup. */
export class SortInvalid {
  constructor(readonly property?: string) {}
}

/** Checks one untrusted sort. Throws SortInvalid. */
export function checkSort(props: ReadonlyMap<string, PropertyDef>, raw: unknown): Sort {
  if (!isObj(raw)) throw new SortInvalid();
  const direction = raw.direction;
  if (direction !== 'ascending' && direction !== 'descending') throw new SortInvalid(typeof raw.property === 'string' ? raw.property : undefined);
  if ('timestamp' in raw) {
    if (raw.timestamp !== 'created_time' && raw.timestamp !== 'last_edited_time') throw new SortInvalid();
    return { timestamp: raw.timestamp, direction };
  }
  if (typeof raw.property !== 'string') throw new SortInvalid();
  const prop = props.get(raw.property);
  if (!prop || prop.type === 'relation') throw new SortInvalid(raw.property);
  const kind = rollupKind(prop);
  if (kind === 'list' || kind === 'groups') throw new SortInvalid(raw.property);
  return { property: raw.property, direction };
}

/** Option id → place: select and multi_select by option order, status by group order then option order. */
export function optionOrder(prop: PropertyDef): Map<string, number> {
  const order = new Map<string, number>();
  if (prop.type === 'select' || prop.type === 'multi_select') {
    prop.config.options.forEach((o, i) => order.set(o.id, i));
  } else if (prop.type === 'status') {
    const cfg = prop.config as StatusConfig;
    const index = new Map(cfg.options.map((o, i) => [o.id, i]));
    for (const g of cfg.groups) {
      for (const id of [...g.option_ids].sort((a, b) => (index.get(a) ?? Infinity) - (index.get(b) ?? Infinity))) {
        if (index.has(id) && !order.has(id)) order.set(id, order.size);
      }
    }
    for (const o of cfg.options) if (!order.has(o.id)) order.set(o.id, order.size);
  }
  return order;
}

type KeyCtx = { users: QueryCtx['users']; titles: QueryCtx['titles']; options: Map<string, number> };

const names = (list: string[], from: ReadonlyMap<string, { name: string } | string>) =>
  list.flatMap((id) => {
    const x = from.get(id);
    const n = typeof x === 'string' ? x : x?.name;
    return n ? [n] : [];
  });

/** A list item as text, for a formula list's key. */
function itemText(c: Cell, ctx: KeyCtx): string {
  switch (c.k) {
    case 'text': return c.v;
    case 'number': return String(c.v);
    case 'date': return dayKey(dayOfWall(c.start));
    case 'bool': return c.v ? 'true' : 'false';
    case 'ids': return names(c.v, c.of === 'person' ? ctx.users : ctx.titles).join(', ');
    case 'files': return c.v.join(', ');
    default: return '';
  }
}

function keyOf(c: Cell, ctx: KeyCtx): Key {
  switch (c.k) {
    case 'number': return { r: 0, n: c.v };
    case 'date': return { r: 1, n: c.start };
    case 'text': return { r: 2, s: c.v };
    case 'bool': return { r: 3, n: c.v ? 1 : 0 };
    case 'option': {
      const i = ctx.options.get(c.v);
      return i === undefined ? null : { r: 4, n: i };
    }
    case 'ids': {
      if (c.of === 'option') {
        const a = c.v.flatMap((id) => (ctx.options.has(id) ? [ctx.options.get(id)!] : [])).sort((x, y) => x - y);
        return a.length > 0 ? { r: 5, a } : null;
      }
      const s = names(c.v, c.of === 'person' ? ctx.users : ctx.titles).join(', ');
      return s ? { r: 2, s } : null;
    }
    case 'files': return { r: 2, s: c.v.join(', ') };
    case 'list': {
      const s = c.v.map((x) => itemText(x, ctx)).filter((x) => x !== '').join(', ');
      return s ? { r: 2, s } : null;
    }
    default: return null;
  }
}

function compareKeys(a: NonNullable<Key>, b: NonNullable<Key>, collator: Intl.Collator): number {
  if (a.r !== b.r) return a.r - b.r;
  if (a.s !== undefined && b.s !== undefined) return collator.compare(a.s, b.s);
  if (a.a && b.a) {
    for (let i = 0; i < Math.min(a.a.length, b.a.length); i++) if (a.a[i] !== b.a[i]) return a.a[i]! - b.a[i]!;
    return a.a.length - b.a.length;
  }
  return (a.n ?? 0) - (b.n ?? 0);
}

/** Each row's keys for `sorts` (one per sort; null for an empty value). */
export function sortKeysOf(
  props: ReadonlyMap<string, PropertyDef>,
  sorts: readonly Sort[],
  rows: readonly QueryRow[],
  ctx: QueryCtx,
): Map<string, SortKey[]> {
  const keys = new Map<string, Key[]>();
  const plans = sorts.map((s) => {
    const prop = 'property' in s ? props.get(s.property) ?? null : null;
    return { s, prop, kctx: { users: ctx.users, titles: ctx.titles, options: prop ? optionOrder(prop) : new Map() } };
  });
  for (const row of rows) {
    keys.set(
      row.id,
      plans.map(({ s, prop, kctx }) => {
        if ('timestamp' in s) return { r: 1, n: s.timestamp === 'created_time' ? row.created_at : row.edited_at };
        return prop ? keyOf(cellOf(prop, row, ctx.tz), kctx) : null;
      }),
    );
  }
  return keys;
}

/** Two rows' keys in the order of `sorts` (empty last whatever the direction); 0 when they tie. */
export function compareSortKeys(ka: readonly SortKey[], kb: readonly SortKey[], sorts: readonly Sort[], collator: Intl.Collator): number {
  for (let i = 0; i < sorts.length; i++) {
    const x = ka[i] ?? null;
    const y = kb[i] ?? null;
    if (x === null || y === null) {
      if (x !== y) return x === null ? 1 : -1; // empty last, whatever the direction
      continue;
    }
    const c = compareKeys(x, y, collator) * (sorts[i]!.direction === 'descending' ? -1 : 1);
    if (c !== 0) return c;
  }
  return 0;
}

/** The order of `sorts` over rows; rows absent from `rows` must not be compared. `byId`: ties by id alone (a keyset's order). */
export function rowComparator(
  props: ReadonlyMap<string, PropertyDef>,
  sorts: readonly Sort[],
  rows: readonly QueryRow[],
  ctx: QueryCtx,
  byId = false,
): (a: QueryRow, b: QueryRow) => number {
  const collator = collatorFor(ctx.locale);
  const keys = sortKeysOf(props, sorts, rows, ctx);
  return (a, b) => {
    const c = compareSortKeys(keys.get(a.id)!, keys.get(b.id)!, sorts, collator);
    if (c !== 0) return c;
    // A keyset listing (`flat`): the id alone breaks ties, as its cursor does.
    if (byId) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    if (a.position !== b.position) return a.position < b.position ? -1 : 1;
    if (a.created_at !== b.created_at) return a.created_at - b.created_at;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
}
