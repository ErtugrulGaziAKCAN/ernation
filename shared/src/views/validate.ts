// Untrusted view JSON → FullView (normalizeView), and the views a schema change leaves behind
// (pruneViews). Filters, sorts and groups go through the query engine's own check (validateQuery),
// formula conditions and calculations by the formula's result type (P4-R53 M6, F9).
import { isNumberRollup, rollupResultType, type FType } from '../database/result-types';
import { charCount, isObj, MAX_DESCRIPTION_CHARS } from '../database/schema';
import { MAX_NAME_CHARS, MAX_TEXT_CHARS, OPTION_COLORS, ROLLUP_FUNCTIONS, type PropertyDef, type Schema, type SelectConfig } from '../database/types';
import { stripInvisible } from '../labels';
import { isDateLike as dateLikeProperty } from '../query/date-like';
import { validateQuery } from '../query/run';
import type { Filter, GroupBy } from '../query/types';
import { baseView, defaultChart, defaultForm, defaultGroupSettings, firstDateProperty, isWritable } from './defaults';
import {
  LOAD_LIMITS,
  MAX_FORM_QUESTIONS,
  MAX_VIEW_WIDTH,
  MIN_VIEW_WIDTH,
  SUB_ITEM_DISPLAYS,
  VIEW_TYPES,
  type CalcFunction,
  type CardPreview,
  type CardSize,
  type ChartSettings,
  type FormQuestion,
  type FormSettings,
  type FullView,
  type GroupSettings,
  type SubItemDisplay,
  type ViewType,
} from './types';

export type FormulaTypes = ReadonlyMap<string, FType>;
export type ViewCheck = { ok: true; view: FullView } | { ok: false; code: 'invalid_view'; params?: { field: string } };

const NOT_CALCULATIONS = new Set(['show_original', 'show_unique', 'count_per_group', 'percent_per_group']);
/** The functions that give one value (a chart's y, a board column's total, a column's calculation). */
export const CALC_FUNCTIONS = ROLLUP_FUNCTIONS.filter((f) => !NOT_CALCULATIONS.has(f)) as readonly CalcFunction[];
/** A status column's calculation may also count per status group (Notion's "Count per group", Plan 5 Task 5). */
export const PER_GROUP_CALC_FUNCTIONS = ['count_per_group', 'percent_per_group'] as const satisfies readonly CalcFunction[];
const PREVIEWS: readonly CardPreview[] = ['none', 'cover', 'content', 'files'];
const SIZES: readonly CardSize[] = ['small', 'medium', 'large'];
const CHART_KINDS: readonly ChartSettings['kind'][] = ['bar_v', 'bar_h', 'line', 'donut', 'number'];
const OPEN_IN = ['side', 'center', 'full'] as const;
const SCOPES = ['parents', 'parents_and_children', 'children'] as const;
const GROUP_SORTS = ['manual', 'ascending', 'descending'] as const;
/** A form's show_if reads the answer of one of these. */
const CHOICE_TYPES = new Set(['select', 'status', 'multi_select', 'checkbox']);
const MAX_ID_CHARS = 100;
/** Entries of a list setting (hidden, order, an any_of). */
const MAX_LIST = 1000;
/**
 * Keys in one group setting list (`hidden`, `manual`). A reader's view JSON is walked for hidden
 * page ids (worker views.ts) when such keys are ids, so they stay few (review M3).
 */
export const MAX_GROUP_KEYS = 200;
/**
 * Keys a stored group setting list may hold: a writer's own list is capped at MAX_GROUP_KEYS
 * before the stored keys they got masked come back (`ownGroupKeysField`, `keepUnseen`), so the
 * cap they meet never counts keys they cannot see (review M1); the restore stops at this bound.
 */
export const MAX_STORED_GROUP_KEYS = 2 * MAX_GROUP_KEYS;
/** A view icon: an emoji, `icon:…`, `file:…` or `url:…` (the page icon forms). */
const MAX_ICON_CHARS = 2048;

class Invalid extends Error {
  constructor(readonly field: string) {
    super(field);
  }
}
const bad = (field: string): never => {
  throw new Invalid(field);
};

const AS_FORMULA = { id: '', name: '', type: 'formula', config: { expression: '' } } as PropertyDef;

/** A rollup's result as calculations read it: a number, a date, or anything else (a list, per-group counts). */
function rollupKind(prop: Extract<PropertyDef, { type: 'rollup' }>): FType {
  if (isNumberRollup(prop)) return 'number';
  const fn = prop.config.function;
  return fn === 'earliest_date' || fn === 'latest_date' ? 'date' : 'text';
}

/**
 * A function a bottom calculation (or a chart's y, a board column's total) may use on `prop`; a
 * formula by its result type, a rollup by its result. `column`: a column's calculation, where a
 * status column also takes its per-group counts and a date or list rollup takes the functions of
 * its result (Notion: the date functions, or count, values, unique, empty); a chart's y and a board
 * total are one number, so only a number rollup gives them anything.
 */
export function calcAllowed(prop: PropertyDef | undefined, fn: unknown, types: FormulaTypes, opts: { column?: boolean } = {}): fn is CalcFunction {
  if (!prop) return false;
  if (opts.column && (PER_GROUP_CALC_FUNCTIONS as readonly unknown[]).includes(fn)) return prop.type === 'status';
  if (!(CALC_FUNCTIONS as readonly unknown[]).includes(fn)) return false;
  if (prop.type === 'rollup') {
    // A number rollup takes what a number formula takes (Task 7 review M9); a date or list rollup, a
    // column's calculation only (Task 5 review I3).
    const kind = rollupKind(prop);
    if (kind !== 'number' && !opts.column) return false;
    return rollupResultType(fn as CalcFunction, AS_FORMULA, kind) !== null;
  }
  return rollupResultType(fn as CalcFunction, prop, types.get(prop.id) ?? 'any') !== null;
}

/** A property a calendar can lay rows out by (query/date-like.ts, shared with the query's `range`); a view always knows its formulas' types. */
export function isDateLike(prop: PropertyDef | undefined, types: FormulaTypes): boolean {
  return dateLikeProperty(prop, types);
}

const text = (v: unknown, max: number, field: string): string => {
  if (typeof v !== 'string') return bad(field);
  const t = stripInvisible(v.normalize('NFC')).trim();
  return charCount(t) <= max ? t : bad(field);
};
const textOrNull = (v: unknown, max: number, field: string): string | null => (v === null || v === undefined ? null : text(v, max, field) || null);
const bool = (v: unknown, fallback: boolean, field: string): boolean => (v === undefined ? fallback : typeof v === 'boolean' ? v : bad(field));
const oneOf = <T>(v: unknown, list: readonly T[], fallback: T, field: string): T => (v === undefined ? fallback : list.includes(v as T) ? (v as T) : bad(field));
const obj = (v: unknown, field: string): Record<string, unknown> => (v === undefined || v === null ? {} : isObj(v) ? v : bad(field));

/** A list of distinct strings (each within MAX_TEXT_CHARS), `keep` deciding which stay. */
function strings(v: unknown, field: string, keep: (s: string) => boolean = () => true, max = MAX_LIST): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max) return bad(field);
  const out: string[] = [];
  for (const s of v) {
    if (typeof s !== 'string' || s.length > 2 * MAX_TEXT_CHARS) return bad(field);
    if (keep(s) && !out.includes(s)) out.push(s);
  }
  return out;
}

function groupSettings(v: unknown, field: string): GroupSettings {
  const d = defaultGroupSettings();
  const o = obj(v, field);
  return {
    hidden: strings(o.hidden, field, undefined, MAX_STORED_GROUP_KEYS),
    hide_empty: bool(o.hide_empty, d.hide_empty, field),
    sort: oneOf(o.sort, GROUP_SORTS, d.sort, field),
    manual: strings(o.manual, field, undefined, MAX_STORED_GROUP_KEYS),
    colored: bool(o.colored, d.colored, field),
  };
}

/**
 * The group setting (`group_settings`, `sub_group_settings`) of a writer's own view or patch whose
 * `hidden` or `manual` list holds more than MAX_STORED_GROUP_KEYS entries, or null (P5-R47: a writer may
 * send back every key they were shown, up to the stored maximum, so an owner can always resave). Checked before any
 * stored key comes back (review M1).
 */
export function ownGroupKeysField(view: Record<string, unknown>): 'group_settings' | 'sub_group_settings' | null {
  for (const field of ['group_settings', 'sub_group_settings'] as const) {
    const s = view[field];
    if (isObj(s) && [s.hidden, s.manual].some((list) => Array.isArray(list) && list.length > MAX_STORED_GROUP_KEYS)) return field;
  }
  return null;
}

/** A `{ fn, property }` (a chart's y, a board column's total): the function must fit the property. */
function calcRef(v: unknown, props: Map<string, PropertyDef>, types: FormulaTypes, field: string): { fn: CalcFunction; property: string } {
  if (!isObj(v) || typeof v.property !== 'string') return bad(field);
  const prop = props.get(v.property);
  return calcAllowed(prop, v.fn, types) ? { fn: v.fn as CalcFunction, property: v.property } : bad(field);
}

function filesProperty(v: unknown, props: Map<string, PropertyDef>, field: string): string | null {
  if (v === undefined || v === null) return null;
  return typeof v === 'string' && props.get(v)?.type === 'files' ? v : bad(field);
}

function form(v: unknown, schema: Schema, props: Map<string, PropertyDef>): FormSettings {
  const o = obj(v, 'form');
  const raw = o.questions === undefined ? defaultForm(schema).questions : o.questions;
  if (!Array.isArray(raw) || raw.length > MAX_FORM_QUESTIONS) return bad('form');
  const questions: FormQuestion[] = [];
  for (const q of raw) {
    if (!isObj(q) || typeof q.property !== 'string') return bad('form');
    const prop = props.get(q.property);
    // A question on a property that is gone (or no longer writable) leaves the form.
    if (!prop || !isWritable(prop) || questions.some((x) => x.property === q.property)) continue;
    let showIf: FormQuestion['show_if'] = null;
    if (q.show_if !== undefined && q.show_if !== null) {
      const s = q.show_if;
      if (!isObj(s) || typeof s.property !== 'string') return bad('form');
      const on = props.get(s.property);
      if (on) {
        // Only an earlier question whose answer is a choice.
        if (!CHOICE_TYPES.has(on.type) || !questions.some((x) => x.property === s.property)) return bad('form');
        const known = on.type === 'checkbox' ? new Set(['true', 'false']) : new Set((on.config as SelectConfig).options.map((x) => x.id));
        if (on.type === 'checkbox' && Array.isArray(s.any_of) && s.any_of.some((x) => !known.has(x as string))) return bad('form');
        const any = strings(s.any_of, 'form', (x) => known.has(x));
        // A condition listing no answer (its options deleted) is no condition (Task 8 re-review N1).
        showIf = any.length > 0 ? { property: s.property, any_of: any } : null;
      }
    }
    questions.push({
      property: q.property,
      label: textOrNull(q.label, MAX_NAME_CHARS, 'form'),
      description: textOrNull(q.description, MAX_DESCRIPTION_CHARS, 'form'),
      required: bool(q.required, false, 'form'),
      show_if: showIf,
    });
  }
  return {
    title: o.title === undefined ? '' : text(o.title, MAX_NAME_CHARS, 'form'),
    description: o.description === undefined ? '' : text(o.description, MAX_DESCRIPTION_CHARS, 'form'),
    questions,
    submit_label: textOrNull(o.submit_label, MAX_NAME_CHARS, 'form'),
    confirmation: textOrNull(o.confirmation, MAX_DESCRIPTION_CHARS, 'form'),
  };
}

function chart(v: unknown, props: Map<string, PropertyDef>, types: FormulaTypes): ChartSettings {
  const d = defaultChart();
  const o = obj(v, 'chart');
  return {
    kind: oneOf(o.kind, CHART_KINDS, d.kind, 'chart'),
    y: o.y === undefined ? d.y : calcRef(o.y, props, types, 'chart'),
    colors: oneOf(o.colors, ['auto', ...OPTION_COLORS] as const, d.colors, 'chart'),
    title: textOrNull(o.title, MAX_NAME_CHARS, 'chart'),
    data_labels: bool(o.data_labels, d.data_labels, 'chart'),
    hide_empty: bool(o.hide_empty, d.hide_empty, 'chart'),
    legend: bool(o.legend, d.legend, 'chart'),
  };
}

function build(schema: Schema, input: unknown, types: FormulaTypes): FullView {
  if (!isObj(input)) return bad('view');
  const props = new Map(schema.properties.map((p) => [p.id, p]));
  const known = (id: string) => props.has(id);
  if (typeof input.id !== 'string' || input.id.length < 1 || input.id.length > MAX_ID_CHARS) return bad('id');
  const name = text(input.name, MAX_NAME_CHARS, 'name');
  if (!(VIEW_TYPES as readonly unknown[]).includes(input.type)) return bad('type');
  const type = input.type as ViewType;
  const base = baseView(type, schema, { id: input.id, name });

  if (input.sub_items !== undefined && !(SCOPES as readonly unknown[]).includes(input.sub_items)) return bad('sub_items');
  const checked = validateQuery(schema, { filter: input.filter, sorts: input.sorts, group_by: input.group_by, sub_group_by: input.sub_group_by }, types);
  if (!checked.ok) return bad(checked.code === 'invalid_filter' ? 'filter' : checked.code === 'invalid_sort' ? 'sorts' : 'group_by');
  const q = checked.query;

  const widths: Record<string, number> = {};
  for (const [id, w] of Object.entries(obj(input.widths, 'widths'))) {
    if (typeof w !== 'number' || !Number.isFinite(w) || w < MIN_VIEW_WIDTH || w > MAX_VIEW_WIDTH) return bad('widths');
    if (known(id)) widths[id] = Math.round(w);
  }
  const calculations: Record<string, CalcFunction> = {};
  for (const [id, fn] of Object.entries(obj(input.calculations, 'calculations'))) if (calcAllowed(props.get(id), fn, types, { column: true })) calculations[id] = fn;

  const table = obj(input.table, 'table');
  const frozen = table.frozen === undefined ? base.table.frozen : Number.isInteger(table.frozen) && (table.frozen as number) >= 0 && (table.frozen as number) <= 5 ? (table.frozen as 0) : bad('table');
  const board = obj(input.board, 'board');
  const gallery = obj(input.gallery, 'gallery');
  const calendar = obj(input.calendar, 'calendar');
  let dateProperty = base.calendar.date_property;
  if (calendar.date_property !== undefined) {
    const d = calendar.date_property;
    dateProperty = d === null ? null : typeof d === 'string' && isDateLike(props.get(d), types) ? d : bad('calendar');
  }

  return {
    id: input.id,
    name,
    type,
    filter: (q.filter as Filter | undefined) ?? null,
    sorts: q.sorts ?? [],
    group_by: (q.group_by as GroupBy | undefined) ?? null,
    sub_group_by: (q.sub_group_by as GroupBy | undefined) ?? null,
    sub_items: (input.sub_items as FullView['sub_items'] | undefined) ?? base.sub_items,
    hidden: strings(input.hidden, 'hidden', known),
    widths,
    order: strings(input.order, 'order', known),
    open_in: oneOf(input.open_in, OPEN_IN, base.open_in, 'open_in'),
    icon: textOrNull(input.icon, MAX_ICON_CHARS, 'icon'),
    load_limit: input.load_limit === undefined || input.load_limit === null ? null : oneOf(input.load_limit, LOAD_LIMITS, 10, 'load_limit'),
    calculations,
    group_settings: groupSettings(input.group_settings, 'group_settings'),
    sub_group_settings: groupSettings(input.sub_group_settings, 'sub_group_settings'),
    table: {
      wrap: bool(table.wrap, base.table.wrap, 'table'),
      vertical_lines: bool(table.vertical_lines, base.table.vertical_lines, 'table'),
      frozen,
      sub_items: table.sub_items === undefined ? base.table.sub_items : (SUB_ITEM_DISPLAYS as readonly unknown[]).includes(table.sub_items) ? (table.sub_items as SubItemDisplay) : bad('table'),
      wrapped: strings(table.wrapped, 'table', known),
    },
    board: {
      preview: oneOf(board.preview, PREVIEWS, base.board.preview, 'board'),
      files_property: filesProperty(board.files_property, props, 'board'),
      size: oneOf(board.size, SIZES, base.board.size, 'board'),
      fit_image: bool(board.fit_image, base.board.fit_image, 'board'),
      column_calc: board.column_calc === undefined ? base.board.column_calc : board.column_calc === null ? null : calcRef(board.column_calc, props, types, 'board'),
    },
    gallery: {
      preview: oneOf(gallery.preview, PREVIEWS, base.gallery.preview, 'gallery'),
      files_property: filesProperty(gallery.files_property, props, 'gallery'),
      size: oneOf(gallery.size, SIZES, base.gallery.size, 'gallery'),
      fit_image: bool(gallery.fit_image, base.gallery.fit_image, 'gallery'),
      show_title: bool(gallery.show_title, base.gallery.show_title, 'gallery'),
    },
    calendar: {
      date_property: dateProperty,
      mode: oneOf(calendar.mode, ['month', 'week'] as const, base.calendar.mode, 'calendar'),
      show_weekends: bool(calendar.show_weekends, base.calendar.show_weekends, 'calendar'),
    },
    chart: input.chart === undefined || input.chart === null ? (type === 'chart' ? defaultChart() : null) : chart(input.chart, props, types),
    form: input.form === undefined || input.form === null ? (type === 'form' ? defaultForm(schema) : null) : form(input.form, schema, props),
    default_template:
      input.default_template === undefined || input.default_template === null
        ? null
        : typeof input.default_template === 'string' && TEMPLATE_ID.test(input.default_template)
          ? input.default_template
          : bad('default_template'),
  };
}

/** A view's default template: a page id (lowercase UUID v4; the DO checks it names a template of the database). */
const TEMPLATE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * An untrusted view as a FullView: every field Plan 4 rows lack gets its default (Plan 4 views load
 * unchanged); filter, sorts and groups must validate (`formulaTypes`: formula conditions by result
 * type); hidden, order, widths, calculations and form questions that name unknown properties are
 * dropped; widths are 32–2000 px; a calculation stays only where its function fits the property
 * (`ROLLUP_FUNCTIONS_BY_TYPE`; a formula by its result type, `rollupResultType`). Anything else that
 * does not fit → `invalid_view` with the field.
 */
export function normalizeView(schema: Schema, input: unknown, formulaTypes: FormulaTypes): ViewCheck {
  try {
    return { ok: true, view: build(schema, input, formulaTypes) };
  } catch (e) {
    if (e instanceof Invalid) return e.field === 'view' ? { ok: false, code: 'invalid_view' } : { ok: false, code: 'invalid_view', params: { field: e.field } };
    throw e;
  }
}

/** Every property id a view names (conditions, sorts, groups, columns, calculations, card, calendar, chart and form settings). */
export function propertiesOf(view: Partial<FullView>): Set<string> {
  const out = new Set<string>();
  const add = (v: unknown) => typeof v === 'string' && out.add(v);
  const walk = (f: unknown) => {
    if (!isObj(f)) return;
    for (const key of ['and', 'or'] as const) if (Array.isArray(f[key])) for (const k of f[key] as unknown[]) walk(k);
    add(f.property);
  };
  walk(view.filter);
  for (const s of Array.isArray(view.sorts) ? view.sorts : []) if (isObj(s)) add((s as { property?: unknown }).property);
  for (const g of [view.group_by, view.sub_group_by]) if (isObj(g)) add(g.property);
  for (const list of [view.hidden, view.order, isObj(view.table) ? view.table.wrapped : undefined]) if (Array.isArray(list)) list.forEach(add);
  for (const m of [view.widths, view.calculations]) if (isObj(m)) Object.keys(m).forEach(add);
  if (isObj(view.board)) {
    add(view.board.files_property);
    if (isObj(view.board.column_calc)) add(view.board.column_calc.property);
  }
  if (isObj(view.gallery)) add(view.gallery.files_property);
  if (isObj(view.calendar)) add(view.calendar.date_property);
  if (isObj(view.chart) && isObj(view.chart.y)) add(view.chart.y.property);
  if (isObj(view.form) && Array.isArray(view.form.questions)) {
    for (const q of view.form.questions) {
      if (!isObj(q)) continue;
      add(q.property);
      if (isObj(q.show_if)) add(q.show_if.property);
    }
  }
  return out;
}

/**
 * The views after a schema change (Plan 4's cleanView rule, F9): only a view naming a property of
 * `changed`, a formula or a property that is gone is re-checked; its filter conditions, sorts and
 * groups on such properties stay only while they still validate (formulas by result type), a
 * deleted property leaves its columns, calculations and form questions, and card, calendar and
 * chart settings that no longer fit fall back to their defaults. Other views come back as they were
 * (the same objects); fields a view lacks (a Plan 4 view) stay absent.
 */
export function pruneViews(schema: Schema, views: FullView[], opts: { changed: ReadonlySet<string>; formulaTypes: FormulaTypes }): FullView[] {
  const props = new Map(schema.properties.map((p) => [p.id, p]));
  const formulas = new Set(schema.properties.filter((p) => p.type === 'formula').map((p) => p.id));
  const suspect = (id: unknown) => typeof id === 'string' && (opts.changed.has(id) || formulas.has(id) || !props.has(id));
  return views.map((v) => (isObj(v) && [...propertiesOf(v)].some(suspect) ? pruneView(schema, props, v, suspect, opts.formulaTypes) : v));
}

function pruneView(schema: Schema, props: Map<string, PropertyDef>, view: FullView, suspect: (id: unknown) => boolean, types: FormulaTypes): FullView {
  const fits = (q: Record<string, unknown>) => validateQuery(schema, q, types).ok;
  const prune = (f: unknown): Filter | null => {
    if (!isObj(f)) return null;
    for (const key of ['and', 'or'] as const) {
      if (Array.isArray(f[key])) {
        const kids = (f[key] as unknown[]).map(prune).filter((k): k is Filter => k !== null);
        return kids.length > 0 ? ({ [key]: kids } as Filter) : null;
      }
    }
    return suspect(f.property) && !fits({ filter: f }) ? null : (f as Filter);
  };
  const out: FullView = { ...view };
  if (view.filter !== null && view.filter !== undefined) out.filter = prune(view.filter);
  if (Array.isArray(view.sorts)) out.sorts = view.sorts.filter((s) => !(isObj(s) && suspect((s as { property?: unknown }).property) && !fits({ sorts: [s] })));
  const groupFits = (g: GroupBy | null | undefined) => !g || !isObj(g) || !suspect(g.property) || fits({ group_by: g });
  let group = groupFits(view.group_by) ? view.group_by ?? null : null;
  let sub = groupFits(view.sub_group_by) ? view.sub_group_by ?? null : null;
  let groupSettings = view.group_settings;
  let subSettings = view.sub_group_settings;
  if (view.group_by && !group) groupSettings = defaultGroupSettings();
  if (view.sub_group_by && !sub) subSettings = defaultGroupSettings();
  if (!group && sub) [group, sub, groupSettings, subSettings] = [sub, null, subSettings, defaultGroupSettings()];
  out.group_by = group;
  out.sub_group_by = sub;
  if (view.group_settings !== undefined) out.group_settings = groupSettings!;
  if (view.sub_group_settings !== undefined) out.sub_group_settings = subSettings!;

  const gone = (id: string) => !props.has(id);
  if (Array.isArray(view.hidden)) out.hidden = view.hidden.filter((id) => !gone(id));
  if (Array.isArray(view.order)) out.order = view.order.filter((id) => !gone(id));
  if (isObj(view.table) && Array.isArray(view.table.wrapped)) out.table = { ...view.table, wrapped: view.table.wrapped.filter((id) => !gone(id)) };
  if (isObj(view.widths)) out.widths = Object.fromEntries(Object.entries(view.widths).filter(([id]) => !gone(id)));
  if (isObj(view.calculations)) {
    out.calculations = Object.fromEntries(Object.entries(view.calculations).filter(([id, fn]) => !gone(id) && (!suspect(id) || calcAllowed(props.get(id), fn, types, { column: true }))));
  }
  const ref = (r: { fn: CalcFunction; property: string } | null) => (r && suspect(r.property) && !calcAllowed(props.get(r.property), r.fn, types) ? defaultChart().y : r);
  const files = (id: string | null) => (id !== null && props.get(id)?.type !== 'files' ? null : id);
  if (isObj(view.board)) out.board = { ...view.board, files_property: files(view.board.files_property ?? null), column_calc: ref(view.board.column_calc ?? null) };
  if (isObj(view.gallery)) out.gallery = { ...view.gallery, files_property: files(view.gallery.files_property ?? null) };
  if (isObj(view.calendar)) {
    const d = view.calendar.date_property ?? null;
    out.calendar = { ...view.calendar, date_property: d !== null && suspect(d) && !isDateLike(props.get(d), types) ? firstDateProperty(schema) : d };
  }
  if (isObj(view.chart)) out.chart = { ...view.chart, y: ref(view.chart.y) ?? defaultChart().y };
  if (isObj(view.form) && Array.isArray(view.form.questions)) {
    const kept: FormQuestion[] = [];
    for (const q of view.form.questions) {
      const prop = props.get(q.property);
      if (!prop || !isWritable(prop)) continue;
      let showIf = q.show_if;
      if (showIf) {
        const on = props.get(showIf.property);
        if (!on || !CHOICE_TYPES.has(on.type) || !kept.some((x) => x.property === showIf!.property)) showIf = null;
        else if (on.type !== 'checkbox') {
          const ids = new Set((on.config as SelectConfig).options.map((o) => o.id));
          const any = showIf.any_of.filter((x) => ids.has(x));
          // Every option it listed is gone: the question has no condition left (Task 8 re-review N1).
          showIf = any.length > 0 ? { ...showIf, any_of: any } : null;
        }
      }
      kept.push(showIf === q.show_if ? q : { ...q, show_if: showIf });
    }
    out.form = { ...view.form, questions: kept };
  }
  return out;
}

/**
 * What of a stored form still validates (Task 8 review M5): each text that passes (else its
 * default) and each question that passes after the ones kept before it, in order. Never the
 * default form's questions: a submission must not answer properties the owner never asked.
 */
function salvageForm(schema: Schema, v: unknown): FormSettings {
  const props = new Map(schema.properties.map((p) => [p.id, p]));
  const o = isObj(v) ? v : {};
  const attempt = (x: Record<string, unknown>): FormSettings | null => {
    try {
      return form(x, schema, props);
    } catch (e) {
      if (e instanceof Invalid) return null;
      throw e;
    }
  };
  const base: Record<string, unknown> = { questions: [] };
  for (const k of ['title', 'description', 'submit_label', 'confirmation']) if (attempt({ ...base, [k]: o[k] })) base[k] = o[k];
  const kept: unknown[] = [];
  for (const q of Array.isArray(o.questions) ? o.questions.slice(0, MAX_FORM_QUESTIONS) : []) if (attempt({ ...base, questions: [...kept, q] })) kept.push(q);
  return attempt({ ...base, questions: kept })!;
}

/** The input fields a failing `field` stands for: dropping them lets the view take their defaults. */
const FIELD_KEYS: Record<string, string[]> = { group_by: ['group_by', 'sub_group_by'] };

/**
 * A stored view set as FullViews (the Workspace DO before it applies view ops): each view
 * normalized; one that no longer validates is pruned as if every property had changed, then each
 * setting that still fails is reset to its default, the rest kept (its filter and sorts stay while
 * they validate; review M4); a form keeps what of it still validates (Task 8 review M5). Every reset is logged (`VIEW_FIELD_RESET`). A view with no usable id
 * or type is left out (logged `VIEW_DROPPED`).
 */
export function normalizeStoredViews(schema: Schema, raw: unknown, types: FormulaTypes): FullView[] {
  const out: FullView[] = [];
  const everything = new Set(schema.properties.map((p) => p.id));
  for (const v of Array.isArray(raw) ? raw : []) {
    let r = normalizeView(schema, v, types);
    if (!r.ok && isObj(v)) {
      let input: Record<string, unknown> = pruneViews(schema, [v as FullView], { changed: everything, formulaTypes: types })[0] as Record<string, unknown>;
      r = normalizeView(schema, input, types);
      for (let tries = 0; !r.ok && tries < 30; tries++) {
        const field = r.params?.field;
        if (field === undefined || field === 'id' || field === 'type' || field === 'view') break;
        console.warn(JSON.stringify({ event: 'VIEW_FIELD_RESET', view: input.id, field }));
        input = { ...input };
        if (field === 'name') input.name = '';
        // A form keeps the questions that still validate, never the default form's (review M5).
        else if (field === 'form') input.form = salvageForm(schema, input.form);
        else for (const k of FIELD_KEYS[field] ?? [field]) delete input[k];
        r = normalizeView(schema, input, types);
      }
    }
    if (r.ok) out.push(r.view);
    else console.warn(JSON.stringify({ event: 'VIEW_DROPPED', view: isObj(v) && typeof v.id === 'string' ? v.id.slice(0, MAX_ID_CHARS) : null }));
  }
  return out;
}
