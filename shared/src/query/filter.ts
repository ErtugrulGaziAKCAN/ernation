// Filters: a row's values as cells (also read by sort.ts and group.ts), condition checking per
// property type, and matching. Text conditions compare normalizeForSearch forms; dates compare
// calendar days as the viewer sees them; negative conditions (does_not_equal, does_not_contain)
// are the opposite of the positive ones, so an empty value meets them. A date condition value with
// a time is an instant (P7-R10/F3; UTC without a zone, as Notion reads it): it is compared in epoch
// ms with the instant of a created or edited time, or of a timed date value.
import { MAX_TEXT_CHARS, STATUS_GROUPS, type Computed, type FType, type Option, type PropertyDef, type StatusConfig } from '../database';
import { inlineText } from '../database/display';
import { charCount, isObj } from '../database/schema';
import { parseDateValue } from '../database/values';
import { normalizeForSearch } from '../search';
import {
  addMonths,
  dayOfWall,
  instantDay,
  instantOf,
  isoDay,
  monthSpan,
  pointInstant,
  RELATIVE_DAYS,
  relativeDay,
  shownSpan,
  wallOfInstant,
  weekStartOf,
  yearSpan,
  type RelativeDay,
  type WeekStart,
} from '../database/dates';
import {
  CHECKBOX_CONDITIONS,
  DATE_CONDITIONS,
  EMPTY_CONDITIONS,
  LIST_CONDITIONS,
  NUMBER_CONDITIONS,
  SELECT_CONDITIONS,
  TEXT_CONDITIONS,
  type ConditionName,
  type DateSpec,
  type Filter,
  type PropertyCondition,
  type QueryRow,
  type TimestampCondition,
} from './types';

// ---------------------------------------------------------------------------------------------
// Cells

/**
 * A value as filters, sorts and groups read it. Dates are shown wall times (dates.ts); `at` holds
 * the instants (epoch ms) of a created or edited time or of a timed date value, none for a day.
 */
export type Cell =
  | { k: 'empty' }
  | { k: 'text'; v: string }
  | { k: 'number'; v: number }
  | { k: 'date'; start: number; end: number; at?: { start: number; end: number } }
  | { k: 'bool'; v: boolean }
  /** A select or status option id. */
  | { k: 'option'; v: string }
  /** multi_select option ids, people (user ids) or relation (page ids). */
  | { k: 'ids'; of: 'option' | 'person' | 'page'; v: string[] }
  /** File names. */
  | { k: 'files'; v: string[] }
  /** A formula or rollup list. */
  | { k: 'list'; v: Cell[] }
  /** A per-group rollup result: never empty, matches nothing else. */
  | { k: 'groups' };

const EMPTY: Cell = { k: 'empty' };
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const text = (s: unknown): Cell => (typeof s === 'string' && s !== '' ? { k: 'text', v: s } : EMPTY);
const ids = (of: 'option' | 'person' | 'page', list: string[]): Cell => (list.length > 0 ? { k: 'ids', of, v: list } : EMPTY);

// Keyed on the options array itself, not on the property: a property whose options are replaced
// (a schema edit assigns a new array) never reads the old set.
const optionSets = new WeakMap<readonly Option[], ReadonlySet<string>>();
const NO_OPTIONS: ReadonlySet<string> = new Set();
/**
 * The option ids a select, multi_select or status property defines. A stored id outside them (an
 * option removed from the schema) reads as empty: in filters, and in groups, which read cells here.
 */
export function optionIdsOf(prop: PropertyDef): ReadonlySet<string> {
  if (prop.type !== 'select' && prop.type !== 'multi_select' && prop.type !== 'status') return NO_OPTIONS;
  const options = prop.config.options;
  let set = optionSets.get(options);
  if (!set) {
    set = new Set(options.map((o) => o.id));
    optionSets.set(options, set);
  }
  return set;
}

function dateCell(v: unknown, tz: string): Cell {
  const d = parseDateValue(v);
  const span = d && shownSpan(d, tz);
  if (!span) return EMPTY;
  const start = pointInstant(d.start, d.tz);
  if (start === null) return { k: 'date', ...span };
  const end = d.end === null ? start : pointInstant(d.end, d.tz) ?? start;
  return { k: 'date', ...span, at: { start, end: Math.max(start, end) } };
}

function instantCell(ms: unknown, tz: string): Cell {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return EMPTY;
  const wall = wallOfInstant(ms, tz);
  return { k: 'date', start: wall, end: wall, at: { start: ms, end: ms } };
}

/** A formula or rollup result as a cell; errors read as empty. */
export function computedCell(c: Computed | undefined, tz: string): Cell {
  if (!c) return EMPTY;
  switch (c.t) {
    case 'number':
      return Number.isFinite(c.v) ? { k: 'number', v: c.v } : EMPTY;
    case 'text':
      return text(c.v);
    case 'boolean':
      return { k: 'bool', v: c.v };
    case 'date':
      return dateCell(c.v, tz);
    case 'person':
      return ids('person', [c.v]);
    case 'page':
      return ids('page', [c.v]);
    case 'list':
      return { k: 'list', v: c.v.map((x) => computedCell(x, tz)) };
    case 'groups':
      return { k: 'groups' };
    default:
      return EMPTY;
  }
}

/** The cell of `prop` in `row`; dates as shown in zone `tz`. */
export function cellOf(prop: PropertyDef, row: QueryRow, tz: string): Cell {
  const v = row.values[prop.id];
  switch (prop.type) {
    case 'title':
      return text(row.title);
    case 'rich_text':
      return text(inlineText(v));
    case 'url':
    case 'email':
    case 'phone':
      return text(v);
    case 'place':
      return isObj(v) ? text(typeof v.name === 'string' && v.name ? v.name : v.address) : EMPTY;
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) ? { k: 'number', v } : EMPTY;
    case 'unique_id':
      return row.unique_num === null ? EMPTY : { k: 'number', v: row.unique_num };
    case 'select':
    case 'status':
      return typeof v === 'string' && optionIdsOf(prop).has(v) ? { k: 'option', v } : EMPTY;
    case 'multi_select': {
      const known = optionIdsOf(prop);
      return ids('option', strings(v).filter((id) => known.has(id)));
    }
    case 'people':
      return ids('person', strings(v));
    case 'relation':
      return ids('page', strings(v));
    case 'created_by':
      return ids('person', row.created_by ? [row.created_by] : []);
    case 'last_edited_by':
      return ids('person', row.edited_by ? [row.edited_by] : []);
    case 'date':
      return dateCell(v, tz);
    case 'created_time':
      return instantCell(row.created_at, tz);
    case 'last_edited_time':
      return instantCell(row.edited_at, tz);
    case 'checkbox':
      return { k: 'bool', v: v === true };
    case 'files': {
      const names = Array.isArray(v) ? v.flatMap((f) => (isObj(f) && typeof f.name === 'string' ? [f.name] : [])) : [];
      return names.length > 0 ? { k: 'files', v: names } : EMPTY;
    }
    case 'formula':
    case 'rollup':
      return computedCell(row.computed[prop.id], tz);
  }
}

export function isEmptyCell(c: Cell): boolean {
  return c.k === 'empty' || (c.k === 'list' && c.v.every(isEmptyCell));
}

// ---------------------------------------------------------------------------------------------
// Validation

/** A refused filter; `property` names the condition's property when there is one. */
export class FilterInvalid {
  constructor(readonly property?: string) {}
}

/**
 * The value checks of a property: which conditions it takes and what value each one needs.
 * 'any' is a formula, whose result type is only known per row: it takes the conditions of every
 * result type, and a condition that does not fit a row's result does not match it.
 */
type Family = 'text' | 'number' | 'date' | 'select' | 'status' | 'ids' | 'checkbox' | 'empty_only' | 'any' | 'list_rollup';

const ANY_CONDITIONS: readonly ConditionName[] = [
  ...new Set<ConditionName>([...TEXT_CONDITIONS, ...NUMBER_CONDITIONS, ...DATE_CONDITIONS, ...LIST_CONDITIONS, ...CHECKBOX_CONDITIONS]),
];

const CONDITIONS: Record<Family, readonly ConditionName[]> = {
  text: TEXT_CONDITIONS,
  number: NUMBER_CONDITIONS,
  date: DATE_CONDITIONS,
  select: SELECT_CONDITIONS,
  status: SELECT_CONDITIONS,
  ids: LIST_CONDITIONS,
  checkbox: CHECKBOX_CONDITIONS,
  empty_only: EMPTY_CONDITIONS,
  any: ANY_CONDITIONS,
  list_rollup: EMPTY_CONDITIONS,
};

/** What a rollup function's result is, for filters, sorts and groups (rollupResultType's kinds). */
export function rollupKind(prop: PropertyDef): 'number' | 'date' | 'list' | 'groups' | null {
  if (prop.type !== 'rollup') return null;
  switch (prop.config.function) {
    case 'show_original':
    case 'show_unique':
      return 'list';
    case 'count_per_group':
    case 'percent_per_group':
      return 'groups';
    case 'earliest_date':
    case 'latest_date':
      return 'date';
    default:
      return 'number';
  }
}

/** The family of a formula whose result type is `t` (P4-R53: Task 5 passes the types). */
function formulaFamily(t: FType): Family {
  if (typeof t === 'object') return 'ids'; // pages, or a list: contains / does_not_contain / empty
  switch (t) {
    case 'number': return 'number';
    case 'text': return 'text';
    case 'boolean': return 'checkbox';
    case 'date': return 'date';
    case 'person': return 'ids';
    case 'groups':
    case 'empty': return 'empty_only';
    default: return 'any';
  }
}

/** Formula property id → its result type, when the caller knows it (Task 2's type env). */
export type FormulaTypes = ReadonlyMap<string, FType>;

function familyOf(prop: PropertyDef, formulaTypes?: FormulaTypes): Family {
  switch (prop.type) {
    case 'title':
    case 'rich_text':
    case 'url':
    case 'email':
    case 'phone':
    case 'place':
      return 'text';
    case 'number':
    case 'unique_id':
      return 'number';
    case 'date':
    case 'created_time':
    case 'last_edited_time':
      return 'date';
    case 'select':
      return 'select';
    case 'status':
      return 'status';
    case 'multi_select':
    case 'people':
    case 'relation':
    case 'created_by':
    case 'last_edited_by':
      return 'ids';
    case 'checkbox':
      return 'checkbox';
    case 'files':
      return 'empty_only';
    case 'formula': {
      const t = formulaTypes?.get(prop.id);
      return t === undefined ? 'any' : formulaFamily(t);
    }
    case 'rollup': {
      const kind = rollupKind(prop);
      return kind === 'list' ? 'list_rollup' : kind === 'groups' ? 'empty_only' : kind === 'date' ? 'date' : 'number';
    }
  }
}

/**
 * The conditions a filter on `prop` may use (the editor's list; validation reads the same table).
 * A list rollup (show_original, show_unique) also takes a quantifier over its related values
 * (`PropertyCondition.rollup`), whose inner condition is any of ANY_CONDITIONS.
 */
export function conditionsOf(prop: PropertyDef, formulaTypes?: FormulaTypes): readonly ConditionName[] {
  return CONDITIONS[familyOf(prop, formulaTypes)];
}

/** Every condition a formula of unknown type, or a list rollup's quantifier, takes. */
export const ANY_FILTER_CONDITIONS = ANY_CONDITIONS;

const NO_VALUE: ReadonlySet<string> = new Set([
  'is_empty', 'is_not_empty', 'past_week', 'this_week', 'next_week', 'past_month', 'this_month', 'next_month', 'past_year', 'this_year', 'next_year',
]);
const TEXT_ONLY: ReadonlySet<string> = new Set(['contains', 'does_not_contain', 'starts_with', 'ends_with']);
const NUMBER_ONLY: ReadonlySet<string> = new Set(['greater_than', 'greater_than_or_equal_to', 'less_than', 'less_than_or_equal_to']);
const DATE_ONLY: ReadonlySet<string> = new Set(['before', 'after', 'on_or_before', 'on_or_after']);

function dateSpec(v: unknown): DateSpec | undefined {
  if (typeof v === 'string') return isoDay(v) !== null || instantOf(v) !== null ? v : undefined;
  if (isObj(v) && (RELATIVE_DAYS as readonly unknown[]).includes(v.relative)) return { relative: v.relative as RelativeDay };
  return undefined;
}

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** A string condition value within Task 1's text limit (a long needle costs every row). */
const isText = (v: unknown): v is string => typeof v === 'string' && v.length <= 2 * MAX_TEXT_CHARS && charCount(v) <= MAX_TEXT_CHARS;

/** The checked value of `condition` for a property of `family`; undefined when the value does not fit. */
function checkValue(family: Family, condition: ConditionName, v: unknown): { value?: unknown } | undefined {
  if (NO_VALUE.has(condition)) return {};
  if (condition === 'between') {
    if (!isObj(v)) return undefined;
    const start = dateSpec(v.start);
    const end = dateSpec(v.end);
    return start !== undefined && end !== undefined ? { value: { start, end } } : undefined;
  }
  if (DATE_ONLY.has(condition) || (family === 'date' && condition === 'equals')) {
    const d = dateSpec(v);
    return d === undefined ? undefined : { value: d };
  }
  switch (family) {
    case 'number':
      return isNumber(v) ? { value: v } : undefined;
    case 'checkbox':
      return typeof v === 'boolean' ? { value: v } : undefined;
    case 'status':
      if (!isText(v)) return undefined;
      return !v.startsWith('group:') || (STATUS_GROUPS as readonly string[]).includes(v.slice(6)) ? { value: v } : undefined;
    case 'text':
    case 'select':
    case 'ids':
      return isText(v) ? { value: v } : undefined;
    default: {
      // A formula (or a list rollup's item): the condition decides what the value is.
      if (TEXT_ONLY.has(condition)) return isText(v) ? { value: v } : undefined;
      if (NUMBER_ONLY.has(condition)) return isNumber(v) ? { value: v } : undefined;
      if (isText(v) || isNumber(v) || typeof v === 'boolean') return { value: v };
      if (typeof v === 'string') return undefined;
      const d = dateSpec(v);
      return d === undefined ? undefined : { value: d };
    }
  }
}

/** Whether `condition` takes a value (is_empty, is_not_empty and the relative periods do not). */
export const conditionTakesValue = (condition: ConditionName): boolean => !NO_VALUE.has(condition);
/** Conditions whose value is a number whatever the property (>, ≥, <, ≤), and those whose value is a day (before … between). */
export const isNumberOnlyCondition = (condition: ConditionName): boolean => NUMBER_ONLY.has(condition);
export const isDayCondition = (condition: ConditionName): boolean => DATE_ONLY.has(condition) || condition === 'between';

/**
 * A masked id in a reader's view (F6, P5-R61): `{ "$hidden": n }`, the `n`th id masked in that
 * filter. An object, so no typed text can ever be one. It is a value of any condition that takes
 * one and matches nothing; only a save that gives it back its stored id may store it (views ops).
 */
export type HiddenValue = { $hidden: number };
const MAX_HIDDEN_SLOT = 1000;
export const hiddenValue = (n: number): HiddenValue => ({ $hidden: n });
export function isHiddenValue(v: unknown): v is HiddenValue {
  if (!isObj(v)) return false;
  const keys = Object.keys(v);
  const n = v.$hidden;
  return keys.length === 1 && keys[0] === '$hidden' && typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < MAX_HIDDEN_SLOT;
}

function checkCondition(family: Family, condition: unknown, value: unknown): { condition: ConditionName; value?: unknown } | undefined {
  if (typeof condition !== 'string' || !CONDITIONS[family].includes(condition as ConditionName)) return undefined;
  if (isHiddenValue(value) && !NO_VALUE.has(condition)) return { condition: condition as ConditionName, value: hiddenValue(value.$hidden) };
  const v = checkValue(family, condition as ConditionName, value);
  return v && { condition: condition as ConditionName, ...v };
}

const QUANTIFIERS = ['any', 'every', 'none'] as const;
/** A list rollup rule's quantifiers over the related values (Herhangi biri, Hepsi, Hiçbiri). */
export const ROLLUP_QUANTIFIERS = QUANTIFIERS;

function checkPropertyCondition(props: ReadonlyMap<string, PropertyDef>, raw: Record<string, unknown>, formulaTypes?: FormulaTypes): PropertyCondition {
  const id = raw.property;
  if (typeof id !== 'string') throw new FilterInvalid();
  const prop = props.get(id);
  if (!prop) throw new FilterInvalid(id);
  const family = familyOf(prop, formulaTypes);
  if (raw.rollup !== undefined) {
    // A quantifier over the related values: only list rollups have them.
    const q = raw.rollup;
    if (family !== 'list_rollup' || !isObj(q) || !(QUANTIFIERS as readonly unknown[]).includes(q.quantifier)) throw new FilterInvalid(id);
    if (typeof raw.condition !== 'string' || !ANY_CONDITIONS.includes(raw.condition as ConditionName)) throw new FilterInvalid(id);
    const inner = checkCondition('any', q.condition, q.value);
    if (!inner) throw new FilterInvalid(id);
    return { property: id, condition: raw.condition as ConditionName, rollup: { quantifier: q.quantifier as 'any' | 'every' | 'none', ...inner } };
  }
  const c = checkCondition(family, raw.condition, raw.value);
  if (!c) throw new FilterInvalid(id);
  return { property: id, ...c };
}

function checkTimestampCondition(raw: Record<string, unknown>): TimestampCondition {
  if (raw.timestamp !== 'created_time' && raw.timestamp !== 'last_edited_time') throw new FilterInvalid();
  const c = checkCondition('date', raw.condition, raw.value);
  if (!c) throw new FilterInvalid();
  return { timestamp: raw.timestamp, ...(c as { condition: TimestampCondition['condition']; value?: unknown }) };
}

export type FilterLimits = { depth: number; conditions: number; groups: number };

/**
 * Checks an untrusted filter against the schema's properties: at most `limits.depth` nested
 * and/or groups, `limits.groups` groups in all and `limits.conditions` conditions, so the work a
 * filter can ask for is bounded. With `formulaTypes`, a formula's conditions must fit its result
 * type. Throws FilterInvalid.
 */
export function checkFilter(props: ReadonlyMap<string, PropertyDef>, raw: unknown, limits: FilterLimits, formulaTypes?: FormulaTypes): Filter {
  let conditions = 0;
  let groups = 0;
  const walk = (f: unknown, depth: number): Filter => {
    if (!isObj(f)) throw new FilterInvalid();
    const join = 'and' in f ? 'and' : 'or' in f ? 'or' : null;
    if (join) {
      const list = f[join];
      if (depth >= limits.depth || !Array.isArray(list) || ++groups > limits.groups) throw new FilterInvalid();
      // A list longer than every node allowed fails before it is walked.
      if (list.length > limits.conditions + limits.groups) throw new FilterInvalid();
      const out = list.map((x) => walk(x, depth + 1));
      return join === 'and' ? { and: out } : { or: out };
    }
    if (++conditions > limits.conditions) throw new FilterInvalid();
    return 'timestamp' in f ? checkTimestampCondition(f) : checkPropertyCondition(props, f, formulaTypes);
  };
  return walk(raw, 0);
}

// ---------------------------------------------------------------------------------------------
// Matching

export type MatchCtx = {
  props: ReadonlyMap<string, PropertyDef>;
  tz: string;
  /** Today's day number in the viewer's zone. */
  today: number;
  week_start: WeekStart;
  me: string;
  /** Pages the viewer can see (QueryCtx.titles). */
  titles: ReadonlyMap<string, string>;
};

function specDay(spec: unknown, today: number): number | null {
  // A masked id (or anything not a relative day) is no day: the condition matches nothing.
  if (isObj(spec)) return (RELATIVE_DAYS as readonly unknown[]).includes(spec.relative) ? relativeDay(spec.relative as RelativeDay, today) : null;
  return isoDay(spec);
}

/** The days a relative period covers (inclusive). */
function period(condition: ConditionName, ctx: MatchCtx): [number, number] {
  const t = ctx.today;
  switch (condition) {
    case 'past_week': return [t - 7, t];
    case 'next_week': return [t, t + 7];
    case 'this_week': {
      const w = weekStartOf(t, ctx.week_start);
      return [w, w + 6];
    }
    case 'past_month': return [addMonths(t, -1), t];
    case 'this_month': return monthSpan(t);
    case 'next_month': return [t, addMonths(t, 1)];
    case 'past_year': return [addMonths(t, -12), t];
    case 'this_year': return yearSpan(t);
    default: return [t, addMonths(t, 12)]; // next_year
  }
}

/** Whether span `s`…`e` meets `condition` at point `x` (days, or instants in ms: the same order). */
function compare(s: number, e: number, condition: ConditionName, x: number): boolean {
  switch (condition) {
    case 'equals': return s <= x && x <= e;
    case 'before': return s < x;
    case 'on_or_before': return s <= x;
    case 'after': return e > x;
    default: return e >= x; // on_or_after
  }
}

/**
 * A condition's date value as an instant (a date-time, UTC without a zone) or a day; null when it is
 * neither (a masked id, a malformed value). An instant met by a cell without one (a day value)
 * reads as its day in the viewer's zone.
 */
function specPoint(spec: unknown, ctx: MatchCtx): { ms: number } | { day: number } | null {
  const ms = instantOf(spec);
  if (ms !== null) return { ms };
  const day = specDay(spec, ctx.today);
  return day === null ? null : { day };
}
const dayOfPoint = (p: { ms: number } | { day: number }, ctx: MatchCtx) => ('day' in p ? p.day : instantDay(p.ms, ctx.tz));

function matchDate(cell: Extract<Cell, { k: 'date' }>, condition: ConditionName, value: unknown, ctx: MatchCtx): boolean {
  const s = dayOfWall(cell.start);
  const e = dayOfWall(cell.end);
  if (condition === 'between') {
    const r = value as { start: unknown; end: unknown };
    const a = specPoint(r.start, ctx);
    const b = specPoint(r.end, ctx);
    if (a === null || b === null) return false;
    if (cell.at && 'ms' in a && 'ms' in b) return cell.at.start <= Math.max(a.ms, b.ms) && cell.at.end >= Math.min(a.ms, b.ms);
    const da = dayOfPoint(a, ctx);
    const db = dayOfPoint(b, ctx);
    return s <= Math.max(da, db) && e >= Math.min(da, db);
  }
  if (DATE_ONLY.has(condition) || condition === 'equals') {
    const x = specPoint(value, ctx);
    if (x === null) return false;
    if (cell.at && 'ms' in x) return compare(cell.at.start, cell.at.end, condition, x.ms);
    return compare(s, e, condition, dayOfPoint(x, ctx));
  }
  const [a, b] = period(condition, ctx);
  return s <= b && e >= a;
}

/** A condition ready to run: string values are folded once here, not per row. */
type Test = { condition: ConditionName; value: unknown; needle: string | null };
const prepare = (condition: ConditionName, value: unknown): Test => ({
  condition,
  value,
  needle: typeof value === 'string' ? normalizeForSearch(value) : null,
});

/** One run's memo: each text cell is folded at most once. */
type Run = { ctx: MatchCtx; folded: WeakMap<Cell, string> };

function foldedOf(cell: Extract<Cell, { k: 'text' }>, run: Run): string {
  let f = run.folded.get(cell);
  if (f === undefined) {
    f = normalizeForSearch(cell.v);
    run.folded.set(cell, f);
  }
  return f;
}

function matchText(folded: string, condition: ConditionName, needle: string | null): boolean {
  if (needle === null) return false;
  switch (condition) {
    case 'equals': return folded === needle;
    case 'contains': return folded.includes(needle);
    case 'starts_with': return folded.startsWith(needle);
    case 'ends_with': return folded.endsWith(needle);
    default: return false;
  }
}

function matchNumber(n: number, condition: ConditionName, value: unknown): boolean {
  if (!isNumber(value)) return false;
  switch (condition) {
    case 'equals': return n === value;
    case 'greater_than': return n > value;
    case 'greater_than_or_equal_to': return n >= value;
    case 'less_than': return n < value;
    case 'less_than_or_equal_to': return n <= value;
    default: return false;
  }
}

/** Whether `cell` meets a positive condition (no is_empty / negatives here). */
function meets(cell: Cell, condition: ConditionName, t: Test, run: Run, prop: PropertyDef | null): boolean {
  const { value } = t;
  const ctx = run.ctx;
  switch (cell.k) {
    case 'empty':
      // A text property reads an empty value as "": equals "" and contains "" hold.
      return prop !== null && familyOf(prop) === 'text' && matchText('', condition, t.needle);
    case 'text':
      if (DATE_ONLY.has(condition) || condition === 'between' || NUMBER_ONLY.has(condition)) return false;
      return matchText(foldedOf(cell, run), condition, t.needle);
    case 'number':
      return matchNumber(cell.v, condition, value);
    case 'date':
      return (DATE_CONDITIONS as readonly string[]).includes(condition) && matchDate(cell, condition, value, ctx);
    case 'bool':
      return condition === 'equals' && cell.v === value;
    case 'option': {
      if (condition !== 'equals' || typeof value !== 'string') return false;
      if (prop?.type === 'status' && value.startsWith('group:')) {
        const g = (prop.config as StatusConfig).groups.find((x) => x.id === value.slice(6));
        return g ? g.option_ids.includes(cell.v) : false;
      }
      return cell.v === value;
    }
    case 'ids': {
      if ((condition !== 'contains' && condition !== 'equals') || typeof value !== 'string') return false;
      const want = value === 'me' && cell.of === 'person' ? ctx.me : value;
      // A page the viewer cannot see never matches, so a filter cannot probe for it.
      return cell.v.includes(want) && (cell.of !== 'page' || ctx.titles.has(want));
    }
    case 'list':
      return cell.v.some((x) => meets(x, condition, t, run, null));
    default:
      return false; // files, groups: only is_empty / is_not_empty
  }
}

const NEGATIVE: Partial<Record<ConditionName, ConditionName>> = { does_not_equal: 'equals', does_not_contain: 'contains' };

/** Whether `cell` meets the prepared condition; `prop` is null for a list item or a timestamp. */
function test(cell: Cell, t: Test, run: Run, prop: PropertyDef | null): boolean {
  if (t.condition === 'is_empty') return isEmptyCell(cell);
  if (t.condition === 'is_not_empty') return !isEmptyCell(cell);
  const positive = NEGATIVE[t.condition];
  if (positive) return !meets(cell, positive, t, run, prop);
  return meets(cell, t.condition, t, run, prop);
}

/**
 * Compiles a checked filter for one run: string values are folded once, and each row's cells
 * (with their folded text) are built once per property however many conditions read them.
 */
export function compileFilter(f: Filter, ctx: MatchCtx): (row: QueryRow) => boolean {
  const run: Run = { ctx, folded: new WeakMap() };
  let row: QueryRow | null = null;
  let cells = new Map<string, Cell>();
  const cellFor = (key: string, make: (r: QueryRow) => Cell): Cell => {
    let c = cells.get(key);
    if (c === undefined) {
      c = make(row!);
      cells.set(key, c);
    }
    return c;
  };

  const build = (node: Filter): (() => boolean) => {
    if ('and' in node) {
      const parts = node.and.map(build);
      return () => parts.every((p) => p());
    }
    if ('or' in node) {
      const parts = node.or.map(build);
      return () => parts.some((p) => p());
    }
    if ('timestamp' in node) {
      const t = prepare(node.condition, node.value);
      const created = node.timestamp === 'created_time';
      // Property ids never start with NUL, so these keys cannot clash with one.
      const key = created ? '\u0000created' : '\u0000edited';
      return () => test(cellFor(key, (r) => instantCell(created ? r.created_at : r.edited_at, ctx.tz)), t, run, null);
    }
    const prop = ctx.props.get(node.property);
    if (!prop) return () => false;
    const cellOfRow = () => cellFor(prop.id, (r) => cellOf(prop, r, ctx.tz));
    if (node.rollup) {
      const { quantifier } = node.rollup;
      const t = prepare(node.rollup.condition, node.rollup.value);
      return () => {
        const cell = cellOfRow();
        const items = cell.k === 'list' ? cell.v.filter((x) => !isEmptyCell(x)) : [];
        const hit = (x: Cell) => test(x, t, run, null);
        // `every` needs at least one related value; `none` holds when there are none.
        if (quantifier === 'any') return items.some(hit);
        if (quantifier === 'every') return items.length > 0 && items.every(hit);
        return !items.some(hit);
      };
    }
    const t = prepare(node.condition, node.value);
    return () => test(cellOfRow(), t, run, prop);
  };

  const root = build(f);
  return (r) => {
    row = r;
    cells = new Map();
    return root();
  };
}
