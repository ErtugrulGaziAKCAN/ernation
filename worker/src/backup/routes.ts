import { BY_ID_MAX } from '@ernation/shared/backup';
import { Hono, type Context } from 'hono';
import { fail } from '../auth/http';
import type { AppEnv } from '../env';
import { readCatalog, readTable } from './catalog';
import { requireBackupKey } from './door';
import { parseCursor, readCell, readIds, readRows } from './read';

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

/** GET /catalog → the tables, their classes, columns and paging keys, `meta.epoch` and the applied migrations. 2 D1 calls. */
backup.get('/catalog', requireBackupKey, async (c) => jsonText(c, JSON.stringify(await readCatalog(c.env.DB))));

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
