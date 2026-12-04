// validateQuery and runQuery: filter (with the sub-item scope), sort, group and sub-group the rows
// of one database. With sub-items (`schema.sub_items`) the result is in tree order: each row is
// followed by its sub-items, siblings in sort order, so a page of results keeps parents first.
import { MAX_NAME_CHARS, type PropertyDef, type Schema } from '../database';
import { clip, isObj } from '../database/schema';
import { calendarSpan, instantDay, isoDay, todayIn } from '../database/dates';
import { parseDateValue } from '../database/values';
import { calculateAll } from './calculate';
import { isDateLike as dateLike } from './date-like';
import { checkFilter, compileFilter, FilterInvalid, type FormulaTypes, type MatchCtx } from './filter';
import { checkGroupBy, GroupInvalid, grouper, layoutGroups, type Slot } from './group';
import { searcher } from './search';
import { checkSort, rowComparator, SortInvalid } from './sort';
import {
  MAX_CONDITIONS,
  MAX_FILTER_DEPTH,
  MAX_FILTER_GROUPS,
  MAX_PER_GROUP_ROWS,
  MAX_RANGE_DAYS,
  MAX_SORTS,
  type Group,
  type GroupCell,
  type GroupDisplay,
  type DateRange,
  type Query,
  type QueryCtx,
  type QueryEntry,
  type QueryOptions,
  type QueryResult,
  type QueryRow,
  type SubItemScope,
} from './types';

export type QueryCheck =
  | { ok: true; query: Query }
  | { ok: false; code: 'invalid_filter' | 'invalid_sort' | 'invalid_group'; params?: { property?: string } }
  | { ok: false; code: 'invalid_range'; params?: undefined };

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

/** An untrusted calendar window: a date-like property and two ISO days, `from` ≤ `to`, at most MAX_RANGE_DAYS days; null otherwise. */
function checkRange(props: Map<string, PropertyDef>, r: unknown, types: FormulaTypes | undefined): DateRange | null {
  if (!isObj(r) || typeof r.property !== 'string' || !dateLike(props.get(r.property), types)) return null;
  const DAY = /^\d{4}-\d{2}-\d{2}$/;
  if (typeof r.from !== 'string' || typeof r.to !== 'string' || !DAY.test(r.from) || !DAY.test(r.to)) return null;
  const from = isoDay(r.from);
  const to = isoDay(r.to);
  if (from === null || to === null || to < from || to - from + 1 > MAX_RANGE_DAYS) return null;
  return { property: r.property, from: r.from, to: r.to };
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
  // A calendar's window or its rows without a date (Plan 5 Task 13): never both.
  const hasRange = q.range !== undefined && q.range !== null;
  const hasNoDate = q.no_date !== undefined && q.no_date !== null;
  if (hasRange && hasNoDate) return { ok: false, code: 'invalid_range' };
  if (hasRange) {
    const r = checkRange(props, q.range, formulaTypes);
    if (!r) return { ok: false, code: 'invalid_range' };
    query.range = r;
  }
  if (hasNoDate) {
    const nd = q.no_date;
    if (!isObj(nd) || typeof nd.property !== 'string' || !dateLike(props.get(nd.property), formulaTypes)) return { ok: false, code: 'invalid_range' };
    query.no_date = { property: nd.property };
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
 * The days a row's date-like property covers for a viewer in `tz` (day numbers), or null when it
 * is empty: a restricted or failed formula is empty (F5), a created or edited time is its instant's
 * day, a date value follows F26 (`calendarSpan`).
 */
function rowDays(prop: PropertyDef, row: QueryRow, tz: string): { start: number; end: number } | null {
  switch (prop.type) {
    case 'date': {
      const v = parseDateValue(row.values[prop.id]);
      return v ? calendarSpan(v, tz) : null;
    }
    case 'created_time':
    case 'last_edited_time': {
      const ms = prop.type === 'created_time' ? row.created_at : row.edited_at;
      if (!Number.isFinite(ms)) return null;
      const d = instantDay(ms, tz);
      return { start: d, end: d };
    }
    case 'formula': {
      const c = row.computed[prop.id];
      const v = c?.t === 'date' ? parseDateValue(c.v) : null;
      return v ? calendarSpan(v, tz) : null;
    }
    default:
      return null;
  }
}

/** The calendar's part of a query (`range`, `no_date`) as a row test, or null when it has none. */
function dated(props: Map<string, PropertyDef>, q: Query, tz: string): ((r: QueryRow) => boolean) | null {
  if (q.range) {
    const prop = props.get(q.range.property);
    const from = isoDay(q.range.from);
    const to = isoDay(q.range.to);
    if (!prop || from === null || to === null) return () => false;
    return (r) => {
      const d = rowDays(prop, r, tz);
      return d !== null && d.start <= to && d.end >= from;
    };
  }
  if (q.no_date) {
    const prop = props.get(q.no_date.property);
    if (!prop) return () => true;
    return (r) => rowDays(prop, r, tz) === null;
  }
  return null;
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

/**
 * Runs a validated query over the rows of one database (the reader's masked rows, in the DO). With
 * `opts` (Plan 5 Task 2, F5): the search keeps only matching rows, as the filter does (sub-item
 * ancestors of a match stay as context); the calculations run over every kept row that is not
 * context, before any group setting, and per group over that group's rows; the group settings
 * hide groups and their rows, drop empty groups, order the rest; `max_groups` and
 * `max_sub_groups` cut what is left (`groups_truncated`, `sub_groups_truncated`). A calendar's
 * `range` and `no_date` (Plan 5 Task 13) keep rows as the filter does, on the same masked rows.
 * Templates (`template: true`) are left out before anything runs. `flat` (Notion's keyset listing):
 * the passing rows in one sorted list, ties by id, no context ancestors (see QueryOptions).
 */
export function runQuery(schema: Schema, all: readonly QueryRow[], q: Query, ctx: QueryCtx, opts: QueryOptions = {}): QueryResult {
  // A template (Plan 6 Task 8, F10) is no row of any view, count, calculation, group, chart or calendar.
  const rows = all.some((r) => r.template) ? all.filter((r) => !r.template) : all;
  const props = propsOf(schema);
  const today = todayIn(ctx.now, ctx.tz);
  const mctx: MatchCtx = { props, tz: ctx.tz, today, week_start: ctx.week_start, me: ctx.me, titles: ctx.titles };
  const matches = q.filter ? compileFilter(q.filter, mctx) : null;
  const search = opts.search ? searcher(schema, opts.search, ctx) : null;
  const window = dated(props, q, ctx.tz);
  const pass = (r: QueryRow) => (matches === null || matches(r)) && (search === null || search(r)) && (window === null || window(r));

  let ordered: { row: QueryRow; context: boolean }[];
  if (opts.flat) {
    // Notion's listing: passing rows only (a sub-item's context ancestors are left out), one sort.
    let kept: QueryRow[];
    if (schema.sub_items === null) kept = rows.filter(pass);
    else {
      const shown = scoped(rows, parentsOf(rows), q.sub_items ?? 'parents_and_children', pass);
      kept = rows.filter((r) => shown.get(r.id) === false);
    }
    kept.sort(rowComparator(props, q.sorts ?? [], kept, ctx, true));
    ordered = kept.map((row) => ({ row, context: false }));
  } else if (schema.sub_items === null) {
    const kept = rows.filter(pass);
    kept.sort(rowComparator(props, q.sorts ?? [], kept, ctx));
    ordered = kept.map((row) => ({ row, context: false }));
  } else {
    const parent = parentsOf(rows);
    const shown = scoped(rows, parent, q.sub_items ?? 'parents_and_children', pass);
    // Sub-items off: the top-level rows that pass, nothing else (no sub-item, no context ancestor).
    const kept = opts.top_level ? rows.filter((r) => shown.get(r.id) === false && parent.get(r.id) === null) : rows.filter((r) => shown.has(r.id));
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

  const calcs = opts.calculations;
  const calculationsOver = (list: QueryRow[]) => (calcs ? { calculations: calculateAll(calcs, props, list, ctx) } : {});
  const counted = () => ordered.flatMap((e) => (e.context ? [] : [e.row]));
  // A group property deleted since the query was validated: no grouping.
  if (!q.group_by || !props.has(q.group_by.property)) {
    return { entries: ordered.map(({ row, context }) => (context ? { row, context: true } : { row })), ...calculationsOver(counted()) };
  }
  // The whole-set calculations leave out the rows of hidden groups, as `total` does (final review M3).
  const { shownRows, ...result } = grouped(props, ordered, q, ctx, today, opts);
  return { ...result, ...calculationsOver(shownRows ?? counted()) };
}

/**
 * The groups of `layout` a view shows (its group settings, F5): hidden keys out, empty groups out
 * with `hide_empty`, then ordered: `manual` puts the listed keys first in their order and the rest
 * after in the engine's order; `ascending` is the engine's order, `descending` its reverse; the
 * empty group stays last either way.
 */
function shownGroups(groups: Group[], s: GroupDisplay | undefined): Group[] {
  if (!s) return groups;
  const hidden = new Set(s.hidden);
  let out = groups.filter((g) => !hidden.has(g.key) && !(s.hide_empty && g.count === 0));
  if (s.sort === 'descending') {
    const empty = out.filter((g) => g.key === '');
    out = [...out.filter((g) => g.key !== '').reverse(), ...empty];
  } else if (s.sort === 'manual' && s.manual.length > 0) {
    const at = new Map(s.manual.map((k, i) => [k, i] as const));
    // Array.prototype.sort is stable: unlisted groups keep the engine's order after the listed ones.
    out = [...out].sort((a, b) => (at.get(a.key) ?? Infinity) - (at.get(b.key) ?? Infinity));
  }
  return out;
}

type Raw = { at: number; row: QueryRow; context: boolean; g: Slot; s?: Slot };

/** `groups` recounted over `kept` (main groups count rows, sub-groups entries, as layoutGroups does), with their calculations. */
function finish(groups: Group[], kept: Raw[], key: (e: Raw) => string, distinctRows: boolean, props: Map<string, PropertyDef>, ctx: QueryCtx, opts: QueryOptions): Group[] {
  const rows = new Map<string, Map<number, QueryRow>>();
  const counts = new Map<string, number>();
  for (const e of kept) {
    if (e.context) continue;
    const k = key(e);
    counts.set(k, (counts.get(k) ?? 0) + 1);
    let m = rows.get(k);
    if (!m) rows.set(k, (m = new Map()));
    m.set(e.at, e.row);
  }
  return groups.map((g) => {
    const mine = rows.get(g.key);
    const out: Group = { key: g.key, value: g.value, count: distinctRows ? (mine?.size ?? 0) : (counts.get(g.key) ?? 0) };
    if (opts.calculations && Object.keys(opts.calculations).length > 0) out.calculations = calculateAll(opts.calculations, props, mine ? [...mine.values()] : [], ctx);
    return out;
  });
}

/**
 * Each group's `cells` (a stacked chart, Plan 5 Task 7): the kept entries of the group split by
 * sub-group, in `subGroups` order, each with its count and the query's calculations; a sub-group
 * the group holds no entry of has no cell. Context rows count nowhere, as in `finish`.
 */
function withCells(groups: Group[], subGroups: Group[], kept: Raw[], props: Map<string, PropertyDef>, ctx: QueryCtx, opts: QueryOptions): Group[] {
  const byGroup = new Map<string, Map<string, QueryRow[]>>();
  for (const e of kept) {
    if (e.context) continue;
    let m = byGroup.get(e.g.key);
    if (!m) byGroup.set(e.g.key, (m = new Map()));
    pushTo(m, e.s!.key, e.row);
  }
  const calcs = opts.calculations && Object.keys(opts.calculations).length > 0 ? opts.calculations : null;
  return groups.map((g) => {
    const mine = byGroup.get(g.key);
    const cells: GroupCell[] = [];
    for (const s of subGroups) {
      const rows = mine?.get(s.key);
      if (!rows) continue;
      cells.push(calcs ? { key: s.key, count: rows.length, calculations: calculateAll(calcs, props, rows, ctx) } : { key: s.key, count: rows.length });
    }
    return { ...g, cells };
  });
}

/** `shownRows`: with hidden groups, the rows (not context) left in the groups that are shown, before any cap. */
function grouped(props: Map<string, PropertyDef>, ordered: { row: QueryRow; context: boolean }[], q: Query, ctx: QueryCtx, today: number, opts: QueryOptions): QueryResult & { shownRows?: QueryRow[] } {
  const layer = (g: NonNullable<Query['group_by']>) => grouper(props.get(g.property)!, g.by, ctx, today);
  const main = layer(q.group_by!);
  const sub = q.sub_group_by && props.has(q.sub_group_by.property) ? layer(q.sub_group_by) : null;

  const mainSlots = ordered.map(({ row }) => main.slotsOf(row));
  const subSlots = sub ? ordered.map(({ row }) => sub.slotsOf(row)) : null;
  const counted = ordered.map(({ context }) => !context);
  const mainLayout = layoutGroups(main.seeds, mainSlots, counted, ctx.locale);

  // One entry per (group, sub-group) a row falls in; the sub-group layout counts those entries.
  const raw: Raw[] = [];
  ordered.forEach(({ row, context }, i) => {
    for (const g of mainSlots[i]!) {
      if (!subSlots) raw.push({ at: i, row, context, g });
      else for (const s of subSlots[i]!) raw.push({ at: i, row, context, g, s });
    }
  });
  const subLayout = sub
    ? layoutGroups(sub.seeds, raw.map((e) => [e.s!]), raw.map((e) => !e.context), ctx.locale)
    : null;

  // The view's settings and the caps: hidden groups leave with their rows first, so `hide_empty`
  // and the caps count only what is left.
  // A cap that cuts nothing changes nothing: the plain path stays as cheap as it was (P5-R85 defaults).
  const settled =
    opts.group_settings ||
    opts.sub_group_settings ||
    (opts.max_groups !== undefined && mainLayout.groups.length > opts.max_groups) ||
    (opts.max_sub_groups !== undefined && subLayout !== null && subLayout.groups.length > opts.max_sub_groups);
  let groups = mainLayout.groups;
  let subGroups = subLayout?.groups;
  let kept = raw;
  let truncated: Pick<QueryResult, 'groups_truncated' | 'groups_total' | 'sub_groups_truncated' | 'sub_groups_total' | 'entries_total'> = {};
  let shownRows: QueryRow[] | undefined;
  if (settled) {
    const without = (list: Group[], s: GroupDisplay | undefined) => (s && s.hidden.length ? list.filter((g) => !s.hidden.includes(g.key)) : list);
    groups = without(groups, opts.group_settings);
    subGroups = subGroups && without(subGroups, opts.sub_group_settings);
    const keys = (list: Group[] | undefined) => (list ? new Set(list.map((g) => g.key)) : null);
    let mk = keys(groups)!;
    let sk = keys(subGroups);
    kept = raw.filter((e) => mk.has(e.g.key) && (!sk || sk.has(e.s!.key)));
    if (kept.length < raw.length) shownRows = [...new Map(kept.flatMap((e) => (e.context ? [] : [[e.at, e.row] as const]))).values()];
    groups = finish(groups, kept, (e) => e.g.key, true, props, ctx, {});
    subGroups = subGroups && finish(subGroups, kept, (e) => e.s!.key, false, props, ctx, {});
    groups = shownGroups(groups, opts.group_settings && { ...opts.group_settings, hidden: [] });
    subGroups = subGroups && shownGroups(subGroups, opts.sub_group_settings && { ...opts.sub_group_settings, hidden: [] });
    if (opts.max_groups !== undefined && groups.length > opts.max_groups) {
      truncated = { ...truncated, groups_truncated: true, groups_total: groups.length };
      groups = groups.slice(0, opts.max_groups);
    }
    if (subGroups && opts.max_sub_groups !== undefined && subGroups.length > opts.max_sub_groups) {
      truncated = { ...truncated, sub_groups_truncated: true, sub_groups_total: subGroups.length };
      subGroups = subGroups.slice(0, opts.max_sub_groups);
    }
    mk = keys(groups)!;
    sk = keys(subGroups);
    // A cap cuts the listing, not the matches: the entries before it stay counted (re-review server N1).
    if (truncated.groups_truncated || truncated.sub_groups_truncated) truncated = { ...truncated, entries_total: kept.length };
    kept = kept.filter((e) => mk.has(e.g.key) && (!sk || sk.has(e.s!.key)));
  }
  const mainIndex = settled ? new Map(groups.map((g, i) => [g.key, i])) : mainLayout.index;
  const subIndex = subGroups ? (settled ? new Map(subGroups.map((g, i) => [g.key, i])) : subLayout!.index) : null;
  if (settled || (opts.calculations && Object.keys(opts.calculations).length > 0)) {
    groups = finish(groups, kept, (e) => e.g.key, true, props, ctx, opts);
    subGroups = subGroups && finish(subGroups, kept, (e) => e.s!.key, false, props, ctx, opts);
  }

  if (subGroups && opts.cells) groups = withCells(groups, subGroups, kept, props, ctx, opts);

  kept.sort(
    (a, b) =>
      mainIndex.get(a.g.key)! - mainIndex.get(b.g.key)! ||
      (subIndex ? subIndex.get(a.s!.key)! - subIndex.get(b.s!.key)! : 0) ||
      a.at - b.at,
  );
  const entries = kept.map((e): QueryEntry => {
    const out: QueryEntry = { row: e.row, group: e.g.key };
    if (e.s) out.sub_group = e.s.key;
    if (e.context) out.context = true;
    return out;
  });
  const shown = shownRows ? { shownRows } : {};
  return subGroups ? { entries, groups, sub_groups: subGroups, ...truncated, ...shown } : { entries, groups, ...truncated, ...shown };
}

/**
 * The entries each group of a `per_group` read answers: the asked size, made smaller so that all
 * `groups` together stay within MAX_PER_GROUP_ROWS (P5-R84), and at least 1 (`groups` is at most
 * MAX_GROUPS, so the answer stays within the cap).
 */
export function perGroupSize(perGroup: number, groups: number): number {
  return Math.max(1, Math.min(perGroup, Math.floor(MAX_PER_GROUP_ROWS / Math.max(1, groups))));
}

/**
 * Per-group paging (board columns, F23): the first `perGroupSize(perGroup, groups)` entries of each
 * group, in group order, and each group's `next_cursor` (`cursor(key, offset)`) when it holds
 * more, else null.
 */
export function pagePerGroup(result: QueryResult, asked: number, cursor: (key: string, offset: number) => string): { entries: QueryEntry[]; groups: Group[] } {
  const perGroup = perGroupSize(asked, result.groups?.length ?? 0);
  const seen = new Map<string, number>();
  const entries: QueryEntry[] = [];
  for (const e of result.entries) {
    const n = seen.get(e.group!) ?? 0;
    seen.set(e.group!, n + 1);
    if (n < perGroup) entries.push(e);
  }
  const groups = (result.groups ?? []).map((g) => ({ ...g, next_cursor: (seen.get(g.key) ?? 0) > perGroup ? cursor(g.key, perGroup) : null }));
  return { entries, groups };
}

/** One group's entries from `offset` (a board column's next page, F23), at most `size`, and whether more follow. */
export function groupSlice(result: QueryResult, key: string, offset: number, size: number): { entries: QueryEntry[]; more: boolean } {
  const mine = result.entries.filter((e) => e.group === key);
  return { entries: mine.slice(offset, offset + size), more: offset + size < mine.length };
}
