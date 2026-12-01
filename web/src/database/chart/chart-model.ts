import {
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
// (F29); a masked "hidden" person or page key is one bucket the caller labels.

export type ChartCategory = { key: string; label: string; color: OptionColor | null };
export type ChartSeries = { key: string; label: string; color: OptionColor | null; values: (number | null)[] };
export type ChartData = { categories: ChartCategory[]; series: ChartSeries[]; total: number | null; truncated: boolean };
/** What a chart reads from a query's answer. */
export type ChartAnswer = Pick<QueryResult, 'groups' | 'sub_groups' | 'groups_truncated' | 'calculations' | 'people'>;
/** A group key's text when the schema and `people` do not name it (dates, numbers, text, status groups, the empty and the "hidden" key). */
export type KeyLabels = (key: string, axis: GroupBy) => string;

/** The y functions besides `count` ("Say"): numeric calculations of a number property. */
export const Y_FUNCTIONS = ['sum', 'average', 'median', 'min', 'max', 'range'] as const satisfies readonly CalcFunction[];

/** Status groups' colours (Notion's: to-do grey, in progress blue, complete green). */
const STATUS_GROUP_COLORS: Record<string, OptionColor> = { to_do: 'gray', in_progress: 'blue', complete: 'green' };
/** The key the server masks a person or page the reader may not see with (views F6). */
export const HIDDEN_KEY = 'hidden';

/** The number properties a y function fits: numbers, and formulas whose result is a number. */
export function numericY(schema: Schema, formulaTypes: ReadonlyMap<string, FType>): PropertyDef[] {
  return schema.properties.filter((p) => p.type === 'number' || (p.type === 'formula' && formulaTypes.get(p.id) === 'number'));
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

const numberOf = (c: Computed | undefined): number | null => (c && c.t === 'number' && Number.isFinite(c.v) ? c.v : null);

/** A group's (or cell's) y: its row count for `count`, else its calculation when that is a number. */
function yOf(g: { count: number; calculations?: Record<string, Computed> }, y: { fn: CalcFunction; property: string }): number | null {
  return y.fn === 'count' ? g.count : numberOf(g.calculations?.[y.property]);
}

type Namer = (key: string) => { label: string; color: OptionColor | null };

/** How an axis' keys read: option names and colours, status group colours, people by name, else `labels`. */
function namer(schema: Schema, axis: GroupBy, answer: ChartAnswer, labels: KeyLabels): Namer {
  const prop = schema.properties.find((p) => p.id === axis.property);
  const byGroup = prop?.type === 'status' && axis.by === 'group';
  const options = prop && (prop.type === 'select' || prop.type === 'status' || prop.type === 'multi_select') && !byGroup ? new Map((prop.config as SelectConfig).options.map((o) => [o.id, o])) : null;
  const named = prop && (prop.type === 'people' || prop.type === 'created_by' || prop.type === 'last_edited_by' || prop.type === 'relation' || prop.type === 'formula' || prop.type === 'rollup');
  const people = answer.people ?? {};
  return (key) => {
    const option = options?.get(key);
    if (option) return { label: option.name, color: option.color };
    if (byGroup) return { label: labels(key, axis), color: STATUS_GROUP_COLORS[key] ?? null };
    // A person the reader cannot list, named by the server; never a "hidden" placeholder's.
    if (named && key !== HIDDEN_KEY && key !== '' && people[key] !== undefined) return { label: people[key]!, color: null };
    return { label: labels(key, axis), color: null };
  };
}

/** Merges entries with the same key (a masked "hidden" key is one bucket however the answer splits it), adding their values. */
function merged<T extends { key: string }>(list: T[], add: (into: T, from: T) => void): T[] {
  const at = new Map<string, T>();
  const out: T[] = [];
  for (const x of list) {
    const have = at.get(x.key);
    if (have) add(have, x);
    else {
      const copy = { ...x };
      at.set(x.key, copy);
      out.push(copy);
    }
  }
  return out;
}

/**
 * A chart's categories (x), series (the stack, or one unnamed series) and total (the `number`
 * kind's whole-set value), from a query's answer. `hide_empty` drops groups (and stack series) with
 * no rows; a donut takes one series, the groups' own values; `truncated`: more groups than shown.
 */
export function chartSeries(result: ChartAnswer, view: FullView, schema: Schema, labels: KeyLabels): ChartData {
  const chart = view.chart;
  const none: ChartData = { categories: [], series: [], total: null, truncated: false };
  if (!chart) return none;
  const y = chart.y;
  if (chart.kind === 'number') return { ...none, total: numberOf(result.calculations?.[y.property]) };
  if (!view.group_by) return none;

  const xName = namer(schema, view.group_by, result, labels);
  type Raw = { key: string; group: QueryGroup; count: number };
  let groups: Raw[] = merged(
    (result.groups ?? []).map((g) => ({ key: g.key, group: g, count: g.count })),
    (into, from) => {
      into.count += from.count;
      into.group = { ...into.group, count: into.count, calculations: undefined, cells: [...(into.group.cells ?? []), ...(from.group.cells ?? [])] };
    },
  );
  if (chart.hide_empty) groups = groups.filter((g) => g.count > 0);
  const categories = groups.map((g) => ({ key: g.key, ...xName(g.key) }));
  const truncated = !!result.groups_truncated;

  const stack = view.sub_group_by && chart.kind !== 'donut' ? view.sub_group_by : null;
  if (!stack) {
    return { categories, series: [{ key: '', label: '', color: null, values: groups.map((g) => yOf(g.group, y)) }], total: null, truncated };
  }
  const sName = namer(schema, stack, result, labels);
  const cellsOf = (g: Raw) => merged([...(g.group.cells ?? [])], (into, from) => {
    into.count += from.count;
    into.calculations = undefined;
  });
  const cells = groups.map((g) => new Map(cellsOf(g).map((c) => [c.key, c])));
  let subs = merged(
    (result.sub_groups ?? []).map((s) => ({ key: s.key, count: s.count })),
    (into, from) => void (into.count += from.count),
  );
  if (chart.hide_empty) subs = subs.filter((s) => cells.some((m) => (m.get(s.key)?.count ?? 0) > 0));
  const series = subs.map((s) => ({
    key: s.key,
    ...sName(s.key),
    values: cells.map((m) => {
      const c = m.get(s.key);
      if (!c) return y.fn === 'count' ? 0 : null;
      return yOf(c, y);
    }),
  }));
  return { categories, series, total: null, truncated };
}
