import { atLeast, fromNotionPropertyInput, fromRichText, isObj, refsOfHref, toNotionPage, toRichText, uuidOf, type NotionCtx, type RichInline, type PageMeta, type PropertyInput } from '@ernation/shared';
import { Hono, type Context } from 'hono';
import { requireNotImported } from '../import/lock';
import { checkLevel, pageAccess, rankOnPageSql, type PageAccess } from '../acl/acl';
import { fail, jsonBody } from '../auth/http';
import type { AuthUser } from '../auth/session';
import { appendSubpages, relinkRestored } from '../content/content';
import { dataSourceStmt, type AddressRow } from '../databases/address';
import { unwrap } from '../databases/result';
import { createDatabase, DESCRIPTION_MAX_BODY } from '../databases/routes';
import { descriptionVisibility, parseDescription } from '../databases/description';
import { VISIBLE_NO_TEMPLATES_SQL } from '../export/export';
import { callerOf, workspace } from '../databases/stub';
import type { AppEnv } from '../env';
import { patchPage, restorePage, trashPage } from '../pages/write';
import { fileSigner, imageFilePath, type FileSigner } from '../files/signed';
import { parentBlockSql } from '../rooms/db-parent';
import { sendPageMeta } from '../rooms/page-room';
import { v1Json, v1User } from './door';

// /v1/databases (Plan 7 Task 3; spec §8): Notion's database object over ErNation's database page.
// A database has exactly one data source (multiple sources are Aşama 2): its id is
// `COALESCE(databases.data_source_id, page_id)` (P7-R14/F7), and every route that takes an id takes
// either. The writes are the functions /api and MCP use (createDatabase, patchPage, trashPage,
// restorePage, the DO's placement); the Worker parses only the database's own row.

/** JSON bodies of the /v1 database and data source routes: at most 64 KB (as /api/databases). */
export const V1_MAX_BODY = 65_536;

/** A /v1 request body: JSON (no content type required: the bearer token is no ambient credential), at most 64 KB; none is `{}`. */
export const v1Body = (c: Context<AppEnv>) => jsonBody(c, V1_MAX_BODY);
/** A /v1 body that may carry a database's description (P7-R92 F9): as /api's, 20,000 characters in any script fit. */
export const v1DescribedBody = (c: Context<AppEnv>) => jsonBody(c, DESCRIPTION_MAX_BODY);

/** A database's own row as `databaseRowStmt` reads it. */
export type DatabaseRow = {
  id: string; title: string; icon: string | null; cover: string | null; locked: number; trashed_at: number | null;
  created_at: number; created_by: string; edited_at: number; edited_by: string; parent_kind: string; parent_id: string | null; space_kind: string;
  schema: string; data_source_id: string | null; inline: number; parent_seen: number;
  /** The block holding the database in its parent page's body (`parentBlockSql`, Task 9c), else null; databaseObject shows it only with `parent_seen`. */
  parent_block?: string | null;
  /** Its description's stored JSON (P7-R78), unmasked: databaseObject masks it with `seen`. */
  description: string | null;
};

/**
 * The database page and its `databases` row (?1 the database, ?2 the caller): `parent_seen` says
 * whether the caller sees its parent page, and only then `parent_block` names the block that holds
 * the database in that page's body (Task 9c, rooms/db-parent.ts: one index row, no D1 call of its own).
 */
export function databaseRowStmt(db: D1Database, id: string, userId: string): D1PreparedStatement {
  return db.prepare(
    `SELECT x.id, x.title, x.icon, x.cover, x.locked, x.trashed_at, x.created_at, x.created_by, x.edited_at, x.edited_by, x.parent_kind, x.parent_id, x.space_kind,
            x.schema, x.data_source_id, x.inline, x.description, x.parent_seen,
            CASE WHEN x.parent_seen AND x.parent_kind = 'page' AND x.stored_block IS NOT NULL THEN ${parentBlockSql('x.stored_block', 'x.parent_id')} END AS parent_block FROM (
       SELECT p.id, p.title, p.icon, p.cover, p.locked, p.trashed_at, p.created_at, p.created_by, p.edited_at, p.edited_by, p.parent_kind, p.parent_id, p.space_kind,
              d.schema, d.data_source_id, d.inline, d.description, d.parent_block AS stored_block,
              (p.parent_kind IN ('page', 'database') AND EXISTS (SELECT 1 FROM pages pp WHERE pp.id = p.parent_id AND ${rankOnPageSql('pp', '?2')} > 0)) AS parent_seen
       FROM pages p JOIN databases d ON d.page_id = p.id WHERE p.id = ?1 AND p.kind = 'database') x`,
  ).bind(id, userId);
}

/**
 * The database a /v1 id names (P7-R14/F7): a database id, or a data source id. One `pageAccess`
 * batch reads the id's page with `dataSourceStmt` and `extras(id)` (statements over the database
 * id), so a database id, or a data source id equal to it, costs one D1 call. A Notion data source
 * id that differs from its database's id (Plan 8) costs one more access read of that database. A
 * page the caller cannot see and a missing one are both 404 page_not_found; a visible page that is
 * no database → 400 not_a_database. `extra` holds `extras`' results.
 */
export function resolveDatabase(
  c: Context<AppEnv>,
  me: AuthUser,
  raw: string,
  extras: (dbId: string) => D1PreparedStatement[] = () => [],
): Promise<{ id: string; access: PageAccess; extra: D1Result[] }> {
  return resolveDatabaseIn(c.env.DB, me, raw, extras);
}

/** `resolveDatabase` on a D1 binding (the routes and tools that hold no request context: Task 7's views). */
export async function resolveDatabaseIn(
  db: D1Database,
  me: AuthUser,
  raw: string,
  extras: (dbId: string) => D1PreparedStatement[] = () => [],
): Promise<{ id: string; access: PageAccess; extra: D1Result[] }> {
  const id = uuidOf(raw) ?? fail(404, 'page_not_found');
  const first = await pageAccess(db, me, id, [dataSourceStmt(db, id, me.id), ...extras(id)]);
  const direct = first.access !== null && first.access.level !== 'none' && first.access.page.kind === 'database';
  const ds = first.extra[0]?.results[0] as AddressRow | undefined;
  if (!direct && ds && ds.id !== id) {
    const again = await pageAccess(db, me, ds.id, extras(ds.id));
    return { id: ds.id, access: databaseLevel(again.access), extra: again.extra };
  }
  return { id, access: databaseLevel(first.access), extra: first.extra.slice(1) };
}

/**
 * The reader's access to a database: missing, hidden, a template or template content (P6-R68
 * `under_template`: an inline database inside a template, read only in the template's editor;
 * P7-R57) → 404 page_not_found alike; a visible page that is no database → 400 not_a_database.
 */
function databaseLevel(access: PageAccess | null): PageAccess {
  const a = checkLevel(access, 'view');
  if (a.page.template || a.page.under_template) fail(404, 'page_not_found');
  if (a.page.kind !== 'database') fail(400, 'not_a_database');
  return a;
}

/** What a Worker-built Notion object knows of its reader: `visible` names the pages they see. */
export function workerNotionCtx(c: Context<AppEnv>, visible: (id: string) => boolean, signedFile?: FileSigner): NotionCtx {
  return {
    origin: new URL(c.req.url).origin, now: Date.now(), tz: c.env.WORKSPACE_TZ ?? 'UTC', lang: c.get('lang') ?? 'tr',
    dataSourceOf: (id) => id, visible, ...(signedFile ? { signedFile } : {}),
  };
}

/** The signer of a database's file icon and cover (P7-R76; none when neither is a file). */
export const databaseSigner = (c: Context<AppEnv>, row: { icon: string | null; cover: string | null }) =>
  fileSigner(c.env, new URL(c.req.url).origin, [imageFilePath(row.icon), imageFilePath(row.cover)]);

/** Plain text of a Notion rich text array (`plain_text`, else `text.content`); undefined when absent. */
export function plainOf(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) fail(400, 'invalid_rich_text');
  return v.map((t) => (isObj(t) && typeof t.plain_text === 'string' ? t.plain_text : isObj(t) && isObj(t.text) && typeof t.text.content === 'string' ? t.text.content : '')).join('');
}

/** A Notion icon or cover input as ErNation stores it: an emoji, or an external https address (`url:…`); null removes it. */
function fileInput(v: unknown, emoji: boolean, code: 'invalid_icon' | 'invalid_cover'): string | null {
  if (v === null) return null;
  if (!isObj(v)) return fail(400, code);
  if (emoji && v.type === 'emoji' && typeof v.emoji === 'string') return v.emoji;
  if (v.type === 'external' && isObj(v.external) && typeof v.external.url === 'string') return `url:${v.external.url}`;
  return fail(400, code);
}

/**
 * Refuses (400 its code) an external icon or cover whose address names a page or file of this
 * workspace (`refsOfHref`: `/p/<id>`, `/api/files/<page>/…`, `?peek=<row>`, however spelled) that
 * the writer cannot see, as url and files values are (P7-R52; review m8). One D1 call, only when an
 * address names one.
 */
async function seenAddresses(c: Context<AppEnv>, me: AuthUser, values: [string | null | undefined, 'invalid_icon' | 'invalid_cover'][]): Promise<void> {
  const origin = new URL(c.req.url).origin;
  const named = values.flatMap(([v, code]) => (typeof v === 'string' && v.startsWith('url:') ? [{ ids: refsOfHref(v.slice(4), origin), code }] : [])).filter((n) => n.ids.length > 0);
  if (named.length === 0) return;
  const ask = [...new Set(named.flatMap((n) => n.ids))];
  // Template content is no page a token caller may name (P7-R68).
  const r = await c.env.DB.prepare(VISIBLE_NO_TEMPLATES_SQL).bind(JSON.stringify(ask), me.id).first<{ j: string }>();
  const seen = new Set((JSON.parse(r?.j ?? '{"visible":[]}') as { visible: string[] }).visible);
  for (const n of named) if (n.ids.some((id) => !seen.has(id))) fail(400, n.code);
}

/**
 * The database object of `row`. `seen`: which pages its description names the reader sees
 * (`descriptionOf`); a page they cannot see reads as Notion's inaccessible placeholder (P7-R78).
 * `signedFile`: its file icon and cover signed (`databaseSigner`, P7-R76).
 */
export function databaseObject(c: Context<AppEnv>, row: DatabaseRow, seen: (id: string) => boolean = () => false, signedFile?: FileSigner): Record<string, unknown> {
  const meta: PageMeta = {
    id: row.id, parent_kind: row.parent_kind, parent_id: row.parent_id, space_kind: row.space_kind, icon: row.icon, cover: row.cover,
    locked: row.locked === 1, trashed_at: row.trashed_at, created_at: row.created_at, created_by: row.created_by, edited_at: row.edited_at,
    edited_by: row.edited_by, title: row.title,
  };
  const ctx = workerNotionCtx(c, (id) => id === row.parent_id && row.parent_seen === 1, signedFile);
  const page = toNotionPage({ meta }, null, ctx);
  return {
    object: 'database',
    id: row.id,
    title: toRichText(row.title ? [{ type: 'text', text: row.title, styles: {} }] : [], ctx),
    description: toRichText(parseDescription(row.description) ?? [], workerNotionCtx(c, seen)),
    icon: page.icon,
    cover: page.cover,
    // Notion's parent of a database inside a column or toggle is that block (Task 9c); a hidden parent page is the workspace (P7-R12/F5).
    parent: row.parent_seen === 1 && row.parent_block ? { type: 'block_id', block_id: row.parent_block } : page.parent,
    is_inline: row.inline === 1,
    is_locked: row.locked === 1,
    in_trash: page.in_trash,
    archived: page.archived,
    created_time: page.created_time,
    last_edited_time: page.last_edited_time,
    url: page.url,
    public_url: null,
    data_sources: [{ id: row.data_source_id ?? row.id, name: row.title }],
  };
}

/**
 * Which pages the description of `row` names the caller sees (P7-R78): one D1 call when it names
 * any, none otherwise.
 */
export const descriptionOf = (c: Context<AppEnv>, me: AuthUser, row: DatabaseRow) =>
  descriptionVisibility(c.env.DB, callerOf(me), new URL(c.req.url).origin, parseDescription(row.description));

/**
 * A /v1 description input (Notion rich text; null or [] removes it) parsed, its `$hidden`
 * placeholders marked: the Workspace DO merges it against the stored value when it writes
 * (`describeDatabase`, P7-R92 F3), POST against none. Not rich text → 400.
 */
export function descriptionInput(raw: unknown): RichInline[] | null {
  if (raw === null) return null;
  const r = fromRichText(raw);
  if (!r.ok) return fail(400, r.code, r.params ? { params: r.params } : {});
  return r.inline;
}

/** Writes a /v1 description through the Workspace DO (merged against the stored value under its lock). */
export async function writeDescription(c: Context<AppEnv>, me: AuthUser, id: string, description: RichInline[] | null): Promise<void> {
  unwrap(await workspace(c.env).describe(callerOf(me), id, { description, merge: 'notion', origin: new URL(c.req.url).origin, lang: c.get('lang') ?? 'tr' }));
}

/** The database object of `raw` as `me` sees it: one D1 call (two for a differing data source id; one more when its description names pages). */
async function databaseAnswer(c: Context<AppEnv>, me: AuthUser, raw: string): Promise<Response> {
  const { extra } = await resolveDatabase(c, me, raw, (id) => [databaseRowStmt(c.env.DB, id, me.id)]);
  const row = extra[0]?.results[0] as DatabaseRow | undefined;
  if (!row) fail(404, 'page_not_found');
  return c.json(databaseObject(c, row, await descriptionOf(c, me, row), await databaseSigner(c, row)));
}

export const v1Databases = new Hono<AppEnv>();

v1Databases.get('/:id', (c) => databaseAnswer(c, v1User(c, 'read_content'), c.req.param('id')));

/**
 * POST /v1/databases { parent: { type: 'page_id', page_id }, title?, description?, icon?, is_inline?,
 * initial_data_source: { properties } } (`insert_content`): a database under a page, as POST
 * /api/databases makes it (a workspace parent → 400 invalid_request). The title property takes the
 * name given there; relations, rollups and formulas go through PATCH /v1/data_sources/:id (Plan 4's
 * rule). Its data source id is its own id (`data_source_id` stays NULL).
 */
v1Databases.post('/', async (c) => {
  const me = v1User(c, 'insert_content');
  const body = await v1DescribedBody(c);
  const parent = body.parent;
  if (!isObj(parent) || (parent.type !== undefined && parent.type !== 'page_id') || parent.page_id === undefined) fail(400, 'invalid_request');
  const pageId = uuidOf(parent.page_id) ?? fail(404, 'page_not_found');
  const source = isObj(body.initial_data_source) ? body.initial_data_source : {};
  const props = source.properties ?? {};
  if (!isObj(props)) fail(400, 'invalid_schema');
  let titleName: string | undefined;
  const properties: PropertyInput[] = [];
  for (const [name, v] of Object.entries(props)) {
    const r = fromNotionPropertyInput(name, v);
    if (!r.ok) fail(400, r.code);
    if (r.input.type !== 'title') properties.push(r.input);
    else if (titleName === undefined) titleName = r.input.name;
    else fail(400, 'invalid_schema');
  }
  const inline = body.is_inline ?? false;
  if (typeof inline !== 'boolean') fail(400, 'invalid_request');
  const icon = body.icon !== undefined ? fileInput(body.icon, true, 'invalid_icon') : undefined;
  await seenAddresses(c, me, [[icon, 'invalid_icon']]);
  // Its description (P7-R78): no stored value, so no placeholder and no hidden reference passes.
  const description = body.description !== undefined ? descriptionInput(body.description) : undefined;
  const { page } = await createDatabase(c.env.DB, me, {
    parent: { kind: 'page', id: pageId },
    title: plainOf(body.title) ?? '',
    ...(icon !== undefined ? { icon } : {}),
    ...(description !== undefined ? { description } : {}),
    inline,
    properties,
    ...(titleName !== undefined ? { title_name: titleName } : {}),
  }, { origin: new URL(c.req.url).origin, merge: 'notion' });
  if (!page) fail(404, 'page_not_found');
  // As POST /api/databases: the parent's body gets the database's block after the response.
  c.executionCtx.waitUntil(appendSubpages(c.env, pageId, [{ id: page.id, title: page.title, inline }], me.id));
  return databaseAnswer(c, me, page.id);
});

/**
 * PATCH /v1/databases/:id { title?, description?, icon?, cover?, is_locked?, is_inline?, in_trash? | archived? }
 * (`update_content`): the database page's title, description (P7-R78), icon, cover and lock (patchPage: `edit`, a lock
 * `full`), its placement (the DO, as POST /api/databases/:id/placement), its trash (trashPage /
 * restorePage, `full`). Answers the database object.
 *
 * Every input, level and state the writes check is checked before the first write (review m5):
 * a refusal writes nothing. Then: restore, an unlock (with the title, icon and cover: a locked
 * page takes them only with its unlock), the placement, the title, icon and cover with a lock (a
 * lock comes last, so it never refuses this call's own placement), the trash.
 */
v1Databases.patch('/:id', async (c) => {
  const me = v1User(c, 'update_content');
  const body = await v1DescribedBody(c);
  const trash = body.in_trash ?? body.archived;
  if (trash !== undefined && typeof trash !== 'boolean') fail(400, 'invalid_request');
  if (body.is_inline !== undefined && typeof body.is_inline !== 'boolean') fail(400, 'invalid_request');
  if (body.is_locked !== undefined && typeof body.is_locked !== 'boolean') fail(400, 'invalid_lock');
  const inline = body.is_inline as boolean | undefined;
  const lock = body.is_locked as boolean | undefined;
  const meta: Record<string, unknown> = {};
  const title = plainOf(body.title);
  if (title !== undefined) meta.title = title;
  if (body.icon !== undefined) meta.icon = fileInput(body.icon, true, 'invalid_icon');
  if (body.cover !== undefined) meta.cover = fileInput(body.cover, false, 'invalid_cover');
  const describes = body.description !== undefined;
  const description = describes ? descriptionInput(body.description) : undefined;
  const { id, access } = await resolveDatabase(c, me, c.req.param('id'));
  const named = Object.keys(meta).length > 0;
  const edits = named || describes || inline !== undefined;
  // A database's lock and trash need `full` (P5-R71), the rest `edit`; a trashed one takes nothing
  // but its restore; a locked one takes edits only with its unlock.
  // A database of the open Notion import run is read-only (Plan 8 F6): 409 import_locked, before the level the lock capped at view.
  requireNotImported(access.page);
  if (!atLeast(access.level, trash !== undefined || lock !== undefined ? 'full' : 'edit')) fail(403, 'forbidden');
  if (access.page.trashed_at !== null && trash !== false && (edits || lock !== undefined)) fail(404, 'page_not_found');
  if (access.page.locked && lock !== false && edits) fail(409, 'page_locked');
  await seenAddresses(c, me, [[meta.icon as string | null | undefined, 'invalid_icon'], [meta.cover as string | null | undefined, 'invalid_cover']]);
  const db = c.env.DB;
  const onMeta = (m: Parameters<typeof sendPageMeta>[2]) => c.executionCtx.waitUntil(sendPageMeta(c.env, id, m));
  if (trash === false) await restorePage(db, me, id, (p) => c.executionCtx.waitUntil(relinkRestored(c.env, p, me.id)), c.env);
  if (lock === false) await patchPage(db, me, id, { ...meta, locked: false }, onMeta);
  if (inline !== undefined) unwrap(await workspace(c.env).inline(callerOf(me), id, inline));
  // The description (P7-R78), merged against the stored value in the Workspace DO (P7-R92 F3), before a lock.
  if (description !== undefined) await writeDescription(c, me, id, description);
  if (lock !== false && (named || lock === true)) await patchPage(db, me, id, { ...meta, ...(lock === true ? { locked: true } : {}) }, onMeta);
  if (trash === true) await trashPage(db, me, id, c.env);
  return databaseAnswer(c, me, id);
});
