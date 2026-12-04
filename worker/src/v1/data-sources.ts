import { fromNotionPropertyInput, isObj, typeFromNotion, uuidOf, type Schema } from '@ernation/shared';
import { Hono, type Context } from 'hono';
import { rankOnPageSql, templateFreeSql } from '../acl/acl';
import { fail } from '../auth/http';
import type { AuthUser } from '../auth/session';
import { addressesStmt, type AddressRow } from '../databases/address';
import { unwrap } from '../databases/result';
import { notionProperties, type RelatedDb } from '../databases/schema-mask';
import { callerOf, workspace } from '../databases/stub';
import type { AppEnv } from '../env';
import { patchPage } from '../pages/write';
import { sendPageMeta } from '../rooms/page-room';
import type { FileSigner } from '../files/signed';
import { databaseObject, databaseRowStmt, databaseSigner, descriptionInput, descriptionOf, plainOf, resolveDatabase, v1Body, v1DescribedBody, writeDescription, type DatabaseRow } from './databases';
import { v1Json, v1User } from './door';

// /v1/data_sources and /v1/pages/:id/properties/:propId (Plan 7 Task 3; spec §8). A database's one
// data source (id `COALESCE(data_source_id, page_id)`): its schema as Notion's properties, masked
// with `hideTargets` (P7-R12/F5), its schema writes as Plan 4's schema ops, and its query, which the
// Workspace DO answers in Notion's shapes (`format: 'notion'`, keyset cursors P7-R31/F24, flat
// sub-items P7-R30/F23); the Worker passes the DO's text through.

/**
 * The databases `?1`'s relations point at (?2 the caller): each one's data source id, and its schema
 * only when the caller can see it (relation partners' and rollup targets' names; a hidden one is
 * masked, P7-R12/F5). Nearly always a few rows.
 */
function relatedStmt(db: D1Database, id: string, userId: string): D1PreparedStatement {
  return db.prepare(
    `SELECT DISTINCT t.page_id AS id, t.data_source_id AS ds, CASE WHEN ${templateFreeSql('tp')} AND ${rankOnPageSql('tp', '?2')} > 0 THEN t.schema END AS schema
     FROM databases y, json_each(y.schema, '$.properties') x
     JOIN databases t ON t.page_id = x.value ->> '$.config.target' JOIN pages tp ON tp.id = t.page_id
     WHERE y.page_id = ?1 AND x.value ->> '$.type' = 'relation' AND t.page_id <> ?1`,
  ).bind(id, userId);
}

const parseSchema = (text: string | null): Schema | null => {
  if (!text) return null;
  try {
    return JSON.parse(text) as Schema;
  } catch {
    return null;
  }
};

/** The related databases `relatedStmt` read, by id. */
function relatedOf(r: D1Result | undefined): Map<string, RelatedDb> {
  const out = new Map<string, RelatedDb>();
  for (const t of (r?.results ?? []) as { id: string; ds: string | null; schema: string | null }[]) out.set(t.id, { ds: t.ds ?? t.id, schema: parseSchema(t.schema) });
  return out;
}

/** Notion's data source object of a database's row and its related databases (also /v1/search's, Plan 7 Task 6); `seen`: its description's visible pages (P7-R78); `signedFile`: its file icon and cover signed (P7-R76). */
export function dataSourceObject(c: Context<AppEnv>, row: DatabaseRow, related: Map<string, RelatedDb>, seen: (id: string) => boolean = () => false, signedFile?: FileSigner): Record<string, unknown> {
  const db = databaseObject(c, row, seen, signedFile);
  const ds = row.data_source_id ?? row.id;
  const schema = parseSchema(row.schema) ?? { properties: [], sub_items: null };
  return {
    object: 'data_source',
    id: ds,
    title: db.title,
    // The database's description (P7-R78): a database has one data source.
    description: db.description,
    properties: notionProperties(schema, { id: row.id, ds }, related),
    parent: { type: 'database_id', database_id: row.id },
    // The database's own parent (a page, the block holding it, or the workspace when hidden) and
    // layout; ErNation has no typed databases (Notion's `database_type`, null for a regular one).
    database_parent: db.parent,
    is_inline: db.is_inline,
    database_type: null,
    icon: db.icon,
    cover: db.cover,
    created_time: db.created_time,
    created_by: { object: 'user', id: row.created_by },
    last_edited_time: db.last_edited_time,
    last_edited_by: { object: 'user', id: row.edited_by },
    in_trash: db.in_trash,
    archived: db.archived,
    url: db.url,
    public_url: null,
  };
}

/** GET /v1/data_sources/:id as `me` sees it: one D1 call (two for a Notion data source id that differs from its database's). */
async function dataSourceAnswer(c: Context<AppEnv>, me: AuthUser, raw: string): Promise<Response> {
  const { extra } = await resolveDatabase(c, me, raw, (id) => [databaseRowStmt(c.env.DB, id, me.id), relatedStmt(c.env.DB, id, me.id)]);
  const row = extra[0]?.results[0] as DatabaseRow | undefined;
  if (!row) fail(404, 'page_not_found');
  return c.json(dataSourceObject(c, row, relatedOf(extra[1]), await descriptionOf(c, me, row), await databaseSigner(c, row)));
}

export const v1DataSources = new Hono<AppEnv>();

/** A second data source of a database is Aşama 2 (spec §8): a database has exactly one. */
v1DataSources.post('/', (c) => {
  v1User(c, 'insert_content');
  return fail(400, 'single_data_source');
});

v1DataSources.get('/:id', (c) => dataSourceAnswer(c, v1User(c, 'read_content'), c.req.param('id')));

/** The data source ids a PATCH's relation inputs name (Notion's `data_source_id`, else `database_id`). */
function relationRefs(props: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const v of Object.values(props)) {
    const rel = isObj(v) && isObj(v.relation) ? v.relation : null;
    const id = rel ? uuidOf(rel.data_source_id) ?? uuidOf(rel.database_id) : null;
    if (id) out.push(id);
  }
  return out;
}

/** A property input that only renames or describes (no type key). */
const typeless = (v: Record<string, unknown>) => !Object.keys(v).some((k) => k === 'type' || typeFromNotion(k) !== null);

/**
 * Notion's `properties` of a data source PATCH as Plan 4's schema ops, against the current schema:
 * `null` deletes; `{ name }` (or a description) renames an existing property; an input with a type
 * adds a property the schema does not have, updates one of the same type (its config, a new name,
 * two-way) or changes its type (then renames). Keys name a property by id or name.
 */
function schemaOps(schema: Schema, props: Record<string, unknown>, ctx: Parameters<typeof fromNotionPropertyInput>[2], selfId: string): Record<string, unknown>[] {
  const ops: Record<string, unknown>[] = [];
  // The other sides of self pairs this PATCH makes (P7-R92 F2): a key naming one is that partner, sent from its end.
  const partnersMade = new Map<string, string>();
  for (const [key, v] of Object.entries(props)) {
    const cur = schema.properties.find((p) => p.id === key) ?? schema.properties.find((p) => p.name === key);
    if (!cur && partnersMade.has(key) && isObj(v) && !typeless(v)) {
      const r = fromNotionPropertyInput(key, v, ctx);
      if (!r.ok) fail(400, r.code);
      // The partner as made: a two-way relation to this database naming the property that made it.
      if (r.input.type !== 'relation' || (r.input.config as { target?: unknown })?.target !== selfId || r.input.two_way !== true || (r.input.partner_name ?? key) !== partnersMade.get(key)) {
        fail(409, 'property_name_taken', { params: { property: key.slice(0, 200) } });
      }
      continue;
    }
    if (v === null) {
      if (!cur) fail(404, 'property_not_found', { params: { property: key.slice(0, 200) } });
      ops.push({ op: 'delete', id: cur.id });
      continue;
    }
    if (!isObj(v)) fail(400, 'invalid_schema');
    if (typeless(v)) {
      if (!cur) fail(404, 'property_not_found', { params: { property: key.slice(0, 200) } });
      if (v.name !== undefined && typeof v.name !== 'string') fail(400, 'invalid_schema');
      if (v.description !== undefined && v.description !== null && typeof v.description !== 'string') fail(400, 'invalid_schema');
      ops.push({ op: 'update', id: cur.id, ...(v.name !== undefined ? { name: v.name } : {}), ...(v.description !== undefined ? { description: v.description } : {}) });
      continue;
    }
    const r = fromNotionPropertyInput(cur?.name ?? key, v, ctx);
    if (!r.ok) fail(400, r.code);
    const { name, type, config, two_way, partner_name, description } = r.input;
    const twoWay = { ...(two_way !== undefined ? { two_way } : {}), ...(partner_name !== undefined ? { partner_name } : {}) };
    if (!cur) {
      ops.push({ op: 'add', property: r.input });
      if (type === 'relation' && two_way === true && partner_name !== undefined && (config as { target?: unknown })?.target === selfId && partner_name !== name) partnersMade.set(partner_name, name);
      continue;
    }
    if (type === cur.type) {
      // A title has no config: a read written back sends `{}`, which changes nothing.
      const cfg = config && type !== 'title' ? { config } : {};
      ops.push({ op: 'update', id: cur.id, ...(name !== cur.name ? { name } : {}), ...cfg, ...(description !== undefined ? { description } : {}), ...twoWay });
    } else {
      ops.push({ op: 'change_type', id: cur.id, type, ...(config ? { config } : {}), ...twoWay });
      if (name !== cur.name) ops.push({ op: 'update', id: cur.id, name });
    }
  }
  return ops;
}

/**
 * PATCH /v1/data_sources/:id { title?, description?, properties? } (`update_content`): the title and
 * the description (P7-R78) are the database page's (patchPage), the properties become schema ops in one `updateSchema` call (the DO checks
 * `edit` and refuses what Plan 4 refuses). A relation input's data source id is resolved in the read
 * batch, as everywhere (P7-R14/F7). Every input is checked first and the schema ops run before the
 * title, so a refused op writes no title (review m5). Answers the data source object.
 */
v1DataSources.patch('/:id', async (c) => {
  const me = v1User(c, 'update_content');
  const body = await v1DescribedBody(c);
  const props = body.properties ?? {};
  if (!isObj(props)) fail(400, 'invalid_schema');
  const title = plainOf(body.title);
  const refs = relationRefs(props);
  const db = c.env.DB;
  const { id, extra } = await resolveDatabase(c, me, c.req.param('id'), (dbId) => [
    databaseRowStmt(db, dbId, me.id),
    relatedStmt(db, dbId, me.id),
    ...(refs.length ? [addressesStmt(db, [], me.id, refs)] : []),
  ]);
  const row = extra[0]?.results[0] as DatabaseRow | undefined;
  if (!row) fail(404, 'page_not_found');
  const schema = parseSchema(row.schema) ?? fail(409, 'schema_conflict');
  const related = relatedOf(extra[1]);
  const sources = new Map(((extra[2]?.results ?? []) as AddressRow[]).map((r) => [r.a, r.id] as const));
  // The description (P7-R78): parsed before any write, merged in the Workspace DO when written (P7-R92 F3).
  const description = body.description !== undefined ? descriptionInput(body.description) : undefined;
  const ops = schemaOps(schema, props, {
    dbOf: (ds) => sources.get(ds) ?? ds,
    schema,
    schemaOf: (t) => (t === id ? schema : related.get(t)?.schema ?? null),
  }, id);
  if (ops.length > 0) unwrap(await workspace(c.env).updateSchema(callerOf(me), id, ops));
  if (title !== undefined) await patchPage(db, me, id, { title }, (m) => c.executionCtx.waitUntil(sendPageMeta(c.env, id, m)));
  if (description !== undefined) await writeDescription(c, me, id, description);
  return dataSourceAnswer(c, me, id);
});

/** filter_properties, repeated or as `filter_properties[]`: each value decoded once (Hono decodes the query, P7-R47/F40). */
function filterProperties(c: Context<AppEnv>): string[] | undefined {
  const list = [...(c.req.queries('filter_properties') ?? []), ...(c.req.queries('filter_properties[]') ?? [])];
  return list.length > 0 ? list : undefined;
}

/**
 * POST /v1/data_sources/:id/query?filter_properties=… { filter?, sorts?, start_cursor?, page_size? }
 * (`read_content`; body ≤ 64 KB): the Workspace DO's Notion list text, passed through. The Worker
 * checks the access (one D1 call with the data source lookup) and makes one DO call.
 */
v1DataSources.post('/:id/query', async (c) => {
  const me = v1User(c, 'read_content');
  const body = await v1Body(c);
  const { id, access } = await resolveDatabase(c, me, c.req.param('id'));
  const lang = c.get('lang') ?? 'tr';
  const input = {
    format: 'notion',
    notion: { filter: body.filter, sorts: body.sorts },
    ...(body.page_size !== undefined ? { page_size: body.page_size } : {}),
    ...(body.start_cursor !== undefined ? { start_cursor: body.start_cursor } : {}),
    filter_properties: filterProperties(c),
    origin: new URL(c.req.url).origin,
    locale: lang,
  };
  return v1Json(c, unwrap(await workspace(c.env).query(callerOf(me), id, input, { level: access.level })));
});

/** Mounted at /v1/pages: a page's property items (pages themselves are Task 4's). */
export const v1PageProperties = new Hono<AppEnv>();

/**
 * GET /v1/pages/:id/properties/:propId?start_cursor&page_size (`read_content`): one property of a
 * row as Notion's property item(s), from the Workspace DO (which checks the row's access). `propId`
 * is decoded exactly once (Hono's path decoding; P7-R47/F40). One DO call.
 */
v1PageProperties.get('/:id/properties/:propId', async (c) => {
  const me = v1User(c, 'read_content');
  const id = uuidOf(c.req.param('id')) ?? fail(404, 'page_not_found');
  const rawSize = c.req.query('page_size');
  const size = rawSize === undefined || rawSize === '' ? undefined : Number(rawSize);
  if (size !== undefined && (!Number.isSafeInteger(size) || size < 1 || size > 100)) fail(400, 'invalid_request');
  const cursor = c.req.query('start_cursor') || undefined;
  const out = await workspace(c.env).propertyItems(callerOf(me), id, c.req.param('propId'), {
    ...(cursor ? { cursor } : {}),
    ...(size !== undefined ? { page_size: size } : {}),
    origin: new URL(c.req.url).origin,
    lang: c.get('lang') ?? 'tr',
  });
  return v1Json(c, unwrap(out));
});
