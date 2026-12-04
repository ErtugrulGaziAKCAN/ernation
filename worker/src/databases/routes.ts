import { defaultView, embeddedView, maskHiddenIds, rowAccessSpec, validateSchema, type FType, type FullView, type PropertyType, type Schema } from '@ernation/shared';
import { Hono, type Context } from 'hono';
import { levelOfRankSql, pageAccess, rankOnPageSql, checkLevel, UUID } from '../acl/acl';
import { MAX_TITLE } from '@ernation/shared';
import { cleanLabel, fail, jsonBody, requireJson } from '../auth/http';
import { appendCopyBlock, type DuplicateAnswer } from '../pages/duplicate';
import { isAgent, requireUser, type AuthUser } from '../auth/session';
import { appendSubpages } from '../content/content';
import type { AppEnv } from '../env';
import { createPages, requireLive } from '../pages/write';
import { addressesStmt, addressOf, type AddressRow } from './address';
import { newDescription, readDescription, type DescriptionMerge } from './description';
import { forwardedLive } from './live';
import { unwrap } from './result';
import { formulaTypes, LINKED_TYPES, schemaStatus } from './schema-ops';
import { hiddenViewIdsSql } from './views';
import { resolveFileUploads } from '../v1/file-uploads';
import { hideTargets } from './schema-mask';
import { IMPORT_BODY_BYTES, IMPORT_MAX_ROWS } from './import-rows';
import { callerOf, workspace } from './stub';
import { requireExportLevel, requireSession } from '../export/export';

// Databases over REST (Plan 4 Tasks 5–7): create a database page, read its schema and views, change
// its schema, query its rows, read a row's values, resolve a `PREFIX-n` address and subscribe to
// live change notices. Every read and write of row values goes to the Workspace DO, which reads and
// writes D1 itself; the Worker checks access and body size and passes JSON text through, never
// parsing a row list or a schema (free plan: 10 ms CPU per request).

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
 * Bodies that may carry a database's description (P7-R92 F9): 20,000 characters of rich text in
 * any script (4 bytes each, with its JSON) fit, so the character limit, not the body, is the
 * bound. The JSON parse stays well inside the CPU budget.
 */
export const DESCRIPTION_MAX_BODY = 262_144;

/**
 * POST /api/databases: a database page where `parent` says (a page, a teamspace or the caller's
 * private section; the rules of POST /api/pages), with its `databases` row in the same batch: a
 * title property (`title_name`, "Ad" by default), up to 50 starting properties (relations,
 * rollups and formulas go through the schema route), one table view and its `description` (rich
 * text, P7-R78; changed later with PATCH /api/pages/:id). `inline: true` (only under
 * a page, else 400 not_in_page) shows it inside the page's body (Plan 5 Task 10), its table view
 * loading 25 rows (`load_limit`, P5-R83); it starts with no rows either way. Two D1 calls.
 */
export async function createDatabase(
  db: D1Database,
  me: AuthUser,
  input: Record<string, unknown>,
  desc: { origin: string; merge: DescriptionMerge } = { origin: '', merge: 'agent' },
): Promise<{ text: string; page: { id: string; title: string } | null }> {
  const props = input.properties ?? [];
  // An inline database (Plan 5 Task 10, F14) lives inside a page's body: only under a page.
  const inline = input.inline ?? false;
  if (typeof inline !== 'boolean') fail(400, 'invalid_request');
  if (inline && (input.parent as { kind?: unknown } | undefined)?.kind !== 'page') fail(400, 'not_in_page');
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
  // Its description (P7-R78): rich text as a rich_text value holds it; nothing is stored yet, so a
  // placeholder or a reference to a page the writer cannot see is refused (P7-R92 F3/F5).
  const description = input.description === undefined ? null : await newDescription(db, callerOf(me), desc.origin, input.description, desc.merge);
  const checked = validateSchema(raw, new Map());
  if (!checked.ok) fail(schemaStatus(checked.code), checked.code, checked.params ? { params: checked.params } : {});
  const schema = checked.schema;
  const uid = schema.properties.find((p) => p.type === 'unique_id');
  // An inline database's first view loads 25 rows before "Daha fazla yükle" (P5-R83, review I1).
  const first = defaultView('table', schema, { id: crypto.randomUUID(), name: '' });
  const views = [inline ? embeddedView(first) : first];
  let page: string;
  try {
    [page] = (await createPages(db, me, input.parent, [{ title: input.title, icon: input.icon }], input.after, {
      database: {
        kind: 'database',
        schema: JSON.stringify(schema),
        views: JSON.stringify(views),
        uid_prefix: uid?.type === 'unique_id' ? uid.config.prefix : null,
        inline,
        description,
        grants: rowAccessSpec(schema) !== null,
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
 * The statements of a database's read (`databaseBody`, `linkedViewBody`), to ride in a
 * `pageAccess` batch over ?1 (the database) and ?2 (the caller): its JSON built by D1 (`in_page`:
 * whether its parent is page `host`, a database block's host, Plan 5 Task 10), the related
 * databases the caller cannot see (P4-R83 m1), the page ids its views name that the caller
 * cannot see (F6), and, only when it has a formula and a relation, its schema and its relation
 * targets' schemas: the browser knows only this schema, so a formula reading another database is
 * typed here (`formula_types`, Plan 5 Task 13; the types view writes check against, views.ts).
 */
export function databaseStatements(db: D1Database, me: AuthUser, id: string, host: string | null = null): D1PreparedStatement[] {
  return [
    db.prepare(
      `SELECT json_object('id', p.id, 'title', p.title, 'icon', p.icon, 'level', ${levelOfRankSql(rankOnPageSql('p', '?2'))},
              'locked', json(CASE WHEN p.locked THEN 'true' ELSE 'false' END), 'inline', json(CASE WHEN d.inline THEN 'true' ELSE 'false' END),
              'in_page', json(CASE WHEN p.parent_kind = 'page' AND p.parent_id = ?3
                AND EXISTS (SELECT 1 FROM pages hp WHERE hp.id = ?3 AND ${rankOnPageSql('hp', '?2')} > 0) THEN 'true' ELSE 'false' END),
              'trashed', json(CASE WHEN p.trashed_at IS NULL THEN 'false' ELSE 'true' END),
              'imported', json(CASE WHEN p.import_run IS NULL THEN 'false' ELSE 'true' END),
              'schema', json(d.schema), 'views', json(d.views), 'layout', json(d.layout),
              'version', d.version, 'schema_version', d.schema_version, 'views_version', d.views_version) AS j,
              d.description AS description
       FROM pages p JOIN databases d ON d.page_id = p.id WHERE p.id = ?1 AND p.kind = 'database'`,
    ).bind(id, me.id, host),
    // Related databases the caller cannot see (P4-R83 m1): their ids leave the schema.
    db.prepare(
      `SELECT DISTINCT x.value ->> '$.config.target' AS t FROM databases d, json_each(d.schema, '$.properties') x
       WHERE d.page_id = ?1 AND x.value ->> '$.type' = 'relation' AND x.value ->> '$.config.target' <> ?1
         AND NOT EXISTS (SELECT 1 FROM pages tp WHERE tp.id = x.value ->> '$.config.target' AND ${rankOnPageSql('tp', '?2')} > 0)`,
    ).bind(id, me.id),
    // Page ids in the saved views the caller cannot see (F6): nearly always none.
    db.prepare(hiddenViewIdsSql('databases d', 'd.page_id = ?1', 'd.views', me.role)).bind(id, me.id),
    // Formulas that may read another database (a formula and a relation in the schema text: no
    // walk of its properties, one row read): nearly always no row answered.
    db.prepare(
      `SELECT y.page_id AS id, y.schema AS own,
              (SELECT json_group_array(json_object('id', d.page_id, 'schema', json(d.schema))) FROM databases d
               WHERE d.page_id IN (SELECT x.value ->> '$.config.target' FROM json_each(y.schema, '$.properties') x WHERE x.value ->> '$.type' = 'relation')) AS targets
       FROM databases y WHERE y.page_id = ?1
         AND instr(y.schema, '"type":"formula"') > 0 AND instr(y.schema, '"type":"relation"') > 0`,
    ).bind(id),
  ];
}

/** A result type as the browser gets it: a page result names no database (a related one may be hidden from the caller). */
function shownType(t: FType): FType {
  if (typeof t === 'string') return t;
  return 'page' in t ? { page: '' } : { list: shownType(t.list) };
}

/** The `formula_types` of a database's read: each formula's result type with its relation targets' schemas; null when there is nothing to type. */
function formulaTypesJson(row: { id: string; own: string; targets: string | null }): string | null {
  const id = row.id;
  try {
    const own = JSON.parse(row.own) as Schema;
    const schemas = new Map<string, Schema>();
    for (const t of JSON.parse(row.targets ?? '[]') as { id: string; schema: Schema }[]) schemas.set(t.id, t.schema);
    schemas.set(id, own);
    return JSON.stringify(Object.fromEntries([...formulaTypes(id, schemas)].map(([p, t]) => [p, shownType(t)])));
  } catch {
    // A broken schema: the browser types its formulas itself, as before.
    return null;
  }
}

/** The database's JSON text from `databaseStatements`' results, masked for the caller; null when it is no database. */
export function databaseJson(results: D1Result[]): string | null {
  const j = (results[0]?.results[0] as { j: string } | undefined)?.j;
  if (!j) return null;
  const hidden = new Set(((results[1]?.results ?? []) as { t: string }[]).map((r) => r.t));
  const unseen = new Set(((results[2]?.results ?? []) as { id: string }[]).map((r) => r.id));
  const typed = results[3]?.results[0] as { id: string; own: string; targets: string | null } | undefined;
  const types = typed ? formulaTypesJson(typed) : null;
  // Nearly always none of these: D1's JSON passes through untouched.
  let out = j;
  if (hidden.size || unseen.size) {
    const d = JSON.parse(j) as { schema: Schema; views: FullView[] };
    if (hidden.size) d.schema = hideTargets(d.schema, (t) => hidden.has(t));
    if (unseen.size) d.views = maskHiddenIds(d.views, unseen);
    out = JSON.stringify(d);
  }
  // The object's closing brace makes room for the types; its views are never re-encoded for them.
  return types ? `${out.slice(0, -1)},"formula_types":${types}}` : out;
}

/**
 * GET /api/databases/:id[?host=<page>]: `{database: {id, title, icon, level, locked, inline,
 * in_page (its parent is `host`), trashed, schema, views, layout, version, schema_version,
 * views_version}}`, JSON built by D1 in the batch that reads the access
 * (`view`; a trashed database stays readable, as GET /api/pages/:id). One D1 call.
 */
export async function databaseBody(db: D1Database, me: AuthUser, id: string, host: string | null = null, origin = ''): Promise<string> {
  const { access, extra } = await pageAccess(db, me, id, databaseStatements(db, me, id, host));
  checkLevel(access, 'view');
  const j = await describedJson(db, me, origin, extra);
  if (!j) fail(400, 'not_a_database');
  return `{"database":${j}}`;
}

/**
 * databaseJson with the database's `description` (P7-R78), masked for the caller as their rich
 * text cells are (P7-R92 F5): one more D1 call only when it names pages. Spliced before the
 * object's closing brace: D1's JSON is never re-encoded for it.
 */
export async function describedJson(db: D1Database, me: AuthUser, origin: string, results: D1Result[]): Promise<string | null> {
  const j = databaseJson(results);
  if (!j) return null;
  const raw = (results[0]?.results[0] as { description?: string | null } | undefined)?.description ?? null;
  const shown = raw === null ? null : await readDescription(db, callerOf(me), origin, raw);
  return `${j.slice(0, -1)},"description":${JSON.stringify(shown)}}`;
}

/** Mounted at /api/databases. */
export const databases = new Hono<AppEnv>();

databases.post('/', async (c) => {
  const me = await requireUser(c);
  requireJson(c);
  const input = await jsonBody(c, DESCRIPTION_MAX_BODY);
  // As POST /api/pages: `subpage_block: false` when the caller writes the block itself.
  const { subpage_block: subpageBlock = true, ...fields } = input;
  if (typeof subpageBlock !== 'boolean') fail(400, 'invalid_request');
  const { text, page } = await createDatabase(c.env.DB, me, fields, { origin: new URL(c.req.url).origin, merge: 'agent' });
  const parent = fields.parent as { kind?: unknown; id?: unknown };
  if (subpageBlock && parent.kind === 'page' && typeof parent.id === 'string' && page) {
    // An inline database's block is a `database` block (its ref block), not a subpage block.
    c.executionCtx.waitUntil(appendSubpages(c.env, parent.id, [{ id: page.id, title: page.title, inline: fields.inline === true }], me.id));
  }
  return jsonText(c, text, 201);
});

/**
 * POST /api/databases/:id/placement {inline}: an inline database becomes a full page (its block
 * in the parent's body a subpage block) or back (placement.ts; `edit` on the database and
 * `edit_content` on its parent page; not under a page → 400 not_in_page) → `{ inline }`. One DO call.
 */
/**
 * PATCH /api/databases/:id/description { description, if_schema_version? } (`edit`, unlocked, live;
 * P7-R78, P7-R92): the description as rich text, null or [] removing it. Its id-less page mentions
 * are the placeholders of references the caller cannot see, as GET gives them: the Workspace DO
 * merges them against the stored value under its lock (409 hidden_reference_changed for a changed
 * one or a new hidden reference). `if_schema_version` (a tab's edit): the version it read, else 409
 * schema_conflict. Answers `{ description, schema_version }`. One DO call.
 */
databases.patch('/:id/description', async (c) => {
  const me = await requireUser(c);
  const id = c.req.param('id');
  if (!UUID.test(id)) fail(404, 'page_not_found');
  requireJson(c);
  const input = await jsonBody(c, DESCRIPTION_MAX_BODY);
  const v = input.if_schema_version;
  if (input.description === undefined || (v !== undefined && !Number.isSafeInteger(v))) fail(400, 'invalid_request');
  const r = unwrap(
    await workspace(c.env).describe(callerOf(me), id, {
      description: input.description, merge: 'agent', origin: new URL(c.req.url).origin, ...(v !== undefined ? { if_schema_version: v as number } : {}),
    }),
  );
  return c.json({ description: r.description, schema_version: r.schema_version });
});

databases.post('/:id/placement', async (c) => {
  const me = await requireUser(c);
  const { inline } = await body(c);
  const id = c.req.param('id');
  if (typeof inline !== 'boolean') fail(400, 'invalid_request');
  if (!UUID.test(id)) fail(404, 'page_not_found');
  return c.json(unwrap(await workspace(c.env).inline(callerOf(me), id, inline)));
});

/**
 * POST /api/databases/:id/rows/import {rows} or {columns, cells}: up to IMPORT_MAX_ROWS rows at
 * the end of the database, in order (import-rows.ts): Plan 5's `{ title, values? }` rows (a table
 * turned into a database, F14) → 201 `{ created }`, or a CSV's text cells (Plan 6 Task 10, F6) →
 * 201 `{ created, problems }`. A body over IMPORT_BODY_BYTES or more rows → 413 import_too_large.
 * The web session only (F26: 403 account_session_required for an access token). The DO checks
 * `edit_content` and the person's hourly rows-written budget (429 import_limited). One DO call.
 */
databases.post('/:id/rows/import', async (c) => {
  const me = await requireUser(c);
  if (isAgent(me)) fail(403, 'account_session_required');
  requireJson(c);
  const id = c.req.param('id');
  const tooLarge = () => fail(413, 'import_too_large', { params: { max: IMPORT_MAX_ROWS } });
  if (Number(c.req.header('content-length') ?? 0) > IMPORT_BODY_BYTES) tooLarge();
  const text = await c.req.text();
  if (new TextEncoder().encode(text).byteLength > IMPORT_BODY_BYTES) tooLarge();
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    fail(400, 'invalid_request');
  }
  const body = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as { rows?: unknown; columns?: unknown; cells?: unknown };
  // Either form, never both.
  const rows = body.rows;
  const cellsForm = body.columns !== undefined || body.cells !== undefined;
  if (rows === undefined ? !cellsForm : !Array.isArray(rows) || cellsForm) fail(400, 'invalid_request');
  const count = Array.isArray(rows) ? rows.length : Array.isArray(body.cells) ? body.cells.length : 0;
  if (count > IMPORT_MAX_ROWS) tooLarge();
  if (!UUID.test(id)) fail(404, 'page_not_found');
  const forDo = Array.isArray(rows) ? rows : { columns: body.columns, cells: body.cells };
  return jsonText(c, unwrap(await workspace(c.env).importRows(callerOf(me), id, forDo)), 201);
});

databases.get('/:id', async (c) => {
  const me = await requireUser(c);
  // ?host=<page>: `in_page` says whether the database is that page's child (a database block's host);
  // false for a page the caller cannot see, so it never tells a hidden parent apart (review M6).
  const host = c.req.query('host') ?? null;
  return jsonText(c, await databaseBody(c.env.DB, me, c.req.param('id'), host !== null && UUID.test(host) ? host : null, new URL(c.req.url).origin));
});

databases.patch('/:id/schema', async (c) => {
  const me = await requireUser(c);
  const id = c.req.param('id');
  const input = await body(c);
  if (!UUID.test(id)) fail(404, 'page_not_found');
  // Optional precondition (P4-R81, P4-R82): the databases.schema_version the edit was built on.
  const want = input.if_schema_version;
  if (want !== undefined && (typeof want !== 'number' || !Number.isSafeInteger(want) || want < 0)) fail(400, 'invalid_request');
  return c.json(unwrap(await workspace(c.env).updateSchema(callerOf(me), id, input.ops, want as number | undefined)));
});

/**
 * PATCH /api/databases/:id/views {ops}: up to 20 view operations (shared applyViewOps; `edit` on
 * the database, unlocked; the DO checks) → `{ views, views_version }`. One DO call.
 */
databases.patch('/:id/views', async (c) => {
  const me = await requireUser(c);
  const id = c.req.param('id');
  const input = await body(c);
  if (!UUID.test(id)) fail(404, 'page_not_found');
  return jsonText(c, unwrap(await workspace(c.env).updateViews(callerOf(me), { db: id }, input.ops)));
});

/** The layout route's bodies: at most 32 KB (a layout names property ids and section names only). */
const MAX_LAYOUT_BODY = 32_768;

/**
 * PATCH /api/databases/:id/layout {layout}: the row page layout (spec §4, Plan 5 Task 9; `edit` on
 * the database, unlocked; the DO checks and normalizes) → `{ layout, views_version }`. One DO call.
 */
databases.patch('/:id/layout', async (c) => {
  const me = await requireUser(c);
  const id = c.req.param('id');
  requireJson(c);
  const input = await jsonBody(c, MAX_LAYOUT_BODY);
  if (!UUID.test(id)) fail(404, 'page_not_found');
  return jsonText(c, unwrap(await workspace(c.env).setLayout(callerOf(me), id, input.layout)));
});

/**
 * POST /api/databases/:id/rows/read {ids}: up to 100 rows of this database by id, each checked by
 * its own visibility in the DO (`readRows`), so a reader who sees related rows but not their
 * database still gets them, with `database.title` null (F19). Ids the reader cannot see, unknown
 * ones and rows of another database are left out alike; none left → 404 page_not_found. The
 * Worker checks nothing itself: one DO call.
 */
databases.post('/:id/rows/read', async (c) => {
  const me = await requireUser(c);
  const id = c.req.param('id');
  const input = await body(c);
  if (!UUID.test(id)) fail(404, 'page_not_found');
  const opt = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : undefined);
  return jsonText(c, unwrap(await workspace(c.env).rows(callerOf(me), input.ids, { tz: opt('tz'), locale: opt('locale'), db: id, origin: new URL(c.req.url).origin })));
});

/**
 * POST /api/databases/:id/duplicate {after?, title?, subpage_block?}: a copy of the database right
 * after it (or after the sibling `after`) with the same title (or `title`): schema, views, rows
 * with their values, bodies and files (pages/duplicate.ts; `edit` on the database's parent, `view`
 * on the database; the DO checks). As POST /api/databases, a copy under a page gets a subpage block
 * in that page's body unless `subpage_block: false`. 201 `{ page }`.
 */
databases.post('/:id/duplicate', async (c) => {
  const me = await requireUser(c);
  const { after, title, subpage_block: subpageBlock = true } = await body(c);
  if (typeof subpageBlock !== 'boolean') fail(400, 'invalid_request');
  if (!(after === undefined || after === null || (typeof after === 'string' && UUID.test(after)))) fail(400, 'invalid_position');
  if (title !== undefined && typeof title !== 'string') fail(400, 'invalid_title');
  const clean = typeof title === 'string' ? (title.trim() === '' ? '' : (cleanLabel(title, MAX_TITLE) ?? fail(400, 'title_too_long', { params: { max: MAX_TITLE } }))) : undefined;
  const id = c.req.param('id');
  if (!UUID.test(id)) fail(404, 'page_not_found');
  const out = JSON.parse(
    unwrap(await workspace(c.env).duplicatePages(callerOf(me), id, { database: true, ...(after !== undefined ? { after: after as string | null } : {}), ...(clean !== undefined ? { title: clean } : {}) })),
  ) as DuplicateAnswer;
  if (subpageBlock) appendCopyBlock(c.env, (p) => c.executionCtx.waitUntil(p), out, me.id);
  return c.json({ page: out.page, ...(out.rewrite_incomplete ? { rewrite_incomplete: true } : {}) }, 201);
});

/**
 * POST /api/databases/:id/rows/:rowId/duplicate: the row and its sub-items as new rows right after
 * it (databases/duplicate.ts; `edit_content` on the database, `view` on the row). 201 `{ page }`.
 */
databases.post('/:id/rows/:rowId/duplicate', async (c) => {
  const me = await requireUser(c);
  await body(c);
  const { id, rowId } = c.req.param();
  if (!UUID.test(id) || !UUID.test(rowId)) fail(404, 'page_not_found');
  return jsonText(c, unwrap(await workspace(c.env).duplicateRow(callerOf(me), id, rowId)), 201);
});

// --- templates (Plan 6 Task 8) ---------------------------------------------------------------------

/** A template write needs the web session (F26): an access token or an AI connection → 403 account_session_required. */
async function sessionUser(c: Context<AppEnv>): Promise<AuthUser> {
  const me = await requireUser(c);
  if (isAgent(me)) fail(403, 'account_session_required');
  return me;
}

/** GET /api/databases/:id/templates (`view`) → `{ templates: [{ id, title, icon, position }], default_template }`. One DO call. */
databases.get('/:id/templates', async (c) => {
  const me = await requireUser(c);
  const id = c.req.param('id');
  if (!UUID.test(id)) fail(404, 'page_not_found');
  return jsonText(c, unwrap(await workspace(c.env).listTemplates(callerOf(me), id)));
});

/** POST /api/databases/:id/templates { title?, from? } (`edit`, the web session) → 201 `{ template }`. One DO call. */
databases.post('/:id/templates', async (c) => {
  const me = await sessionUser(c);
  const input = await body(c);
  const id = c.req.param('id');
  if (!UUID.test(id)) fail(404, 'page_not_found');
  return jsonText(c, unwrap(await workspace(c.env).createTemplate(callerOf(me), id, input)), 201);
});

/**
 * PUT /api/databases/:id/default-template { template, view? } (`edit`, the web session): the
 * database's default (`{ default_template }`) or one view's (`{ views, views_version }`). One DO call.
 */
databases.put('/:id/default-template', async (c) => {
  const me = await sessionUser(c);
  const input = await body(c);
  const id = c.req.param('id');
  if (!UUID.test(id)) fail(404, 'page_not_found');
  return jsonText(c, unwrap(await workspace(c.env).setDefaultTemplate(callerOf(me), id, input)));
});

/**
 * POST /api/databases/:id/rows/from-template { template?, view?, values?, after?, tz }
 * (`edit_content`, the web session) → 201 `{ rows }`: a row made from the view's default template,
 * the database's, the one named, or none ('none'). One DO call.
 */
databases.post('/:id/rows/from-template', async (c) => {
  const me = await sessionUser(c);
  const input = await body(c);
  const id = c.req.param('id');
  if (!UUID.test(id)) fail(404, 'page_not_found');
  return jsonText(c, unwrap(await workspace(c.env).createFromTemplate(callerOf(me), id, input)), 201);
});

/**
 * POST /api/pages/:id/apply-template { template, tz } (`edit_content` on an empty row, the web
 * session) → `{ row }`: the template's values fill the row's empty ones, its body and sub-pages
 * become the row's. One DO call.
 */
export async function applyTemplateRoute(c: Context<AppEnv>) {
  const me = await sessionUser(c);
  const input = await body(c);
  return jsonText(c, unwrap(await workspace(c.env).applyTemplate(callerOf(me), c.req.param('id') ?? '', input)));
}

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
  return jsonText(c, unwrap(await workspace(c.env).createRows(callerOf(me), id, input.rows, { origin: new URL(c.req.url).origin })), 201);
});

/**
 * POST /api/databases/:id/forms/:viewId/responses {answers}: a form view's answers as a new row
 * (forms.ts; `view` on the database is enough, the DO checks) → 201 `{ row: { id } }`. One DO call;
 * 429 form_rate_limited with Retry-After past a person's form limits.
 */
databases.post('/:id/forms/:viewId/responses', async (c) => {
  const me = await requireUser(c);
  const { id, viewId } = c.req.param();
  const input = await body(c);
  if (!UUID.test(id)) fail(404, 'page_not_found');
  return jsonText(c, unwrap(await workspace(c.env).submitForm(callerOf(me), id, viewId, input.answers)), 201);
});

/**
 * POST /api/databases/:id/rows/move {moves}: up to 50 row moves (moves.ts; `view` on the database
 * here, `edit_content` on every moved row in the DO, all or none) → {rows}. The Worker checks the
 * access in one D1 call and makes one DO call.
 */
databases.post('/:id/rows/move', async (c) => {
  const me = await requireUser(c);
  const id = c.req.param('id');
  const input = await body(c);
  const { access } = await pageAccess(c.env.DB, me, id);
  const { page } = requireLive(access, 'view');
  if (page.kind !== 'database') fail(400, 'not_a_database');
  return jsonText(c, unwrap(await workspace(c.env).moveRows(callerOf(me), id, input.moves)));
});

/**
 * POST /api/databases/:id/query (`view`; body ≤ 64 KB, Workspace.query's input): the DO's JSON
 * text, passed through. The Worker checks the access in one D1 call and makes one DO call. With
 * `link` (a linked view block showing this database, F24) the same batch reads the link: one of
 * another database, or a host the caller cannot see, answers 404 page_not_found, naming neither.
 */
databases.post('/:id/query', async (c) => {
  const me = await requireUser(c);
  const id = c.req.param('id');
  const input = await body(c);
  const link = input.link ?? null;
  if (link !== null && (typeof link !== 'string' || !UUID.test(link))) fail(404, 'page_not_found');
  const linkStmt = link === null ? [] : [
    c.env.DB.prepare(`SELECT l.database_id, ${rankOnPageSql('h', '?2')} AS hr FROM linked_views l JOIN pages h ON h.id = l.host_id WHERE l.id = ?1 AND l.deleted_at IS NULL`).bind(link, me.id),
  ];
  const { access, extra } = await pageAccess(c.env.DB, me, id, linkStmt);
  // A read: the reader's level without the import cap (P8-R74); rows of imported content answer at view (rowOut).
  const { page, readLevel: level } = checkLevel(access, 'view');
  if (page.kind !== 'database') fail(400, 'not_a_database');
  if (link !== null) {
    const l = extra[0]?.results[0] as { database_id: string; hr: number } | undefined;
    if (!l || l.database_id !== id || l.hr <= 0) fail(404, 'page_not_found');
  }
  return jsonText(c, unwrap(await workspace(c.env).query(callerOf(me), id, input, { level }, new URL(c.req.url).origin)));
});

/**
 * POST /api/databases/:id/export { view?, link?, cursor?, stale_ok?, tz, locale } (Plan 6 Task 9): 1,000 rows a call as
 * CSV lines, `{ header, csv, rows, next_cursor }` (Workspace.exportCsv). The web session only (F26);
 * `view` on the database, guests `full`.
 */
databases.post('/:id/export', async (c) => {
  const me = await requireUser(c);
  requireSession(me);
  const id = c.req.param('id');
  const input = await body(c);
  // A linked view block's view (`link`): checked as the query route checks it (F24).
  const link = input.link ?? null;
  if (link !== null && (typeof link !== 'string' || !UUID.test(link))) fail(404, 'page_not_found');
  const linkStmt = link === null ? [] : [
    c.env.DB.prepare(`SELECT l.database_id, ${rankOnPageSql('h', '?2')} AS hr FROM linked_views l JOIN pages h ON h.id = l.host_id WHERE l.id = ?1 AND l.deleted_at IS NULL`).bind(link, me.id),
  ];
  const { access, extra } = await pageAccess(c.env.DB, me, id, linkStmt);
  // A read: the reader's level without the import cap (P8-R74); rows of imported content answer at view (rowOut).
  const { page, readLevel: level } = checkLevel(access, 'view');
  if (page.kind !== 'database') fail(400, 'not_a_database');
  if (link !== null) {
    const l = extra[0]?.results[0] as { database_id: string; hr: number } | undefined;
    if (!l || l.database_id !== id || l.hr <= 0) fail(404, 'page_not_found');
  }
  requireExportLevel(me, level);
  const { view, cursor, tz, locale, stale_ok } = input;
  const origin = new URL(c.req.url).origin;
  return jsonText(c, unwrap(await workspace(c.env).exportCsv(callerOf(me), id, { view, link, cursor, tz, locale, stale_ok, origin }, { level })));
});

/**
 * GET /api/databases/:id/live: a WebSocket of change notices (live.ts). The same checks as a page
 * room's socket (rooms/routes.ts): an upgrade, our own Origin, `view` on the database; then the DO
 * gets only the handshake headers and the database id. No per-message recheck (P4-R43): the DO
 * closes the socket within DB_LIVE_MAX_MS and the client comes back through these checks.
 */
databases.get('/:id/live', async (c) => {
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') fail(426, 'websocket_required');
  // A page on another site can open a WebSocket with the victim's cookie (no CORS for sockets).
  const origin = c.req.header('origin');
  if (origin !== undefined && origin !== new URL(c.req.url).origin) fail(403, 'forbidden');
  const me = await requireUser(c);
  const id = c.req.param('id');
  const { access } = await pageAccess(c.env.DB, me, id);
  const { page } = checkLevel(access, 'view');
  if (page.kind !== 'database') fail(400, 'not_a_database');
  const res = await workspace(c.env).fetch(forwardedLive(c.req.raw, id));
  if (res.status !== 101 || !res.webSocket) return res;
  // A session slid by requireUser re-sends its cookie (Hono's prepared headers are not on a raw Response).
  const out = new Headers();
  for (const cookie of c.res.headers.getSetCookie()) out.append('set-cookie', cookie);
  return new Response(null, { status: 101, webSocket: res.webSocket, headers: out });
});

/**
 * GET /api/resolve/:ref → `{ id }` of the row addressed `PREFIX-n` when the caller can see it,
 * else 404 page_not_found. One D1 call (address.ts).
 */
export const resolve = new Hono<AppEnv>();
resolve.get('/:ref', async (c) => {
  const me = await requireUser(c);
  const a = addressOf(c.req.param('ref'));
  if (!a) fail(404, 'page_not_found');
  const row = await addressesStmt(c.env.DB, [a], me.id).first<AddressRow>();
  // A row of template content does not exist for a token (P7-R68, final review F2).
  if (!row || (isAgent(me) && row.tpl)) fail(404, 'page_not_found');
  return c.json({ id: row.id });
});

/**
 * GET /api/pages/:id/properties?tz=&locale= → `{ database: { id, title, schema, layout }, row }` (`view`
 * on the row; the DO checks it): the row's values as the caller sees them, volatile formulas in
 * `tz`. One DO call.
 */
export async function getProperties(c: Context<AppEnv>) {
  const me = await requireUser(c);
  const opt = (k: string) => c.req.query(k) || undefined;
  const out = await workspace(c.env).rows(callerOf(me), [c.req.param('id') ?? ''], { tz: opt('tz'), locale: opt('locale'), one: true, origin: new URL(c.req.url).origin });
  return jsonText(c, unwrap(out));
}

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
  const rowId = c.req.param('id') ?? '';
  // Staged uploads named by files values (`{ name, file_upload }`, /v1/file_uploads; Plan 7 Task 7)
  // are attached to the row first and written as its files; a refused write puts them back.
  const staged = await resolveFileUploads(c.env, me, rowId, input.values as Record<string, unknown>);
  // A template's values need the web session (F26, the DO dispatches them).
  let out: Awaited<ReturnType<ReturnType<typeof workspace>['writeValues']>>;
  try {
    out = await workspace(c.env).writeValues(callerOf(me), rowId, staged.values, {
      session: me.via === 'session',
      origin: new URL(c.req.url).origin,
      ...(since === undefined ? {} : { ifUnchangedSince: since as number }),
    });
  } catch (e) {
    await staged.undo();
    throw e;
  }
  if (!out.ok) await staged.undo();
  return jsonText(c, unwrap(out));
}
