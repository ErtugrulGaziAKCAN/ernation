import type { PropertyDef, Schema } from '@ernation/shared';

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
