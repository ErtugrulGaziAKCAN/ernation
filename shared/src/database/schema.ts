// Untrusted schema JSON (REST, MCP, the DO's schema ops) -> Schema: unknown config keys are
// dropped, missing ones get their defaults, and the limits and naming rules of spec §4 hold.
import type { ErrorCode, ErrorParams } from '../errors';
import { cleanLabel, stripInvisible } from '../labels';
import { isGrantLevel, type GrantLevel } from '../permissions';
import { ROLLUP_FUNCTIONS_BY_TYPE } from './result-types';
import {
  DATE_FORMATS,
  MAX_NAME_CHARS,
  MAX_OPTIONS,
  MAX_PROPERTIES,
  MAX_TEXT_CHARS,
  NOTION_CURRENCIES,
  OPTION_COLORS,
  PEOPLE_NOTIFY,
  PROPERTY_TYPES,
  ROLLUP_FUNCTIONS,
  STATUS_GROUPS,
  type DateConfig,
  type NumberConfig,
  type Option,
  type OptionColor,
  type PeopleNotify,
  type PropertyDef,
  type PropertyType,
  type RelationConfig,
  type RollupFunction,
  type Schema,
  type StatusConfig,
  type StatusGroupId,
} from './types';

export const MAX_ID_CHARS = 64;
export const MAX_DESCRIPTION_CHARS = 2000;
/**
 * A unique ID prefix (P7-R78, Notion's characters): capital ASCII letters, digits and hyphens, at
 * most 10, a letter first and no hyphen last (`ABC-DEF` → `ABC-DEF-12`). A letter first (P7-R92)
 * keeps dates and numbers (`2026-11-19`) from ever reading as a row's address.
 */
export const UNIQUE_ID_PREFIX = /^[A-Z](?:[A-Z0-9-]{0,8}[A-Z0-9])?$/;
/**
 * A row's address `PREFIX-n` in any case: the prefix as UNIQUE_ID_PREFIX allows it (case aside),
 * the number after the last hyphen (a number holds none, so the split is unambiguous).
 */
export const ROW_ADDRESS = /^([A-Za-z](?:[A-Za-z0-9-]{0,8}[A-Za-z0-9])?)-(\d{1,15})$/;

export type SchemaResult = { ok: true; schema: Schema } | { ok: false; code: ErrorCode; params?: ErrorParams };

class Refusal extends Error {
  constructor(readonly code: ErrorCode, readonly params?: ErrorParams) {
    super(code);
  }
}
function refuse(code: ErrorCode, params?: ErrorParams): never {
  throw new Refusal(code, params);
}
function invalid(): never {
  return refuse('invalid_schema');
}

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Length in code points (an emoji counts once). */
export function charCount(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) i++;
    n++;
  }
  return n;
}

/** The first `max` code points of `s`. */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  let out = '';
  let n = 0;
  for (const ch of s) {
    if (n++ === max) break;
    out += ch;
  }
  return out;
}

/**
 * A property or option name: any Unicode, NFC, invisible characters dropped, trimmed, 1–200
 * characters (the Worker's cleanLabel rule); null otherwise.
 */
export function cleanName(v: unknown): string | null {
  return cleanLabel(typeof v === 'string' ? v.normalize('NFC') : v, MAX_NAME_CHARS);
}

/** Text as a name: like cleanName, but cut to 200 characters instead of refused ('' when nothing is left). */
export function nameOf(text: string): string {
  return clip(stripInvisible(text.normalize('NFC')).trim(), MAX_NAME_CHARS).trim();
}

/** Case-insensitive comparison form, not locale-sensitive: İ, I, ı and i are one letter. */
export const foldCase = (s: string) => s.normalize('NFC').replace(/[İIı]/g, 'i').toLowerCase();

/** A new property or option id: 8 random characters [a-z0-9]. */
export function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let s = '';
  for (const b of bytes) s += '0123456789abcdefghijklmnopqrstuvwxyz'[b % 36];
  return s;
}

// Ids are keys of `pages.props`: never a key every object already has (`__proto__`, `constructor`, …).
const isId = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_CHARS && !(v in Object.prototype) && v !== 'prototype';
const isOptionColor = (v: unknown): v is OptionColor => (OPTION_COLORS as readonly unknown[]).includes(v);

let currencies: ReadonlySet<string> | null | undefined;
/** ISO 4217 codes this runtime's Intl formats (null: the runtime cannot list them). */
function supportedCurrencies(): ReadonlySet<string> | null {
  if (currencies === undefined) {
    const list = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    currencies = list ? new Set(list('currency')) : null;
  }
  return currencies;
}

export function isNumberFormat(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  if (v === 'number' || v === 'number_with_commas' || v === 'percent' || Object.hasOwn(NOTION_CURRENCIES, v)) return true;
  if (!/^[A-Z]{3}$/.test(v)) return false;
  return supportedCurrencies()?.has(v) ?? true;
}

function configObj(v: unknown): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  return isObj(v) ? v : invalid();
}

function pick<T>(v: unknown, d: T, ok: (v: unknown) => boolean): T {
  if (v === undefined) return d;
  return ok(v) ? (v as T) : invalid();
}

function dateConfig(c: Record<string, unknown>): DateConfig {
  return {
    date_format: pick(c.date_format, 'full', (v) => (DATE_FORMATS as readonly unknown[]).includes(v)),
    time_format: pick(c.time_format, '24', (v) => v === '12' || v === '24'),
  };
}

function numberConfig(c: Record<string, unknown>): NumberConfig {
  return {
    format: pick(c.format, 'number', isNumberFormat),
    decimals: pick(c.decimals, null, (v) => v === null || (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 10)),
    show_as: pick(c.show_as, 'number', (v) => v === 'number' || v === 'bar' || v === 'ring'),
    color: pick(c.color, 'green', isOptionColor),
    divide_by: pick(c.divide_by, 100, (v) => typeof v === 'number' && Number.isFinite(v) && v > 0),
  };
}

function options(v: unknown): Option[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_OPTIONS) return invalid();
  const ids = new Set<string>();
  const names = new Set<string>();
  return v.map((raw): Option => {
    if (!isObj(raw)) return invalid();
    const name = cleanName(raw.name) ?? invalid();
    if (name.includes(',')) refuse('option_name_comma');
    const id = raw.id === undefined ? randomId() : isId(raw.id) ? raw.id : invalid();
    if (ids.has(id) || names.has(name)) invalid();
    ids.add(id);
    names.add(name);
    return { id, name, color: pick(raw.color, 'default', isOptionColor) };
  });
}

/** Default status options: one per group, the first is the default (the client may send localized names). */
function defaultStatus(): StatusConfig {
  const opts: Option[] = [
    { id: randomId(), name: 'Başlanmadı', color: 'default' },
    { id: randomId(), name: 'Sürüyor', color: 'blue' },
    { id: randomId(), name: 'Tamamlandı', color: 'green' },
  ];
  return { options: opts, groups: STATUS_GROUPS.map((id, i) => ({ id, option_ids: [opts[i]!.id] })), default: opts[0]!.id };
}

function statusConfig(c: Record<string, unknown>): StatusConfig {
  if (c.options === undefined) return defaultStatus();
  const opts = options(c.options);
  if (opts.length === 0) invalid();
  const known = new Set(opts.map((o) => o.id));
  const placed = new Set<string>();
  const byGroup = new Map<StatusGroupId, string[]>(STATUS_GROUPS.map((g) => [g, []]));
  if (c.groups !== undefined && !Array.isArray(c.groups)) invalid();
  for (const raw of (c.groups ?? []) as unknown[]) {
    if (!isObj(raw) || !(STATUS_GROUPS as readonly unknown[]).includes(raw.id) || !Array.isArray(raw.option_ids)) invalid();
    const g = raw.id as StatusGroupId;
    if (byGroup.get(g)!.length > 0) invalid();
    for (const id of raw.option_ids as unknown[]) {
      if (typeof id !== 'string' || !known.has(id) || placed.has(id)) invalid();
      placed.add(id as string);
      byGroup.get(g)!.push(id as string);
    }
  }
  // Options no group names start in to_do.
  for (const o of opts) if (!placed.has(o.id)) byGroup.get('to_do')!.push(o.id);
  const groups = STATUS_GROUPS.map((id) => ({ id, option_ids: byGroup.get(id)! }));
  const dflt = c.default === undefined ? (groups.find((g) => g.option_ids.length > 0)!.option_ids[0]!) : c.default;
  if (typeof dflt !== 'string' || !known.has(dflt)) invalid();
  return { options: opts, groups, default: dflt as string };
}

function relationConfig(c: Record<string, unknown>, targets: ReadonlyMap<string, Schema>): RelationConfig {
  if (typeof c.target !== 'string' || !targets.has(c.target)) invalid();
  return {
    target: c.target as string,
    partner: pick(c.partner, null, (v) => v === null || isId(v)),
    limit: pick(c.limit, null, (v) => v === null || v === 1),
  };
}

/** The config of every type but rollup (which needs the whole property list). */
function config(type: PropertyType, raw: unknown, targets: ReadonlyMap<string, Schema>): PropertyDef['config'] {
  const c = configObj(raw);
  switch (type) {
    case 'number':
      return numberConfig(c);
    case 'select':
    case 'multi_select':
      return { options: options(c.options) };
    case 'status':
      return statusConfig(c);
    case 'date':
    case 'created_time':
    case 'last_edited_time':
      return dateConfig(c);
    case 'people':
      // A missing `notify` is 'all' (F44) and a missing `row_access` null (Plan 5b): written out, so
      // every validated schema names them.
      return {
        limit: pick(c.limit, null, (v) => v === null || v === 1),
        notify: pick<PeopleNotify>(c.notify, 'all', (v) => (PEOPLE_NOTIFY as readonly unknown[]).includes(v)),
        row_access: pick<GrantLevel | null>(c.row_access, null, (v) => v === null || isGrantLevel(v)),
      };
    case 'relation':
      return relationConfig(c, targets);
    case 'formula':
      return { expression: pick(c.expression, '', (v) => typeof v === 'string' && v.length <= MAX_TEXT_CHARS) };
    case 'unique_id': {
      const prefix = c.prefix ?? null;
      if (prefix !== null && (typeof prefix !== 'string' || !UNIQUE_ID_PREFIX.test(prefix))) refuse('invalid_unique_id_prefix');
      return { prefix: prefix as string | null };
    }
    case 'rollup':
      return c as never; // checked in the second pass
    default:
      return {};
  }
}

function rollupConfig(raw: Record<string, unknown>, props: PropertyDef[], targets: ReadonlyMap<string, Schema>) {
  if (typeof raw.relation !== 'string' || typeof raw.target !== 'string') return invalid();
  const relation = props.find((p) => p.id === raw.relation) ?? refuse('property_not_found');
  if (relation.type !== 'relation') return invalid();
  const target = targets.get(relation.config.target)!.properties.find((p) => p.id === raw.target) ?? refuse('property_not_found');
  if (target.type === 'rollup') refuse('rollup_of_rollup');
  const fn = pick<RollupFunction>(raw.function, 'show_original', (v) => (ROLLUP_FUNCTIONS as readonly unknown[]).includes(v));
  if (!ROLLUP_FUNCTIONS_BY_TYPE[target.type].includes(fn)) invalid();
  return { relation: relation.id, target: target.id, function: fn };
}

function parse(input: unknown, targets: ReadonlyMap<string, Schema>): Schema {
  if (!isObj(input) || !Array.isArray(input.properties)) return invalid();
  if (input.properties.length > MAX_PROPERTIES) refuse('property_limit', { max: MAX_PROPERTIES });
  const ids = new Set<string>();
  const names = new Set<string>();
  let uniqueIds = 0;
  const props = input.properties.map((raw): PropertyDef => {
    if (!isObj(raw) || !(PROPERTY_TYPES as readonly unknown[]).includes(raw.type)) return invalid();
    const type = raw.type as PropertyType;
    const id = raw.id === undefined ? (type === 'title' ? 'title' : randomId()) : isId(raw.id) ? raw.id : invalid();
    if (ids.has(id)) invalid();
    ids.add(id);
    const name = cleanName(raw.name) ?? invalid();
    if (names.has(name)) refuse('property_name_taken');
    names.add(name);
    if (type === 'unique_id' && ++uniqueIds > 1) refuse('unique_id_exists');
    const def = { id, name, type, config: config(type, raw.config, targets) } as PropertyDef;
    if (raw.description !== undefined && raw.description !== null && raw.description !== '') {
      if (typeof raw.description !== 'string' || charCount(raw.description) > MAX_DESCRIPTION_CHARS) invalid();
      def.description = raw.description as string;
    }
    return def;
  });
  // Exactly one title property, with the id 'title'.
  if (props.some((p) => p.type === 'title' && p.id !== 'title')) invalid();
  if (props.find((p) => p.id === 'title')?.type !== 'title') refuse('title_property_fixed');
  for (const p of props) if (p.type === 'rollup') p.config = rollupConfig(configObj(p.config), props, targets);
  return { properties: props, sub_items: subItems(input.sub_items, props) };
}

function subItems(v: unknown, props: PropertyDef[]): Schema['sub_items'] {
  if (v === undefined || v === null) return null;
  if (!isObj(v) || v.parent === v.children) return invalid();
  const parent = props.find((p) => p.id === v.parent);
  const children = props.find((p) => p.id === v.children);
  if (parent?.type !== 'relation' || children?.type !== 'relation' || parent.config.target !== children.config.target) invalid();
  return { parent: v.parent as string, children: v.children as string };
}

/**
 * Validates a database schema and fills config defaults. Relation targets (database id → its
 * schema) and rollup targets are looked up in `targets`; for a self relation the caller maps the
 * database's own id too.
 */
export function validateSchema(input: unknown, targets: ReadonlyMap<string, Schema>): SchemaResult {
  try {
    return { ok: true, schema: parse(input, targets) };
  } catch (e) {
    if (e instanceof Refusal) return e.params ? { ok: false, code: e.code, params: e.params } : { ok: false, code: e.code };
    throw e;
  }
}

/**
 * The people properties of `schema` that grant row access (Plan 5b), in schema order, as
 * `[propertyId, level]`; null when none does. The TypeScript twin of migration 0036's
 * `databases.row_access_spec` expression (a test pins that they agree).
 */
export function rowAccessSpec(schema: Schema): [string, GrantLevel][] | null {
  const out: [string, GrantLevel][] = [];
  for (const p of schema.properties) if (p.type === 'people' && p.config.row_access != null && isGrantLevel(p.config.row_access)) out.push([p.id, p.config.row_access]);
  return out.length > 0 ? out : null;
}

/**
 * Whether `after` sets or changes a people property's `row_access` against `before` (setting it
 * needs `full`, P5b-R3). True for a surviving people property whose level differs, or a granting
 * people property that is new in `after` (added, or retyped to people). A property deleted or
 * retyped away from people is ignored: that only removes access, and `edit` may do it.
 */
export function rowAccessChanged(before: Schema, after: Schema): boolean {
  const was = new Map<string, GrantLevel | null>();
  for (const p of before.properties) was.set(p.id, p.type === 'people' ? p.config.row_access ?? null : null);
  for (const p of after.properties) {
    if (p.type !== 'people') continue;
    if ((p.config.row_access ?? null) !== (was.get(p.id) ?? null)) return true;
  }
  return false;
}
