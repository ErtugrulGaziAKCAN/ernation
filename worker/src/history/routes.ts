import { MAX_CONTENT_JSON_BYTES, type Level } from '@ernation/shared';
import { unwrap } from '../databases/result';
import { callerOf, workspace } from '../databases/stub';
import { Hono } from 'hono';
import { checkLevel, checkReadLevel, pageAccess, type PageAccess } from '../acl/acl';
import { fail, jsonBody, requireJson, UUID } from '../auth/http';
import { requireUser, type AuthUser } from '../auth/session';
import type { AppEnv, Env } from '../env';
import { requireLive, requireTemplateWrite } from '../pages/write';
import { room, type RestoreRefusal } from '../rooms/page-room';

// Version history of a page (spec §4, parity §2.17), mounted at /api/pages. The page room writes
// the versions (gzip Yjs snapshots in D1 `history`); here they are listed, read and restored, all
// with the content-write level (`edit_content` and above), like typing in the page. A database's
// versions (format 'database', the Workspace DO's, databases/versions.ts) need `edit` on it (its
// schema is what a restore changes, P4-R16); its version reads and restores go to the DO:
// - GET /:id/history?before=<ms>&limit=<1..50>: newest first, with the editors' names; one D1 batch
//   (`pageAccess` plus the rows). `next` is the `before` of the next page, null at the beginning.
// - GET /:id/history/:vid: that version's Yjs update: the stored gzip bytes as they are, with
//   `Content-Encoding: gzip` (the browser inflates them; the Worker does not). A database's:
//   `{ schema, views, rows: [{ id, title }], row_count }` (JSON, Workspace.versionPreview).
// - POST /:id/history/:vid/restore: through the room (PageRoom.restore), on a live, unlocked
//   page, at most RESTORES_PER_HOUR a person and page; a database's through Workspace.restore
//   with the same lock and hourly rules (P4-R15).

export const history = new Hono<AppEnv>();

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
/** Restores a person may make on one page or database in an hour: each writes a full snapshot row (up to 1.8 MB). */
export const RESTORES_PER_HOUR = 10;
const HOUR_MS = 3_600_000;

/**
 * A snapshot is read as hex text in chunks: D1 hands a BLOB over as an array of byte values (about
 * 10 ms of Worker CPU to parse for 1.5 MB), hex text is far cheaper, but `hex()` doubles the size
 * and D1 refuses any string over 2,000,000 bytes. So each statement reads HEX_CHUNK_BYTES of the
 * blob (`substr` on a BLOB counts bytes) as at most 1.8 MB of hex, SNAPSHOT_CHUNKS statements cover
 * the largest snapshot a row may hold (MAX_CONTENT_JSON_BYTES), all in the `pageAccess` batch.
 */
export const HEX_CHUNK_BYTES = 900_000;
export const SNAPSHOT_CHUNKS = Math.ceil(MAX_CONTENT_JSON_BYTES / HEX_CHUNK_BYTES);

function snapshotChunks(db: D1Database, vid: string, pageId: string): D1PreparedStatement[] {
  // Only a page's (Yjs) version: a database's is read by the Workspace DO, never twice.
  return Array.from({ length: SNAPSHOT_CHUNKS }, (_, i) =>
    db.prepare(`SELECT hex(substr(snapshot, ?3, ?4)) AS hex FROM history WHERE id = ?1 AND page_id = ?2 AND format = 'yjs'`)
      .bind(vid, pageId, i * HEX_CHUNK_BYTES + 1, HEX_CHUNK_BYTES));
}

/** The chunks' bytes joined, or null when the version does not exist (no row). */
export function joinHexChunks(results: (D1Result | undefined)[]): Uint8Array | null {
  const parts = results.map((r) => (r?.results[0] as { hex: string } | undefined)?.hex);
  if (parts[0] === undefined) return null;
  return hexBytes(parts.map((p) => p ?? '').join(''));
}

/** Upper-case hex text (SQLite `hex()`) as bytes. */
const NIBBLE = new Uint8Array(128);
for (let i = 0; i < 10; i++) NIBBLE[48 + i] = i;
for (let i = 0; i < 6; i++) NIBBLE[65 + i] = 10 + i;
export function hexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length >> 1);
  for (let i = 0, j = 0; j < out.length; i += 2, j++) out[j] = (NIBBLE[hex.charCodeAt(i)]! << 4) | NIBBLE[hex.charCodeAt(i + 1)]!;
  return out;
}

/** The level history needs: `edit` on a database (P4-R16), the content-write level on a page. */
export const levelFor = (access: { page: { kind: string } } | null): Level => (access?.page.kind === 'database' ? 'edit' : 'edit_content');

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
  const { versions, next } = await listVersions(c.env.DB, me, c.req.param('id'), { before, limit });
  return c.json({ versions, next });
});

/** A version as the history list gives it. */
export type VersionOut = { id: string; at: number; actors: { id: string; name: string }[]; kind: 'auto' | 'restore'; restored_from: string | null; restored_from_at: number | null };

/**
 * A page's versions, newest first, `limit` (1–50) before `before` (ms), with the editors' names, and
 * `next` (the `before` of the next page, null at the beginning). The content-write level (a database:
 * `edit`). `agent`: MCP's rule (P7-R57): a template and template content are 404 page_not_found, as a
 * hidden page. One D1 batch (`pageAccess` plus the rows).
 */
export async function listVersions(
  db: D1Database,
  me: AuthUser,
  pageId: string,
  opts: { before?: number; limit?: number; agent?: boolean } = {},
): Promise<{ versions: VersionOut[]; next: number | null; access: PageAccess }> {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const before = opts.before ?? Number.MAX_SAFE_INTEGER;
  // One row more than asked: whether there is a next page. A restore row keeps its source's time
  // (0015), so its label outlives thinning; names are read through `users` (an id without a user keeps '').
  const rows = db.prepare(
    `SELECT h.id, h.at, h.kind, h.restored_from, h.restored_from_at,
       (SELECT json_group_array(json_object('id', a.value, 'name', COALESCE(u.name, '')))
        FROM json_each(h.actors) a LEFT JOIN users u ON u.id = a.value) AS actors
     FROM history h
     WHERE h.page_id = ?1 AND h.at < ?2 ORDER BY h.at DESC, h.id DESC LIMIT ?3`,
  ).bind(pageId, before, limit + 1);
  const { access, extra } = await pageAccess(db, me, pageId, [rows]);
  if (opts.agent) agentPage(access);
  // A read: the import lock caps writes only (P8-R74).
  const checked = checkReadLevel(access, levelFor(access));
  const found = (extra[0]?.results ?? []) as VersionRow[];
  const shown = found.slice(0, limit);
  return {
    versions: shown.map((r) => ({
      id: r.id,
      at: r.at,
      actors: JSON.parse(r.actors) as { id: string; name: string }[],
      kind: r.kind,
      restored_from: r.restored_from,
      restored_from_at: r.restored_from_at,
    })),
    next: found.length > limit ? shown.at(-1)!.at : null,
    access: checked,
  };
}

/** MCP's rule for version reads and restores (P7-R57): a template or content under one answers as a page that does not exist. */
export function agentPage(access: PageAccess | null): void {
  if (access && access.level !== 'none' && (access.page.template || access.page.under_template)) fail(404, 'page_not_found');
}

history.get('/:id/history/:vid', async (c) => {
  const me = await requireUser(c);
  const pageId = c.req.param('id');
  const vid = c.req.param('vid');
  const db = c.env.DB;
  const { access, extra } = await pageAccess(db, me, pageId, UUID.test(vid) ? snapshotChunks(db, vid, pageId) : []);
  const { page } = checkReadLevel(access, levelFor(access));
  if (page.kind === 'database') {
    if (!UUID.test(vid)) fail(404, 'version_not_found');
    return c.body(unwrap(await workspace(c.env).versionPreview(callerOf(me), page.id, vid)), 200, {
      'content-type': 'application/json; charset=UTF-8', 'cache-control': 'private, no-store',
    });
  }
  // The gzip bytes go out unchanged (`manual`: the runtime neither compresses nor inflates them);
  // the browser's fetch inflates them, so the Worker spends no CPU on it.
  const bytes = joinHexChunks(extra);
  if (bytes === null) fail(404, 'version_not_found');
  return new Response(bytes, {
    encodeBody: 'manual',
    headers: { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip', 'cache-control': 'private, no-store' },
  });
});

const STATUS: Record<RestoreRefusal, 404 | 409 | 413 | 503> = {
  version_not_found: 404,
  page_not_found: 404,
  page_content_full: 413,
  content_save_retry: 503,
  restore_unsaved: 503,
  restore_busy: 409,
};

/**
 * Body `{}` (JSON, so a cross-site form cannot post it). A live page and content-write level
 * (a database: `edit`) (404 / 403), not locked (409 `page_locked`, as `PUT /content`); the version
 * must be this page's (404 `version_not_found`, also checked by the room or the DO); at most
 * RESTORES_PER_HOUR restores by this person on this page in the last hour, counted from their
 * `restore` rows (429 `restore_limited` with Retry-After). All in the `pageAccess` batch; then one
 * room call (a database: one Workspace DO call, answering `{ restored, trashed, recreated, skipped }`).
 */
history.post('/:id/history/:vid/restore', async (c) => {
  const me = await requireUser(c);
  requireJson(c);
  await jsonBody(c, 1024);
  return c.json(await restoreVersion(c.env, me, c.req.param('id'), c.req.param('vid')));
});

/**
 * Restores version `vid` of page `pageId` (the route above; MCP restore-version with `agent`, which
 * refuses templates and template content as 404, P7-R57). The rules of the route's comment; answers
 * a page's `{ edited_at, state }` or a database's `{ restored, trashed, recreated, skipped }`.
 */
export async function restoreVersion(env: Env, me: AuthUser, pageId: string, vid: string, opts: { agent?: boolean } = {}): Promise<unknown> {
  const db = env.DB;
  const now = Date.now();
  const recent = db.prepare(
    `SELECT COUNT(*) AS n, MIN(at) AS first FROM history WHERE page_id = ?1 AND kind = 'restore' AND at > ?2 AND actors = ?3`,
  ).bind(pageId, now - HOUR_MS, JSON.stringify([me.id]));
  const exists = db.prepare('SELECT 1 AS ok FROM history WHERE id = ?1 AND page_id = ?2').bind(vid, pageId);
  const { access, extra } = await pageAccess(db, me, pageId, UUID.test(vid) ? [recent, exists] : [recent]);
  if (opts.agent) agentPage(access);
  const checked = requireLive(access, levelFor(access));
  // A database template's body: `edit` and the web session (P6-R65 I1).
  requireTemplateWrite(me, checked);
  const { page } = checked;
  if (page.locked) fail(409, 'page_locked');
  if (!extra[1]?.results[0]) fail(404, 'version_not_found');
  const used = extra[0]?.results[0] as { n: number; first: number | null } | undefined;
  if (used && used.n >= RESTORES_PER_HOUR) {
    const retryAfter = Math.max(1, Math.ceil(((used.first ?? now) + HOUR_MS - now) / 1000));
    fail(429, 'restore_limited', { params: { max: RESTORES_PER_HOUR }, headers: { 'Retry-After': String(retryAfter) } });
  }
  if (page.kind === 'database') return unwrap(await workspace(env).restore(callerOf(me), page.id, vid));
  const r = await (await room(env, page.id)).restore(vid, me.id);
  if (!r.ok) fail(STATUS[r.code], r.code);
  return { edited_at: r.editedAt, state: r.state };
}
