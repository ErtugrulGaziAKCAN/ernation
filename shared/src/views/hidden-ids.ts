// Page ids inside saved views (F6): a relation condition's value and the group keys of a view
// grouped by a relation are page ids, and the view set goes to every reader of the database. A
// reader gets each id they cannot see replaced: "hidden" in a condition (it matches nothing) and
// dropped from group keys. The Worker learns which ids those are from D1 (one statement in its
// access batch), so it parses view JSON only in that rare case.
import { isObj } from '../database/schema';
import type { Schema } from '../database/types';
import type { Filter } from '../query/types';
import type { FullView, GroupSettings } from './types';

/** What a masked page id becomes in a condition. */
export const HIDDEN_PAGE_ID = 'hidden';

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idLike = (v: unknown): v is string => typeof v === 'string' && UUID_SHAPE.test(v);

type Condition = { property?: unknown; value?: unknown; rollup?: { value?: unknown } };

function eachCondition(f: unknown, fn: (c: Condition) => void): void {
  if (!isObj(f)) return;
  for (const key of ['and', 'or'] as const) {
    if (Array.isArray(f[key])) {
      for (const k of f[key] as unknown[]) eachCondition(k, fn);
      return;
    }
  }
  fn(f as Condition);
}

const relationsOf = (schema: Schema | undefined) => (schema ? new Set(schema.properties.filter((p) => p.type === 'relation').map((p) => p.id)) : null);

/**
 * The page ids a view set names: values of relation conditions and the group keys
 * (`group_settings.manual`/`hidden`, and the sub-group's) of views grouped by a relation. With
 * `schema` only relation properties count; without it every id-shaped condition value and group key.
 */
export function hiddenPageIds(views: FullView[], schema?: Schema): string[] {
  const relations = relationsOf(schema);
  const pageProp = (id: unknown) => relations === null || (typeof id === 'string' && relations.has(id));
  const out = new Set<string>();
  for (const v of views) {
    if (!isObj(v)) continue;
    eachCondition(v.filter, (c) => {
      if (!pageProp(c.property)) return;
      if (idLike(c.value)) out.add(c.value);
      if (relations === null && isObj(c.rollup) && idLike(c.rollup.value)) out.add(c.rollup.value);
    });
    for (const [g, s] of [[v.group_by, v.group_settings], [v.sub_group_by, v.sub_group_settings]] as const) {
      if (!isObj(g) || !pageProp(g.property) || !isObj(s)) continue;
      for (const list of [s.manual, s.hidden]) if (Array.isArray(list)) for (const k of list) if (idLike(k)) out.add(k);
    }
  }
  return [...out];
}

function maskFilter(f: Filter, hidden: ReadonlySet<string>): Filter {
  if ('and' in f && Array.isArray(f.and)) return { and: f.and.map((k) => maskFilter(k, hidden)) };
  if ('or' in f && Array.isArray(f.or)) return { or: f.or.map((k) => maskFilter(k, hidden)) };
  const c = f as Condition & Filter;
  let out = c as Filter;
  if (typeof c.value === 'string' && hidden.has(c.value)) out = { ...out, value: HIDDEN_PAGE_ID } as Filter;
  if (isObj(c.rollup) && typeof c.rollup.value === 'string' && hidden.has(c.rollup.value)) out = { ...out, rollup: { ...c.rollup, value: HIDDEN_PAGE_ID } } as Filter;
  return out;
}

function maskGroups(s: GroupSettings, hidden: ReadonlySet<string>): GroupSettings {
  const keep = (list: string[]) => (Array.isArray(list) ? list.filter((k) => !hidden.has(k)) : list);
  return { ...s, hidden: keep(s.hidden), manual: keep(s.manual) };
}

const mentions = (v: FullView, hidden: ReadonlySet<string>) => hiddenPageIds([v]).some((id) => hidden.has(id));

/** The views with every id of `hidden` replaced by "hidden" in conditions and dropped from group keys; untouched views stay the same objects. */
export function maskHiddenIds(views: FullView[], hidden: ReadonlySet<string>): FullView[] {
  if (hidden.size === 0) return views;
  return views.map((v) => {
    if (!isObj(v) || !mentions(v, hidden)) return v;
    const out: FullView = { ...v };
    if (isObj(v.filter)) out.filter = maskFilter(v.filter, hidden);
    if (isObj(v.group_settings)) out.group_settings = maskGroups(v.group_settings, hidden);
    if (isObj(v.sub_group_settings)) out.sub_group_settings = maskGroups(v.sub_group_settings, hidden);
    return out;
  });
}
