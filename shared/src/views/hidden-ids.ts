// Page ids inside saved views (F6): a relation condition's value and the group keys of a view
// grouped by a relation are page ids, and the view set goes to every reader of the database. A
// reader gets each id they cannot see replaced: "hidden:<n>" in a condition (it matches nothing;
// `n` numbers the masked values of that filter in order, so a save can give each one back its own
// stored id, P5-R59) and dropped from group keys. The Worker learns which ids those are from D1
// (one statement in its access batch), so it parses view JSON only in that rare case.
import { isObj } from '../database/schema';
import type { Filter } from '../query/types';
import type { FullView, GroupSettings } from './types';
import { MAX_STORED_GROUP_KEYS } from './validate';

/** What a masked page id becomes in a condition: this, then ":<n>" (`hiddenSlot`). */
export const HIDDEN_PAGE_ID = 'hidden';
const SLOT = /^hidden:(\d{1,4})$/;
/** The masked value of the `n`th masked id of a filter (in filter order, a rollup's value after its condition's). */
export const hiddenSlot = (n: number) => `${HIDDEN_PAGE_ID}:${n}`;
/** A masked value: "hidden:<n>", or plain "hidden" (what a slot becomes when its id is gone, and older drafts). */
export const isHiddenValue = (v: unknown): v is string => v === HIDDEN_PAGE_ID || (typeof v === 'string' && SLOT.test(v));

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
 * The ids a view set names that a reader may not be allowed to see (F6, P5-R43): every id-shaped
 * condition value, every rollup quantifier value and every id-shaped group key
 * (`group_settings.manual`/`hidden`, and the sub-group's), whatever the property's type and the
 * view's current grouping, so no regroup, ungroup or type change can unmask one. A reader sees one
 * only if it is a page they can see or a person they may list; the Worker's D1 twin is
 * `hiddenViewIdsSql` (worker/src/databases/views.ts).
 */
export function hiddenPageIds(views: FullView[]): string[] {
  const out = new Set<string>();
  for (const v of views) {
    if (!isObj(v)) continue;
    eachCondition(v.filter, (c) => {
      if (idLike(c.value)) out.add(c.value);
      if (isObj(c.rollup) && idLike(c.rollup.value)) out.add(c.rollup.value);
    });
    for (const s of [v.group_settings, v.sub_group_settings]) {
      if (!isObj(s)) continue;
      for (const list of [s.manual, s.hidden]) if (Array.isArray(list)) for (const k of list) if (idLike(k)) out.add(k);
    }
  }
  return [...out];
}

/** The ids of `filter` in `set`, in the order masking numbers them (filter order; a condition's value, then its rollup's). */
function maskedIds(filter: unknown, set: ReadonlySet<string>): { id: string; key: string }[] {
  const out: { id: string; key: string }[] = [];
  eachCondition(filter, (c) => {
    const k = conditionKey(c);
    if (typeof c.value === 'string' && set.has(c.value)) out.push({ id: c.value, key: `v${k}` });
    if (isObj(c.rollup) && typeof c.rollup.value === 'string' && set.has(c.rollup.value)) out.push({ id: c.rollup.value, key: `r${k}` });
  });
  return out;
}

function maskFilter(f: Filter, hidden: ReadonlySet<string>): Filter {
  let n = 0;
  const walk = (node: Filter): Filter => {
    if ('and' in node && Array.isArray(node.and)) return { and: node.and.map(walk) };
    if ('or' in node && Array.isArray(node.or)) return { or: node.or.map(walk) };
    const c = node as Condition & Filter;
    let out = c as Filter;
    if (typeof c.value === 'string' && hidden.has(c.value)) out = { ...out, value: hiddenSlot(n++) } as Filter;
    if (isObj(c.rollup) && typeof c.rollup.value === 'string' && hidden.has(c.rollup.value)) out = { ...out, rollup: { ...c.rollup, value: hiddenSlot(n++) } } as Filter;
    return out;
  };
  return walk(f);
}

function maskGroups(s: GroupSettings, hidden: ReadonlySet<string>): GroupSettings {
  const keep = (list: string[]) => (Array.isArray(list) ? list.filter((k) => !hidden.has(k)) : list);
  return { ...s, hidden: keep(s.hidden), manual: keep(s.manual) };
}

const mentions = (v: FullView, hidden: ReadonlySet<string>) => hiddenPageIds([v]).some((id) => hidden.has(id));

/** The views with every id of `hidden` replaced by a numbered "hidden:<n>" slot in conditions and dropped from group keys; untouched views stay the same objects. */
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

/**
 * The patch's filter with each masked value given back its own stored id (P5-R59): "hidden:<n>"
 * takes the stored filter's `n`th masked id when that rule still has the same property, condition
 * and quantifier, once at most. Rules the writer deleted take nothing, so no id moves to another
 * rule, however the rest were reordered or nested. A plain "hidden" (a draft from before slots)
 * takes the next unclaimed id of its key in filter order. A slot that finds nothing stays plain
 * "hidden", which matches nothing.
 */
function restoreFilter(patch: unknown, stored: unknown, unseen: ReadonlySet<string>): unknown {
  const ids = maskedIds(stored, unseen);
  if (ids.length === 0) return patch;
  const used = new Set<number>();
  const slotOf = (v: unknown, key: string): string | undefined => {
    if (typeof v !== 'string') return undefined;
    const m = SLOT.exec(v);
    if (m) {
      const n = Number(m[1]);
      const at = ids[n];
      if (!at || used.has(n) || at.key !== key) return undefined;
      used.add(n);
      return at.id;
    }
    return undefined;
  };
  const legacy = (key: string): string | undefined => {
    const n = ids.findIndex((x, i) => !used.has(i) && x.key === key);
    if (n < 0) return undefined;
    used.add(n);
    return ids[n]!.id;
  };
  // Two walks in the same order over every masked value of the patch: the first claims the slots'
  // ids (so a plain "hidden" before a slot cannot take its id), the second writes them and lets each
  // plain "hidden" take the next unclaimed id of its key.
  const walk = (f: unknown, visit: (v: unknown, key: string) => unknown): unknown => {
    if (!isObj(f)) return f;
    for (const key of ['and', 'or'] as const) if (Array.isArray(f[key])) return { ...f, [key]: (f[key] as unknown[]).map((x) => walk(x, visit)) };
    const c = f as Condition;
    let out: Record<string, unknown> = f;
    const k = conditionKey(c);
    if (isHiddenValue(c.value)) out = { ...out, value: visit(c.value, `v${k}`) };
    if (isObj(c.rollup) && isHiddenValue(c.rollup.value)) out = { ...out, rollup: { ...c.rollup, value: visit(c.rollup.value, `r${k}`) } };
    return out;
  };
  const claims: (string | undefined)[] = [];
  walk(patch, (v, key) => {
    claims.push(v === HIDDEN_PAGE_ID ? undefined : slotOf(v, key));
    return v;
  });
  let i = 0;
  return walk(patch, (v, key) => {
    const claimed = claims[i++];
    if (v !== HIDDEN_PAGE_ID) return claimed ?? HIDDEN_PAGE_ID;
    return legacy(key) ?? HIDDEN_PAGE_ID;
  });
}

function restoreGroups(patch: unknown, stored: unknown, unseen: ReadonlySet<string>): unknown {
  if (!isObj(patch) || !isObj(stored)) return patch;
  const hidden = Array.isArray(stored.hidden) ? (stored.hidden as unknown[]).filter((k): k is string => typeof k === 'string' && unseen.has(k)) : [];
  const storedManual = Array.isArray(stored.manual) ? (stored.manual as unknown[]).filter((k): k is string => typeof k === 'string') : [];
  const out: Record<string, unknown> = { ...patch };
  // The writer's own list holds at most MAX_STORED_GROUP_KEYS (`ownGroupKeysField`, P5-R47); the restored keys stop at MAX_STORED_GROUP_KEYS.
  if (hidden.length && Array.isArray(patch.hidden)) {
    out.hidden = [...patch.hidden, ...hidden.filter((k) => !(patch.hidden as unknown[]).includes(k))].slice(0, MAX_STORED_GROUP_KEYS);
  }
  if (Array.isArray(patch.manual) && storedManual.some((k) => unseen.has(k))) {
    const manual = [...(patch.manual as unknown[])];
    // Each unseen key goes back after its nearest preceding stored key still present, else first.
    storedManual.forEach((k, i) => {
      if (!unseen.has(k) || manual.includes(k) || manual.length >= MAX_STORED_GROUP_KEYS) return;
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
 * A view patch from a writer who got some stored page ids masked (`unseen`, P5-R41): each masked
 * condition value in a patched filter takes back its own rule's stored id (`restoreFilter`, P5-R59);
 * a patched group setting keeps the stored unseen keys (`hidden`, and in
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
