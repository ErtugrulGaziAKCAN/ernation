// The query model (parity §2.12): filters, sorts, groups and sub-item scopes over the rows of one
// database. validateQuery (run.ts) turns untrusted JSON into these shapes; runQuery runs them.
import type { Computed, RollupFunction } from '../database';
import type { RelativeDay, WeekStart } from '../database/dates';

/**
 * A bottom calculation (views `CalcFunction`): a rollup function that gives one value, or a status
 * column's per-group counts (`count_per_group`, `percent_per_group`: Notion's "Count per group",
 * Plan 5 Task 5), which only a status column's calculation takes (views `calcAllowed`).
 */
export type CalcFunction = Exclude<RollupFunction, 'show_original' | 'show_unique'>;

/** A row as the Workspace DO holds it: page columns, stored values and computed results. */
export type QueryRow = {
  id: string;
  title: string;
  position: string;
  created_at: number;
  created_by: string;
  edited_at: number;
  edited_by: string;
  unique_num: number | null;
  values: Record<string, unknown>;
  computed: Record<string, Computed>;
  /** The row's parent in the sub-item tree (`schema.sub_items`), or null. */
  parent_item: string | null;
  /** A database template (Plan 6 Task 8): kept with the rows, never one of a query's (F10). */
  template?: true;
};

export const TEXT_CONDITIONS = ['equals', 'does_not_equal', 'contains', 'does_not_contain', 'starts_with', 'ends_with', 'is_empty', 'is_not_empty'] as const;
export const NUMBER_CONDITIONS = [
  'equals', 'does_not_equal', 'greater_than', 'greater_than_or_equal_to', 'less_than', 'less_than_or_equal_to', 'is_empty', 'is_not_empty',
] as const;
export const DATE_CONDITIONS = [
  'equals', 'before', 'after', 'on_or_before', 'on_or_after', 'between', 'past_week', 'this_week', 'next_week', 'past_month',
  'this_month', 'next_month', 'past_year', 'this_year', 'next_year', 'is_empty', 'is_not_empty',
] as const;
export const SELECT_CONDITIONS = ['equals', 'does_not_equal', 'is_empty', 'is_not_empty'] as const;
/** multi_select, people, relation (and created_by, last_edited_by). */
export const LIST_CONDITIONS = ['contains', 'does_not_contain', 'is_empty', 'is_not_empty'] as const;
export const CHECKBOX_CONDITIONS = ['equals', 'does_not_equal'] as const;
export const EMPTY_CONDITIONS = ['is_empty', 'is_not_empty'] as const;

export type DateCondition = (typeof DATE_CONDITIONS)[number];
export type ConditionName =
  | (typeof TEXT_CONDITIONS)[number]
  | (typeof NUMBER_CONDITIONS)[number]
  | DateCondition
  | (typeof LIST_CONDITIONS)[number];

/** A day for date conditions: ISO `YYYY-MM-DD`, or a day relative to today in the viewer's zone. */
export type DateSpec = string | { relative: RelativeDay };

export type PropertyCondition = {
  property: string;
  condition: ConditionName;
  value?: unknown;
  /**
   * List rollups (show_original, show_unique): `quantifier` of the related values must meet the
   * inner condition. The outer `condition` and `value` are then not used.
   */
  rollup?: { quantifier: 'any' | 'every' | 'none'; condition: ConditionName; value?: unknown };
};
export type TimestampCondition = { timestamp: 'created_time' | 'last_edited_time'; condition: DateCondition; value?: unknown };
export type Condition = PropertyCondition | TimestampCondition;
export type Filter = { and: Filter[] } | { or: Filter[] } | Condition;

export type Direction = 'ascending' | 'descending';
export type Sort = { property: string; direction: Direction } | { timestamp: 'created_time' | 'last_edited_time'; direction: Direction };

export type NumberRange = { start: number; end: number; step: number };
export type GroupBy = {
  property: string;
  by?: 'option' | 'group' | 'exact' | 'alphabet' | 'relative' | 'day' | 'week' | 'month' | 'year' | NumberRange;
};

export type SubItemScope = 'parents' | 'parents_and_children' | 'children';
/**
 * A calendar's window (Plan 5 Task 13): the rows whose date value (a day, or `start`…`end`)
 * overlaps `from`…`to` (ISO days, inclusive) of a date-like property (date, created or edited
 * time, a formula with a date result). Days follow F26 (database/dates.ts `calendarSpan`).
 */
export type DateRange = { property: string; from: string; to: string };
/**
 * `range`: only rows in the window; `no_date`: only rows whose date-like `property` is empty (the
 * calendar's "Tarihsiz"; a restricted formula is empty, F5). Never both.
 */
export type Query = { filter?: Filter; sorts?: Sort[]; group_by?: GroupBy; sub_group_by?: GroupBy; sub_items?: SubItemScope; range?: DateRange; no_date?: { property: string } };

export type QueryCtx = {
  /** Epoch ms: "today" for relative dates. */
  now: number;
  /** The viewer's IANA time zone. */
  tz: string;
  week_start: WeekStart;
  locale: 'tr' | 'en';
  /** The viewer's user id: people value `'me'`. */
  me: string;
  users: ReadonlyMap<string, { name: string }>;
  /**
   * Page id → title, only of pages the viewer can see. Relation sorts and groups read titles; a
   * related page missing here is hidden: it is no group and a `contains` filter never matches it.
   */
  titles: ReadonlyMap<string, string>;
};

/**
 * A group of the result; `key` '' is the "empty" group. `calculations`: the query's calculations
 * over the group's rows; `next_cursor`: with per-group paging, where the group's next rows start;
 * `cells` (`QueryOptions.cells`, a stacked chart): its rows split by sub-group, in sub-group order,
 * only the sub-groups it holds rows of.
 */
export type Group = { key: string; value: unknown; count: number; calculations?: Record<string, Computed>; next_cursor?: string | null; cells?: GroupCell[] };
/** The rows of one group that fall in one sub-group: how many, and the query's calculations over them. */
export type GroupCell = { key: string; count: number; calculations?: Record<string, Computed> };

export type QueryEntry = { row: QueryRow; group?: string; sub_group?: string; context?: true };
export type QueryResult = {
  entries: QueryEntry[];
  groups?: Group[];
  sub_groups?: Group[];
  /** The query's calculations over every row that passed the filter and the search (`QueryOptions.calculations`). */
  calculations?: Record<string, Computed>;
  /** More groups (sub-groups) were left than `max_groups` (`max_sub_groups`): the rest and their rows are cut. */
  groups_truncated?: true;
  /** With `groups_truncated`: how many groups there were before the cut (of the reader's masked rows, after the view's hidden groups). */
  groups_total?: number;
  sub_groups_truncated?: true;
  /** With `sub_groups_truncated`: how many sub-groups there were before the cut. */
  sub_groups_total?: number;
  /** With a cut: how many entries there were before it (the answer's `total` counts every match; re-review server N1). */
  entries_total?: number;
};

/** Board columns and table groups as a view sets them (views `GroupSettings`; repeated here so the query layer does not import views). */
export type GroupDisplay = { hidden: readonly string[]; hide_empty: boolean; sort: 'manual' | 'ascending' | 'descending'; manual: readonly string[] };

/**
 * What a query runs besides its filter, sorts and groups (Plan 5 Task 2, F5), all on the reader's
 * masked rows: an in-view search, bottom and per-group calculations, the view's group settings and
 * caps on the number of groups (charts).
 */
export type QueryOptions = {
  /** Kept rows match it as well as the filter (search.ts `matchesSearch`); trimmed, at most MAX_SEARCH_CHARS. */
  search?: string;
  /** Property id ('title' too) → function (search.ts' sibling calculate.ts). */
  calculations?: Readonly<Record<string, CalcFunction>>;
  group_settings?: GroupDisplay;
  sub_group_settings?: GroupDisplay;
  max_groups?: number;
  max_sub_groups?: number;
  /** With a sub-group: each group's `cells` (a stacked chart's segments, Plan 5 Task 7). */
  cells?: boolean;
  /** Sub-items "Kapalı" (a table's `table.sub_items` off, Plan 5 Task 5): only top-level rows, so counts, calculations and paging are of what the view shows. */
  top_level?: boolean;
  /**
   * A keyset listing (Notion's query, Plan 7 Task 3 review m9): every passing row in one list in
   * the sorts' order, ties broken by id alone (no tree order, no position, no context ancestor of
   * a passing sub-item), so the caller's keyset `(sort keys, id)` is this order and the rows are
   * sorted once.
   */
  flat?: boolean;
};

/** In-view search text, in characters. */
export const MAX_SEARCH_CHARS = 200;
/** Groups and sub-groups a query may cap itself to (a chart: "200 grup, 50 alt grup"). */
export const MAX_GROUPS = 200;
export const MAX_SUB_GROUPS = 50;
/**
 * Groups a grouped query answers when it asks no cap and reads no `per_group` (a grouped table,
 * list or gallery, MCP `query`; P5-R85): the rest are cut (`groups_truncated`, `groups_total`).
 * Sub-groups (board swimlanes) default to MAX_SUB_GROUPS.
 */
export const DEFAULT_MAX_GROUPS = 1000;
/** Days a calendar window may hold (a month grid is 42, Plan 5 Task 13). */
export const MAX_RANGE_DAYS = 62;
/** Rows one page of a query may answer (any read but a calendar's `range` and an `ids` read); the server refuses more (400 invalid_request). */
export const MAX_PAGE_SIZE = 100;
/** Rows one `range` query may answer (F4: a calendar window is one call). */
export const MAX_RANGE_PAGE_SIZE = 500;
/** Rows per group of a board's first read (`per_group`). */
export const MAX_PER_GROUP = 100;
/**
 * Entries one `per_group` read may answer across all its groups (P5-R84, F4): the per-group size
 * shrinks to fit (`perGroupSize`), and such a read caps its groups at MAX_GROUPS unless it asks fewer.
 */
export const MAX_PER_GROUP_ROWS = 500;

export const MAX_FILTER_DEPTH = 3;
export const MAX_CONDITIONS = 100;
/** and/or groups in one filter, counted apart from conditions (an empty group costs a walk too). */
export const MAX_FILTER_GROUPS = 50;
export const MAX_SORTS = 10;
/** Buckets of a number range group (`(end - start) / step`). */
export const MAX_RANGE_BUCKETS = 1000;
