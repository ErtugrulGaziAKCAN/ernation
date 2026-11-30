import { Hono } from 'hono';
import { checkLevel, pageAccess } from '../acl/acl';
import { fail, jsonBody, requireJson, UUID } from '../auth/http';
import { requireUser } from '../auth/session';
import type { AppEnv } from '../env';
import { requireLive } from '../pages/write';
import { blobBytes, room, type RestoreRefusal } from '../rooms/page-room';

// Version history of a page (spec §4, parity §2.17), mounted at /api/pages. The page room writes
// the versions (gzip Yjs snapshots in D1 `history`); here they are listed, read and restored, all
// with the content-write level (`edit_content` and above), like typing in the page:
// - GET /:id/history?before=<ms>&limit=<1..50>: newest first, with the editors' names; one D1 batch
//   (`pageAccess` plus the rows). `next` is the `before` of the next page, null at the beginning.
// - GET /:id/history/:vid: that version's Yjs update (gunzipped as it streams out).
// - POST /:id/history/:vid/restore: through the room (PageRoom.restore), on a live page.

export const history = new Hono<AppEnv>();

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

type VersionRow = { id: string; at: number; kind: 'auto' | 'restore'; restored_from: string | null; restored_from_at: number | null; actors: string };

/** A whole number query value in [min, max], the fallback when absent, else 400. */
function intParam(value: string | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) fail(400, 'invalid_request');
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) fail(400, 'invalid_request');
  return n;
}

history.get('/:id/history', async (c) => {
  const me = await requireUser(c);
  const limit = intParam(c.req.query('limit'), 1, MAX_LIMIT, DEFAULT_LIMIT);
  const before = intParam(c.req.query('before'), 1, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const pageId = c.req.param('id');
  const db = c.env.DB;
  // One row more than asked: whether there is a next page. The restored version's own time comes
  // along (null when thinning removed it); names are read through `users` (an id without a user keeps '').
  const rows = db.prepare(
    `SELECT h.id, h.at, h.kind, h.restored_from, r.at AS restored_from_at,
       (SELECT json_group_array(json_object('id', a.value, 'name', COALESCE(u.name, '')))
        FROM json_each(h.actors) a LEFT JOIN users u ON u.id = a.value) AS actors
     FROM history h LEFT JOIN history r ON r.id = h.restored_from AND r.page_id = h.page_id
     WHERE h.page_id = ?1 AND h.at < ?2 ORDER BY h.at DESC, h.id DESC LIMIT ?3`,
  ).bind(pageId, before, limit + 1);
  const { access, extra } = await pageAccess(db, me, pageId, [rows]);
  const { page } = checkLevel(access, 'edit_content');
  if (page.kind === 'database') fail(400, 'database_has_no_content');
  const found = (extra[0]?.results ?? []) as VersionRow[];
  const shown = found.slice(0, limit);
  return c.json({
    versions: shown.map((r) => ({
      id: r.id,
      at: r.at,
      actors: JSON.parse(r.actors) as { id: string; name: string }[],
      kind: r.kind,
      restored_from: r.restored_from,
      restored_from_at: r.restored_from_at,
    })),
    next: found.length > limit ? shown.at(-1)!.at : null,
  });
});

history.get('/:id/history/:vid', async (c) => {
  const me = await requireUser(c);
  const pageId = c.req.param('id');
  const vid = c.req.param('vid');
  const db = c.env.DB;
  const row = db.prepare('SELECT snapshot FROM history WHERE id = ?1 AND page_id = ?2').bind(vid, pageId);
  const { access, extra } = await pageAccess(db, me, pageId, UUID.test(vid) ? [row] : []);
  const { page } = checkLevel(access, 'edit_content');
  if (page.kind === 'database') fail(400, 'database_has_no_content');
  // D1 hands a BLOB over as an array of byte values.
  const snapshot = (extra[0]?.results[0] as { snapshot: ArrayBuffer | number[] } | undefined)?.snapshot;
  if (!snapshot) fail(404, 'version_not_found');
  const body = new Response(blobBytes(snapshot)).body!.pipeThrough(new DecompressionStream('gzip'));
  return new Response(body, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'private, no-store' } });
});

const STATUS: Record<RestoreRefusal, 404 | 409 | 413 | 503> = {
  version_not_found: 404,
  page_not_found: 404,
  page_content_full: 413,
  content_save_retry: 503,
};

/**
 * Body `{}` (JSON, so a cross-site form cannot post it). A live page and content-write level
 * (404 / 403), not a database; the version must be this page's (404 `version_not_found`, also
 * checked by the room). The lock is not checked: like typing in the open editor (the room ignores
 * it), a restore is a person's own action in the page; REST and MCP content writes refuse it.
 */
history.post('/:id/history/:vid/restore', async (c) => {
  const me = await requireUser(c);
  requireJson(c);
  await jsonBody(c, 1024);
  const pageId = c.req.param('id');
  const vid = c.req.param('vid');
  const db = c.env.DB;
  const exists = db.prepare('SELECT 1 AS ok FROM history WHERE id = ?1 AND page_id = ?2').bind(vid, pageId);
  const { access, extra } = await pageAccess(db, me, pageId, UUID.test(vid) ? [exists] : []);
  const { page } = requireLive(access, 'edit_content');
  if (page.kind === 'database') fail(400, 'database_has_no_content');
  if (!extra[0]?.results[0]) fail(404, 'version_not_found');
  const r = await (await room(c.env, page.id)).restore(vid, me.id);
  if (!r.ok) fail(STATUS[r.code], r.code);
  return c.json({ edited_at: r.editedAt });
});
