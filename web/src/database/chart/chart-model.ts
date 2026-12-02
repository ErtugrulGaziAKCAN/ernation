import {
  isNumberRollup,
  MAX_GROUPS,
  MAX_SUB_GROUPS,
  type CalcFunction,
  type Computed,
  type FType,
  type FullView,
  type GroupBy,
  type OptionColor,
  type PropertyDef,
  type Schema,
  type SelectConfig,
} from '@ernation/shared';
import type { QueryBody, QueryGroup, QueryResult } from '../../api';

// A chart's data (Plan 5 Task 7): the x axis is the view's `group_by`, the stack its
// `sub_group_by`, the y value each group's (each cell's) calculation `chart.y` — all from the
// query's answer, which the server computes on the reader's masked rows (F5): a hidden row counts
// nowhere and a hidden page is no group. People the reader cannot list are named from `people`
// (F29). The empty group ("Boş") is grey, as Notion draws "No value".

export type ChartCategory = { key: string; label: string; color: OptionColor | null };
export type ChartSeries = { key: string; label: string; color: OptionColor | null; values: (number | null)[] };
/** `truncated`: more groups than the 200 shown; `stacksTruncated`: more stacks than the 50 shown. */
export type ChartData = { categories: ChartCategory[]; series: ChartSeries[]; total: number | null; truncated: boolean; stacksTruncated: boolean };
/** What a chart reads from a query's answer. */
export type ChartAnswer = Pick<QueryResult, 'groups' | 'sub_groups' | 'groups_truncated' | 'sub_groups_truncated' | 'calculations' | 'people'>;
/** A group key's text when the schema and `people` do not name it (dates, numbers, text, status groups, the empty group). */
export type KeyLabels = (key: string, axis: GroupBy) => string;

/** The y functions besides `count` ("Say"): numeric calculations of a number property. */
export const Y_FUNCTIONS = ['sum', 'average', 'median', 'min', 'max', 'range'] as const satisfies readonly CalcFunction[];

/** Status groups' colours (Notion's: to-do grey, in progress blue, complete green). */
const STATUS_GROUP_COLORS: Record<string, OptionColor> = { to_do: 'gray', in_progress: 'blue', complete: 'green' };
/** The empty group's colour: Notion's grey (theme.css `--chart-default`). */
const EMPTY_COLOR: OptionColor = 'default';

/** The number properties a y function fits: numbers, formulas whose result is a number, rollups whose function gives one. */
export function numericY(schema: Schema, formulaTypes: ReadonlyMap<string, FType>): PropertyDef[] {
  return schema.properties.filter((p) => p.type === 'number' || (p.type === 'formula' && formulaTypes.get(p.id) === 'number') || isNumberRollup(p));
}

/**
 * What a chart view adds to its query: its y calculation, the caps ("200 grup, 50 alt grup"), the
 * cells of a stack, and no row values (the chart draws none; one row keeps the paging honest).
 */
export function chartQuery(view: FullView | null): Partial<QueryBody> {
  if (!view || view.type !== 'chart' || !view.chart) return {};
  const y = view.chart.y;
  return {
    calculations: { [y.property]: y.fn },
    max_groups: MAX_GROUPS,
    max_sub_groups: MAX_SUB_GROUPS,
    ...(view.sub_group_by ? { cells: true } : {}),
    page_size: 1,
    properties: [],
  };
}

/**
 * "Boş grupları gizle" of a chart: the view's group settings (the server drops empty groups before
 * the 200-group cap, review M1), the same setting the group menu shows; `chart.hide_empty` follows.
 */
export const hidesEmpty = (view: FullView): boolean => view.group_settings.hide_empty;
export function hideEmptyPatch(view: FullView, on: boolean): Partial<FullView> {
  return {
    group_settings: { ...view.group_settings, hide_empty: on },
    sub_group_settings: { ...view.sub_group_settings, hide_empty: on },
    ...(view.chart ? { chart: { ...view.chart, hide_empty: on } } : {}),
  };
}

const numberOf = (c: Computed | undefined): number | null => (c && c.t === 'number' && Number.isFinite(c.v) ? c.v : null);

/** A group's (or cell's) y: its row count for `count`, else its calculation when that is a number. */
function yOf(g: { count: number; calculations?: Record<string, Computed> }, y: { fn: CalcFunction; property: string }): number | null {
  return y.fn === 'count' ? g.count : numberOf(g.calculations?.[y.property]);
}

type Namer = (key: string) => { label: string; color: OptionColor | null };

/** How an axis' keys read: option names and colours, status group colours, people by name, the empty group grey, else `labels`. */
function namer(schema: Schema, axis: GroupBy, answer: ChartAnswer, labels: KeyLabels): Namer {
  const prop = schema.properties.find((p) => p.id === axis.property);
  const byGroup = prop?.type === 'status' && axis.by === 'group';
  const options = prop && (prop.type === 'select' || prop.type === 'status' || prop.type === 'multi_select') && !byGroup ? new Map((prop.config as SelectConfig).options.map((o) => [o.id, o])) : null;
  const named = prop && (prop.type === 'people' || prop.type === 'created_by' || prop.type === 'last_edited_by' || prop.type === 'formula' || prop.type === 'rollup');
  const people = answer.people ?? {};
  return (key) => {
    if (key === '') return { label: labels(key, axis), color: EMPTY_COLOR };
    const option = options?.get(key);
    if (option) return { label: option.name, color: option.color };
    if (byGroup) return { label: labels(key, axis), color: STATUS_GROUP_COLORS[key] ?? null };
    // A person the reader cannot list, named by the server (F29).
    if (named && people[key] !== undefined) return { label: people[key]!, color: null };
    return { label: labels(key, axis), color: null };
  };
}

/**
 * A chart's categories (x), series (the stack, or one unnamed series) and total (the `number`
 * kind's whole-set value), from a query's answer. With "Boş grupları gizle" (`hidesEmpty`) groups
 * and stack series with no rows stay out (the server drops them already); a donut takes one series,
 * the groups' own values.
 */
export function chartSeries(result: ChartAnswer, view: FullView, schema: Schema, labels: KeyLabels): ChartData {
  const chart = view.chart;
  const none: ChartData = { categories: [], series: [], total: null, truncated: false, stacksTruncated: false };
  if (!chart) return none;
  const y = chart.y;
  if (chart.kind === 'number') return { ...none, total: numberOf(result.calculations?.[y.property]) };
  if (!view.group_by) return none;

  const hide = hidesEmpty(view);
  const xName = namer(schema, view.group_by, result, labels);
  const groups: QueryGroup[] = (result.groups ?? []).filter((g) => !hide || g.count > 0);
  const categories = groups.map((g) => ({ key: g.key, ...xName(g.key) }));
  const truncated = !!result.groups_truncated;

  const stack = view.sub_group_by && chart.kind !== 'donut' ? view.sub_group_by : null;
  if (!stack) {
    return { categories, series: [{ key: '', label: '', color: null, values: groups.map((g) => yOf(g, y)) }], total: null, truncated, stacksTruncated: false };
  }
  const sName = namer(schema, stack, result, labels);
  const cells = groups.map((g) => new Map((g.cells ?? []).map((c) => [c.key, c])));
  const subs = (result.sub_groups ?? []).filter((s) => !hide || cells.some((m) => (m.get(s.key)?.count ?? 0) > 0));
  const series = subs.map((s) => ({
    key: s.key,
    ...sName(s.key),
    values: cells.map((m) => {
      const c = m.get(s.key);
      if (!c) return y.fn === 'count' ? 0 : null;
      return yOf(c, y);
    }),
  }));
  return { categories, series, total: null, truncated, stacksTruncated: !!result.sub_groups_truncated };
}
