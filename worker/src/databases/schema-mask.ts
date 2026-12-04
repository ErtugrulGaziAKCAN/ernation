import { toNotionProperty, type PropertyDef, type Schema } from '@ernation/shared';

/**
 * `schema` as a reader who cannot see the databases in `hidden` may see it (P4-R62 M4, P4-R83 m1):
 * a relation to one of them keeps its name and type but names neither that database nor its
 * partner property, and a rollup over such a relation names no property of it. The same schema
 * comes back when nothing is hidden.
 */
export function hideTargets(schema: Schema, hidden: (db: string) => boolean): Schema {
  const masked = new Set(schema.properties.flatMap((p) => (p.type === 'relation' && hidden(p.config.target) ? [p.id] : [])));
  if (masked.size === 0) return schema;
  return {
    ...schema,
    properties: schema.properties.map((p): PropertyDef => {
      if (p.type === 'relation' && masked.has(p.id)) return { ...p, config: { ...p.config, target: null, partner: null } } as unknown as PropertyDef;
      if (p.type === 'rollup' && masked.has(p.config.relation)) return { ...p, config: { ...p.config, target: null } } as unknown as PropertyDef;
      return p;
    }),
  };
}

/** A database a schema's relations point at, as the reader may know it: its data source id, and its schema only when they can see it. */
export type RelatedDb = { ds: string; schema: Schema | null };

/**
 * A data source's `properties` in Notion's shape (Plan 7 Task 3, P7-R12/F5), keyed by name: the
 * schema passes `hideTargets` first, so a relation to a database the reader cannot see (absent from
 * `related` or without its schema) names neither that database nor its data source, and a rollup
 * over it no property of it. `self` is the database itself (a self relation).
 */
export function notionProperties(schema: Schema, self: { id: string; ds: string }, related: ReadonlyMap<string, RelatedDb>): Record<string, unknown> {
  const masked = hideTargets(schema, (db) => db !== self.id && !related.get(db)?.schema);
  const ctx = {
    dataSourceOf: (db: string) => (db === self.id ? self.ds : related.get(db)?.ds ?? db),
    schema: masked,
    schemaOf: (db: string) => (db === self.id ? masked : related.get(db)?.schema ?? null),
  };
  return Object.fromEntries(masked.properties.map((p) => [p.name, toNotionProperty(p, ctx)]));
}
