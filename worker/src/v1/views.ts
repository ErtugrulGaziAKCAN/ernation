import {
  fromNotionFilter,
  fromNotionSorts,
  isObj,
  toNotionFilter,
  toNotionSorts,
  uuidOf,
  VIEW_TYPES,
  type FType,
  type FullView,
  type Schema,
  type ViewOp,
} from '@ernation/shared';
import { Hono, type Context } from 'hono';
import { fail, jsonBody } from '../auth/http';
import type { AuthUser } from '../auth/session';
import { databaseJson, databaseStatements } from '../databases/routes';
import { unwrap } from '../databases/result';
import { callerOf, workspace } from '../databases/stub';
import type { AppEnv, Env } from '../env';
import { resolveDatabaseIn } from './databases';
import { v1User } from './door';

// The view API (Plan 7 Task 7, parity "Görünüm API'si"; spec §8): a database's saved views as
// Notion's view object, over the same view model, masking and Workspace DO writes as the app
// (PATCH /api/databases/:id/views → `ViewOp`s). Linked views (Plan 5 `linked_views`) are the app's
// only. A view of a database the caller cannot see, of a template or of template content (P7-R57)
// answers as one that does not exist (404). Filter values naming pages the caller cannot see read
// `{"$hidden": n}` (P7-R22/F15, a documented non-Notion object); sent back unchanged in a PATCH they
// keep the stored id (`keepUnseen`, P5-R41); a placeholder with no stored match is 400 invalid_view.
//
// - GET /v1/databases/:id/views (`read_content`): one D1 call.
// - GET /v1/views/:id (`read_content`): two (the view's database is found by a scan of
//   `databases.views`: rows read = the number of databases).
// - POST /v1/views (`update_content`) {database_id | data_source_id, type, name, filter?, sorts?, configuration?}:
//   one D1 call and one Workspace DO call.
// - PATCH /v1/views/:id, DELETE /v1/views/:id (`update_content`): two D1 calls and one DO call.

export const v1Views = new Hono<AppEnv>();

/** A database as the view routes read it: its schema and views as the caller may see them, and its data source id (`ds`). */
export type ViewsOf = { id: string; ds: string; schema: Schema; views: FullView[]; types: ReadonlyMap<string, FType> };

/** `configuration` keys and the FullView field each one is (Notion's names where it has them, ErNation's otherwise). */
const CONFIG_FIELDS: Record<string, keyof FullView> = {
  group_by: 'group_by', sub_group_by: 'sub_group_by', hidden_properties: 'hidden', property_order: 'order', open_in: 'open_in',
  icon: 'icon', load_limit: 'load_limit', calculations: 'calculations', widths: 'widths', sub_items: 'sub_items',
  group_settings: 'group_settings', sub_group_settings: 'sub_group_settings',
  table: 'table', board: 'board', gallery: 'gallery', calendar: 'calendar', chart: 'chart', form: 'form',
};
/** The settings block of each view type (only its own type's goes out). */
const TYPE_BLOCKS: ReadonlySet<string> = new Set(['table', 'board', 'gallery', 'calendar', 'chart', 'form']);

/**
 * A view as Notion's view object: `data_source_id` is the database's (`COALESCE(data_source_id,
 * page_id)`, Task 3, P7-R14/F7). Only tokens and connectors read it (/v1, MCP): the view's default
 * template is left out.
 */
export function viewObject(v: FullView, db: ViewsOf): Record<string, unknown> {
  const configuration: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(CONFIG_FIELDS)) {
    if (TYPE_BLOCKS.has(field) && field !== v.type) continue;
    configuration[key] = v[field] ?? null;
  }
  // No `default_template`: a template is invisible to tokens and connectors, its id included (P7-R83, P7-R68).
  return {
    object: 'view',
    id: v.id,
    name: v.name,
    type: v.type,
    parent: { type: 'database_id', database_id: db.id },
    data_source_id: db.ds,
    filter: v.filter ? toNotionFilter(db.schema, v.filter, { formulaTypes: db.types }) : null,
    sorts: toNotionSorts(db.schema, v.sorts ?? []),
    configuration,
  };
}

/** A property by id or name → its id (an unknown one stays as given: the view model refuses it). */
function propId(schema: Schema, ref: unknown): unknown {
  if (typeof ref !== 'string') return ref;
  return (schema.properties.find((p) => p.id === ref) ?? schema.properties.find((p) => p.name === ref))?.id ?? ref;
}

/**
 * A Notion view input (POST or PATCH body) → the FullView fields it sets: `name`, `type`, `filter`
 * (a Notion filter: properties by name or id, options by name, `{"$hidden": n}` kept), `sorts`
 * (Notion's) and `configuration` (CONFIG_FIELDS; properties in group_by, hidden_properties and
 * property_order by id or name). Anything else is 400.
 */
export function viewFieldsIn(db: ViewsOf, body: Record<string, unknown>, allowed: ReadonlySet<string>): Partial<FullView> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(body)) if (!allowed.has(key)) fail(400, 'invalid_request');
  if (body.name !== undefined) out.name = typeof body.name === 'string' ? body.name : fail(400, 'invalid_view', { params: { field: 'name' } });
  if (body.type !== undefined) out.type = (VIEW_TYPES as readonly unknown[]).includes(body.type) ? body.type : fail(400, 'invalid_view', { params: { field: 'type' } });
  if (body.filter !== undefined) {
    if (body.filter === null) out.filter = null;
    else {
      const r = fromNotionFilter(db.schema, body.filter, { formulaTypes: db.types });
      if (!r.ok) fail(400, r.code, r.params ? { params: r.params as Record<string, string> } : undefined);
      out.filter = r.filter;
    }
  }
  if (body.sorts !== undefined) {
    const r = fromNotionSorts(db.schema, body.sorts ?? []);
    if (!r.ok) fail(400, r.code);
    out.sorts = r.sorts;
  }
  if (body.configuration !== undefined) {
    const c = isObj(body.configuration) ? body.configuration : fail(400, 'invalid_view', { params: { field: 'configuration' } });
    for (const [key, value] of Object.entries(c)) {
      const field = CONFIG_FIELDS[key] ?? fail(400, 'invalid_view', { params: { field: key.slice(0, 100) } });
      if ((field === 'group_by' || field === 'sub_group_by') && isObj(value)) out[field] = { ...value, property: propId(db.schema, value.property) };
      else if ((field === 'hidden' || field === 'order') && Array.isArray(value)) out[field] = value.map((p) => propId(db.schema, p));
      else out[field] = value;
    }
  }
  return out as Partial<FullView>;
}

/** The parsed `formula_types` of a database read (each formula's result type), as the filter conversions take them. */
const typesOf = (raw: unknown): Map<string, FType> => new Map(isObj(raw) ? (Object.entries(raw) as [string, FType][]) : []);

/**
 * Database `raw` (its id or its data source id, Task 3's `resolveDatabase`) with its schema and views
 * masked for the caller (the app's GET /api/databases/:id read): `view` on it; missing, hidden, a
 * template or template content (P7-R57) → 404 page_not_found alike; a visible page that is no
 * database → 400 not_a_database. One D1 call (two for a data source id that differs from its database's).
 */
export async function readViews(env: Env, me: AuthUser, raw: string): Promise<ViewsOf> {
  const { id, extra } = await resolveDatabaseIn(env.DB, me, raw, (dbId) => [
    ...databaseStatements(env.DB, me, dbId),
    env.DB.prepare('SELECT COALESCE(data_source_id, page_id) AS ds FROM databases WHERE page_id = ?1').bind(dbId),
  ]);
  const text = databaseJson(extra) ?? fail(400, 'not_a_database');
  const ds = (extra[extra.length - 1]?.results[0] as { ds: string } | undefined)?.ds ?? id;
  const d = JSON.parse(text) as { schema: Schema; views: FullView[]; formula_types?: unknown };
  return { id, ds, schema: d.schema, views: Array.isArray(d.views) ? d.views : [], types: typesOf(d.formula_types) };
}

/**
 * The database whose saved views hold view `raw` (a view id is unique: views get random UUIDs), or
 * 404 view_not_found. A scan of `databases.views` (rows read = the number of databases; `instr`
 * skips the JSON of every set that does not hold the id). One D1 call.
 */
export async function viewDatabase(db: D1Database, raw: string): Promise<string> {
  const id = uuidOf(raw) ?? fail(404, 'view_not_found');
  const row = await db.prepare(
    `SELECT d.page_id AS id FROM databases d
     WHERE instr(d.views, ?1) > 0 AND EXISTS (SELECT 1 FROM json_each(d.views) v WHERE v.value ->> '$.id' = ?1) LIMIT 1`,
  ).bind(id).first<{ id: string }>();
  return row?.id ?? fail(404, 'view_not_found');
}

/** View `raw` with its database as the caller sees it: a view of a database they cannot see is 404 view_not_found, as an unknown one. */
export async function readView(env: Env, me: AuthUser, raw: string): Promise<{ db: ViewsOf; view: FullView }> {
  const dbId = await viewDatabase(env.DB, raw);
  let db: ViewsOf;
  try {
    db = await readViews(env, me, dbId);
  } catch (e) {
    // Hidden and missing look the same: the database is never named.
    if (e instanceof Error && 'status' in e && (e as { status: number }).status === 404) fail(404, 'view_not_found');
    throw e;
  }
  const view = db.views.find((v) => v.id === uuidOf(raw)) ?? fail(404, 'view_not_found');
  return { db, view };
}

/** Applies one view op to database `dbId` through the Workspace DO (the app's view write); the views as the caller now sees them. */
export async function writeView(env: Env, me: AuthUser, dbId: string, op: ViewOp): Promise<FullView[]> {
  const text = unwrap(await workspace(env).updateViews(callerOf(me), { db: dbId }, [op]));
  return (JSON.parse(text) as { views: FullView[] }).views;
}

const list = (results: unknown[]) => ({ object: 'list', results, next_cursor: null, has_more: false, type: 'view', view: {} });

v1Views.get('/databases/:id/views', async (c) => {
  const me = v1User(c, 'read_content');
  const db = await readViews(c.env, me, c.req.param('id'));
  return c.json(list(db.views.map((v) => viewObject(v, db))));
});

v1Views.get('/views/:id', async (c) => {
  const me = v1User(c, 'read_content');
  const { db, view } = await readView(c.env, me, c.req.param('id'));
  return c.json(viewObject(view, db));
});

const CREATE_KEYS: ReadonlySet<string> = new Set(['database_id', 'data_source_id', 'type', 'name', 'filter', 'sorts', 'configuration']);
const PATCH_KEYS: ReadonlySet<string> = new Set(['type', 'name', 'filter', 'sorts', 'configuration']);

/** A /v1 view body: JSON of at most 64 KB (a view set is at most 256 KB). */
const viewBody = (c: Context<AppEnv>) => jsonBody(c, 65_536);

v1Views.post('/views', async (c) => {
  const me = v1User(c, 'update_content');
  const body = await viewBody(c);
  // A database has exactly one data source (`COALESCE(data_source_id, page_id)`, P7-R14/F7): either id names it.
  const target = body.data_source_id ?? body.database_id;
  if (typeof target !== 'string') fail(400, 'invalid_request');
  const db = await readViews(c.env, me, target);
  // Both given: they must name the same database.
  if (body.data_source_id !== undefined && body.database_id !== undefined && ![db.id, db.ds].includes(uuidOf(body.database_id) ?? '')) fail(400, 'invalid_request');
  const fields = viewFieldsIn(db, Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'database_id' && k !== 'data_source_id')), CREATE_KEYS);
  if (fields.type === undefined) fail(400, 'invalid_view', { params: { field: 'type' } });
  const before = new Set(db.views.map((v) => v.id));
  const views = await writeView(c.env, me, db.id, { op: 'add', view: { name: '', ...fields, type: fields.type } as Extract<ViewOp, { op: 'add' }>['view'] });
  const made = views.find((v) => !before.has(v.id)) ?? fail(409, 'page_conflict');
  return c.json(viewObject(made, { ...db, views }));
});

v1Views.patch('/views/:id', async (c) => {
  const me = v1User(c, 'update_content');
  const body = await viewBody(c);
  const { db, view } = await readView(c.env, me, c.req.param('id'));
  const patch = viewFieldsIn(db, body, PATCH_KEYS);
  const views = await writeView(c.env, me, db.id, { op: 'update', id: view.id, patch });
  return c.json(viewObject(views.find((v) => v.id === view.id) ?? fail(404, 'view_not_found'), { ...db, views }));
});

v1Views.delete('/views/:id', async (c) => {
  const me = v1User(c, 'update_content');
  const { db, view } = await readView(c.env, me, c.req.param('id'));
  await writeView(c.env, me, db.id, { op: 'delete', id: view.id });
  return c.json({ ...viewObject(view, db), in_trash: true, archived: true });
});
