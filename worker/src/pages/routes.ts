import { Hono, type Context } from 'hono';
import { appendSubpages, relinkRestored, relinkSubpage } from '../content/content';
import type { AppEnv } from '../env';
import { fail, jsonBody, requireJson } from '../auth/http';
import { isAgent, requireUser } from '../auth/session';
import { changesBody } from '../changes';
import { treeBody, trashBody } from './tree';
import { sendPageMeta } from '../rooms/page-room';
import { appendCopyBlock, type DuplicateAnswer } from './duplicate';
import { pageBacklinks } from './backlinks';
import { createPage, deleteFavorite, movePage, pageDetail, patchPage, purgePage, putFavorite, restorePage, trashPage } from './write';
import { drainRoomPurges } from '../rooms/purge';
import { CRON_SUBREQUESTS } from '../cron-budget';
import { applyTemplateRoute, getProperties, patchProperties } from '../databases/routes';
import { unwrap } from '../databases/result';
import { callerOf, workspace } from '../databases/stub';

const MAX_BODY = 8192;
/** PATCH /api/pages/:id: a database's description (P7-R78) is rich text up to a rich_text value's size, as a row's values route takes (64 KB). */
const PATCH_MAX_BODY = 65_536;

/** A small JSON object body; a cross-site form cannot send application/json without a CORS preflight. */
const body = (c: Context<AppEnv>) => {
  requireJson(c);
  return jsonBody(c, MAX_BODY);
};
/** A response whose JSON text D1 built. */
const jsonText = (c: Context<AppEnv>, text: string, status: 200 | 201 = 200) =>
  c.body(text, status, { 'content-type': 'application/json; charset=UTF-8' });

/** Mounted at /api/pages, next to the share routes. */
export const pages = new Hono<AppEnv>();

pages.post('/', async (c) => {
  const me = await requireUser(c);
  const input = await body(c);
  // `subpage_block: false`: the caller writes the subpage block itself (the editor puts it where
  // "/Sayfa" or "Dönüştür › Sayfa" was), so the room appends none. Omitted: true.
  const { subpage_block: subpageBlock = true, ...fields } = input;
  if (typeof subpageBlock !== 'boolean') fail(400, 'invalid_request');
  const text = await createPage(c.env, c.env.DB, me, fields);
  // A new child of a page shows in the parent's body as a subpage block (after the response).
  const parent = fields.parent as { kind?: unknown; id?: unknown };
  const made = (JSON.parse(text) as { page: { id: string; title: string; kind: string } | null }).page;
  if (subpageBlock && parent.kind === 'page' && typeof parent.id === 'string' && (made?.kind === 'page' || made?.kind === 'database')) {
    c.executionCtx.waitUntil(appendSubpages(c.env, parent.id, [{ id: made.id, title: made.title }], me.id));
  }
  return jsonText(c, text, 201);
});
/**
 * A row's title, icon, trash or restore bypasses the Workspace DO (one D1 write here): after the
 * response the DO catches up and recomputes what read the row (spec §4, P4-R4).
 */
const rowTouched = (c: Context<AppEnv>, me: { id: string; connection?: { id: string } }) => (dbId: string) =>
  c.executionCtx.waitUntil(workspace(c.env).touched(dbId, me.connection ? { id: me.id, connection: { id: me.connection.id } } : { id: me.id }));

pages.get('/:id', async (c) => jsonText(c, await pageDetail(c.env.DB, await requireUser(c), c.req.param('id'))));
pages.patch('/:id', async (c) => {
  const me = await requireUser(c);
  const id = c.req.param('id');
  // A new cover, lock or view option reaches the page's open editors after the response.
  requireJson(c);
  const input = await jsonBody(c, PATCH_MAX_BODY);
  return jsonText(c, await patchPage(c.env.DB, me, id, input, (meta) => c.executionCtx.waitUntil(sendPageMeta(c.env, id, meta)), rowTouched(c, me)));
});
// The pages linking to this one that the reader can see (Plan 6 Task 6).
pages.get('/:id/backlinks', async (c) => jsonText(c, await pageBacklinks(c.env.DB, await requireUser(c), c.req.param('id'))));
pages.get('/:id/properties', getProperties);
pages.patch('/:id/properties', patchProperties);
// A database template applied to an empty row (Plan 6 Task 8).
pages.post('/:id/apply-template', applyTemplateRoute);
pages.delete('/:id', async (c) => {
  const me = await requireUser(c);
  return c.json(await trashPage(c.env.DB, me, c.req.param('id'), c.env));
});
// A moved page's subpage block moves along, and a restored page's comes back (F7), after the response.
pages.post('/:id/move', async (c) => {
  const me = await requireUser(c);
  return jsonText(c, await movePage(c.env.DB, me, c.req.param('id'), await body(c), (m) => c.executionCtx.waitUntil(relinkSubpage(c.env, m, me.id))));
});
// `subpage_block: false`: the caller brought the block back itself (the editor's ⌘Z), so the room
// is not asked to: its own Yjs update may not have reached the room yet, and the room would append
// a second block (seen in CI). Omitted: true.
pages.post('/:id/restore', async (c) => {
  const me = await requireUser(c);
  const { subpage_block: subpageBlock = true } = await body(c);
  if (typeof subpageBlock !== 'boolean') fail(400, 'invalid_request');
  const relink = subpageBlock ? (p: Parameters<typeof relinkRestored>[1]) => c.executionCtx.waitUntil(relinkRestored(c.env, p, me.id)) : () => {};
  return c.json(await restorePage(c.env.DB, me, c.req.param('id'), relink, c.env));
});
/**
 * POST /api/pages/:id/duplicate {subpage_block?}: a copy of the page with what is under it, right
 * after it (P4-R7; a database as a database, a row as a row), made by the Workspace DO, which
 * checks the access (`view` on the page and the right to add a page next to it). As POST
 * /api/pages, a copy under a page gets a subpage block in that page's body after the response,
 * unless `subpage_block: false` (the editor's block duplicate writes its own). 201 `{ page }`.
 */
pages.post('/:id/duplicate', async (c) => {
  const me = await requireUser(c);
  const { subpage_block: subpageBlock = true } = await body(c);
  if (typeof subpageBlock !== 'boolean') fail(400, 'invalid_request');
  const out = JSON.parse(unwrap(await workspace(c.env).duplicatePages(callerOf(me), c.req.param('id')))) as DuplicateAnswer;
  if (subpageBlock) appendCopyBlock(c.env, (p) => c.executionCtx.waitUntil(p), out, me.id);
  return c.json({ page: out.page, ...(out.rewrite_incomplete ? { rewrite_incomplete: true } : {}) }, 201);
});


/** Mounted at /api. */
export const tree = new Hono<AppEnv>();

tree.get('/tree', async (c) => {
  const me = await requireUser(c);
  return jsonText(c, await treeBody(c.env.DB, me.id, me.role));
});
tree.get('/trash', async (c) => jsonText(c, await trashBody(c.env.DB, (await requireUser(c)).id)));

/**
 * Subrequests "Kalıcı olarak sil" spends before it drains: the session lookup, the purge batch and
 * the Workspace DO call that drops the deleted rows from relations.
 */
export const PURGE_CALLS_BEFORE_DRAIN = 3;
/**
 * DELETE /api/trash/:id ("Kalıcı olarak sil", purgePage). The deleted rows leave other rows'
 * relation values through the Workspace DO (`purgedRows`), then the rooms and file chunks of the
 * deleted pages are drained at once with what the free plan's 50 subrequests (CRON_SUBREQUESTS:
 * the limit is per invocation, a request's as a cron run's) leave: all 8 Files shards and the rooms
 * (drainRoomPurges); the rest stays queued for the cron. A failing cleanup or drain is logged; the
 * pages are deleted either way.
 */
tree.delete('/trash/:id', async (c) => {
  const me = await requireUser(c);
  const { queuedAt, rows } = await purgePage(c.env.DB, me, c.req.param('id'));
  if (rows.length) {
    try {
      // As the system, as the cron does: the purger is never credited with edits to related databases (PR8-R2).
      await workspace(c.env).purgedRows(rows);
    } catch (e) {
      console.error('PURGE_RELATIONS_FAILED', e);
    }
  }
  try {
    await drainRoomPurges(c.env, queuedAt, CRON_SUBREQUESTS - PURGE_CALLS_BEFORE_DRAIN, queuedAt);
  } catch (e) {
    console.error('PURGE_DRAIN_FAILED', e);
  }
  return c.json({ ok: true });
});
tree.get('/changes', async (c) => {
  const me = await requireUser(c);
  const n = Number(c.req.query('since') ?? 0);
  // rows=1: the database-aware mode (Atlas's sync, P7-R8/F1): database writes included, with `ds`/`db`.
  const rows = c.req.query('rows') === '1';
  // A token caller never learns of template content (P7-R68): its entries are left out.
  return jsonText(c, await changesBody(c.env.DB, me.id, Number.isSafeInteger(n) && n > 0 ? n : 0, { rows, noTemplates: isAgent(me), inbox: me.inbox_seq }));
});
tree.put('/favorites/:pageId', async (c) => {
  const me = await requireUser(c);
  return c.json(await putFavorite(c.env.DB, me, c.req.param('pageId'), await body(c)));
});
tree.delete('/favorites/:pageId', async (c) => c.json(await deleteFavorite(c.env.DB, await requireUser(c), c.req.param('pageId'))));
