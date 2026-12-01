// validateQuery and runQuery: filter (with the sub-item scope), sort, group and sub-group the rows
// of one database. With sub-items (`schema.sub_items`) the result is in tree order: each row is
// followed by its sub-items, siblings in sort order, so a page of results keeps parents first.
import { MAX_NAME_CHARS, type PropertyDef, type Schema } from '../database';
import { clip, isObj } from '../database/schema';
import { todayIn } from '../database/dates';
import { checkFilter, compileFilter, FilterInvalid, type FormulaTypes, type MatchCtx } from './filter';
import { checkGroupBy, GroupInvalid, grouper, layoutGroups, type Slot } from './group';
import { checkSort, rowComparator, SortInvalid } from './sort';
import {
  MAX_CONDITIONS,
  MAX_FILTER_DEPTH,
  MAX_FILTER_GROUPS,
  MAX_SORTS,
  type Query,
  type QueryCtx,
  type QueryEntry,
  type QueryResult,
  type QueryRow,
  type SubItemScope,
} from './types';

export type QueryCheck =
  | { ok: true; query: Query }
  | { ok: false; code: 'invalid_filter' | 'invalid_sort' | 'invalid_group'; params?: { property?: string } };

const SCOPES: readonly SubItemScope[] = ['parents', 'parents_and_children', 'children'];

function pushTo<T>(m: Map<string, T[]>, key: string, v: T): void {
  const list = m.get(key);
  if (list) list.push(v);
  else m.set(key, [v]);
}

const propsOf = (schema: Schema) => new Map<string, PropertyDef>(schema.properties.map((p) => [p.id, p]));

function refusal(code: 'invalid_filter' | 'invalid_sort' | 'invalid_group', property?: string): QueryCheck {
  return property === undefined ? { ok: false, code } : { ok: false, code, params: { property: clip(property, MAX_NAME_CHARS) } };
}

/**
 * Checks an untrusted query against `schema`: property ids exist and every condition, sort and
 * group fits its property's type. Unknown keys are dropped. Filter: at most 3 nested groups, 50
 * groups and 100 conditions, string values within MAX_TEXT_CHARS; at most 10 sorts; relations
 * and list or per-group rollups are not sortable. `formulaTypes` (formula property id → result
 * type, from Task 2's type env) checks formula conditions against that type; without it a
 * formula takes every type's conditions and each row matches by its own result.
 */
export function validateQuery(schema: Schema, q: unknown, formulaTypes?: FormulaTypes): QueryCheck {
  if (!isObj(q)) return refusal('invalid_filter');
  const props = propsOf(schema);
  const query: Query = {};
  try {
    if (q.filter !== undefined && q.filter !== null) query.filter = checkFilter(props, q.filter, { depth: MAX_FILTER_DEPTH, conditions: MAX_CONDITIONS, groups: MAX_FILTER_GROUPS }, formulaTypes);
  } catch (e) {
    if (e instanceof FilterInvalid) return refusal('invalid_filter', e.property);
    throw e;
  }
  if (q.sub_items !== undefined && q.sub_items !== null) {
    if (!SCOPES.includes(q.sub_items as SubItemScope)) return refusal('invalid_filter');
    query.sub_items = q.sub_items as SubItemScope;
  }
  if (q.sorts !== undefined && q.sorts !== null) {
    if (!Array.isArray(q.sorts) || q.sorts.length > MAX_SORTS) return refusal('invalid_sort');
    try {
      query.sorts = q.sorts.map((s) => checkSort(props, s));
    } catch (e) {
      if (e instanceof SortInvalid) return refusal('invalid_sort', e.property);
      throw e;
    }
  }
  try {
    if (q.group_by !== undefined && q.group_by !== null) query.group_by = checkGroupBy(props, q.group_by);
    if (q.sub_group_by !== undefined && q.sub_group_by !== null) {
      if (!query.group_by) return refusal('invalid_group');
      query.sub_group_by = checkGroupBy(props, q.sub_group_by);
    }
  } catch (e) {
    if (e instanceof GroupInvalid) return refusal('invalid_group', e.property);
    throw e;
  }
  return { ok: true, query };
}

/**
 * Each row's parent in the sub-item tree, among `rows` only. A parent outside `rows` (not visible,
 * trashed) makes the row top-level, and so does a cycle.
 */
function parentsOf(rows: readonly QueryRow[]): Map<string, string | null> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const parent = new Map<string, string | null>();
  for (const r of rows) parent.set(r.id, r.parent_item !== null && r.parent_item !== r.id && byId.has(r.parent_item) ? r.parent_item : null);
  for (const r of rows) {
    // Walk up; meeting the row again means a cycle, which this row breaks.
    let p = parent.get(r.id) ?? null;
    for (let steps = 0; p !== null && steps <= rows.length; steps++) {
      if (p === r.id) {
        parent.set(r.id, null);
        break;
      }
      p = parent.get(p) ?? null;
    }
  }
  return parent;
}

/** Row id → context (true when shown only as the ancestor of a passing sub-item). */
function scoped(rows: readonly QueryRow[], parent: Map<string, string | null>, scope: SubItemScope, pass: (r: QueryRow) => boolean): Map<string, boolean> {
  const shown = new Map<string, boolean>();
  if (scope === 'parents') {
    const children = new Map<string, QueryRow[]>();
    for (const r of rows) {
      const p = parent.get(r.id);
      if (p) pushTo(children, p, r);
    }
    const stack = rows.filter((r) => parent.get(r.id) === null && pass(r));
    while (stack.length > 0) {
      const r = stack.pop()!;
      if (shown.has(r.id)) continue;
      shown.set(r.id, false);
      stack.push(...(children.get(r.id) ?? []));
    }
    return shown;
  }
  const passing = rows.filter((r) => (scope === 'children' && parent.get(r.id) === null) || pass(r));
  for (const r of passing) shown.set(r.id, false);
  for (const r of passing) {
    for (let p = parent.get(r.id) ?? null; p !== null && !shown.has(p); p = parent.get(p) ?? null) shown.set(p, true);
  }
  return shown;
}

/** Runs a validated query over the rows of one database. */
export function runQuery(schema: Schema, rows: readonly QueryRow[], q: Query, ctx: QueryCtx): QueryResult {
  const props = propsOf(schema);
  const today = todayIn(ctx.now, ctx.tz);
  const mctx: MatchCtx = { props, tz: ctx.tz, today, week_start: ctx.week_start, me: ctx.me, titles: ctx.titles };
  const matches = q.filter ? compileFilter(q.filter, mctx) : null;
  const pass = (r: QueryRow) => matches === null || matches(r);

  let ordered: { row: QueryRow; context: boolean }[];
  if (schema.sub_items === null) {
    const kept = rows.filter(pass);
    kept.sort(rowComparator(props, q.sorts ?? [], kept, ctx));
    ordered = kept.map((row) => ({ row, context: false }));
  } else {
    const parent = parentsOf(rows);
    const shown = scoped(rows, parent, q.sub_items ?? 'parents_and_children', pass);
    const kept = rows.filter((r) => shown.has(r.id));
    kept.sort(rowComparator(props, q.sorts ?? [], kept, ctx));
    // Tree order: roots in sort order, each followed by its sub-items (already in sort order).
    const children = new Map<string, QueryRow[]>();
    const roots: QueryRow[] = [];
    for (const r of kept) {
      const p = parent.get(r.id) ?? null;
      if (p !== null && shown.has(p)) pushTo(children, p, r);
      else roots.push(r);
    }
    // Depth-first without recursion: a long chain of sub-items cannot exhaust the stack.
    ordered = [];
    const stack = [...roots].reverse();
    while (stack.length > 0) {
      const r = stack.pop()!;
      ordered.push({ row: r, context: shown.get(r.id)! });
      const kids = children.get(r.id);
      if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
    }
  }

  // A group property deleted since the query was validated: no grouping.
  if (!q.group_by || !props.has(q.group_by.property)) {
    return { entries: ordered.map(({ row, context }) => (context ? { row, context: true } : { row })) };
  }
  return grouped(props, ordered, q, ctx, today);
}

function grouped(props: Map<string, PropertyDef>, ordered: { row: QueryRow; context: boolean }[], q: Query, ctx: QueryCtx, today: number): QueryResult {
  const layer = (g: NonNullable<Query['group_by']>) => grouper(props.get(g.property)!, g.by, ctx, today);
  const main = layer(q.group_by!);
  const sub = q.sub_group_by && props.has(q.sub_group_by.property) ? layer(q.sub_group_by) : null;

  const mainSlots = ordered.map(({ row }) => main.slotsOf(row));
  const subSlots = sub ? ordered.map(({ row }) => sub.slotsOf(row)) : null;
  const counted = ordered.map(({ context }) => !context);
  const mainLayout = layoutGroups(main.seeds, mainSlots, counted, ctx.locale);

  // One entry per (group, sub-group) a row falls in; the sub-group layout counts those entries.
  const raw: { at: number; row: QueryRow; context: boolean; g: Slot; s?: Slot }[] = [];
  ordered.forEach(({ row, context }, i) => {
    for (const g of mainSlots[i]!) {
      if (!subSlots) raw.push({ at: i, row, context, g });
      else for (const s of subSlots[i]!) raw.push({ at: i, row, context, g, s });
    }
  });
  const subLayout = sub
    ? layoutGroups(sub.seeds, raw.map((e) => [e.s!]), raw.map((e) => !e.context), ctx.locale)
    : null;

  raw.sort(
    (a, b) =>
      mainLayout.index.get(a.g.key)! - mainLayout.index.get(b.g.key)! ||
      (subLayout ? subLayout.index.get(a.s!.key)! - subLayout.index.get(b.s!.key)! : 0) ||
      a.at - b.at,
  );
  const entries = raw.map((e): QueryEntry => {
    const out: QueryEntry = { row: e.row, group: e.g.key };
    if (e.s) out.sub_group = e.s.key;
    if (e.context) out.context = true;
    return out;
  });
  return subLayout ? { entries, groups: mainLayout.groups, sub_groups: subLayout.groups } : { entries, groups: mainLayout.groups };
}
