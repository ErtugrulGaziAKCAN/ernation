import { validateSchema, type PropertyType } from '@ernation/shared';
import { Hono, type Context } from 'hono';
import { levelOfRankSql, pageAccess, rankOnPageSql, checkLevel, UUID } from '../acl/acl';
import { fail, jsonBody, requireJson } from '../auth/http';
import { requireUser, type AuthUser } from '../auth/session';
import { appendSubpages } from '../content/content';
import type { AppEnv } from '../env';
import { createPages, requireLive } from '../pages/write';
import { unwrap } from './result';
import { defaultView, LINKED_TYPES, schemaStatus } from './schema-ops';
import { callerOf, workspace } from './stub';

// Databases over REST (Plan 4 Task 5): create a database page, read its schema and views, change
// its schema. Schema writes go to the Workspace DO, which reads and writes D1 itself; the Worker
// only checks the body size and passes the operations through.

/** JSON bodies of these routes: at most 64 KB. */
const MAX_BODY = 65_536;
/** Properties a new database may start with (POST /api/databases). */
const MAX_START_PROPERTIES = 50;

const body = (c: Context<AppEnv>) => {
  requireJson(c);
  return jsonBody(c, MAX_BODY);
};
const jsonText = (c: Context<AppEnv>, text: string, status: 200 | 201 = 200) => c.body(text, status, { 'content-type': 'application/json; charset=UTF-8' });

/**
 * POST /api/databases: a database page where `parent` says (a page, a teamspace or the caller's
 * private section; the rules of POST /api/pages), with its `databases` row in the same batch: a
 * title property (`title_name`, "Ad" by default), up to 50 starting properties (relations,
 * rollups and formulas go through the schema route) and one table view. Two D1 calls.
 */
export async function createDatabase(db: D1Database, me: AuthUser, input: Record<string, unknown>): Promise<{ text: string; page: { id: string; title: string } | null }> {
  const props = input.properties ?? [];
  if (!Array.isArray(props) || props.length > MAX_START_PROPERTIES) fail(400, 'invalid_schema');
  for (const p of props) {
    if (!p || typeof p !== 'object' || LINKED_TYPES.has((p as { type?: PropertyType }).type as PropertyType)) fail(400, 'invalid_schema');
  }
  const raw = {
    properties: [
      { id: 'title', type: 'title', name: input.title_name ?? 'Ad' },
      ...(props as Record<string, unknown>[]).map((p) => ({ name: p.name, type: p.type, config: p.config, description: p.description })),
    ],
    sub_items: null,
  };
  const checked = validateSchema(raw, new Map());
  if (!checked.ok) fail(schemaStatus(checked.code), checked.code, checked.params ? { params: checked.params } : {});
  const schema = checked.schema;
  const uid = schema.properties.find((p) => p.type === 'unique_id');
  const views = [defaultView()];
  let page: string;
  try {
    [page] = (await createPages(db, me, input.parent, [{ title: input.title, icon: input.icon }], input.after, {
      database: {
        kind: 'database',
        schema: JSON.stringify(schema),
        views: JSON.stringify(views),
        uid_prefix: uid?.type === 'unique_id' ? uid.config.prefix : null,
      },
    })) as [string];
  } catch (e) {
    if (/UNIQUE/i.test(String(e)) && /uid_prefix/.test(String(e))) fail(409, 'unique_id_prefix_taken');
    throw e;
  }
  const made = JSON.parse(page) as { id: string; title: string } | null;
  return { text: `{"page":${page},"database":${JSON.stringify({ schema, views })}}`, page: made };
}

/**
 * GET /api/databases/:id: `{database: {id, title, icon, level, locked, schema, views, version}}`,
 * JSON built by D1 in the batch that reads the access (`view`; a trashed database stays readable,
 * as GET /api/pages/:id). One D1 call.
 */
export async function databaseBody(db: D1Database, me: AuthUser, id: string): Promise<string> {
  const { access, extra } = await pageAccess(db, me, id, [
    db.prepare(
      `SELECT json_object('id', p.id, 'title', p.title, 'icon', p.icon, 'level', ${levelOfRankSql(rankOnPageSql('p', '?2'))},
              'locked', json(CASE WHEN p.locked THEN 'true' ELSE 'false' END), 'schema', json(d.schema), 'views', json(d.views), 'version', d.version) AS j
       FROM pages p JOIN databases d ON d.page_id = p.id WHERE p.id = ?1 AND p.kind = 'database'`,
    ).bind(id, me.id),
  ]);
  checkLevel(access, 'view');
  const j = (extra[0]?.results[0] as { j: string } | undefined)?.j;
  if (!j) fail(400, 'not_a_database');
  return `{"database":${j}}`;
}

/** Mounted at /api/databases. */
export const databases = new Hono<AppEnv>();

databases.post('/', async (c) => {
  const me = await requireUser(c);
  const input = await body(c);
  // As POST /api/pages: `subpage_block: false` when the caller writes the block itself.
  const { subpage_block: subpageBlock = true, ...fields } = input;
  if (typeof subpageBlock !== 'boolean') fail(400, 'invalid_request');
  const { text, page } = await createDatabase(c.env.DB, me, fields);
  const parent = fields.parent as { kind?: unknown; id?: unknown };
  if (subpageBlock && parent.kind === 'page' && typeof parent.id === 'string' && page) {
    c.executionCtx.waitUntil(appendSubpages(c.env, parent.id, [{ id: page.id, title: page.title }], me.id));
  }
  return jsonText(c, text, 201);
});

databases.get('/:id', async (c) => jsonText(c, await databaseBody(c.env.DB, await requireUser(c), c.req.param('id'))));

databases.patch('/:id/schema', async (c) => {
  const me = await requireUser(c);
  const id = c.req.param('id');
  const input = await body(c);
  if (!UUID.test(id)) fail(404, 'page_not_found');
  return c.json(unwrap(await workspace(c.env).updateSchema(callerOf(me), id, input.ops)));
});

/**
 * POST /api/databases/:id/rows {rows}: up to 20 rows (`edit_content` on the database) → 201
 * {rows}. The Worker checks the access in one D1 call and makes one DO call, whose JSON text it
 * passes through.
 */
databases.post('/:id/rows', async (c) => {
  const me = await requireUser(c);
  const id = c.req.param('id');
  const input = await body(c);
  const { access } = await pageAccess(c.env.DB, me, id);
  const { page } = requireLive(access, 'edit_content');
  if (page.kind !== 'database') fail(400, 'not_a_database');
  return jsonText(c, unwrap(await workspace(c.env).createRows(callerOf(me), id, input.rows)), 201);
});

/**
 * PATCH /api/pages/:id/properties {values, if_unchanged_since?}: property values of a row (keys are
 * property ids; 'title' writes the title) → {row}. `if_unchanged_since` (ms) older than the row's
 * last property write → 409 page_conflict with `current_properties` (P4-R22). One DO call; the DO
 * checks the access.
 */
export async function patchProperties(c: Context<AppEnv>) {
  const me = await requireUser(c);
  const input = await body(c);
  const since = input.if_unchanged_since;
  if (since !== undefined && !(Number.isSafeInteger(since) && (since as number) >= 0)) fail(400, 'invalid_request');
  if (!input.values || typeof input.values !== 'object' || Array.isArray(input.values)) fail(400, 'invalid_request');
  const out = await workspace(c.env).writeValues(callerOf(me), c.req.param('id') ?? '', input.values, since === undefined ? {} : { ifUnchangedSince: since as number });
  return jsonText(c, unwrap(out));
}
