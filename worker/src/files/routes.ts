import { Hono, type Context } from 'hono';
import { checkLevel, pageAccess } from '../acl/acl';
import { cleanLabel, fail } from '../auth/http';
import { requireUser } from '../auth/session';
import type { AppEnv, Env } from '../env';
import { requireLive } from '../pages/write';
import { CHUNK_BYTES, filesStub, type PutResult } from './files-do';

// POST /api/files and GET /api/files/:pageId/:fileId (Plan 3 Task 8): images and attachments
// of a page. D1 keeps the `files` row and the quota (meta `files_bytes`, `max_file_mb`); the
// bytes stream straight into the Files Durable Object, never buffered here (free plan: 128 MB,
// 10 ms CPU a request). Upload needs the content-write level on a live page (as a content
// PUT), download `view` (as a content GET; a trashed page stays readable).

/** The workspace's file storage (spec §2: DO storage is 5 GB an account; the rest is rooms' and history's). */
export const FILES_TOTAL_BYTES = 4 * 1024 ** 3;
const MB = 1024 * 1024;
const MAX_NAME = 255;

export const files = new Hono<AppEnv>();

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
  const { page } = requireLive(access, 'edit_content');

  const id = crypto.randomUUID();
  const chunks = Math.max(1, Math.ceil(size / CHUNK_BYTES));
  const [reserved, , limits] = await db.batch([
    db.prepare(
      `INSERT INTO files (id, page_id, name, mime, size, chunks, created_by, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
       WHERE ?5 <= (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'max_file_mb') * ${MB}
         AND (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'files_bytes') + ?5 <= ?9`,
    ).bind(id, page.id, name, mime, size, chunks, me.id, Date.now(), FILES_TOTAL_BYTES),
    db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) + ?2 WHERE key = 'files_bytes' AND EXISTS (SELECT 1 FROM files WHERE id = ?1)`).bind(id, size),
    db.prepare(`SELECT CAST(value AS INTEGER) AS max FROM meta WHERE key = 'max_file_mb'`),
  ]);
  if (!reserved!.meta.changes) {
    const max = (limits!.results[0] as { max: number }).max;
    if (size > max * MB) fail(413, 'file_too_large', { params: { max } });
    fail(413, 'storage_full');
  }

  await storeBytes(c.env, id, page.id, c.req.raw.body, size);
  return c.json({ file: { id, url: `/api/files/${page.id}/${id}`, name, mime, size } }, 201);
}

async function storeBytes(env: Env, id: string, pageId: string, body: ReadableStream<Uint8Array> | null, size: number): Promise<void> {
  const stub = filesStub(env);
  let stored: PutResult;
  try {
    stored = await stub.put(id, pageId, body ?? new Blob([]).stream(), size);
  } catch (e) {
    // The call itself failed (the object reports its own stream errors as `stream_error`): it may have written chunks.
    await Promise.allSettled([unreserve(env.DB, id, size), stub.deleteFile(id)]);
    throw e;
  }
  if (!stored.ok) {
    await unreserve(env.DB, id, size);
    fail(400, 'invalid_file');
  }
}

/**
 * Removes an upload's `files` row and gives its size back to `files_bytes` (only if the row was
 * still there). A failure is logged, never thrown: the daily `recountFilesBytes` repairs the sum.
 */
async function unreserve(db: D1Database, id: string, size: number): Promise<void> {
  try {
    await db.batch([
      db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) - ?2 WHERE key = 'files_bytes' AND EXISTS (SELECT 1 FROM files WHERE id = ?1)`).bind(id, size),
      db.prepare('DELETE FROM files WHERE id = ?1').bind(id),
    ]);
  } catch (e) {
    console.error('FILES_UNRESERVE_FAILED', id, e instanceof Error ? e.name : typeof e);
  }
}

/**
 * The daily cron's repair of `files_bytes`: the sum of the stored files' sizes, written only when
 * it differs (a reservation whose rollback failed, or any other drift). Reads every `files` row
 * once a day; reservations and rollbacks are single batches, so the sum never sees half of one.
 */
export async function recountFilesBytes(db: D1Database): Promise<{ fixed: boolean }> {
  const r = await db.prepare(
    `UPDATE meta SET value = (SELECT COALESCE(SUM(size), 0) FROM files)
     WHERE key = 'files_bytes' AND CAST(value AS INTEGER) <> (SELECT COALESCE(SUM(size), 0) FROM files)`,
  ).run();
  return { fixed: r.meta.changes > 0 };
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
  const me = await requireUser(c);
  const { pageId, fileId } = c.req.param();
  const db = c.env.DB;
  const { access, extra } = await pageAccess(db, me, pageId, [
    db.prepare('SELECT name, mime, size FROM files WHERE id = ?1 AND page_id = ?2').bind(fileId, pageId),
  ]);
  checkLevel(access, 'view');
  const file = (extra[0]?.results[0] as { name: string; mime: string; size: number } | undefined) ?? fail(404, 'file_not_found');
  const headers = servingHeaders(file.mime, file.name);
  const range = byteRange(c.req.header('range'), file.size);
  if (range === 'unsatisfiable') fail(416, 'invalid_request', { headers: { 'content-range': `bytes */${file.size}` } });
  const stream = await filesStub(c.env).get(fileId, range ?? undefined);
  if (!stream) fail(404, 'file_not_found');
  const length = range ? range.end - range.start + 1 : file.size;
  // A fixed length, so the response carries Content-Length (video seeking needs it).
  const fixed = new FixedLengthStream(length);
  stream.pipeTo(fixed.writable).catch(() => {});
  headers['content-length'] = String(length);
  if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${file.size}`;
  return new Response(fixed.readable, { status: range ? 206 : 200, headers });
});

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
function cleanMime(v: string | undefined): string {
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
