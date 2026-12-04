import { DERIVED, PIECE_BYTES, RESTORE_BODY_BYTES } from '@ernation/shared/backup';
import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import { errorBody, fail, jsonBody } from '../auth/http';
import { bumpEpoch, bumpRoomsEpoch } from '../changes';
import { workspace as workspaceDo } from '../databases/stub';
import type { AppEnv } from '../env';
import { filesStub } from '../files/files-do';
import { recountFilesBytes } from '../files/routes';
import { restoreModeOn } from '../maintenance';
import { roomStub } from '../rooms/page-room';
import { ident, readTable, type TableInfo } from './catalog';
import { REBUILD_DERIVED } from './derived';
import { requireBackupKey } from './door';
import { parseCursor } from './read';

// The restore-mode routes (Plan 9 Task 6), mounted at /api/backup/restore. Backup key only. Every route but the
// file heal answers like an unknown route (404 `not_found`) unless `RESTORE_MODE` is `on`, a Worker secret the
// owner sets for the days of a restore. `open` refuses a database that already holds people, drops every trigger
// (their SQL is kept in `_restore_triggers`: no row writes an FTS or derived row on its way in), and the rows
// then go in without ever replacing one; `close` puts the triggers back, rebuilds the search index, gives the
// change log and rooms new epochs and recounts what the restore cannot copy.

export const backupRestore = new Hono<AppEnv>();

const jsonNoStore = { 'cache-control': 'no-store' };

/** The route exists only while RESTORE_MODE is on (after the backup key's own check, so an unset door still answers like a missing route). */
const restoreOnly = createMiddleware<AppEnv>(async (c, next) => {
  if (!restoreModeOn(c.env)) return c.json(errorBody('not_found'), 404);
  await next();
});

/** The `_restore_state` rows (`manifest`, `opened_at`, `closed`, `reset_rooms`), or null when no restore is open. */
async function stateOf(db: D1Database): Promise<Map<string, string> | null> {
  if (!(await db.prepare(`SELECT 1 AS x FROM sqlite_schema WHERE type = 'table' AND name = '_restore_state'`).first())) return null;
  return new Map((await db.prepare('SELECT k, v FROM _restore_state').all<{ k: string; v: string }>()).results.map((r) => [r.k, r.v]));
}

/** A route that works only inside an open restore (`close` also while its steps after the batch are still to finish). */
const needOpen = createMiddleware<AppEnv>(async (c, next) => {
  if ((await stateOf(c.env.DB)) === null) fail(409, 'restore_not_open');
  await next();
});

/** A route that puts rows in: an open restore whose close batch has not run (the triggers are back after it). */
const needRowsOpen = createMiddleware<AppEnv>(async (c, next) => {
  const state = await stateOf(c.env.DB);
  if (state === null || state.has('closed')) fail(409, 'restore_not_open');
  await next();
});

async function boundedText(req: Request, max: number): Promise<string> {
  if (Number(req.headers.get('content-length') ?? 0) > max) fail(413, 'request_too_large');
  const text = await req.text();
  if (new TextEncoder().encode(text).byteLength > max) fail(413, 'request_too_large');
  return text;
}

/** `meta` keys a restore never copies: its own derived values and the owner's maintenance flag. */
const META_KEPT = [...DERIVED.metaKeys, 'maintenance'];

/** The SQL expression of cell `i` of a row array `value`: a `{$b}` blob decoded, a `{$big}` placeholder, else the JSON value as it is. */
function cellSql(i: number): string {
  const p = `'$[${i}]'`;
  return `CASE json_type(value, ${p})
    WHEN 'object' THEN CASE
      WHEN json_extract(value, '$[${i}]."$b"') IS NOT NULL THEN unhex(json_extract(value, '$[${i}]."$b"'))
      WHEN json_extract(value, '$[${i}].t') = 't' THEN ''
      ELSE X'' END
    ELSE json_extract(value, ${p}) END`;
}

/** The statement that inserts a window of rows (a JSON array of `Cell[]`, `?1`) into `t`, never replacing one. */
export function insertRowsSql(t: TableInfo): string {
  const names = t.key ? t.columns : ['rowid', ...t.columns];
  const cols = names.map((n) => (n === 'rowid' && !t.key ? 'rowid' : ident(n))).join(', ');
  const exprs = names.map((_, i) => cellSql(i)).join(', ');
  const meta = t.name === 'meta';
  const tail = meta ? `ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE meta.key NOT IN (${META_KEPT.map((k) => `'${k}'`).join(', ')})` : 'ON CONFLICT DO NOTHING';
  // The owner's maintenance flag is never copied from a dump (a night taken during a rewind holds it on): the
  // restored workspace comes up open unless the runbook turns the flag on itself.
  const where = meta ? `json_extract(value, '$[0]') <> 'maintenance'` : 'true';
  return `INSERT INTO ${ident(t.name)} (${cols}) SELECT ${exprs} FROM json_each(?1) WHERE ${where} ${tail}`;
}

/** `WHERE` over a cursor's values (`?1…`): the rowid, the INTEGER PRIMARY KEY or the key columns. */
function keyWhere(t: TableInfo, key: (string | number)[]): { sql: string; binds: (string | number)[] } {
  if (!t.key) return { sql: 'rowid = ?1', binds: [key[0]!] };
  return { sql: t.key.map((k, i) => `${ident(k)} = ?${i + 1}`).join(' AND '), binds: key };
}

/**
 * POST /open { manifest? } → `{ schema_version, migrations, closed }`. With no `_restore_state`, `users` must be
 * empty (409 `restore_target_not_empty`); the bookkeeping tables are created, the night's manifest id is
 * recorded and every trigger is saved and dropped in one batch. A second call answers again (a restore resumed
 * on another day) but refuses another night's manifest (409 `restore_manifest_mismatch`: two nights would
 * merge). `closed`: the close batch already ran and only its last steps remain (call `close` again).
 */
backupRestore.post('/open', requireBackupKey, restoreOnly, async (c) => {
  const db = c.env.DB;
  const b = await jsonBody(c, 1024);
  if (b.manifest !== undefined && (typeof b.manifest !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(b.manifest))) fail(400, 'invalid_request');
  const manifest = b.manifest as string | undefined;
  let state = await stateOf(db);
  if (state === null) {
    if (await db.prepare('SELECT 1 AS x FROM users LIMIT 1').first()) fail(409, 'restore_target_not_empty');
    const triggers = (await db.prepare(`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY rowid`).all<{ name: string; sql: string }>()).results;
    await db.batch([
      db.prepare('CREATE TABLE _restore_state (k TEXT PRIMARY KEY, v TEXT)'),
      db.prepare('CREATE TABLE _restore_cells (tbl TEXT NOT NULL, key TEXT NOT NULL, col TEXT NOT NULL, off INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (tbl, key, col, off))'),
      db.prepare('CREATE TABLE _restore_triggers (seq INTEGER PRIMARY KEY, name TEXT NOT NULL, sql TEXT NOT NULL)'),
      db.prepare(`INSERT INTO _restore_state (k, v) VALUES ('opened_at', ?1)`).bind(String(Date.now())),
      ...(manifest === undefined ? [] : [db.prepare(`INSERT INTO _restore_state (k, v) VALUES ('manifest', ?1)`).bind(manifest)]),
      ...triggers.map((t, i) => db.prepare('INSERT INTO _restore_triggers (seq, name, sql) VALUES (?1, ?2, ?3)').bind(i + 1, t.name, t.sql)),
      ...triggers.map((t) => db.prepare(`DROP TRIGGER ${ident(t.name)}`)),
    ]);
    state = new Map(manifest === undefined ? [] : [['manifest', manifest]]);
  } else if (manifest !== undefined) {
    const mine = state.get('manifest');
    if (mine !== undefined && mine !== manifest) fail(409, 'restore_manifest_mismatch');
    if (mine === undefined) await db.prepare(`INSERT INTO _restore_state (k, v) VALUES ('manifest', ?1)`).bind(manifest).run();
  }
  const migrations = (await db.prepare('SELECT name FROM d1_migrations ORDER BY id').all<{ name: string }>()).results.map((r) => r.name);
  return c.json({ schema_version: migrations.at(-1) ?? '', migrations, closed: state.has('closed') }, 200, jsonNoStore);
});

/**
 * POST /rows/:table, body: a JSON array of `Cell[]` rows (≤ 1,500,000 bytes) → `{ inserted, rows_written }`. One
 * batch: foreign keys deferred, then `INSERT … SELECT … FROM json_each(?1) … ON CONFLICT DO NOTHING` (`meta`
 * updates by key except its derived keys). Rows that exist stay as they are: a window sent twice writes nothing.
 */
backupRestore.post('/rows/:table', requireBackupKey, restoreOnly, needRowsOpen, async (c) => {
  const text = await boundedText(c.req.raw, RESTORE_BODY_BYTES);
  if (!text.startsWith('[')) fail(400, 'invalid_request');
  const t = await readTable(c.env.DB, c.req.param('table'));
  // Keys are checked at the end of this one batch (D1 keeps no deferral across calls): the tool sends parents first
  // (restoreOrder); a window whose parents are not there yet is refused whole.
  let res: D1Result;
  try {
    res = (await c.env.DB.batch([c.env.DB.prepare('PRAGMA defer_foreign_keys = ON'), c.env.DB.prepare(insertRowsSql(t)).bind(text)]))[1]!;
  } catch (e) {
    if (String(e).includes('FOREIGN KEY')) fail(409, 'restore_order');
    throw e;
  }
  return c.json({ inserted: res.meta.changes, rows_written: res.meta.rows_written }, 200, jsonNoStore);
});

/**
 * POST /cell/:table/:column?key=<JSON Cursor>&offset=<source bytes>&last=1, body: one hex piece (≤ 1,000,000
 * characters) → `{ ok }`. A piece goes to `_restore_cells`; on `last` the cell is set to the pieces joined in
 * `off` order (cast back to TEXT or BLOB as the dumped cell was) and its pieces are deleted.
 */
backupRestore.post('/cell/:table/:column', requireBackupKey, restoreOnly, needRowsOpen, async (c) => {
  const t = await readTable(c.env.DB, c.req.param('table'));
  const column = c.req.param('column');
  if (!t.columns.includes(column)) fail(404, 'backup_table_unknown');
  const key = c.req.query('key');
  const offset = c.req.query('offset') ?? '';
  if (key === undefined || !/^\d{1,10}$/.test(offset)) fail(400, 'invalid_request');
  const cursor = parseCursor(key!, t);
  const hex = (await boundedText(c.req.raw, PIECE_BYTES * 2)).trim();
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) fail(400, 'invalid_request');
  const id = JSON.stringify(cursor.length === 1 && (!t.key || t.key.length === 1) ? cursor[0] : cursor);
  const db = c.env.DB;
  const stmts = [
    db
      .prepare('INSERT INTO _restore_cells (tbl, key, col, off, data) VALUES (?1, ?2, ?3, ?4, unhex(?5)) ON CONFLICT (tbl, key, col, off) DO UPDATE SET data = excluded.data')
      .bind(t.name, id, column, Number(offset), hex),
  ];
  if (c.req.query('last') === '1') {
    const where = keyWhere(t, cursor);
    const n = where.binds.length;
    // Text cells come back as TEXT: the pieces were cut by bytes, only the whole is valid UTF-8.
    const wasText = (await db.prepare(`SELECT typeof(${ident(column)}) AS ty FROM ${ident(t.name)} WHERE ${where.sql}`).bind(...where.binds).first<{ ty: string }>())?.ty;
    if (wasText === undefined) fail(404, 'file_not_found');
    stmts.push(
      db
        .prepare(
          `UPDATE ${ident(t.name)} SET ${ident(column)} = CAST((SELECT group_concat(data, '') FROM (SELECT data FROM _restore_cells WHERE tbl = ?${n + 1} AND key = ?${n + 2} AND col = ?${n + 3} ORDER BY off)) AS ${wasText === 'text' ? 'TEXT' : 'BLOB'}) WHERE ${where.sql}`,
        )
        .bind(...where.binds, t.name, id, column),
      db.prepare('DELETE FROM _restore_cells WHERE tbl = ?1 AND key = ?2 AND col = ?3').bind(t.name, id, column),
    );
  }
  await db.batch(stmts);
  return c.json({ ok: true }, 200, jsonNoStore);
});

/**
 * PUT /files/:id?page=&size= with the file's bytes → `{ ok }`: `Files.put` on the shard the row names. Also the
 * heal of a live workspace (any mode; the backup key only): allowed when a `files` row with that id, page and
 * size exists and its shard holds no chunk of it; else 409 `file_exists` (an empty file always) or 404
 * `file_not_found` (no such row, a staged upload, another page or size).
 */
backupRestore.put('/files/:id', requireBackupKey, async (c) => {
  const id = c.req.param('id');
  const page = c.req.query('page') ?? '';
  const size = Number(c.req.query('size'));
  if (!Number.isSafeInteger(size) || size < 0) fail(400, 'invalid_request');
  const row = await c.env.DB.prepare('SELECT shard, size FROM files WHERE id = ?1 AND page_id = ?2 AND size = ?3').bind(id, page, size).first<{ shard: number; size: number }>();
  if (!row || page === '') fail(404, 'file_not_found');
  if (size === 0) fail(409, 'file_exists');
  const stub = filesStub(c.env, row!.shard);
  if ((await stub.has([id])).length > 0) fail(409, 'file_exists');
  if (!c.req.raw.body) fail(400, 'invalid_request');
  const put = await stub.put(id, page, c.req.raw.body!, size);
  if (!put.ok) return put.reason === 'storage_full' ? fail(507, 'storage_full') : fail(400, 'invalid_request');
  return c.json({ ok: true }, 200, jsonNoStore);
});

/**
 * PUT /rooms/:id/state?size= with `exportState`'s bytes → `{ ok }`: `PageRoom.importState` (size 0: nothing to
 * restore, `{ ok, skipped }`, the room untouched, P9-R89). The page must exist
 * (404 `file_not_found`), the state must be a Yjs update of exactly `size` bytes (400), and the room must be
 * empty and unloaded (409 `room_not_empty`: reset the rooms first, `ernation-backup reset-rooms`).
 */
backupRestore.put('/rooms/:id/state', requireBackupKey, restoreOnly, async (c) => {
  const id = c.req.param('id');
  const size = Number(c.req.query('size'));
  if (!Number.isSafeInteger(size) || size < 0) fail(400, 'invalid_request');
  if (!(await c.env.DB.prepare('SELECT 1 AS x FROM pages WHERE id = ?1').bind(id).first())) fail(404, 'file_not_found');
  // An empty state holds nothing to restore (a stale lag row exported 0 bytes, P9-R89): the room stays as it is.
  if (size === 0) {
    await c.req.raw.body?.cancel();
    return c.json({ ok: true, skipped: true }, 200, jsonNoStore);
  }
  let out: Awaited<ReturnType<ReturnType<typeof roomStub>['importState']>>;
  try {
    out = await roomStub(c.env, id).importState(c.req.raw.body ?? new Blob([]).stream(), size);
  } catch {
    fail(400, 'invalid_request');
  }
  if (!out!.ok) fail(409, 'room_not_empty');
  return c.json({ ok: true }, 200, jsonNoStore);
});

type FtsAnswer = { pages: number; indexed: number; integrity: 'ok' | 'failed' };

async function ftsState(db: D1Database): Promise<FtsAnswer> {
  const counts = await db.prepare('SELECT (SELECT COUNT(*) FROM pages) AS pages, (SELECT COUNT(*) FROM pages_fts_docsize) AS indexed').first<{ pages: number; indexed: number }>();
  let integrity: 'ok' | 'failed' = 'ok';
  try {
    await db.prepare(`INSERT INTO pages_fts (pages_fts) VALUES ('integrity-check')`).run();
  } catch {
    integrity = 'failed';
  }
  return { pages: counts!.pages, indexed: counts!.indexed, integrity };
}

/** GET /fts → `{ pages, indexed, integrity }`: the search index against the pages (after close). */
backupRestore.get('/fts', requireBackupKey, restoreOnly, async (c) => c.json(await ftsState(c.env.DB), 200, jsonNoStore));

/**
 * POST /close { reset_rooms? } → `{ fts }`. One batch: `row_access`, `relation_refs`, `databases.row_access_spec` and
 * `pages.row_granted` rebuilt from the restored pages (derived.ts, P9-R90), the triggers back in `seq` order, the search index
 * rebuilt, a new change-log epoch (and rooms epoch with `reset_rooms`), staged uploads dropped, the shards'
 * full marks cleared, the working tables dropped and `closed` recorded in `_restore_state`. Then `files_bytes`
 * and the shard sums are recounted, the index is checked, the Workspace DO forgets its cache and `_restore_state`
 * goes. A call after a failure past the batch skips the batch (no second epoch bump) and finishes those steps:
 * `open` answers `closed` meanwhile, so the tool can always continue. Rooms are not touched here: the tool
 * loops `POST /api/backup/rooms/reset` afterwards.
 */
backupRestore.post('/close', requireBackupKey, restoreOnly, needOpen, async (c) => {
  const b = await jsonBody(c, 1024);
  if (b.reset_rooms !== undefined && typeof b.reset_rooms !== 'boolean') fail(400, 'invalid_request');
  const db = c.env.DB;
  if (!(await stateOf(db))!.has('closed')) {
    const triggers = (await db.prepare('SELECT sql FROM _restore_triggers ORDER BY seq').all<{ sql: string }>()).results;
    await db.batch([
      // The derived tables first, while the triggers are still dropped; the index rebuild then reads the new `row_granted` (P9-R90).
      ...REBUILD_DERIVED.map((sql) => db.prepare(sql)),
      ...triggers.map((t) => db.prepare(t.sql)),
      db.prepare(`INSERT INTO pages_fts (pages_fts) VALUES ('rebuild')`),
      bumpEpoch(db),
      ...(b.reset_rooms === true ? [bumpRoomsEpoch(db)] : []),
      db.prepare('DELETE FROM files WHERE page_id IS NULL'),
      db.prepare('UPDATE file_shards SET full_bytes = NULL'),
      db.prepare('DROP TABLE _restore_cells'),
      db.prepare('DROP TABLE _restore_triggers'),
      db.prepare(`INSERT INTO _restore_state (k, v) VALUES ('closed', '1')`),
    ]);
  }
  await recountFilesBytes(db);
  const fts = (await ftsState(db)).integrity;
  await workspaceDo(c.env).resetAfterRewind();
  await db.prepare('DROP TABLE _restore_state').run();
  return c.json({ fts }, 200, jsonNoStore);
});
