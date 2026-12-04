// Notion filters and sorts (a data source query, a view's settings; Plan 7 Task 2) ↔ Plan 4's
// query model. Property filters name a property by name or id and its type key
// (`{ property, number: { greater_than: 3 } }`); conditions map 1:1, `is_empty: true` and the
// relative periods' `{}` drop their value; options are named (an unknown name matches nothing);
// a status also takes Notion's group names. A masked id (`{"$hidden": n}`, P5-R41/R61) passes
// through the value slot both ways, a documented non-Notion object (P7-R22/F15). Date values with
// a time and a zone are instants (P7-R10/F3).
import { isObj } from '../database/schema';
import { STATUS_GROUPS, type PropertyDef, type PropertyType, type Schema, type StatusConfig, type StatusGroupId } from '../database/types';
import { checkFilter, FilterInvalid, isHiddenValue, rollupKind, type FormulaTypes } from '../query/filter';
import { checkSort, SortInvalid } from '../query/sort';
import {
  CHECKBOX_CONDITIONS,
  DATE_CONDITIONS,
  MAX_CONDITIONS,
  MAX_FILTER_DEPTH,
  MAX_FILTER_GROUPS,
  MAX_SORTS,
  NUMBER_CONDITIONS,
  TEXT_CONDITIONS,
  type ConditionName,
  type Filter,
  type PropertyCondition,
  type Sort,
} from '../query/types';
import { uuidOf } from './ids';
import { notionType, STATUS_GROUP_NAMES } from './properties';

/** Nested and/or groups Notion takes: a group may hold groups, which hold only conditions. */
export const MAX_NOTION_FILTER_DEPTH = 2;

/** Conditions whose Notion value is `true` (empty checks) or `{}` (relative periods). */
const EMPTY_CHECKS: ReadonlySet<string> = new Set(['is_empty', 'is_not_empty']);
const PERIODS: ReadonlySet<string> = new Set(['past_week', 'this_week', 'next_week', 'past_month', 'this_month', 'next_month', 'past_year', 'this_year', 'next_year']);
const ALL_CONDITIONS: ReadonlySet<string> = new Set<string>([
  'equals', 'does_not_equal', 'contains', 'does_not_contain', 'starts_with', 'ends_with', 'greater_than', 'greater_than_or_equal_to', 'less_than',
  'less_than_or_equal_to', ...DATE_CONDITIONS,
]);
const DATE_ONLY: ReadonlySet<string> = new Set(['before', 'after', 'on_or_before', 'on_or_after', 'between', ...PERIODS]);
const NUMBER_ONLY: ReadonlySet<string> = new Set(['greater_than', 'greater_than_or_equal_to', 'less_than', 'less_than_or_equal_to']);

/** The filter type keys a property of each type takes (Notion's, plus `rich_text` for text-like types). */
const TYPE_KEYS: Record<PropertyType, readonly string[]> = {
  title: ['title', 'rich_text'],
  rich_text: ['rich_text'],
  url: ['url', 'rich_text'],
  email: ['email', 'rich_text'],
  phone: ['phone_number', 'rich_text'],
  place: ['rich_text'],
  number: ['number'],
  checkbox: ['checkbox'],
  select: ['select'],
  multi_select: ['multi_select'],
  status: ['status'],
  date: ['date'],
  people: ['people'],
  files: ['files'],
  relation: ['relation'],
  formula: ['formula'],
  rollup: ['rollup'],
  unique_id: ['unique_id'],
  created_time: ['created_time', 'date'],
  last_edited_time: ['last_edited_time', 'date'],
  created_by: ['created_by', 'people'],
  last_edited_by: ['last_edited_by', 'people'],
};
const FORMULA_KEYS = ['string', 'number', 'checkbox', 'date'] as const;
/** The conditions each formula sub-key takes (Notion's: a string formula has no greater_than). */
const FORMULA_CONDITIONS: Record<(typeof FORMULA_KEYS)[number], readonly string[]> = {
  string: TEXT_CONDITIONS,
  number: NUMBER_CONDITIONS,
  checkbox: CHECKBOX_CONDITIONS,
  date: DATE_CONDITIONS,
};
/** A formula result type's sub-key. */
const FORMULA_KEY: Record<string, (typeof FORMULA_KEYS)[number]> = { number: 'number', boolean: 'checkbox', date: 'date', text: 'string' };
const ROLLUP_QUANTIFIERS = ['any', 'every', 'none'] as const;
/** Item type keys inside a rollup quantifier (`rollup: { any: { <key>: {...} } }`). */
const ITEM_KEYS: ReadonlySet<string> = new Set(['rich_text', 'title', 'number', 'checkbox', 'date', 'select', 'multi_select', 'status', 'people', 'relation', 'files', 'url', 'email', 'phone_number', 'unique_id', 'string']);

class Refused extends Error {
  constructor(readonly property?: string) {
    super('invalid_filter');
  }
}

export type NotionFilterResult = { ok: true; filter: Filter } | { ok: false; code: 'invalid_filter'; params?: { property?: string } };

/** The only key of `o`, or null. */
function onlyKey(o: unknown): string | null {
  if (!isObj(o)) return null;
  const keys = Object.keys(o);
  return keys.length === 1 ? keys[0]! : null;
}

/** `{ <condition>: value }` → Plan 4's condition and value (none for empty checks and periods). */
function condition(raw: unknown, refuse: () => never): { condition: ConditionName; value?: unknown } {
  const name = onlyKey(raw) ?? refuse();
  if (!ALL_CONDITIONS.has(name)) refuse();
  const v = (raw as Record<string, unknown>)[name];
  if (EMPTY_CHECKS.has(name)) return v === true ? { condition: name as ConditionName } : refuse();
  if (PERIODS.has(name)) return isObj(v) && Object.keys(v).length === 0 ? { condition: name as ConditionName } : refuse();
  return { condition: name as ConditionName, value: v };
}

/** The property a filter or sort names, by id first, then by name. */
function propertyOf(schema: Schema, ref: unknown): PropertyDef | null {
  if (typeof ref !== 'string') return null;
  return schema.properties.find((p) => p.id === ref) ?? schema.properties.find((p) => p.name === ref) ?? null;
}

/** A value of an option property: a name → its id ('' for an unknown name: no option has it, so it matches nothing). */
function optionValue(prop: PropertyDef, v: unknown, refuse: () => never): unknown {
  if (isHiddenValue(v) || v === undefined) return v;
  if (typeof v !== 'string') return refuse();
  const opts = (prop.config as { options: { id: string; name: string }[] }).options;
  const byName = opts.find((o) => o.name === v);
  if (byName) return byName.id;
  if (prop.type === 'status') {
    const group = (Object.entries(STATUS_GROUP_NAMES) as [StatusGroupId, string][]).find(([, n]) => n === v)?.[0];
    if (group) return `group:${group}`;
  }
  return '';
}

/** A people or relation value: a UUID, lower-case dashed (`me` is not Notion's). */
function idValue(v: unknown, refuse: () => never): unknown {
  if (isHiddenValue(v) || v === undefined) return v;
  return uuidOf(v) ?? refuse();
}

function propertyCondition(schema: Schema, raw: Record<string, unknown>, formulaTypes?: FormulaTypes): PropertyCondition {
  const ref = raw.property;
  const refuse = (): never => {
    throw new Refused(typeof ref === 'string' ? ref : undefined);
  };
  const prop = propertyOf(schema, ref) ?? refuse();
  const keys = Object.keys(raw).filter((k) => k !== 'property');
  if (keys.length !== 1 || !TYPE_KEYS[prop.type].includes(keys[0]!)) refuse();
  const body = raw[keys[0]!];
  switch (prop.type) {
    case 'select':
    case 'status':
    case 'multi_select': {
      const c = condition(body, refuse);
      return { property: prop.id, ...c, ...(c.value === undefined ? {} : { value: optionValue(prop, c.value, refuse) }) };
    }
    case 'people':
    case 'relation':
    case 'created_by':
    case 'last_edited_by': {
      const c = condition(body, refuse);
      return { property: prop.id, ...c, ...(c.value === undefined ? {} : { value: idValue(c.value, refuse) }) };
    }
    case 'formula': {
      const sub = onlyKey(body) as (typeof FORMULA_KEYS)[number] | null;
      if (!sub || !(FORMULA_KEYS as readonly string[]).includes(sub)) return refuse();
      // The sub-key names the result type: its conditions only, and the formula's own type when known.
      const t = formulaTypes?.get(prop.id);
      if (typeof t === 'string' && FORMULA_KEY[t] && FORMULA_KEY[t] !== sub) refuse();
      const c = condition((body as Record<string, unknown>)[sub], refuse);
      if (!FORMULA_CONDITIONS[sub].includes(c.condition)) refuse();
      return { property: prop.id, ...c };
    }
    case 'rollup': {
      const sub = onlyKey(body) ?? refuse();
      const inner = (body as Record<string, unknown>)[sub];
      if ((ROLLUP_QUANTIFIERS as readonly string[]).includes(sub)) {
        const item = onlyKey(inner);
        if (!item || !ITEM_KEYS.has(item)) refuse();
        const c = condition((inner as Record<string, unknown>)[item!], refuse);
        return { property: prop.id, condition: c.condition, rollup: { quantifier: sub as 'any' | 'every' | 'none', ...c } };
      }
      if (sub !== 'number' && sub !== 'date') refuse();
      return { property: prop.id, ...condition(inner, refuse) };
    }
    default:
      return { property: prop.id, ...condition(body, refuse) };
  }
}

function walk(schema: Schema, f: unknown, depth: number, formulaTypes?: FormulaTypes): Filter {
  if (!isObj(f)) throw new Refused();
  const join = 'and' in f ? 'and' : 'or' in f ? 'or' : null;
  if (join) {
    const list = f[join];
    if (depth >= MAX_NOTION_FILTER_DEPTH || Object.keys(f).length !== 1 || !Array.isArray(list)) throw new Refused();
    const out = list.map((x) => walk(schema, x, depth + 1, formulaTypes));
    return join === 'and' ? { and: out } : { or: out };
  }
  if ('timestamp' in f) {
    const ts = f.timestamp;
    if ((ts !== 'created_time' && ts !== 'last_edited_time') || Object.keys(f).length !== 2) throw new Refused();
    const c = condition(f[ts], () => {
      throw new Refused();
    });
    return { timestamp: ts, ...(c as { condition: (typeof DATE_CONDITIONS)[number]; value?: unknown }) };
  }
  return propertyCondition(schema, f, formulaTypes);
}

/**
 * A Notion filter → a Plan 4 filter over `schema`, checked as validateQuery checks one (its
 * values, the conditions each type takes, Plan 4's caps); at most two nested groups (Notion's).
 * With `formulaTypes`, a formula condition must fit the formula's result type.
 */
export function fromNotionFilter(schema: Schema, f: unknown, opts: { formulaTypes?: FormulaTypes } = {}): NotionFilterResult {
  try {
    const filter = walk(schema, f, 0, opts.formulaTypes);
    const props = new Map(schema.properties.map((p) => [p.id, p]));
    try {
      return { ok: true, filter: checkFilter(props, filter, { depth: MAX_FILTER_DEPTH, conditions: MAX_CONDITIONS, groups: MAX_FILTER_GROUPS }, opts.formulaTypes) };
    } catch (e) {
      if (!(e instanceof FilterInvalid)) throw e;
      // Named as the caller named it: the property's name.
      const name = e.property === undefined ? undefined : props.get(e.property)?.name ?? e.property;
      return name === undefined ? { ok: false, code: 'invalid_filter' } : { ok: false, code: 'invalid_filter', params: { property: name } };
    }
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    return e.property === undefined ? { ok: false, code: 'invalid_filter' } : { ok: false, code: 'invalid_filter', params: { property: e.property } };
  }
}

/** A Plan 4 condition's Notion `{ <condition>: value }`. */
function notionCondition(condition: ConditionName, value: unknown): Record<string, unknown> {
  if (EMPTY_CHECKS.has(condition)) return { [condition]: true };
  if (PERIODS.has(condition)) return { [condition]: {} };
  return { [condition]: value };
}

/** An option id → its name; a status group → Notion's group name; an id no option has → '' (matches nothing either way). */
function optionName(prop: PropertyDef, v: unknown): unknown {
  if (typeof v !== 'string') return v;
  if (prop.type === 'status' && v.startsWith('group:')) {
    const g = v.slice(6) as StatusGroupId;
    return (STATUS_GROUPS as readonly string[]).includes(g) ? STATUS_GROUP_NAMES[g] : '';
  }
  return (prop.config as StatusConfig).options.find((o) => o.id === v)?.name ?? '';
}

/** The Notion sub-type key of a value a formula or a rollup item is compared with. */
function valueKey(condition: ConditionName, value: unknown, known?: string): string {
  if (known) return known;
  if (typeof value === 'number' || NUMBER_ONLY.has(condition)) return 'number';
  if (typeof value === 'boolean') return 'checkbox';
  if (DATE_ONLY.has(condition) || (isObj(value) && 'relative' in value)) return 'date';
  return 'string';
}

/** The filter key of a rollup's related values, by the target property's type. */
function itemKey(target: PropertyDef | null | undefined): string | undefined {
  if (!target) return undefined;
  switch (target.type) {
    case 'formula':
      return undefined;
    case 'place':
      return 'rich_text';
    case 'created_time':
    case 'last_edited_time':
      return 'date';
    case 'created_by':
    case 'last_edited_by':
      return 'people';
    default:
      return notionType(target.type);
  }
}

/** The property a rollup reads on the related rows, when `schemaOf` gives the related schema. */
function rollupTarget(schema: Schema, prop: Extract<PropertyDef, { type: 'rollup' }>, schemaOf?: (db: string) => Schema | null): PropertyDef | null {
  const relation = schema.properties.find((p) => p.id === prop.config.relation);
  const db = relation?.type === 'relation' ? (relation.config.target as string | null) : null;
  return db === null ? null : schemaOf?.(db)?.properties.find((p) => p.id === prop.config.target) ?? null;
}

export type ToNotionFilterOptions = { formulaTypes?: FormulaTypes; schemaOf?(dbId: string): Schema | null };

/**
 * A Plan 4 filter → Notion's (a view's filter, Task 7): property ids, option and group names, a
 * masked value as `{"$hidden": n}`. Formula sub-keys come from `opts.formulaTypes`, a rollup's
 * item key from its target property (`opts.schemaOf`), else from the value. A condition on a
 * property the schema no longer has matches nothing, as in Plan 4: it is written as an empty `or`.
 */
export function toNotionFilter(schema: Schema, filter: Filter, opts: ToNotionFilterOptions = {}): Record<string, unknown> {
  if ('and' in filter) return { and: filter.and.map((f) => toNotionFilter(schema, f, opts)) };
  if ('or' in filter) return { or: filter.or.map((f) => toNotionFilter(schema, f, opts)) };
  if ('timestamp' in filter) return { timestamp: filter.timestamp, [filter.timestamp]: notionCondition(filter.condition, filter.value) };
  const prop = schema.properties.find((p) => p.id === filter.property);
  if (!prop) return { or: [] };
  const key = notionType(prop.type) === 'place' ? 'rich_text' : notionType(prop.type);
  const out = (body: unknown) => ({ property: prop.id, [key]: body });
  switch (prop.type) {
    case 'select':
    case 'status':
    case 'multi_select':
      return out(notionCondition(filter.condition, optionName(prop, filter.value)));
    case 'formula': {
      const t = opts.formulaTypes?.get(prop.id);
      const sub = valueKey(filter.condition, filter.value, typeof t === 'string' ? FORMULA_KEY[t] : undefined);
      return out({ [sub]: notionCondition(filter.condition, filter.value) });
    }
    case 'rollup': {
      if (filter.rollup) {
        const { quantifier, condition, value } = filter.rollup;
        const item = valueKey(condition, value, itemKey(rollupTarget(schema, prop, opts.schemaOf)));
        return out({ [quantifier]: { [item === 'string' ? 'rich_text' : item]: notionCondition(condition, value) } });
      }
      return out({ [rollupKind(prop) === 'date' ? 'date' : 'number']: notionCondition(filter.condition, filter.value) });
    }
    default:
      return out(notionCondition(filter.condition, filter.value));
  }
}

export type NotionSortsResult = { ok: true; sorts: Sort[] } | { ok: false; code: 'invalid_sort' };

/** Notion sorts (`[{ property: <name|id>, direction } | { timestamp, direction }]`) → Plan 4 sorts, checked as validateQuery checks them. */
export function fromNotionSorts(schema: Schema, sorts: unknown): NotionSortsResult {
  if (!Array.isArray(sorts) || sorts.length > MAX_SORTS) return { ok: false, code: 'invalid_sort' };
  const props = new Map(schema.properties.map((p) => [p.id, p]));
  try {
    return {
      ok: true,
      sorts: sorts.map((s) => {
        if (isObj(s) && 'property' in s && !('timestamp' in s)) {
          const prop = propertyOf(schema, s.property);
          if (!prop) throw new SortInvalid();
          return checkSort(props, { property: prop.id, direction: s.direction });
        }
        return checkSort(props, s);
      }),
    };
  } catch (e) {
    if (e instanceof SortInvalid) return { ok: false, code: 'invalid_sort' };
    throw e;
  }
}

/** Plan 4 sorts → Notion's (property ids). */
export function toNotionSorts(_schema: Schema, sorts: Sort[]): Record<string, unknown>[] {
  return sorts.map((s) => ('timestamp' in s ? { timestamp: s.timestamp, direction: s.direction } : { property: s.property, direction: s.direction }));
}
