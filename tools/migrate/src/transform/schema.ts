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
import { kindFor, type ReportItem, type ReportKey } from '../report-keys';
import { TransformError, type Drop, type NotionDataSource, type NotionPropertySchema, type TransformCtx } from './context';
import { formulaTokens, propertyNames, resolverFor, rewriteFormula } from './formula';
import { mapOptionId } from './options';

/** Notion property types ErNation has no property for (phase 2), by the report key. */
const UNSUPPORTED: Record<string, ReportKey> = {
  button: 'property:button',
  verification: 'property:verification',
};

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** The key `id` is stored under in `keys`, in either URL encoding (Notion writes a rollup's ids decoded, the properties' own encoded). */
function keyIn(keys: { has(k: string): boolean }, id: string): string | undefined {
  for (const form of [id, safeDecode(id), encodeURIComponent(id), encodeURIComponent(safeDecode(id))]) if (keys.has(form)) return form;
  return undefined;
}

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

/** Why a property cannot be kept on its own (type, function, relation target), or null; rollups are checked against what stays. */
function ownDrop(p: NotionPropertySchema, ctx: TransformCtx): Drop | null {
  if (Object.hasOwn(UNSUPPORTED, p.type)) return { what: UNSUPPORTED[p.type]!, detail: p.id };
  const r = fromNotionPropertySchema(p);
  if (!r.ok) {
    if (r.code === 'unknown_rollup_function') return { what: 'rollup:unknown_function', detail: `${p.id}:${r.params.function}` };
    if (p.type === 'relation') return { what: 'relation:target_missing', detail: `${p.id}→?` };
    return { what: 'property:unknown', detail: `${p.id}:${p.type}` };
  }
  if (r.def.type === 'relation' && !ctx.dataSources.has(r.def.config.target)) return { what: 'relation:target_missing', detail: `${p.id}→${r.def.config.target}` };
  return null;
}

/**
 * Registers every data source of the extract in `ctx.dataSources` with the properties ErNation
 * keeps and their cleaned names (what formulas are rewritten with), and why each other property
 * goes. A button, a verification, a type ErNation does not know, a rollup function it lacks and a
 * relation to a data source outside the extract are not kept; nor is a rollup over a property that
 * is not kept (repeated until nothing changes, as rollups read other databases), which goes for
 * the same reason as that property.
 */
export function indexDataSources(list: NotionDataSource[], ctx: TransformCtx): void {
  for (const ds of list) ctx.dataSources.set(ds.id, { databaseId: ds.parent.database_id, props: new Map(), dropped: new Map() });
  const kept = new Map<string, Map<string, NotionPropertySchema>>();
  for (const ds of list) {
    const own = new Map<string, NotionPropertySchema>();
    const dropped = ctx.dataSources.get(ds.id)!.dropped!;
    for (const p of Object.values(ds.properties)) {
      const why = ownDrop(p, ctx);
      if (why) dropped.set(p.id, why);
      else own.set(p.id, p);
    }
    kept.set(ds.id, own);
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const [dsId, own] of kept) {
      const dropped = ctx.dataSources.get(dsId)!.dropped!;
      for (const p of [...own.values()]) {
        if (p.type !== 'rollup') continue;
        const c = configOf(p);
        const relId = keyIn(own, c.relation_property_id as string) ?? (c.relation_property_id as string);
        const rel = own.get(relId);
        const targetDs = rel ? (configOf(rel).data_source_id as string) : null;
        const targetKept = targetDs ? kept.get(targetDs) : undefined;
        const targetId = (targetKept && keyIn(targetKept, c.rollup_property_id as string)) ?? (c.rollup_property_id as string);
        if (rel && targetKept?.has(targetId)) continue;
        // The same reason as the property it reads.
        const cause = rel ? ctx.dataSources.get(targetDs!)?.dropped?.get(targetId) : dropped.get(relId);
        dropped.set(p.id, { what: cause?.what ?? 'relation:target_missing', detail: `${p.id}:${rel ? targetId : relId}` });
        own.delete(p.id);
        changed = true;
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
 * it), `rollup:unknown_function`, `property:button|verification|unknown`, `formula:unsupported`
 * (a token that names nothing ErNation keeps); a property that goes is reported for its reason
 * (indexDataSources), and so is every formula that reads it. Warnings name what preflight must
 * stop on: a unique-id prefix ErNation refuses, two properties or two options of one property with
 * one cleaned name.
 */
export function transformSchema(ds: NotionDataSource, ctx: TransformCtx): SchemaTransform {
  const index = ctx.dataSources.get(ds.id);
  if (!index) throw new TransformError('data_source_unindexed', ds.id);
  const db = index.databaseId;
  const report = (kind: ReportItem['kind'], what: ReportKey, detail?: string) => ctx.report.add({ kind, object: db, what, ...(detail === undefined ? {} : { detail }) });
  const names = cleanedNames(ds);
  const warnings: string[] = [];
  /** Why a property of the extract goes (any data source; a token's property id in either URL encoding). */
  const dropOf = (dsId: string, propId: string): Drop | undefined => {
    const dropped = ctx.dataSources.get(dsId)?.dropped;
    return dropped?.get(propId) ?? dropped?.get(safeDecode(propId)) ?? dropped?.get(encodeURIComponent(propId));
  };

  const properties: PropertyDef[] = [];
  let uidPrefix: string | null = null;
  for (const p of Object.values(ds.properties)) {
    const drop = index.dropped?.get(p.id);
    const r = fromNotionPropertySchema(p);
    if (drop || !r.ok || !index.props.has(p.id)) {
      const why = drop ?? { what: 'property:unknown' as const, detail: `${p.id}:${p.type}` };
      report(kindFor(why.what), why.what, why.detail);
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
        mapOptions(def, ctx, report, warnings);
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
      case 'rollup': {
        // The relation's and the target's own ids (kept rollups resolved in indexDataSources).
        const relation = keyIn(index.props, def.config.relation) ?? def.config.relation;
        const rel = ds.properties[Object.keys(ds.properties).find((k) => ds.properties[k]!.id === relation) ?? ''];
        const targetDs = rel ? ctx.dataSources.get(configOf(rel).data_source_id as string) : undefined;
        def.config = { ...def.config, relation, target: (targetDs && keyIn(targetDs.props, def.config.target)) ?? def.config.target };
        break;
      }
      case 'formula': {
        const source = def.config.expression;
        const rewritten = rewriteFormula(source, resolverFor(ctx, ds.id));
        // The first property it reads that goes (a token, or a plain name on its own row).
        const read = formulaTokens(source, ds.id, propertyNames(ds.properties))
          .map((t) => ({ t, why: dropOf(t.dataSourceId, t.propId) }))
          .find((x) => x.why !== undefined);
        if (rewritten.ok && !read) def.config = { expression: rewritten.text };
        else {
          // Kept without its expression, so the column and its Notion values stay for verify.
          def.config = { expression: '' };
          // The reason of the first property it reads that goes, else a name nothing has.
          // Its own key (P8-R99): never accepted under the key of the property it reads.
          if (read) report('dropped', 'formula:reads_dropped', `${p.id}:${read.t.propId}`);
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
function mapOptions(
  def: PropertyDef & { config: { options: Option[] } },
  ctx: TransformCtx,
  report: (kind: ReportItem['kind'], what: ReportKey, detail?: string) => void,
  warnings: string[],
): void {
  let changed = false;
  let empty = 0;
  const names = new Set<string>();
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
    const kept = name ?? `Adsız ${++empty}`;
    // Two options one name after cleaning: validateSchema refuses the property, so preflight stops.
    if (names.has(kept)) warnings.push(`option_name_taken:${def.id}:${o.id}`);
    names.add(kept);
    return { ...o, id: map(o.id), name: kept };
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
