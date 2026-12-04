// Property schemas in Notion's shape (a data source's `properties`, Plan 7 Task 2) and Notion
// property inputs back to the schema route's PropertyInput. Internal `phone` is Notion's
// `phone_number` (P4-R8). The schema has passed the Worker's `hideTargets` (P4-R62/R64 M1): a
// relation to a database the reader cannot see arrives with `target: null` and is written without
// any id of it, a rollup over it without its target property (P7-R12/F5).
import { isObj } from '../database/schema';
import { uuidOf } from './ids';
import { bad, Invalid } from './util';
import {
  NOTION_CURRENCIES,
  OPTION_COLORS,
  PROPERTY_TYPES,
  ROLLUP_FUNCTIONS,
  STATUS_GROUPS,
  type Option,
  type PropertyDef,
  type PropertyType,
  type Schema,
  type StatusGroupId,
} from '../database/types';

/** A property type's name in Notion's API. */
export type NotionPropertyType = Exclude<PropertyType, 'phone'> | 'phone_number';
export const notionType = (t: PropertyType): NotionPropertyType => (t === 'phone' ? 'phone_number' : t);
/** An internal type from Notion's name or ours (`phone_number` and `phone` both). */
export function typeFromNotion(t: unknown): PropertyType | null {
  if (t === 'phone_number') return 'phone';
  return (PROPERTY_TYPES as readonly unknown[]).includes(t) ? (t as PropertyType) : null;
}

/** Notion's status groups: their names and colours. */
export const STATUS_GROUP_NAMES: Record<StatusGroupId, string> = { to_do: 'To-do', in_progress: 'In progress', complete: 'Complete' };
const STATUS_GROUP_COLORS: Record<StatusGroupId, string> = { to_do: 'gray', in_progress: 'blue', complete: 'green' };

/** ISO 4217 code → Notion's currency name (the first one for a code). */
const CURRENCY_NAMES: ReadonlyMap<string, string> = new Map(
  [...Object.entries(NOTION_CURRENCIES)].reverse().map(([name, code]) => [code, name]),
);
/** A number format by Notion's names: an ISO currency without a Notion name is `number`. */
function notionFormat(format: string): string {
  if (format === 'number' || format === 'number_with_commas' || format === 'percent' || Object.hasOwn(NOTION_CURRENCIES, format)) return format;
  return CURRENCY_NAMES.get(format) ?? 'number';
}

/**
 * What a property schema reads besides itself: a database's data source id, a data source's
 * database (`dbOf`), the property's own schema (`schema`: a rollup's relation) and the schemas of
 * related databases the reader can see (`schemaOf`: a relation's partner, a rollup's target; null
 * when not known). Names not found are ''.
 */
export type NotionPropertyCtx = {
  dataSourceOf(dbId: string): string;
  dbOf?(dsId: string): string;
  schema?: Schema;
  schemaOf?(dbId: string): Schema | null;
};

const options = (list: readonly Option[]) => list.map((o) => ({ id: o.id, name: o.name, color: o.color, description: null }));
const find = (schema: Schema | null | undefined, ref: string) => schema?.properties.find((p) => p.id === ref) ?? schema?.properties.find((p) => p.name === ref) ?? null;
/** The database a relation property of `schema` points at; null when masked or not a relation. */
function relationTarget(schema: Schema | undefined, ref: string): { prop: PropertyDef; db: string | null } | null {
  const prop = find(schema, ref);
  if (!prop) return null;
  return { prop, db: prop.type === 'relation' ? (prop.config.target as string | null) : null };
}

/** A property's Notion schema: `{ id, name, type, description, [type]: config }`. */
export function toNotionProperty(prop: PropertyDef, ctx: NotionPropertyCtx): Record<string, unknown> {
  const type = notionType(prop.type);
  let config: Record<string, unknown> = {};
  switch (prop.type) {
    case 'number':
      config = { format: notionFormat(prop.config.format) };
      break;
    case 'select':
    case 'multi_select':
      config = { options: options(prop.config.options) };
      break;
    case 'status':
      config = {
        options: options(prop.config.options),
        groups: prop.config.groups.map((g) => ({ id: g.id, name: STATUS_GROUP_NAMES[g.id], color: STATUS_GROUP_COLORS[g.id], option_ids: g.option_ids })),
        // Read-only in Notion: the default option's name (null when none is configured).
        default_option: prop.config.options.find((o) => o.id === prop.config.default)?.name ?? null,
      };
      break;
    case 'formula':
      config = { expression: prop.config.expression };
      break;
    case 'unique_id':
      config = { prefix: prop.config.prefix };
      break;
    case 'relation': {
      const target = prop.config.target as string | null;
      const partner = prop.config.partner;
      // A masked target (hideTargets) names neither the database nor its data source.
      if (target === null) {
        config = { type: 'single_property', single_property: {} };
        break;
      }
      const ids = { data_source_id: ctx.dataSourceOf(target), database_id: target };
      if (partner === null) {
        config = { ...ids, type: 'single_property', single_property: {} };
        break;
      }
      const name = ctx.schemaOf?.(target)?.properties.find((p) => p.id === partner)?.name ?? '';
      config = { ...ids, type: 'dual_property', dual_property: { synced_property_id: partner, synced_property_name: name } };
      break;
    }
    case 'rollup': {
      const relation = ctx.schema?.properties.find((p) => p.id === prop.config.relation);
      const target = prop.config.target as string | null;
      config = { relation_property_id: prop.config.relation, relation_property_name: relation?.name ?? '' };
      // A rollup over a masked relation names nothing of the related database.
      if (target !== null) {
        const db = relation?.type === 'relation' ? (relation.config.target as string | null) : null;
        config.rollup_property_id = target;
        config.rollup_property_name = (db === null ? null : ctx.schemaOf?.(db)?.properties.find((p) => p.id === target)?.name) ?? '';
      }
      config.function = prop.config.function;
      break;
    }
  }
  return { id: prop.id, name: prop.name, type, description: prop.description ?? '', [type]: config };
}

/** The schema route's property input (POST/PATCH schema ops, worker/src/databases/schema-ops.ts). */
export type PropertyInput = { name: string; type: PropertyType; config?: object; two_way?: boolean; partner_name?: string; description?: string };

export type PropertyInputResult = { ok: true; input: PropertyInput } | { ok: false; code: 'invalid_schema' };

/**
 * How Notion's names in a property input are found: a data source's database (`dbOf`), the schema
 * being written (`schema`: a rollup's relation) and related ones (`schemaOf`: a rollup's target).
 * A reference not found passes as written (the schema route refuses an unknown id).
 */
export type NotionPropertyInputCtx = { dbOf?(dsId: string): string; schema?: Schema; schemaOf?(dbId: string): Schema | null };

const str = (v: unknown): string | undefined => (v === undefined || v === null ? undefined : typeof v === 'string' ? v : bad());

/** The Notion type key of an input: its `type`, else the one type key it holds. */
function inputType(input: Record<string, unknown>): { type: PropertyType; key: string } {
  if (input.type !== undefined) {
    const type = typeFromNotion(input.type) ?? bad();
    const key = input[input.type as string] !== undefined ? (input.type as string) : type === 'phone' && input.phone_number !== undefined ? 'phone_number' : (input.type as string);
    return { type, key };
  }
  const keys = Object.keys(input).filter((k) => typeFromNotion(k) !== null);
  if (keys.length !== 1) bad();
  return { type: typeFromNotion(keys[0])!, key: keys[0]! };
}

function optionInputs(v: unknown): Record<string, unknown>[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) return bad();
  return v.map((o) => {
    if (!isObj(o) || typeof o.name !== 'string') return bad();
    if (o.color !== undefined && !(OPTION_COLORS as readonly unknown[]).includes(o.color)) bad();
    return { ...(typeof o.id === 'string' ? { id: o.id } : {}), name: o.name, ...(o.color !== undefined ? { color: o.color } : {}) };
  });
}

function statusInput(c: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const opts = optionInputs(c.options);
  if (opts) out.options = opts;
  if (c.groups !== undefined) {
    if (!Array.isArray(c.groups)) bad();
    out.groups = (c.groups as unknown[]).map((g) => {
      if (!isObj(g) || !Array.isArray(g.option_ids)) return bad();
      const id = (STATUS_GROUPS as readonly unknown[]).includes(g.id)
        ? (g.id as StatusGroupId)
        : (Object.entries(STATUS_GROUP_NAMES).find(([, n]) => n === g.name)?.[0] as StatusGroupId | undefined) ?? bad();
      return { id, option_ids: g.option_ids };
    });
  }
  return out;
}

function configInput(type: PropertyType, raw: unknown, ctx: NotionPropertyInputCtx): Omit<PropertyInput, 'name' | 'type' | 'description'> {
  const c = raw === undefined || raw === null ? {} : isObj(raw) ? raw : bad();
  switch (type) {
    case 'number':
      return { config: c.format === undefined ? {} : { format: str(c.format) } };
    case 'select':
    case 'multi_select': {
      const opts = optionInputs(c.options);
      return { config: opts ? { options: opts } : {} };
    }
    case 'status':
      return { config: statusInput(c) };
    case 'formula':
      return { config: { expression: str(c.expression) ?? '' } };
    case 'unique_id':
      return { config: c.prefix === undefined ? {} : { prefix: c.prefix === null ? null : str(c.prefix) } };
    case 'relation': {
      const ds = uuidOf(str(c.data_source_id) ?? str(c.database_id)) ?? bad();
      const target = ctx.dbOf ? ctx.dbOf(ds) : ds;
      if (c.type === 'dual_property') {
        const dual = c.dual_property === undefined ? {} : isObj(c.dual_property) ? c.dual_property : bad();
        const partner = str(dual.synced_property_name);
        return { config: { target }, two_way: true, ...(partner ? { partner_name: partner } : {}) };
      }
      if (c.type !== undefined && c.type !== 'single_property') bad();
      return { config: { target }, two_way: false };
    }
    case 'rollup': {
      const relRef = str(c.relation_property_id) ?? str(c.relation_property_name) ?? bad();
      const targetRef = str(c.rollup_property_id) ?? str(c.rollup_property_name) ?? bad();
      const rel = relationTarget(ctx.schema, relRef);
      const relation = rel?.prop.id ?? relRef;
      const target = (rel?.db ? find(ctx.schemaOf?.(rel.db), targetRef)?.id : null) ?? targetRef;
      const fn = c.function ?? 'show_original';
      if (!(ROLLUP_FUNCTIONS as readonly unknown[]).includes(fn)) bad();
      return { config: { relation, target, function: fn } };
    }
    default:
      return { config: {} };
  }
}

/**
 * A Notion property input (create or update a data source's property) → PropertyInput. `name`:
 * the key it was given under; the input's own `name` renames. `phone_number` and `phone` are both
 * accepted. Names in a relation or rollup are found through `ctx`; without it ids pass as given.
 */
export function fromNotionPropertyInput(name: string, input: unknown, ctx: NotionPropertyInputCtx = {}): PropertyInputResult {
  try {
    if (!isObj(input)) return bad();
    const { type, key } = inputType(input);
    const rest = configInput(type, input[key], ctx);
    const description = str(input.description);
    return { ok: true, input: { name: str(input.name) ?? name, type, ...rest, ...(description ? { description } : {}) } };
  } catch (e) {
    if (e instanceof Invalid) return { ok: false, code: 'invalid_schema' };
    throw e;
  }
}
