// Page ids inside saved views (F6): a relation condition's value and the group keys of a view
// grouped by a relation are page ids, and the view set goes to every reader of the database. A
// reader gets each id they cannot see replaced: "hidden" in a condition (it matches nothing) and
// dropped from group keys. The Worker learns which ids those are from D1 (one statement in its
// access batch), so it parses view JSON only in that rare case.
import { isObj } from '../database/schema';
import type { FType } from '../database/result-types';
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

/**
 * The properties whose condition values and group keys are page ids: relations, and formulas whose
 * result is a page or a list (`formulaTypes`; without a type a formula counts). Null without a schema.
 */
function pagePropsOf(schema: Schema | undefined, formulaTypes?: ReadonlyMap<string, FType>): Set<string> | null {
  if (!schema) return null;
  const out = new Set<string>();
  for (const p of schema.properties) {
    if (p.type === 'relation') out.add(p.id);
    if (p.type === 'formula') {
      const t = formulaTypes?.get(p.id);
      if (t === undefined || typeof t === 'object') out.add(p.id);
    }
  }
  return out;
}

/**
 * The page ids a view set names: values of conditions on page-valued properties (relations,
 * formulas with a page or list result), the inner value of a list rollup's quantifier condition,
 * and the group keys (`group_settings.manual`/`hidden`, and the sub-group's) of views grouped by a
 * page-valued property. With `schema` only those count; without it every id-shaped condition value
 * and group key. The Worker's D1 twin is `hiddenViewIdsSql` (worker/src/databases/views.ts).
 */
export function hiddenPageIds(views: FullView[], schema?: Schema, formulaTypes?: ReadonlyMap<string, FType>): string[] {
  const pages = pagePropsOf(schema, formulaTypes);
  const pageProp = (id: unknown) => pages === null || (typeof id === 'string' && pages.has(id));
  const out = new Set<string>();
  for (const v of views) {
    if (!isObj(v)) continue;
    eachCondition(v.filter, (c) => {
      if (pageProp(c.property) && idLike(c.value)) out.add(c.value);
      if (isObj(c.rollup) && idLike(c.rollup.value)) out.add(c.rollup.value);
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

/** The key a stored condition's hidden id is matched back by: its property, condition and rollup quantifier. */
function conditionKey(c: Condition & { condition?: unknown }): string {
  const r = isObj(c.rollup) ? (c.rollup as { quantifier?: unknown; condition?: unknown }) : null;
  return JSON.stringify([c.property, c.condition, r?.quantifier ?? null, r?.condition ?? null]);
}

function restoreFilter(patch: unknown, stored: unknown, unseen: ReadonlySet<string>): unknown {
  // The stored ids the writer saw as "hidden", queued per condition key in filter order.
  const queues = new Map<string, string[]>();
  const push = (k: string, id: string) => (queues.get(k) ?? queues.set(k, []).get(k)!).push(id);
  eachCondition(stored, (c) => {
    const k = conditionKey(c);
    if (typeof c.value === 'string' && unseen.has(c.value)) push(`v${k}`, c.value);
    if (isObj(c.rollup) && typeof c.rollup.value === 'string' && unseen.has(c.rollup.value)) push(`r${k}`, c.rollup.value);
  });
  if (queues.size === 0) return patch;
  const take = (k: string) => queues.get(k)?.shift();
  const walk = (f: unknown): unknown => {
    if (!isObj(f)) return f;
    for (const key of ['and', 'or'] as const) if (Array.isArray(f[key])) return { ...f, [key]: (f[key] as unknown[]).map(walk) };
    const c = f as Condition;
    let out: Record<string, unknown> = f;
    if (c.value === HIDDEN_PAGE_ID) {
      const id = take(`v${conditionKey(c)}`);
      if (id !== undefined) out = { ...out, value: id };
    }
    if (isObj(c.rollup) && c.rollup.value === HIDDEN_PAGE_ID) {
      const id = take(`r${conditionKey(c)}`);
      if (id !== undefined) out = { ...out, rollup: { ...c.rollup, value: id } };
    }
    return out;
  };
  return walk(patch);
}

function restoreGroups(patch: unknown, stored: unknown, unseen: ReadonlySet<string>): unknown {
  if (!isObj(patch) || !isObj(stored)) return patch;
  const hidden = Array.isArray(stored.hidden) ? (stored.hidden as unknown[]).filter((k): k is string => typeof k === 'string' && unseen.has(k)) : [];
  const storedManual = Array.isArray(stored.manual) ? (stored.manual as unknown[]).filter((k): k is string => typeof k === 'string') : [];
  const out: Record<string, unknown> = { ...patch };
  if (hidden.length && Array.isArray(patch.hidden)) out.hidden = [...patch.hidden, ...hidden.filter((k) => !(patch.hidden as unknown[]).includes(k))];
  if (Array.isArray(patch.manual) && storedManual.some((k) => unseen.has(k))) {
    const manual = [...(patch.manual as unknown[])];
    // Each unseen key goes back after its nearest preceding stored key still present, else first.
    storedManual.forEach((k, i) => {
      if (!unseen.has(k) || manual.includes(k)) return;
      let at = 0;
      for (let j = i - 1; j >= 0; j--) {
        const p = manual.indexOf(storedManual[j]!);
        if (p >= 0) {
          at = p + 1;
          break;
        }
      }
      manual.splice(at, 0, k);
    });
    out.manual = manual;
  }
  return out;
}

const groupProperty = (g: unknown) => (isObj(g) ? g.property : undefined);

/**
 * A view patch from a writer who got some stored page ids masked (`unseen`, P5-R41): each "hidden"
 * condition value in a patched filter takes back the stored id of the same property, condition and
 * rollup quantifier, in order; a patched group setting keeps the stored unseen keys (`hidden`, and in
 * `manual` after their nearest stored neighbour) while the group property stays the same. Only ids
 * already stored come back, so nothing is learned; ids the writer removed with their condition stay gone.
 */
export function keepUnseen(stored: FullView, patch: Record<string, unknown>, unseen: ReadonlySet<string>): Record<string, unknown> {
  if (unseen.size === 0) return patch;
  const out = { ...patch };
  if ('filter' in patch) out.filter = restoreFilter(patch.filter, stored.filter, unseen);
  const sameGroup = (key: 'group_by' | 'sub_group_by') => groupProperty(key in patch ? patch[key] : stored[key]) === groupProperty(stored[key]);
  if ('group_settings' in patch && sameGroup('group_by')) out.group_settings = restoreGroups(patch.group_settings, stored.group_settings, unseen);
  if ('sub_group_settings' in patch && sameGroup('sub_group_by')) out.sub_group_settings = restoreGroups(patch.sub_group_settings, stored.sub_group_settings, unseen);
  return out;
}
