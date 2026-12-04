import { Hono, type Context } from 'hono';
import { checkLevel, pageAccess, rankOnPageSql, UUID } from '../acl/acl';
import { fail, jsonBody, requireJson } from '../auth/http';
import { requireUser, type AuthUser } from '../auth/session';
import type { AppEnv } from '../env';
import { unwrap } from './result';
import { databaseStatements, describedJson } from './routes';
import { callerOf, workspace } from './stub';
import { hiddenViewIdsSql, linkJsonSql, maskViewsIn } from './views';

// Linked views over REST (Plan 5 Task 1, spec §4): a database block on another page (the host)
// shows the database through its own view set, a `linked_views` row. The Workspace DO writes them
// (views.ts); the Worker reads one with the database in one D1 call. A host or database the
// caller cannot see answers 404 page_not_found, never naming either.

/** JSON bodies of these routes: at most 64 KB. */
const MAX_BODY = 65_536;
/** A block id in a host body. */
const MAX_BLOCK_ID = 100;
/** A block id as editors make them (UUIDs, nanoids): one JSON never escapes, so the cleanup finds it (final review M5). */
const BLOCK_ID = /^[A-Za-z0-9_-]{1,100}$/;

const body = (c: Context<AppEnv>) => {
  requireJson(c);
  return jsonBody(c, MAX_BODY);
};
const jsonText = (c: Context<AppEnv>, text: string, status: 200 | 201 = 200) => c.body(text, status, { 'content-type': 'application/json; charset=UTF-8' });

/**
 * GET /api/linked-views/:id?database=<id>: `{ link: { id, host, block, database, views }, database:
 * <GET /api/databases/:id's database> }`. The database's access batch (`databaseStatements`) gains
 * the link (its database and the caller's rank on its host, F24) and the page ids its views name
 * that the caller cannot see (F6). One D1 call. A link of another database, or a host or database
 * the caller cannot see → 404 page_not_found.
 */
export async function linkedViewBody(db: D1Database, me: AuthUser, linkId: string, databaseId: string, origin = ''): Promise<string> {
  if (!UUID.test(linkId) || !UUID.test(databaseId)) fail(404, 'page_not_found');
  const { access, extra } = await pageAccess(db, me, databaseId, [
    ...databaseStatements(db, me, databaseId),
    db.prepare(
      `SELECT ${linkJsonSql('l')} AS j, l.database_id, ${rankOnPageSql('h', '?2')} AS hr
       FROM linked_views l JOIN pages h ON h.id = l.host_id WHERE l.id = ?1 AND l.deleted_at IS NULL`,
    ).bind(linkId, me.id),
    db.prepare(hiddenViewIdsSql('linked_views l', 'l.id = ?1', 'l.views', me.role)).bind(linkId, me.id),
  ]);
  checkLevel(access, 'view');
  const link = extra[4]?.results[0] as { j: string; database_id: string; hr: number } | undefined;
  if (!link || link.database_id !== databaseId || link.hr <= 0) fail(404, 'page_not_found');
  const database = await describedJson(db, me, origin, extra);
  if (!database) fail(404, 'page_not_found');
  const unseen = new Set(((extra[5]?.results ?? []) as { id: string }[]).map((r) => r.id));
  return `{"link":${maskViewsIn(link.j, unseen)},"database":${database}}`;
}

/** Mounted at /api/linked-views. */
export const linkedViews = new Hono<AppEnv>();

/**
 * POST /api/linked-views {host, block, database, copy_from?} → 201 `{ link }` (views.ts
 * `createLinkedView`; `edit` on the host, `view` on the database; idempotent on host and block).
 */
linkedViews.post('/', async (c) => {
  const me = await requireUser(c);
  const { host, block, database, copy_from: copyFrom } = await body(c);
  if (typeof host !== 'string' || typeof database !== 'string' || !UUID.test(host) || !UUID.test(database)) fail(404, 'page_not_found');
  if (typeof block !== 'string' || !BLOCK_ID.test(block)) fail(400, 'invalid_request');
  if (!(copyFrom === undefined || copyFrom === null || (typeof copyFrom === 'string' && UUID.test(copyFrom)))) fail(400, 'invalid_request');
  const input = { host, block, database, ...(typeof copyFrom === 'string' ? { copy_from: copyFrom } : {}) };
  return jsonText(c, unwrap(await workspace(c.env).createLinkedView(callerOf(me), input)), 201);
});

linkedViews.get('/:id', async (c) => {
  const me = await requireUser(c);
  return jsonText(c, await linkedViewBody(c.env.DB, me, c.req.param('id'), c.req.query('database') ?? '', new URL(c.req.url).origin));
});

/** PATCH /api/linked-views/:id {ops}: up to 20 view operations on the link's set (`edit` on the host, `view` on the database) → `{ views, version }`. One DO call. */
linkedViews.patch('/:id', async (c) => {
  const me = await requireUser(c);
  const id = c.req.param('id');
  const input = await body(c);
  if (!UUID.test(id)) fail(404, 'page_not_found');
  return jsonText(c, unwrap(await workspace(c.env).updateViews(callerOf(me), { link: id }, input.ops)));
});

/**
 * DELETE /api/linked-views/:id?block=<block>&host=<page>: the link of a linked view block deleted
 * in the editor (F15; `edit` on the host, unlocked) → `{ ok: true }`; one 'schema' change on the
 * host. Only the row of that very block on that very page goes (P5-R77: a pasted copy still
 * naming another page's link never deletes it), and only softly: bringing the block back revives
 * it with its settings (POST with the same host and block). One DO call. Soft-deleted rows, and
 * rows whose block went another way (an agent's replace), go with the weekly cleanup
 * (linked-cleanup.ts).
 */
linkedViews.delete('/:id', async (c) => {
  const me = await requireUser(c);
  const id = c.req.param('id');
  const block = c.req.query('block') ?? '';
  const host = c.req.query('host') ?? '';
  if (!UUID.test(id) || !UUID.test(host) || block.length < 1 || block.length > MAX_BLOCK_ID) fail(404, 'page_not_found');
  return jsonText(c, unwrap(await workspace(c.env).deleteLinkedView(callerOf(me), id, { block, host })));
});
