// The query model (parity §2.12): filters, sorts, groups and sub-item scopes over the rows of one
// database. validateQuery (run.ts) turns untrusted JSON into these shapes; runQuery runs them.
import type { Computed } from '../database';
import type { RelativeDay, WeekStart } from '../database/dates';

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
export type Query = { filter?: Filter; sorts?: Sort[]; group_by?: GroupBy; sub_group_by?: GroupBy; sub_items?: SubItemScope };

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

/** A group of the result; `key` '' is the "empty" group. */
export type Group = { key: string; value: unknown; count: number };

export type QueryEntry = { row: QueryRow; group?: string; sub_group?: string; context?: true };
export type QueryResult = { entries: QueryEntry[]; groups?: Group[]; sub_groups?: Group[] };

export const MAX_FILTER_DEPTH = 3;
export const MAX_CONDITIONS = 100;
/** and/or groups in one filter, counted apart from conditions (an empty group costs a walk too). */
export const MAX_FILTER_GROUPS = 50;
export const MAX_SORTS = 10;
/** Buckets of a number range group (`(end - start) / step`). */
export const MAX_RANGE_BUCKETS = 1000;
