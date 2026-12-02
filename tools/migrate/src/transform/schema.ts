// Data source schemas → Plan 4 schemas (F3): Notion's property ids kept, names cleaned (F12),
// option ids mapped (F2), formulas rewritten (F13), unique-id prefixes carried (F11), display
// settings the API does not give at Plan 4's defaults (F53). Phase A is the schema without
// relations and rollups; the full schema loads per connected component in Phase B.
import {
  cleanName,
  DATE_FORMATS,
  fromNotionPropertySchema,
  UNIQUE_ID_PREFIX,
  validateSchema,
  type DateFormat,
  type Option,
  type PropertyDef,
  type Schema,
} from '@ernation/shared';
import type { ReportItem, ReportKey } from '../report-keys';
import { TransformError, type NotionDataSource, type NotionPropertySchema, type TransformCtx } from './context';
import { formulaTokens, resolverFor, rewriteFormula } from './formula';
import { mapOptionId } from './options';

/** Notion property types ErNation has no property for (phase 2), by the report key. */
const UNSUPPORTED: Record<string, ReportKey> = {
  button: 'property:button',
  verification: 'property:verification',
  place: 'property:place',
  location: 'property:place',
};

type Named = { name: string; change: 'none' | 'normalized' | 'empty' };

/** Each property's cleaned name, in schema order; an empty one is "Adsız n". */
function cleanedNames(ds: NotionDataSource): Map<string, Named> {
  const out = new Map<string, Named>();
  let empty = 0;
  for (const p of Object.values(ds.properties)) {
    const name = cleanName(p.name);
    out.set(p.id, name === null ? { name: `Adsız ${++empty}`, change: 'empty' } : { name, change: name === p.name ? 'none' : 'normalized' });
  }
  return out;
}

/** A property's own Notion config object. */
const configOf = (p: NotionPropertySchema): Record<string, unknown> => {
  const c = p[p.type];
  return typeof c === 'object' && c !== null && !Array.isArray(c) ? (c as Record<string, unknown>) : {};
};

/** Whether a property can be kept on its own (type, function, relation target); rollups are checked against what stays. */
function standalone(p: NotionPropertySchema, ctx: TransformCtx): boolean {
  if (Object.hasOwn(UNSUPPORTED, p.type)) return false;
  const r = fromNotionPropertySchema(p);
  if (!r.ok) {
    if (r.code === 'unknown_rollup_function') return false;
    throw new TransformError(r.code === 'unsupported_property' ? 'property_type_unknown' : 'property_unreadable', p.id, p.type);
  }
  if (r.def.type === 'relation') return ctx.dataSources.has(r.def.config.target);
  return true;
}

/**
 * Registers every data source of the extract in `ctx.dataSources` with the properties ErNation
 * keeps and their cleaned names (what formulas are rewritten with). A relation to a data source
 * outside the extract is not kept, nor a rollup over a property that is not kept (repeated until
 * nothing changes, as rollups read other databases).
 */
export function indexDataSources(list: NotionDataSource[], ctx: TransformCtx): void {
  for (const ds of list) ctx.dataSources.set(ds.id, { databaseId: ds.parent.database_id, props: new Map() });
  const kept = new Map<string, Map<string, NotionPropertySchema>>();
  for (const ds of list) kept.set(ds.id, new Map(Object.values(ds.properties).filter((p) => standalone(p, ctx)).map((p) => [p.id, p])));
  for (let changed = true; changed; ) {
    changed = false;
    for (const own of kept.values()) {
      for (const p of [...own.values()]) {
        if (p.type !== 'rollup') continue;
        const c = configOf(p);
        const rel = own.get(c.relation_property_id as string);
        const target = rel ? kept.get(configOf(rel).data_source_id as string) : undefined;
        if (!target?.has(c.rollup_property_id as string)) {
          own.delete(p.id);
          changed = true;
        }
      }
    }
  }
  for (const ds of list) {
    const names = cleanedNames(ds);
    const props = ctx.dataSources.get(ds.id)!.props;
    for (const id of kept.get(ds.id)!.keys()) props.set(id, names.get(id)!.name);
  }
}

export type SchemaTransform = { phaseA: Schema; full: Schema; uidPrefix: string | null; warnings: string[] };

/**
 * One data source → its Phase A and full schema. `indexDataSources` must have registered every
 * data source of the extract first. Reports: `name:normalized`/`name:empty`, `option:id_mapped`
 * (once per property), `schema:default` (each default the API could not give), `uid:prefix_changed`,
 * `relation:target_missing` (a relation outside the extract, and every rollup and formula reading
 * it), `rollup:unknown_function`, `property:button|verification|place`, `formula:unsupported`
 * (a token that names nothing ErNation keeps). Warnings name what preflight must stop on: a
 * unique-id prefix ErNation refuses, two properties with one cleaned name.
 */
export function transformSchema(ds: NotionDataSource, ctx: TransformCtx): SchemaTransform {
  const index = ctx.dataSources.get(ds.id);
  if (!index) throw new TransformError('data_source_unindexed', ds.id);
  const db = index.databaseId;
  const report = (kind: ReportItem['kind'], what: ReportKey, detail?: string) => ctx.report.add({ kind, object: db, what, ...(detail === undefined ? {} : { detail }) });
  const names = cleanedNames(ds);
  const warnings: string[] = [];
  const byId = new Map(Object.values(ds.properties).map((p) => [p.id, p]));
  /** The relation that made `propId` go (itself, or the relation of a rollup), if a relation did. */
  const lostRelation = (propId: string): string | null => {
    const p = byId.get(propId);
    if (!p || index.props.has(propId)) return null;
    if (p.type === 'relation') return p.id;
    if (p.type === 'rollup') return (configOf(p).relation_property_id as string | undefined) ?? null;
    return null;
  };

  const properties: PropertyDef[] = [];
  let uidPrefix: string | null = null;
  for (const p of Object.values(ds.properties)) {
    if (Object.hasOwn(UNSUPPORTED, p.type)) {
      report('unsupported', UNSUPPORTED[p.type]!, p.id);
      continue;
    }
    const r = fromNotionPropertySchema(p);
    if (!r.ok) {
      if (r.code === 'unknown_rollup_function') report('unsupported', 'rollup:unknown_function', `${p.id}:${r.params.function}`);
      continue;
    }
    if (!index.props.has(p.id)) {
      if (r.def.type === 'relation') report('dropped', 'relation:target_missing', `${p.id}→${r.def.config.target}`);
      else report('dropped', 'relation:target_missing', `${p.id}:${lostRelation(p.id) ?? (configOf(p).relation_property_id as string)}`);
      continue;
    }
    const named = names.get(p.id)!;
    if (named.change === 'normalized') report('mapped', 'name:normalized', p.id);
    if (named.change === 'empty') report('mapped', 'name:empty', p.id);
    const def = { ...r.def, name: named.name } as PropertyDef;
    switch (def.type) {
      case 'select':
      case 'multi_select':
      case 'status':
        mapOptions(def, ctx, report);
        if (def.type === 'status') report('mapped', 'schema:default', `${p.id}:status`);
        break;
      case 'number':
        report('mapped', 'schema:default', `${p.id}:number`);
        break;
      case 'date':
      case 'created_time':
      case 'last_edited_time': {
        const fmt = ctx.inventory?.date_formats?.[p.id];
        if (fmt !== undefined && (DATE_FORMATS as readonly string[]).includes(fmt)) def.config = { ...def.config, date_format: fmt as DateFormat };
        else report('mapped', 'schema:default', `${p.id}:date`);
        break;
      }
      case 'relation':
        def.config = { ...def.config, target: ctx.dataSources.get(def.config.target)!.databaseId };
        report('mapped', 'schema:default', `${p.id}:relation`);
        break;
      case 'formula': {
        const source = def.config.expression;
        const rewritten = rewriteFormula(source, resolverFor(ctx, ds.id));
        if (rewritten.ok) def.config = { expression: rewritten.text };
        else {
          // Kept without its expression, so the column and its Notion values stay for verify.
          def.config = { expression: '' };
          const own = formulaTokens(source, ds.id).find((t) => t.dataSourceId === ds.id && lostRelation(t.propId) !== null);
          if (own) report('dropped', 'relation:target_missing', `${p.id}:${lostRelation(own.propId)}`);
          else report('dropped', 'formula:unsupported', `${p.id}:unknown_property`);
        }
        break;
      }
      case 'unique_id': {
        const picked = ctx.uidPrefixes?.get(db);
        if (picked !== undefined && picked !== def.config.prefix) {
          report('mapped', 'uid:prefix_changed', `${def.config.prefix ?? ''}→${picked}`);
          def.config = { prefix: picked };
        }
        uidPrefix = def.config.prefix;
        if (uidPrefix !== null && !UNIQUE_ID_PREFIX.test(uidPrefix)) warnings.push(`uid_prefix_invalid:${p.id}`);
        break;
      }
    }
    properties.push(def);
  }
  const seen = new Map<string, string>();
  for (const p of properties) {
    if (seen.has(p.name)) warnings.push(`name_taken:${p.id}`);
    seen.set(p.name, p.id);
  }
  const full: Schema = { properties, sub_items: null };
  const phaseA: Schema = { properties: properties.filter((p) => p.type !== 'relation' && p.type !== 'rollup'), sub_items: null };
  return { phaseA, full, uidPrefix, warnings };
}

/** Option names cleaned and ids mapped (status groups and default too), every id recorded in `ctx.options`. */
function mapOptions(def: PropertyDef & { config: { options: Option[] } }, ctx: TransformCtx, report: (kind: ReportItem['kind'], what: ReportKey, detail?: string) => void): void {
  let changed = false;
  let empty = 0;
  const map = (id: string) => {
    const to = mapOptionId(id);
    ctx.options.set(id, to);
    if (to !== id) changed = true;
    return to;
  };
  const options = def.config.options.map((o) => {
    const name = cleanName(o.name);
    if (name === null) report('mapped', 'name:empty', `${def.id}:${o.id}`);
    else if (name !== o.name) report('mapped', 'name:normalized', `${def.id}:${o.id}`);
    return { ...o, id: map(o.id), name: name ?? `Adsız ${++empty}` };
  });
  if (def.type === 'status') def.config = { options, groups: def.config.groups.map((g) => ({ id: g.id, option_ids: g.option_ids.map(map) })), default: map(def.config.default) };
  else def.config = { options };
  if (changed) report('mapped', 'option:id_mapped', def.id);
}

/**
 * Runs the shared validateSchema over every database of each connected component (databases
 * joined by relations) with all of the component's schemas as targets, as the DO validates a
 * Phase B `schemas` record (F3). Each refused property is named with Plan 4's code (found by
 * validating the property alone with its relation); a refusal no single property explains is
 * named with property ''.
 */
export function validateExtractSchemas(schemas: Map<string, Schema>): { ok: boolean; refused: { db: string; property: string; code: string }[] } {
  const parent = new Map<string, string>([...schemas.keys()].map((k) => [k, k]));
  const root = (k: string): string => {
    let r = k;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(k, r);
    return r;
  };
  for (const [db, s] of schemas) for (const p of s.properties) if (p.type === 'relation' && schemas.has(p.config.target)) parent.set(root(db), root(p.config.target));
  const components = new Map<string, Map<string, Schema>>();
  for (const [db, s] of schemas) {
    const r = root(db);
    if (!components.has(r)) components.set(r, new Map());
    components.get(r)!.set(db, s);
  }
  const refused: { db: string; property: string; code: string }[] = [];
  for (const targets of components.values()) {
    for (const [db, schema] of targets) {
      if (validateSchema(schema, targets).ok) continue;
      const title = schema.properties.find((p) => p.type === 'title');
      const found: { db: string; property: string; code: string }[] = [];
      for (const p of schema.properties) {
        if (p.type === 'title') continue;
        const extra = p.type === 'rollup' ? schema.properties.filter((x) => x.id === p.config.relation) : [];
        if (extra.some((x) => !validateSchema({ properties: [...(title ? [title] : []), x], sub_items: null }, targets).ok)) continue;
        const alone = validateSchema({ properties: [...(title ? [title] : []), ...extra, p], sub_items: null }, targets);
        if (!alone.ok) found.push({ db, property: p.id, code: alone.code });
      }
      if (found.length === 0) {
        const whole = validateSchema(schema, targets);
        found.push({ db, property: '', code: whole.ok ? 'invalid_schema' : whole.code });
      }
      refused.push(...found);
    }
  }
  return { ok: refused.length === 0, refused };
}
