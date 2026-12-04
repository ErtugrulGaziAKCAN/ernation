import { BY_ID_MAX } from '@ernation/shared/backup';
import { Hono, type Context } from 'hono';
import { fail, jsonBody } from '../auth/http';
import { isAgent, requireUser } from '../auth/session';
import type { AppEnv } from '../env';
import { readCatalog, readTable } from './catalog';
import { restoreModeOn } from '../maintenance';
import { requireBackupKey } from './door';
import { parseCursor, readCell, readIds, readRows } from './read';
import { backupFiles } from './files';
import { backupRestore } from './restore';
import { backupRooms, backupWorkspace } from './rooms';
import { backupStatus, parseReport, recordReport, REPORT_BODY_BYTES } from './report';

/** A by-id body: a JSON array of ≤ 500 ids (UUIDs and the like) fits in 40,000 bytes. */
const BY_ID_BODY_BYTES = 40_000;

const jsonText = (c: Context<AppEnv>, text: string) => c.body(text, 200, { 'content-type': 'application/json; charset=UTF-8', 'cache-control': 'no-store' });
const cursorOf = (c: Context<AppEnv>, name: string) => c.req.query(name);

/**
 * The read-only backup door (Plan 9 Task 1), mounted at /api/backup. Every route here carries
 * `requireBackupKey` itself; a route that takes the owner's session instead (Plan 9's status) is
 * added without it (F37). Answers are built by D1 and passed through as text.
 */
export const backup = new Hono<AppEnv>();

/**
 * GET /catalog → the tables, their classes, columns, paging keys and foreign keys, `meta.epoch`, the applied
 * migrations and `restoring` (an open restore: RESTORE_MODE or `_restore_state`, P9-R86). 2 D1 calls (3 while a
 * restore's bookkeeping exists).
 */
backup.get('/catalog', requireBackupKey, async (c) => jsonText(c, JSON.stringify(await readCatalog(c.env.DB, restoreModeOn(c.env)))));

/** GET /rows/:table?after=<JSON Cursor> → `{ rows, next }` (read.ts readRows). 2 D1 calls. */
backup.get('/rows/:table', requireBackupKey, async (c) => {
  const t = await readTable(c.env.DB, c.req.param('table'));
  const after = cursorOf(c, 'after');
  return jsonText(c, await readRows(c.env.DB, t, after === undefined ? null : parseCursor(after, t), null));
});

/** POST /rows/:table/by-id?after=<JSON Cursor>, body: a JSON array of ≤ 500 ids → `{ rows, next }` of those rows (segment tables); unknown ids are left out. */
backup.post('/rows/:table/by-id', requireBackupKey, async (c) => {
  if (Number(c.req.header('content-length') ?? 0) > BY_ID_BODY_BYTES) fail(413, 'request_too_large');
  const body = await c.req.text();
  if (new TextEncoder().encode(body).byteLength > BY_ID_BODY_BYTES) fail(413, 'request_too_large');
  let ids: unknown;
  try {
    ids = JSON.parse(body);
  } catch {
    fail(400, 'invalid_request');
  }
  if (!Array.isArray(ids) || ids.length > BY_ID_MAX || ids.some((id) => typeof id !== 'string')) fail(400, 'invalid_request');
  const t = await readTable(c.env.DB, c.req.param('table'));
  if (t.kind !== 'segment') fail(404, 'backup_table_unknown');
  const after = cursorOf(c, 'after');
  return jsonText(c, await readRows(c.env.DB, t, after === undefined ? null : parseCursor(after, t), body));
});

/** GET /ids/:table?after=<JSON Cursor> → `{ ids: [id, bytes, at][], next }` of a segment table (≤ 20,000). 2 D1 calls. */
backup.get('/ids/:table', requireBackupKey, async (c) => {
  const t = await readTable(c.env.DB, c.req.param('table'));
  if (t.kind !== 'segment') fail(404, 'backup_table_unknown');
  const after = cursorOf(c, 'after');
  return jsonText(c, await readIds(c.env.DB, t, after === undefined ? null : parseCursor(after, t)));
});

/** GET /cell/:table/:column?key=<JSON Cursor>&offset=<source bytes> → text/plain hex of ≤ 500,000 source bytes, `X-Total-Bytes`. 2 D1 calls. */
backup.get('/cell/:table/:column', requireBackupKey, async (c) => {
  const t = await readTable(c.env.DB, c.req.param('table'));
  const key = cursorOf(c, 'key');
  const offset = c.req.query('offset') ?? '';
  if (key === undefined || !/^\d{1,10}$/.test(offset)) fail(400, 'invalid_request');
  const piece = await readCell(c.env.DB, t, c.req.param('column'), parseCursor(key, t), Number(offset));
  return c.body(piece.hex, 200, { 'content-type': 'text/plain; charset=UTF-8', 'cache-control': 'no-store', 'x-total-bytes': String(piece.total) });
});

/**
 * POST /api/backup/report (Plan 9 Task 3): the tool's run report → 201 `{ ok: true }`, one
 * `backup_runs` row; a failed nightly tells every active owner in their Inbox at once. The same run
 * again (kind and start time: the tool's retry) → 200 `{ ok: true, duplicate: true }`, nothing
 * written. A bad body or untrustworthy times → 400 `invalid_request` (F39). 1 D1 call.
 */
backup.post('/report', requireBackupKey, async (c) => {
  const now = Date.now();
  const report = parseReport(await jsonBody(c, REPORT_BODY_BYTES), now);
  const fresh = await recordReport(c.env.DB, report, now);
  return fresh ? c.json({ ok: true }, 201) : c.json({ ok: true, duplicate: true }, 200);
});

/**
 * GET /api/backup/status (Plan 9 Task 3, Settings › Yedekler): the owner's web session, never the
 * backup key (F37: no `requireBackupKey`; a backup key alone is no session → 401). Others 403
 * `forbidden`; an access token 403 `workspace_session_required`. 1 D1 call (and the session's).
 */
backup.get('/status', async (c) => {
  const me = await requireUser(c);
  if (isAgent(me)) fail(403, 'workspace_session_required');
  if (me.role !== 'owner') fail(403, 'forbidden');
  // `restoring`: this database is open to a restore (RESTORE_MODE), so Settings › Yedekler says it is read-only.
  return jsonText(c, JSON.stringify({ ...(JSON.parse(await backupStatus(c.env.DB)) as object), restoring: restoreModeOn(c.env) }));
});

backup.route('/files', backupFiles);
backup.route('/rooms', backupRooms);
backup.route('/workspace', backupWorkspace);
backup.route('/restore', backupRestore);
