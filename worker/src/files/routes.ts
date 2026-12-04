import { Hono, type Context } from 'hono';
import { checkLevel, pageAccess } from '../acl/acl';
import { cleanLabel, fail, jsonBody, requireJson } from '../auth/http';
import { requireUser } from '../auth/session';
import type { AppEnv, Env } from '../env';
import { requireLive, requireTemplateWrite } from '../pages/write';
import { CHUNK_BYTES, filesStub, isStorageFull, type PutResult } from './files-do';
import type { PartBody } from './multipart';
import { verifyFileSignature } from './signed';

// POST /api/files and GET /api/files/:pageId/:fileId (Plan 3 Task 8): images and attachments
// of a page. D1 keeps the `files` row and the quota (meta `files_bytes`, `max_file_mb`); the
// bytes stream straight into the Files Durable Object, never buffered here (free plan: 128 MB,
// 10 ms CPU a request). Upload needs the content-write level on a live page (as a content
// PUT; a comment's attachment, `for=comment`, the comment level), download `view` (as a content
// GET; a trashed page stays readable).

/** The workspace's file storage (spec §2: DO storage is 5 GB an account; the rest is rooms'). */
export const FILES_TOTAL_BYTES = 4 * 1024 ** 3;
/**
 * Files objects (shards) at most, and the bytes reserved in one before the next is used: a SQLite
 * DO stops at 1 GB on the Free plan, so 900 MB leaves room for SQLite's own pages. 8 × 900 MB is
 * above the 4 GiB total, which stays the limit (spec §12).
 */
export const FILES_MAX_SHARDS = 8;
export const FILES_SHARD_BYTES = 900_000_000;
/** A shard marked full takes files again once its D1 bytes dropped this far below where it filled (one largest file). */
export const FILES_FULL_MARGIN = 100_000_000;

/**
 * The shard for a new file of `size` bytes (SQL expressions), as a CTE `pick(n)`: `prefer` if it
 * has room, else the lowest used shard with room, else the next unused one (shards are taken in
 * order, so that is MAX + 1); a shard marked full (`full_bytes`) is never picked; the caller's WHERE
 * refuses n ≥ FILES_MAX_SHARDS. It reads only the `file_shards` rows (one per shard used), not the files.
 */
const pickShard = (size: string, prefer: string | null) => `pick(n) AS (SELECT COALESCE(
    ${prefer === null ? '' : `(SELECT shard FROM file_shards WHERE shard = ${prefer} AND full_bytes IS NULL AND bytes + ${size} <= ${FILES_SHARD_BYTES}),`}
    (SELECT MIN(shard) FROM file_shards WHERE full_bytes IS NULL AND bytes + ${size} <= ${FILES_SHARD_BYTES}),
    (SELECT COALESCE(MAX(shard), -1) + 1 FROM file_shards)))`;

/** Adds the size of file ?1 (its row just reserved) to its shard's bytes. */
export const ADD_TO_SHARD = `INSERT INTO file_shards (shard, bytes) SELECT shard, size FROM files WHERE id = ?1
  ON CONFLICT(shard) DO UPDATE SET bytes = bytes + excluded.bytes`;

/** SQL true while `total` more bytes fit the workspace's file storage (meta.files_bytes against FILES_TOTAL_BYTES). */
export const filesQuotaSql = (total: string) => `(SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'files_bytes') + ${total} <= ${FILES_TOTAL_BYTES}`;

/**
 * The one reservation rule of every new `files` row (P4-R12): POST /api/files, POST
 * /api/files/copy and the duplicates (pages/duplicate.ts) insert through it. `columns` are the
 * nine values (id, page_id, name, mime, size, chunks, created_by, created_at, shard) as SQL over
 * `from`; the row is written only while `where` holds and `total` more bytes fit the workspace
 * (`filesQuotaSql`). `pick`: the shard is chosen here (an upload or a single copy; `columns` names
 * it `pick.n`), never one at FILES_MAX_SHARDS; `maxFile`: the size expression the per-file limit
 * (meta.max_file_mb) applies to. The caller adds the bytes to `files_bytes` and to the shards
 * (`addToShardsSql`) in the same batch.
 */
export function reserveFilesSql(o: { columns: string; from: string; where: string; total: string; pick?: { size: string; prefer: string | null }; maxFile?: string }): string {
  return `${o.pick ? `WITH ${pickShard(o.pick.size, o.pick.prefer)} ` : ''}INSERT INTO files (id, page_id, name, mime, size, chunks, created_by, created_at, shard)
    SELECT ${o.columns} FROM ${o.from}
    WHERE (${o.where})${o.pick ? ` AND pick.n < ${FILES_MAX_SHARDS}` : ''}
      ${o.maxFile ? `AND ${o.maxFile} <= (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'max_file_mb') * ${MB}` : ''}
      AND ${filesQuotaSql(o.total)}`;
}

/** Adds the sizes of the files rows `ids` (an SQL list or JSON-array parameter read with json_each) to their shards' bytes. */
export const addToShardsSql = (ids: string) => `INSERT INTO file_shards (shard, bytes)
  SELECT shard, SUM(size) FROM files WHERE id IN (SELECT value FROM json_each(${ids})) GROUP BY shard
  ON CONFLICT(shard) DO UPDATE SET bytes = bytes + excluded.bytes`;

/**
 * A shard's object said it is full though D1 counted room in it: it is marked full (`full_bytes` =
 * its D1 bytes now), so uploads go to the next shard. The mark is sticky: the daily recount clears
 * it only once the shard's real usage dropped FILES_FULL_MARGIN below that (N7).
 */
export async function markShardFull(db: D1Database, shard: number): Promise<void> {
  console.error('FILES_SHARD_FULL', shard);
  try {
    await db.prepare('UPDATE file_shards SET full_bytes = bytes WHERE shard = ?1 AND full_bytes IS NULL').bind(shard).run();
  } catch (e) {
    console.error('FILES_SHARD_MARK_FAILED', shard, e instanceof Error ? e.name : typeof e);
  }
}
export const MB = 1024 * 1024;
const MAX_NAME = 255;

export const files = new Hono<AppEnv>();

/** A file address of this app, `/api/files/<page>/<file>`: its page and file ids. */
const FILE_URL = /^\/api\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * POST /api/files/copy {url, page}: a copy of another page's file under `page`, for a block,
 * icon or cover carried to it (moved, pasted, turned into a page), so the copy follows its new
 * page's access and outlives the old page's purge. Content-write on the live target page, `view`
 * on the source (else 404 `file_not_found`, as its download). One D1 batch reads the source row
 * and reserves the copy exactly as an upload does (`file_too_large` / `storage_full`); the bytes
 * are copied inside the Files object; if that fails the reservation is undone. 201 `{ file }`.
 */
files.post('/copy', (c) => {
  // Under waitUntil from the start, as an upload: a client that goes away (a tab closed right
  // after a paste or "Taşı") cannot stop the rollback of a reservation.
  const work = copy(c);
  c.executionCtx.waitUntil(work.catch(() => {}));
  return work;
});

async function copy(c: Context<AppEnv>): Promise<Response> {
  const me = await requireUser(c);
  requireJson(c);
  const body = await jsonBody(c, 4096);
  const m = typeof body.url === 'string' ? FILE_URL.exec(body.url) : null;
  if (!m) fail(400, 'invalid_file');
  const [, fromPage, fromFile] = m as unknown as [string, string, string];
  const db = c.env.DB;
  const checked = requireLive((await pageAccess(db, me, typeof body.page === 'string' ? body.page : '')).access, 'edit_content');
  // A database template's files are its body's (P6-R65 I1): `edit` and the web session.
  requireTemplateWrite(me, checked);
  const { page } = checked;
  const { access: source, extra } = await pageAccess(db, me, fromPage, [
    db.prepare('SELECT name, mime, size, chunks, shard FROM files WHERE id = ?1 AND page_id = ?2').bind(fromFile, fromPage),
  ]);
  const file = extra[0]?.results[0] as { name: string; mime: string; size: number; chunks: number; shard: number } | undefined;
  if (!source || source.level === 'none' || !file) fail(404, 'file_not_found');

  // The copy stays in the source's shard when that has room (one statement inside the object),
  // else it goes to the first shard with room and the bytes stream through here.
  const id = crypto.randomUUID();
  const [reserved, , , limits, still, placed, targetLive] = await db.batch([
    db.prepare(
      reserveFilesSql({
        columns: '?1, ?2, name, mime, size, chunks, ?3, ?4, pick.n', from: 'files CROSS JOIN pick', where: `id = ?5 AND page_id = ?6 AND size = ?7 AND ${LIVE_PAGE}`,
        total: 'size', pick: { size: '?7', prefer: '?8' }, maxFile: 'size',
      }),
    ).bind(id, page.id, me.id, Date.now(), fromFile, fromPage, file.size, file.shard),
    db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) + ?2 WHERE key = 'files_bytes' AND EXISTS (SELECT 1 FROM files WHERE id = ?1)`).bind(id, file.size),
    db.prepare(ADD_TO_SHARD).bind(id),
    db.prepare(`SELECT CAST(value AS INTEGER) AS max FROM meta WHERE key = 'max_file_mb'`),
    db.prepare('SELECT 1 AS here FROM files WHERE id = ?1 AND page_id = ?2').bind(fromFile, fromPage),
    db.prepare('SELECT shard FROM files WHERE id = ?1').bind(id),
    db.prepare(`SELECT 1 AS live FROM pages p WHERE p.id = ?1 AND p.trashed_at IS NULL`).bind(page.id),
  ]);
  if (!reserved!.meta.changes) {
    // The target page was trashed or deleted since it was read (PR8-R1 d).
    if (!targetLive!.results.length) fail(404, 'page_not_found');
    // The source was purged since it was read: no quota is to blame.
    if (!still!.results.length) fail(404, 'file_not_found');
    const max = (limits!.results[0] as { max: number }).max;
    if (file.size > max * MB) fail(413, 'file_too_large', { params: { max } });
    fail(413, 'storage_full');
  }
  const shard = (placed!.results[0] as { shard: number }).shard;
  const target = filesStub(c.env, shard);
  let copied: number | 'storage_full' = 0;
  try {
    if (shard === file.shard) copied = await target.copy(fromFile, id, page.id);
    else {
      const bytes = await filesStub(c.env, file.shard).get(fromFile);
      if (bytes) {
        const put = await target.put(id, page.id, bytes, file.size);
        copied = put.ok ? put.chunks : put.reason === 'storage_full' ? 'storage_full' : 0;
      }
    }
  } catch (e) {
    await Promise.allSettled([unreserve(db, id, file.size), target.deleteFile(id)]);
    if (isStorageFull(e)) {
      await markShardFull(db, shard);
      fail(413, 'storage_full');
    }
    throw e;
  }
  if (copied === 'storage_full') {
    await unreserve(db, id, file.size);
    await markShardFull(db, shard);
    fail(413, 'storage_full');
  }
  if (copied === 0) {
    await unreserve(db, id, file.size);
    fail(404, 'file_not_found');
  }
  await settle(c.env, id, page.id, file.size, shard);
  return c.json({ file: { id, url: `/api/files/${page.id}/${id}`, name: file.name, mime: file.mime, size: file.size } }, 201);
}

/**
 * Body = the raw bytes, `Content-Type` = their type, `Content-Length` required (411 otherwise).
 * One D1 batch checks the per-file limit and the total and reserves the size (the `files` row and
 * `files_bytes`); the body then streams to `Files.put`. A failed or broken stream removes the
 * reservation and any chunk written. 201 `{ file: { id, url, name, mime, size } }`.
 *
 * The whole upload runs under `waitUntil`, registered before its first await: a client that goes
 * away at any point, even while the reservation batch is in flight, cannot stop the rollback.
 */
files.post('/', (c) => {
  const work = upload(c);
  c.executionCtx.waitUntil(work.catch(() => {}));
  return work;
});

async function upload(c: Context<AppEnv>): Promise<Response> {
  const me = await requireUser(c);
  const declared = c.req.header('content-length');
  if (declared === undefined || !/^\d{1,15}$/.test(declared)) fail(411, 'invalid_file');
  const size = Number(declared);
  const name = fileName(c.req.query('name')) ?? fail(400, 'invalid_file');
  const mime = cleanMime(c.req.header('content-type'));
  const db = c.env.DB;
  const { access } = await pageAccess(db, me, c.req.query('page') ?? '');
  // A comment's attachment (`for=comment`, Plan 6 Task 3) needs only the comment level.
  const writable = requireLive(access, c.req.query('for') === 'comment' ? 'comment' : 'edit_content');
  // A database template's files are its body's (P6-R65 I1, P6-R68): `edit` and the web session, comments too.
  requireTemplateWrite(me, writable);
  const { page } = writable;
  return c.json({ file: await addPageFile(c.env, me, page.id, { name, mime, size, body: c.req.raw.body }) }, 201);
}

/**
 * A new file of page `pageId` (POST /api/files, MCP create-attachment): one D1 batch checks the
 * per-file limit and the total and reserves the size (the `files` row, `files_bytes`, its shard);
 * `body` then streams to `Files.put`; a failed stream gives the reservation back. The caller
 * checked the page and the caller's level on it; a page trashed or deleted since is 404
 * page_not_found (PR8-R1 d). Answers the file as POST /api/files does.
 */
export async function addPageFile(
  env: Env,
  me: { id: string },
  pageId: string,
  f: { name: string; mime: string; size: number; body: ReadableStream<Uint8Array> | null },
): Promise<{ id: string; url: string; name: string; mime: string; size: number }> {
  const { name, mime, size } = f;
  const db = env.DB;
  const id = crypto.randomUUID();
  const chunks = Math.max(1, Math.ceil(size / CHUNK_BYTES));
  // The file goes to the first shard whose reserved bytes leave room for it (shard 0 first).
  const [reserved, , , limits, placed, live] = await db.batch([
    db.prepare(
      reserveFilesSql({ columns: '?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, pick.n', from: 'pick', where: LIVE_PAGE, total: '?5', pick: { size: '?5', prefer: null }, maxFile: '?5' }),
    ).bind(id, pageId, name, mime, size, chunks, me.id, Date.now()),
    db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) + ?2 WHERE key = 'files_bytes' AND EXISTS (SELECT 1 FROM files WHERE id = ?1)`).bind(id, size),
    db.prepare(ADD_TO_SHARD).bind(id),
    db.prepare(`SELECT CAST(value AS INTEGER) AS max FROM meta WHERE key = 'max_file_mb'`),
    db.prepare('SELECT shard FROM files WHERE id = ?1').bind(id),
    db.prepare(`SELECT 1 AS live FROM pages p WHERE p.id = ?1 AND p.trashed_at IS NULL`).bind(pageId),
  ]);
  if (!reserved!.meta.changes) {
    // The page was trashed or deleted since it was read (PR8-R1 d).
    if (!live!.results.length) fail(404, 'page_not_found');
    const max = (limits!.results[0] as { max: number }).max;
    if (size > max * MB) fail(413, 'file_too_large', { params: { max } });
    fail(413, 'storage_full');
  }

  const shard = (placed!.results[0] as { shard: number }).shard;
  await storeBytes(env, id, pageId, shard, f.body, size);
  await settle(env, id, pageId, size, shard);
  return { id, url: `/api/files/${pageId}/${id}`, name, mime, size };
}

/**
 * Streams `body` into file `id`'s chunks (tagged with page `pageId`) in shard `shard`; a failure gives
 * the reservation back and refuses (400 invalid_file, 413 storage_full). `upTo`: the body may be
 * shorter than `size` (Files.put); the bytes stored are returned. A multipart part body (`filePart`)
 * goes to the object unread, with where its file starts (P8-R112).
 */
export async function storeBytes(env: Env, id: string, pageId: string, shard: number, body: ReadableStream<Uint8Array> | PartBody | null, size: number, upTo = false): Promise<number> {
  const stub = filesStub(env, shard);
  let stored: PutResult;
  try {
    stored = body === null || body instanceof ReadableStream
      ? await stub.put(id, pageId, body ?? new Blob([]).stream(), size, upTo ? { upTo } : {})
      : await stub.put(id, pageId, body.stream, size, { upTo, part: { boundary: body.boundary, skip: body.skip } });
  } catch (e) {
    // The call itself failed (the object reports its own stream errors as `stream_error`): it may have written chunks.
    await Promise.allSettled([unreserve(env.DB, id, size), stub.deleteFile(id)]);
    if (isStorageFull(e)) {
      await markShardFull(env.DB, shard);
      fail(413, 'storage_full');
    }
    throw e;
  }
  if (!stored.ok) {
    await unreserve(env.DB, id, size);
    if (stored.reason === 'storage_full') {
      await markShardFull(env.DB, shard);
      fail(413, 'storage_full');
    }
    fail(400, 'invalid_file');
  }
  return stored.bytes;
}

/** An imported file of a page, as POST /api/import/file answers it (`ref`: icons and covers name files so). */
export type ImportFileOut = { file: { id: string; url: string; ref: string }; created: boolean; rows_written: number };

/**
 * A reservation of an imported file not finished after this long is an upload that died (its Worker
 * was stopped before its rollback): the next upload of that (page, key) releases it and starts again.
 * A younger one is an upload in flight: `import_file_pending` (P8-R92 F2).
 */
export const IMPORT_FILE_STALE_MS = 10 * 60_000;

/** What a (page, source key) holds (?1 page, ?2 source key): its file, whether it is stored, when it was reserved, and the `files` row's shard (null when gone). */
export const IMPORTED_FILE_SQL = `SELECT i.file_id AS id, i.done, i.at, i.size, f.shard FROM import_files i LEFT JOIN files f ON f.id = i.file_id AND f.page_id = i.page_id
  WHERE i.page_id = ?1 AND i.source_key = ?2`;
export type ImportedFile = { id: string; done: number; at: number; size: number; shard: number | null };

const importOut = (page: string, id: string, created: boolean, rows: number): ImportFileOut => ({
  file: { id, url: `/api/files/${page}/${id}`, ref: `file:${page}/${id}` }, created, rows_written: rows,
});

/** Drops an imported file's `import_files` row by its key (never by `file_id`, which has no index: P8-R92 F11). */
const dropImported = (db: D1Database, page: string, key: string, id: string) =>
  db.prepare('DELETE FROM import_files WHERE page_id = ?1 AND source_key = ?2 AND file_id = ?3').bind(page, key, id).run().catch(() => undefined);

/**
 * What a (page, source key) holds for a new upload (P8-R92 F2): a stored file (`stored`), an upload
 * in flight (`pending`), or nothing (`free`). A reservation older than IMPORT_FILE_STALE_MS, or a
 * stored row whose file is gone (its page's purge), is released first (its `files` row and bytes, its
 * chunks, its row), so the upload starts again. Called with what IMPORTED_FILE_SQL read.
 */
export async function claimImported(env: Env, page: string, key: string, row: ImportedFile | undefined, now = Date.now()): Promise<{ kind: 'stored'; id: string } | { kind: 'pending' } | { kind: 'free' }> {
  if (!row) return { kind: 'free' };
  if (row.done === 1 && row.shard !== null) return { kind: 'stored', id: row.id };
  if (row.done === 0 && row.at > now - IMPORT_FILE_STALE_MS) return { kind: 'pending' };
  if (row.shard !== null) {
    await unreserve(env.DB, row.id, row.size);
    try {
      await filesStub(env, row.shard).deleteFile(row.id);
    } catch (e) {
      console.error('IMPORT_FILE_STALE_DELETE_FAILED', row.id, e instanceof Error ? e.name : typeof e);
    }
  }
  await dropImported(env.DB, page, key, row.id);
  return { kind: 'free' };
}

/**
 * A file of the Notion import (Plan 8 Task 4, F52: the one reservation rule): stored once per
 * (page, source key) (P8-R90). One D1 batch reserves it through `reserveFilesSql` (shard pick, the
 * live-page check, `max_file_mb`, the total) with `files_bytes`, its shard's total and its pending
 * `import_files` row (`done` 0), while that (page, key) has no row and the page is the open run's
 * (P8-R92 F5); then `body` streams into the shard (`size`: the most it holds, a multipart part may be
 * 2 bytes shorter: the reservation follows the bytes stored), and one batch marks the row done. The
 * page trashed or gone: 404 page_not_found; the run closed: 409 import_closed; too large: 413
 * file_too_large; no room: 413 storage_full; a (page, key) stored meanwhile: that file (`created`
 * false); one still uploading: 409 import_file_pending. Credited to `owner` (the run's). Rows written
 * are counted for the CLI's budget.
 */
export async function storeImportFile(
  env: Env,
  page: string,
  sourceKey: string,
  name: string,
  size: number,
  body: PartBody,
  opts: { owner: string; mime: string; run: string },
): Promise<ImportFileOut> {
  const db = env.DB;
  const id = crypto.randomUUID();
  const now = Date.now();
  const chunks = Math.max(1, Math.ceil(size / CHUNK_BYTES));
  const fresh = `NOT EXISTS (SELECT 1 FROM import_files i WHERE i.page_id = ?2 AND i.source_key = ?9)
    AND EXISTS (SELECT 1 FROM pages rp WHERE rp.id = ?2 AND rp.import_run = ?10) AND EXISTS (SELECT 1 FROM import_runs WHERE id = ?10 AND state = 'open')`;
  const [reserved, bytes, shards, mapped, limits, placed, live, existing, open] = await db.batch([
    db.prepare(
      reserveFilesSql({ columns: '?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, pick.n', from: 'pick', where: `${LIVE_PAGE} AND ${fresh}`, total: '?5', pick: { size: '?5', prefer: null }, maxFile: 'max(?5 - 2, 0)' }),
    ).bind(id, page, name, opts.mime, size, chunks, opts.owner, now, sourceKey, opts.run),
    db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) + ?2 WHERE key = 'files_bytes' AND EXISTS (SELECT 1 FROM files WHERE id = ?1)`).bind(id, size),
    db.prepare(ADD_TO_SHARD).bind(id),
    db.prepare(`INSERT INTO import_files (page_id, source_key, file_id, size, done, at) SELECT ?2, ?3, ?1, ?4, 0, ?5 WHERE EXISTS (SELECT 1 FROM files WHERE id = ?1)`)
      .bind(id, page, sourceKey, size, now),
    db.prepare(`SELECT CAST(value AS INTEGER) AS max FROM meta WHERE key = 'max_file_mb'`),
    db.prepare('SELECT shard FROM files WHERE id = ?1').bind(id),
    db.prepare(`SELECT 1 AS live FROM pages p WHERE p.id = ?1 AND p.trashed_at IS NULL`).bind(page),
    db.prepare(IMPORTED_FILE_SQL).bind(page, sourceKey),
    db.prepare(`SELECT 1 AS open FROM pages p JOIN import_runs r ON r.id = p.import_run WHERE p.id = ?1 AND r.id = ?2 AND r.state = 'open'`).bind(page, opts.run),
  ]);
  const max = (limits!.results[0] as { max: number }).max;
  if (!reserved!.meta.changes) {
    await body.stream.cancel().catch(() => {});
    if (!live!.results.length) fail(404, 'page_not_found');
    if (!open!.results.length) fail(409, 'import_closed');
    const have = existing!.results[0] as ImportedFile | undefined;
    if (have && have.id !== id) {
      if (have.done === 1 && have.shard !== null) return importOut(page, have.id, false, 0);
      fail(409, 'import_file_pending');
    }
    if (size - 2 > max * MB) fail(413, 'file_too_large', { params: { max } });
    fail(413, 'storage_full');
  }
  let rows = [reserved, bytes, shards, mapped].reduce((n, r) => n + (r!.meta.rows_written ?? 0), 0);
  const shard = (placed!.results[0] as { shard: number }).shard;
  let stored: number;
  try {
    stored = await storeBytes(env, id, page, shard, body, size, true);
  } catch (e) {
    // storeBytes gave the reservation back; its import_files row goes too, so a resend uploads again.
    await dropImported(db, page, sourceKey, id);
    throw e;
  }
  if (stored > max * MB) {
    await Promise.allSettled([unreserve(db, id, size), filesStub(env, shard).deleteFile(id), dropImported(db, page, sourceKey, id)]);
    fail(413, 'file_too_large', { params: { max } });
  }
  try {
    await settle(env, id, page, stored, shard);
  } catch (e) {
    await dropImported(db, page, sourceKey, id);
    throw e;
  }
  // Stored: the row is done, and the reservation follows the bytes stored (the part's envelope may
  // hold its last line break or not). One batch; the counts change only by the difference.
  const less = size - stored;
  const fixed = await db.batch([
    ...(less !== 0
      ? [
          db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) - ?2 WHERE key = 'files_bytes' AND EXISTS (SELECT 1 FROM files WHERE id = ?1)`).bind(id, less),
          db.prepare('UPDATE file_shards SET bytes = bytes - ?2 WHERE shard = ?3 AND EXISTS (SELECT 1 FROM files WHERE id = ?1)').bind(id, less, shard),
          db.prepare('UPDATE files SET size = ?2, chunks = ?3 WHERE id = ?1').bind(id, stored, Math.max(1, Math.ceil(stored / CHUNK_BYTES))),
        ]
      : []),
    db.prepare('UPDATE import_files SET done = 1, size = ?4 WHERE page_id = ?1 AND source_key = ?2 AND file_id = ?3').bind(page, sourceKey, id, stored),
  ]);
  rows += fixed.reduce((n, r) => n + (r.meta.rows_written ?? 0), 0);
  return importOut(page, id, true, rows);
}

/**
 * The page a file is reserved for (?2) is live: a page in the trash or deleted for good takes no new
 * file (PR8-R1 d).
 */
const LIVE_PAGE = `EXISTS (SELECT 1 FROM pages lp WHERE lp.id = ?2 AND lp.trashed_at IS NULL)`;

/**
 * After the bytes are stored: when the page was deleted for good while they streamed (the trash's
 * "Kalıcı olarak sil" took the `files` row, gave its bytes back to `files_bytes` and the shard, and
 * drained the chunks written so far), the rest of the chunks are deleted too and the upload is 404
 * page_not_found, so no chunk is left without a row. A row whose page is gone otherwise is removed
 * here with its bytes. One D1 call (and one Files call when the page is gone).
 */
async function settle(env: Env, id: string, pageId: string, size: number, shard: number): Promise<void> {
  const gone = `NOT EXISTS (SELECT 1 FROM pages WHERE id = ?3)`;
  const [, , , kept] = await env.DB.batch([
    env.DB.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) - ?2 WHERE key = 'files_bytes' AND EXISTS (SELECT 1 FROM files WHERE id = ?1) AND ${gone}`).bind(id, size, pageId),
    env.DB.prepare(`UPDATE file_shards SET bytes = bytes - ?2 WHERE shard = (SELECT shard FROM files WHERE id = ?1) AND ${gone}`).bind(id, size, pageId),
    env.DB.prepare(`DELETE FROM files WHERE id = ?1 AND ${gone.replace("?3", "?2")}`).bind(id, pageId),
    env.DB.prepare('SELECT 1 AS kept FROM files WHERE id = ?1').bind(id),
  ]);
  if (kept!.results.length) return;
  try {
    await filesStub(env, shard).deleteFile(id);
  } catch (e) {
    console.error('FILES_ORPHAN_DELETE_FAILED', id, e instanceof Error ? e.name : typeof e);
  }
  fail(404, 'page_not_found');
}

/**
 * Removes an upload's `files` row and gives its size back to `files_bytes` (only if the row was
 * still there). A failure is logged, never thrown: the daily `recountFilesBytes` repairs the sum.
 */
export async function unreserve(db: D1Database, id: string, size: number): Promise<void> {
  try {
    await db.batch([
      db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) - ?2 WHERE key = 'files_bytes' AND EXISTS (SELECT 1 FROM files WHERE id = ?1)`).bind(id, size),
      db.prepare('UPDATE file_shards SET bytes = bytes - ?2 WHERE shard = (SELECT shard FROM files WHERE id = ?1)').bind(id, size),
      db.prepare('DELETE FROM files WHERE id = ?1').bind(id),
    ]);
  } catch (e) {
    console.error('FILES_UNRESERVE_FAILED', id, e instanceof Error ? e.name : typeof e);
  }
}

/**
 * The daily cron's repair of `files_bytes` and of each shard's `file_shards.bytes`: the sums of
 * the stored files' sizes, written only where they differ (a reservation whose rollback failed,
 * rows a Worker from before 0016 added, or any other drift). A shard marked full stays so until its
 * true sum is FILES_FULL_MARGIN below where it filled. One D1 batch; reservations and rollbacks are
 * single batches, so the sums never see half of one.
 */
export async function recountFilesBytes(db: D1Database): Promise<{ fixed: boolean }> {
  const [total, shards, empty, freed] = await db.batch([
    db.prepare(
      `UPDATE meta SET value = (SELECT COALESCE(SUM(size), 0) FROM files)
       WHERE key = 'files_bytes' AND CAST(value AS INTEGER) <> (SELECT COALESCE(SUM(size), 0) FROM files)`,
    ),
    db.prepare(
      `INSERT INTO file_shards (shard, bytes) SELECT shard, SUM(size) FROM files WHERE true GROUP BY shard
       ON CONFLICT(shard) DO UPDATE SET bytes = excluded.bytes WHERE bytes <> excluded.bytes`,
    ),
    db.prepare('UPDATE file_shards SET bytes = 0 WHERE bytes <> 0 AND shard NOT IN (SELECT DISTINCT shard FROM files)'),
    db.prepare('UPDATE file_shards SET full_bytes = NULL WHERE full_bytes IS NOT NULL AND bytes < full_bytes - ?1').bind(FILES_FULL_MARGIN),
  ]);
  return { fixed: total!.meta.changes + shards!.meta.changes + empty!.meta.changes + freed!.meta.changes > 0 };
}

/**
 * A file name without control characters, trimmed; a name over MAX_NAME code points is cut
 * before its extension (an extension of up to 16 code points is kept). Null when empty.
 */
export function fileName(raw: string | undefined): string | null {
  const name = cleanLabel(raw, Number.MAX_SAFE_INTEGER);
  if (name === null) return null;
  const chars = Array.from(name);
  if (chars.length <= MAX_NAME) return name;
  const dot = chars.lastIndexOf('.');
  const ext = dot > 0 && chars.length - dot <= 17 ? chars.slice(dot) : [];
  return [...chars.slice(0, MAX_NAME - ext.length), ...ext].join('').trim() || null;
}

/**
 * The file's bytes: `view` on the page, and the file must be that page's (404 `file_not_found`).
 * One `Range: bytes=a-b` (or `a-`, `-n`) gives 206. Only images (not SVG), video, audio and PDF
 * are shown inline, under a policy that runs nothing; SVG is inline in a sandbox; anything else
 * is an `application/octet-stream` attachment, so an uploaded HTML page never runs on our origin.
 */
files.get('/:pageId/:fileId', async (c) => {
  const { pageId, fileId } = c.req.param();
  // A signed address (`?exp=&sig=`, files/signed.ts, P7-R76) is its own credential: no session or token.
  if (c.req.query('sig') !== undefined) return signedDownload(c, pageId, fileId);
  const me = await requireUser(c);
  const db = c.env.DB;
  const { access, extra } = await pageAccess(db, me, pageId, [
    db.prepare('SELECT name, mime, size, shard FROM files WHERE id = ?1 AND page_id = ?2').bind(fileId, pageId),
  ]);
  checkLevel(access, 'view');
  const file = (extra[0]?.results[0] as StoredFile | undefined) ?? fail(404, 'file_not_found');
  return serveFile(c, fileId, file, servingHeaders(file.mime, file.name));
});

type StoredFile = { name: string; mime: string; size: number; shard: number };

/**
 * GET /api/files/<page>/<file>?exp=&sig=: the file for anyone holding a signed address, while the
 * signature holds, the hour has not passed and the file is still that page's and the page is not in
 * the trash (moved, purged, staged again or trashed: 404 file_not_found, as a wrong signature). Cached privately only until it expires.
 * One D1 call.
 */
async function signedDownload(c: Context<AppEnv>, pageId: string, fileId: string): Promise<Response> {
  const now = Date.now();
  const exp = c.req.query('exp');
  if (!(await verifyFileSignature(c.env, new URL(c.req.url).origin, pageId, fileId, exp, c.req.query('sig'), now))) fail(404, 'file_not_found');
  const file = await c.env.DB.prepare(
    'SELECT f.name, f.mime, f.size, f.shard FROM files f JOIN pages p ON p.id = f.page_id WHERE f.id = ?1 AND f.page_id = ?2 AND p.trashed_at IS NULL',
  ).bind(fileId, pageId).first<StoredFile>();
  if (!file) fail(404, 'file_not_found');
  const headers = servingHeaders(file.mime, file.name);
  headers['cache-control'] = `private, max-age=${Math.max(0, Math.floor((Number(exp) - now) / 1000))}`;
  return serveFile(c, fileId, file, headers);
}

/** The file's bytes (a HEAD: only its headers), with one `Range` as 206. */
async function serveFile(c: Context<AppEnv>, fileId: string, file: StoredFile, headers: Record<string, string>): Promise<Response> {
  // HEAD (a file block's size): the row says it all; the Files object is not asked.
  if (c.req.method === 'HEAD') return new Response(null, { status: 200, headers: { ...headers, 'content-length': String(file.size) } });
  const range = byteRange(c.req.header('range'), file.size);
  if (range === 'unsatisfiable') fail(416, 'invalid_request', { headers: { 'content-range': `bytes */${file.size}` } });
  const stream = await filesStub(c.env, file.shard).get(fileId, range ?? undefined);
  if (!stream) fail(404, 'file_not_found');
  const length = range ? range.end - range.start + 1 : file.size;
  // A fixed length, so the response carries Content-Length (video seeking needs it).
  const fixed = new FixedLengthStream(length);
  stream.pipeTo(fixed.writable).catch(() => {});
  headers['content-length'] = String(length);
  if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${file.size}`;
  return new Response(fixed.readable, { status: range ? 206 : 200, headers });
}

const EXTENSION_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', heic: 'image/heic',
  pdf: 'application/pdf', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', html: 'text/html', zip: 'application/zip',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** A file's media type by its name's extension; null when the extension is unknown. (`servingHeaders` still decides how it is served.) */
export function typeOfName(name: string): string | null {
  return EXTENSION_TYPES[/\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ''] ?? null;
}

const INLINE_POLICY = "default-src 'none'; frame-ancestors 'self'";
const SVG_POLICY = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'";

export function servingHeaders(mime: string, name: string): Record<string, string> {
  const headers: Record<string, string> = {
    'cache-control': 'private, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
    'accept-ranges': 'bytes',
  };
  if (mime === 'image/svg+xml') {
    Object.assign(headers, { 'content-type': mime, 'content-disposition': 'inline', 'content-security-policy': SVG_POLICY });
  } else if (/^(image|video|audio)\//.test(mime) || mime === 'application/pdf') {
    Object.assign(headers, { 'content-type': mime, 'content-disposition': 'inline', 'content-security-policy': INLINE_POLICY });
  } else {
    Object.assign(headers, { 'content-type': 'application/octet-stream', 'content-disposition': attachment(name) });
  }
  return headers;
}

/** RFC 6266 with an RFC 5987 `filename*`, and a plain ASCII `filename` for old clients (other characters as `_`). */
function attachment(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/gu, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** A media type without parameters, lower case; anything that is not `type/subtype` is application/octet-stream. */
export function cleanMime(v: string | undefined): string {
  const t = (v ?? '').split(';')[0]!.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/.test(t) ? t : 'application/octet-stream';
}

/**
 * One `bytes=` range inside a file of `size` bytes (inclusive ends): null for none (or one this
 * server ignores, such as several ranges: the whole file is sent), 'unsatisfiable' when it starts
 * past the end.
 */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | null | 'unsatisfiable' {
  const m = header === undefined ? null : /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const last = m[2] === '' ? size - 1 : Number(m[2]);
  if (start >= size) return 'unsatisfiable';
  if (last < start) return null;
  return { start, end: Math.min(last, size - 1) };
}
