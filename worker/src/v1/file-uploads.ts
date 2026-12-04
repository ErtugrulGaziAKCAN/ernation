import { isObj, uploadOfAddress, uuidOf, type Block } from '@ernation/shared';
import { Hono, type Context } from 'hono';
import { pageAccess } from '../acl/acl';
import { fail, jsonBody } from '../auth/http';
import { isAgent, type AuthUser } from '../auth/session';
import type { AppEnv, Env } from '../env';
import { filesStub } from '../files/files-do';
import { filePart } from '../files/multipart';
import { ADD_TO_SHARD, cleanMime, fileName, MB, reserveFilesSql, storeBytes, typeOfName, unreserve } from '../files/routes';
import { requireLive, requireTemplateWrite } from '../pages/write';
import { v1User } from './door';

// Staged file uploads of the Notion-shaped API (Plan 7 Task 7, P7-R21/F14; spec §4, §8):
// - POST /v1/file_uploads {mode?: 'single_part', filename, content_type?} → a `pending` upload,
//   valid for an hour (`expiry_time`), sent once to its `upload_url`;
// - POST /v1/file_uploads/:id/send (multipart `file`, the last part, at most 20 MB and the
//   workspace's `max_file_mb`) → `uploaded`: the part streams (files/multipart.ts: the Worker reads its headers only) into a Files
//   shard as a `files` row with no page (`file_uploads.file_id`), so it is reserved in `files_bytes`
//   and `file_shards` like any file, under the upload (the daily recount sees it too); a person
//   holds at most 200 MB staged (413 upload_quota, P7-R82);
// - GET /v1/file_uploads/:id.
// An upload is its creator's alone: anyone else's id is 404 upload_not_found, as an unknown one.
// Attaching it (a files value, a media block, an icon or a cover: `attachUploads`) needs the
// content-write level on the live target page (PR8-R1 d) and gives its `files` row that page in one
// D1 batch (the staging reservation becomes the page's; the bytes are not copied), then tags its
// chunks with the page so the page's purge deletes them (a failed retag is marked and retried by
// the cron). An upload attaches once. The daily cron claims the expired ones (an hour after their
// creation) and then drops their bytes (`purgeExpiredUploads`): an attach and the cron never both
// win the same upload.

export const v1FileUploads = new Hono<AppEnv>();

/** How long an upload waits for its bytes and its attach. */
export const UPLOAD_TTL_MS = 3_600_000;
/** Notion's single-part limit; the workspace's `max_file_mb` may be lower. */
export const MAX_UPLOAD_MB = 20;
/** Room for the multipart envelope around the file. */
const ENVELOPE_BYTES = 65_536;
/** Uploads one write may attach (one D1 batch, one Files call per shard). */
export const MAX_ATTACH = 25;
/** Staged bytes one person may hold (sent, not attached, not yet purged). */
export const UPLOAD_QUOTA_BYTES = 200 * 1024 * 1024;
/** Expired uploads one round of the cron's purge claims. */
export const UPLOAD_PURGE_BATCH = 200;
/** Rounds of the purge in one cron run (each: a claim batch and a free batch); the rest wait for the next run. */
export const UPLOAD_PURGE_ROUNDS = 2;
/** D1 calls one `purgeExpiredUploads` makes at most (its Files calls are counted per run, index.ts). */
export const UPLOAD_PURGE_D1_CALLS = 2 * UPLOAD_PURGE_ROUNDS;
/** Attached uploads whose chunk retag failed, retried per run (each (shard, page) is one Files call). */
const RETAG_RETRIES = 4;
/** Attached and expired upload rows are kept this long (for GET), then deleted by the cron. */
const UPLOAD_ROW_DAYS = 30;

type UploadRow = {
  id: string; user_id: string; filename: string; content_type: string; size: number | null; file_id: string | null;
  status: 'pending' | 'uploaded' | 'attached' | 'expired'; created_at: number; expires_at: number;
};

const iso = (ms: number) => new Date(ms).toISOString();

/** The status a reader sees: a pending or uploaded upload past its time is `expired` before the cron drops it. */
const shownStatus = (r: UploadRow, now: number) => ((r.status === 'pending' || r.status === 'uploaded') && r.expires_at <= now ? 'expired' : r.status);

/** An upload's type: the one its create call named, else the one its file name says, else octet-stream (its send may set it from the part). */
const shownType = (r: UploadRow) => r.content_type || typeOfName(r.filename) || 'application/octet-stream';

/** Notion's file upload object. */
function uploadObject(c: Context<AppEnv>, r: UploadRow, now = Date.now()) {
  const status = shownStatus(r, now);
  return {
    object: 'file_upload',
    id: r.id,
    created_time: iso(r.created_at),
    last_edited_time: iso(r.created_at),
    expiry_time: status === 'pending' || status === 'uploaded' ? iso(r.expires_at) : null,
    upload_url: status === 'pending' ? `${new URL(c.req.url).origin}/v1/file_uploads/${r.id}/send` : null,
    archived: false,
    in_trash: false,
    status,
    filename: r.filename,
    content_type: shownType(r),
    content_length: r.size,
  };
}

/** The caller's own upload (a dashed or undashed id), or 404 upload_not_found. One D1 call. */
async function ownUpload(db: D1Database, me: AuthUser, raw: string): Promise<UploadRow> {
  const id = uuidOf(raw) ?? fail(404, 'upload_not_found');
  const row = await db.prepare('SELECT * FROM file_uploads WHERE id = ?1 AND user_id = ?2').bind(id, me.id).first<UploadRow>();
  return row ?? fail(404, 'upload_not_found');
}

v1FileUploads.post('/', async (c) => {
  const me = v1User(c, 'insert_content');
  const body = await jsonBody(c, 4096);
  // Multi-part and external-URL uploads are not offered (spec §8): one part of at most 20 MB.
  if (body.mode !== undefined && body.mode !== 'single_part') fail(400, 'invalid_request');
  if (body.number_of_parts !== undefined || body.external_url !== undefined) fail(400, 'invalid_request');
  const filename = typeof body.filename === 'string' ? fileName(body.filename) : null;
  if (filename === null) fail(400, 'invalid_file');
  if (body.content_type !== undefined && typeof body.content_type !== 'string') fail(400, 'invalid_file');
  // '' until the send: no type named here, so the part's type or the file name decides (F10).
  const contentType = body.content_type === undefined ? '' : cleanMime(body.content_type as string);
  const now = Date.now();
  const row: UploadRow = {
    id: crypto.randomUUID(), user_id: me.id, filename, content_type: contentType, size: null, file_id: null, status: 'pending', created_at: now, expires_at: now + UPLOAD_TTL_MS,
  };
  await c.env.DB.prepare(
    `INSERT INTO file_uploads (id, user_id, filename, content_type, size, file_id, status, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, NULL, NULL, 'pending', ?5, ?6)`,
  ).bind(row.id, me.id, filename, contentType, now, row.expires_at).run();
  return c.json(uploadObject(c, row, now));
});

v1FileUploads.get('/:id', async (c) => {
  const me = v1User(c, 'read_content');
  return c.json(uploadObject(c, await ownUpload(c.env.DB, me, c.req.param('id'))));
});

/**
 * Under waitUntil from the start (as POST /api/files): a client that goes away cannot stop the
 * rollback of a reservation.
 */
v1FileUploads.post('/:id/send', (c) => {
  const work = send(c);
  c.executionCtx.waitUntil(work.catch(() => {}));
  return work;
});

async function send(c: Context<AppEnv>): Promise<Response> {
  const me = v1User(c, 'insert_content');
  const declared = c.req.header('content-length');
  // The whole body is read once (a multipart form): its length is known and capped before.
  if (declared === undefined || !/^\d{1,15}$/.test(declared)) fail(400, 'invalid_file');
  if (Number(declared) > MAX_UPLOAD_MB * MB + ENVELOPE_BYTES) fail(400, 'file_too_large', { params: { max: MAX_UPLOAD_MB } });
  const db = c.env.DB;
  const up = await ownUpload(db, me, c.req.param('id') ?? '');
  const now = Date.now();
  if (up.status === 'attached' || up.status === 'expired') fail(404, 'upload_not_found');
  if (up.expires_at <= now) fail(400, 'upload_expired');
  // Sent once: a second send is refused (Notion's validation_error).
  if (up.status !== 'pending' || up.file_id !== null) fail(400, 'invalid_request');
  // The file part streams: only its headers are read here (F9).
  const part = await filePart(c.req.raw, Number(declared));
  if (part === null) fail(400, 'invalid_file');
  // `size` is the most the part can hold; it may be 2 bytes shorter (its envelope's last line break).
  const size = part.size;
  if (size - 2 > MAX_UPLOAD_MB * MB) {
    await part.body.stream.cancel().catch(() => {});
    fail(400, 'file_too_large', { params: { max: MAX_UPLOAD_MB } });
  }
  // Its type: the create call's, else the part's own, else its name's, else octet-stream (F10).
  const named = part.type && part.type !== 'application/octet-stream' ? cleanMime(part.type) : null;
  const mime = up.content_type || named || typeOfName(up.filename) || 'application/octet-stream';

  // The staged file: a `files` row with no page, reserved as any upload is (the per-file limit, the
  // total, its shard), only while this upload is still pending, unsent and in time, and while the
  // caller's staged bytes stay within UPLOAD_QUOTA_BYTES.
  const fileId = crypto.randomUUID();
  const chunks = Math.max(1, Math.ceil(size / (1024 * 1024)));
  const staged = `(SELECT COALESCE(SUM(size), 0) FROM files WHERE page_id IS NULL AND created_by = ?7)`;
  const pending = `EXISTS (SELECT 1 FROM file_uploads u WHERE u.id = ?9 AND u.user_id = ?7 AND u.status = 'pending' AND u.file_id IS NULL AND u.expires_at > ?8)
    AND ${staged} + ?5 <= ${UPLOAD_QUOTA_BYTES}`;
  const [reserved, , , , limits, placed, quota] = await db.batch([
    db.prepare(
      reserveFilesSql({ columns: '?1, NULL, ?3, ?4, ?5, ?6, ?7, ?8, pick.n', from: 'pick', where: pending, total: '?5', pick: { size: '?5', prefer: null }, maxFile: 'max(?5 - 2, 0)' }),
    ).bind(fileId, null, up.filename, mime, size, chunks, me.id, now, up.id),
    db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) + ?2 WHERE key = 'files_bytes' AND EXISTS (SELECT 1 FROM files WHERE id = ?1)`).bind(fileId, size),
    db.prepare(ADD_TO_SHARD).bind(fileId),
    db.prepare(`UPDATE file_uploads SET file_id = ?1, size = ?2, content_type = ?4 WHERE id = ?3 AND EXISTS (SELECT 1 FROM files WHERE id = ?1)`).bind(fileId, size, up.id, mime),
    db.prepare(`SELECT CAST(value AS INTEGER) AS max FROM meta WHERE key = 'max_file_mb'`),
    db.prepare('SELECT shard FROM files WHERE id = ?1').bind(fileId),
    db.prepare(`SELECT ${staged.replace('?7', '?1')} AS staged`).bind(me.id),
  ]);
  if (!reserved!.meta.changes) {
    await part.body.stream.cancel().catch(() => {});
    const max = (limits!.results[0] as { max: number }).max;
    if (size - 2 > max * MB) fail(400, 'file_too_large', { params: { max } });
    if ((quota!.results[0] as { staged: number }).staged + size > UPLOAD_QUOTA_BYTES) fail(413, 'upload_quota', { params: { max: UPLOAD_QUOTA_BYTES / MB } });
    const again = await db.prepare('SELECT status, file_id, expires_at FROM file_uploads WHERE id = ?1').bind(up.id).first<UploadRow>();
    if (again && again.expires_at <= Date.now()) fail(400, 'upload_expired');
    if (again && (again.status !== 'pending' || again.file_id !== null)) fail(400, 'invalid_request');
    fail(413, 'storage_full');
  }
  const shard = (placed!.results[0] as { shard: number }).shard;
  let stored: number;
  try {
    // The chunks are tagged with the upload until an attach gives them a page. The part may be 2
    // bytes shorter than reserved (its envelope's last line break): the reservation follows below.
    stored = await storeBytes(c.env, fileId, up.id, shard, part.body, size, true);
  } catch (e) {
    // storeBytes gave the reservation back; the upload waits for a send again.
    await db.prepare('UPDATE file_uploads SET file_id = NULL, size = NULL, content_type = ?3 WHERE id = ?1 AND file_id = ?2').bind(up.id, fileId, up.content_type).run().catch(() => {});
    throw e;
  }
  if (stored > MAX_UPLOAD_MB * MB) {
    // The 2 bytes of doubt went the other way: over the limit after all.
    await Promise.allSettled([unreserve(db, fileId, size), filesStub(c.env, shard).deleteFile(fileId)]);
    await db.prepare('UPDATE file_uploads SET file_id = NULL, size = NULL, content_type = ?3 WHERE id = ?1 AND file_id = ?2').bind(up.id, fileId, up.content_type).run().catch(() => {});
    fail(400, 'file_too_large', { params: { max: MAX_UPLOAD_MB } });
  }
  // Uploaded, with the reservation cut to the bytes stored (only while the row is still pending: a
  // claim by the cron meanwhile leaves it for the cleanup below).
  const less = size - stored;
  const still = `EXISTS (SELECT 1 FROM file_uploads WHERE id = ?3 AND file_id = ?1 AND status = 'pending')`;
  const [, , , , marked] = await db.batch([
    db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) - ?2 WHERE key = 'files_bytes' AND ?2 > 0 AND ${still}`).bind(fileId, less, up.id),
    db.prepare(`UPDATE file_shards SET bytes = bytes - ?2 WHERE shard = ?4 AND ?2 > 0 AND ${still}`).bind(fileId, less, up.id, shard),
    db.prepare(`UPDATE files SET size = ?2, chunks = ?4 WHERE id = ?1 AND ?2 <> size AND ${still}`).bind(fileId, stored, up.id, Math.max(1, Math.ceil(stored / (1024 * 1024)))),
    db.prepare(`UPDATE file_uploads SET size = ?2 WHERE id = ?3 AND file_id = ?1 AND status = 'pending'`).bind(fileId, stored, up.id),
    db.prepare(`UPDATE file_uploads SET status = 'uploaded' WHERE id = ?1 AND file_id = ?2 AND status = 'pending' RETURNING *`).bind(up.id, fileId),
  ]);
  const done = marked!.results[0] as UploadRow | undefined;
  if (!done) {
    // The cron claimed it as expired meanwhile: its bytes go too.
    await Promise.allSettled([unreserve(db, fileId, size), filesStub(c.env, shard).deleteFile(fileId)]);
    fail(400, 'upload_expired');
  }
  return c.json(uploadObject(c, done));
}

// --- attaching ---------------------------------------------------------------------------------------

/** An attached upload: the file's own address on its page, its name and type. */
export type AttachedUpload = { url: string; name: string; mime: string };
/** What `attachUploads` did, by upload id, and how to undo it when the write that needed it is refused. */
export type Attached = { files: Map<string, AttachedUpload>; undo(): Promise<void> };

const NOTHING: Attached = { files: new Map(), undo: async () => {} };

/**
 * Attaches the caller's uploads `ids` to page `pageId` (P7-R21/F14): content-write level on the live
 * page; a template or content under one is 404 page_not_found to a token or connector (P7-R83,
 * P7-R57), and needs `edit` and the web session otherwise (as its files); every upload the
 * caller's, sent, unexpired and not attached yet (404 upload_not_found for an unknown, someone
 * else's, attached or expired-and-claimed one; 409 upload_not_ready before its send; 400
 * upload_expired after its hour), all or none. One D1 batch reads them with the access; one
 * (`attachBatch`) gives their `files` rows the page and marks them `attached`; then one Files call
 * per shard tags their chunks with the page (a failure marks the uploads `retag_pending` for the
 * cron). `undo` puts them back as staged uploads (the caller's write that needed them was refused).
 */
export async function attachUploads(env: Env, me: AuthUser, pageId: string, ids: string[]): Promise<Attached> {
  const list = [...new Set(ids)];
  if (list.length === 0) return NOTHING;
  if (list.length > MAX_ATTACH) fail(400, 'invalid_request');
  const db = env.DB;
  const now = Date.now();
  const json = JSON.stringify(list);
  const { access, extra } = await pageAccess(db, me, pageId, [
    db.prepare(
      `SELECT u.id, u.status, u.expires_at, u.file_id, u.filename, u.content_type, f.shard, f.page_id
       FROM file_uploads u LEFT JOIN files f ON f.id = u.file_id WHERE u.id IN (SELECT value FROM json_each(?1)) AND u.user_id = ?2`,
    ).bind(json, me.id),
  ]);
  // Templates are invisible to tokens and connectors: a page that does not exist (P7-R83).
  if (isAgent(me) && access && access.level !== 'none' && (access.page.template || access.page.under_template)) fail(404, 'page_not_found');
  const page = requireLive(access, 'edit_content');
  requireTemplateWrite(me, page);
  type Found = UploadRow & { shard: number | null; page_id: string | null };
  const found = new Map(((extra[0]?.results ?? []) as Found[]).map((r) => [r.id, r]));
  for (const id of list) {
    const r = found.get(id);
    if (!r || r.status === 'attached' || r.status === 'expired') fail(404, 'upload_not_found');
  }
  for (const id of list) if (found.get(id)!.expires_at <= now) fail(400, 'upload_expired');
  for (const id of list) {
    const r = found.get(id)!;
    if (r.status !== 'uploaded' || r.file_id === null || r.shard === null || r.page_id !== null) fail(409, 'upload_not_ready');
  }
  const fileIds = list.map((id) => found.get(id)!.file_id!);
  const target = page.page.id;
  const done = await attachBatch(db, me.id, target, list.map((id) => ({ id, file_id: found.get(id)!.file_id! })), now);
  if (!done.ok) fail(404, done.code);
  const byShard = new Map<number, string[]>();
  for (const id of list) {
    const r = found.get(id)!;
    byShard.set(r.shard!, [...(byShard.get(r.shard!) ?? []), r.file_id!]);
  }
  if (!(await retag(env, byShard, () => target))) {
    // The page's purge would miss these chunks: the cron retags them (P7-R82).
    await db.prepare(`UPDATE file_uploads SET retag_pending = 1 WHERE id IN (SELECT value FROM json_each(?1))`).bind(json).run()
      .catch((e: unknown) => console.error('UPLOAD_RETAG_MARK_FAILED', e instanceof Error ? e.name : typeof e));
  }
  const files = new Map(list.map((id) => {
    const r = found.get(id)!;
    return [id, { url: `/api/files/${target}/${r.file_id}`, name: r.filename, mime: shownType(r) }] as const;
  }));
  return {
    files,
    async undo() {
      try {
        await db.batch([
          db.prepare(`UPDATE files SET page_id = NULL WHERE id IN (SELECT value FROM json_each(?1)) AND page_id = ?2`).bind(JSON.stringify(fileIds), target),
          db.prepare(`UPDATE file_uploads SET status = 'uploaded', retag_pending = 0 WHERE id IN (SELECT value FROM json_each(?1)) AND user_id = ?2 AND status = 'attached'`).bind(json, me.id),
        ]);
        const back = new Map(list.map((id) => [found.get(id)!.file_id!, id]));
        if (!(await retag(env, byShard, (fileId) => back.get(fileId)!))) console.error('UPLOAD_UNDO_RETAG_FAILED');
      } catch (e) {
        // The files stay on the page (its purge takes them); the uploads are spent.
        console.error('UPLOAD_UNDO_FAILED', e instanceof Error ? e.name : typeof e);
      }
    },
  };
}

/**
 * The attach itself, one D1 batch: the uploads' staged `files` rows get page `target` and the uploads
 * become `attached`, all or none, only while every upload is still user `userId`'s, `uploaded` and
 * unexpired at `now` (so one the cron claimed as expired is refused: the cron and an attach never
 * both win it) and the page is live (a trash or a purge landing after the caller's access read
 * refuses it, PR8-R1 d). Refused: 404 page_not_found when the page is no longer live, else 404
 * upload_not_found; nothing changed then.
 */
export async function attachBatch(
  db: D1Database,
  userId: string,
  target: string,
  uploads: { id: string; file_id: string }[],
  now: number,
): Promise<{ ok: true } | { ok: false; code: 'page_not_found' | 'upload_not_found' }> {
  const json = JSON.stringify(uploads.map((u) => u.id));
  const all = `(SELECT COUNT(*) FROM file_uploads u WHERE u.id IN (SELECT value FROM json_each(?1)) AND u.user_id = ?2 AND u.status = 'uploaded' AND u.expires_at > ?3) = ?4
    AND EXISTS (SELECT 1 FROM pages lp WHERE lp.id = ?5 AND lp.trashed_at IS NULL)`;
  const [moved, marked, live] = await db.batch([
    db.prepare(`UPDATE files SET page_id = ?5 WHERE id IN (SELECT value FROM json_each(?6)) AND page_id IS NULL AND ${all}`)
      .bind(json, userId, now, uploads.length, target, JSON.stringify(uploads.map((u) => u.file_id))),
    db.prepare(`UPDATE file_uploads SET status = 'attached' WHERE id IN (SELECT value FROM json_each(?1)) AND ${all}`).bind(json, userId, now, uploads.length, target),
    db.prepare('SELECT 1 AS live FROM pages WHERE id = ?1 AND trashed_at IS NULL').bind(target),
  ]);
  if (marked!.meta.changes === uploads.length && moved!.meta.changes === uploads.length) return { ok: true };
  return { ok: false, code: live!.results.length ? 'upload_not_found' : 'page_not_found' };
}

/** Tags the chunks of each shard's files with `pageOf(file)` (one Files call per shard and page); false when any call failed (logged). */
async function retag(env: Env, byShard: Map<number, string[]>, pageOf: (fileId: string) => string): Promise<boolean> {
  const calls: Promise<unknown>[] = [];
  for (const [shard, fileIds] of byShard) {
    const stub = filesStub(env, shard);
    // One page per call: group the shard's files by their new tag.
    const byPage = new Map<string, string[]>();
    for (const f of fileIds) byPage.set(pageOf(f), [...(byPage.get(pageOf(f)) ?? []), f]);
    for (const [page, list] of byPage) calls.push(stub.retag(list, page));
  }
  let ok = true;
  for (const r of await Promise.allSettled(calls)) {
    if (r.status === 'rejected') {
      ok = false;
      console.error('FILES_RETAG_FAILED', String(r.reason).slice(0, 200));
    }
  }
  return ok;
}

/** The upload ids a files value names (`{ name, file_upload: id }`, as fromNotionValue writes a Notion `file_upload` item). */
function uploadsInValue(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((f) => (isObj(f) && typeof f.file_upload === 'string' ? [uuidOf(f.file_upload) ?? f.file_upload] : []));
}

/**
 * Property values (by property id) whose files values hold staged uploads (`{ name, file_upload }`,
 * fromNotionValue) with those uploads attached to row `pageId` and each item made the file's own
 * `{ name, url }` (the item's name, else the upload's). Values without one pass through untouched
 * (no D1 call). The caller writes the values and calls `undo` when that write is refused.
 */
export async function resolveFileUploads(env: Env, me: AuthUser, pageId: string, values: Record<string, unknown>): Promise<{ values: Record<string, unknown>; undo(): Promise<void> }> {
  const ids = Object.values(values).flatMap(uploadsInValue);
  if (ids.length === 0) return { values, undo: NOTHING.undo };
  const attached = await attachUploads(env, me, pageId, ids);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    out[k] = uploadsInValue(v).length === 0 ? v : (v as unknown[]).map((f) => {
      if (!isObj(f) || typeof f.file_upload !== 'string') return f;
      const a = attached.files.get(uuidOf(f.file_upload) ?? f.file_upload)!;
      return { name: typeof f.name === 'string' && f.name.trim() !== '' ? f.name : a.name, url: a.url };
    });
  }
  return { values: out, undo: attached.undo };
}

const MEDIA: ReadonlySet<string> = new Set(['image', 'video', 'audio', 'file', 'pdf']);

/** The upload ids media blocks name (`file_upload:<id>`, fileUploadAddress), children included. */
function uploadsInBlocks(blocks: Block[], out: string[] = []): string[] {
  for (const b of blocks) {
    if (MEDIA.has(b.type)) {
      const id = uploadOfAddress(b.props?.url);
      if (id) out.push(id);
    }
    if (Array.isArray(b.children)) uploadsInBlocks(b.children, out);
  }
  return out;
}

/**
 * Blocks whose media blocks name staged uploads (`file_upload:<id>`: Notion's `{ type: 'file_upload' }`
 * block input, P7-R39/F32) with those uploads attached to page `pageId` and each such block given
 * the file's own address (and the upload's name when the block has none). Blocks without one pass
 * through untouched (no D1 call). The caller writes them and calls `undo` when that write is refused.
 */
export async function resolveBlockUploads(env: Env, me: AuthUser, pageId: string, blocks: Block[]): Promise<{ blocks: Block[]; undo(): Promise<void> }> {
  const ids = uploadsInBlocks(blocks);
  if (ids.length === 0) return { blocks, undo: NOTHING.undo };
  const attached = await attachUploads(env, me, pageId, ids);
  const walk = (list: Block[]): Block[] =>
    list.map((b) => {
      const id = MEDIA.has(b.type) ? uploadOfAddress(b.props?.url) : null;
      const a = id ? attached.files.get(id) : undefined;
      const props = a ? { ...b.props, url: a.url, name: typeof b.props.name === 'string' && b.props.name !== '' ? b.props.name : a.name } : b.props;
      return { ...b, props, children: Array.isArray(b.children) ? walk(b.children) : b.children } as Block;
    });
  return { blocks: walk(blocks), undo: attached.undo };
}

/** An icon or cover naming a staged upload, attached to page `pageId`: the page column's `file:<page>/<file>` value. */
export async function resolveImageUpload(env: Env, me: AuthUser, pageId: string, uploadId: string): Promise<{ value: string; undo(): Promise<void> }> {
  const attached = await attachUploads(env, me, pageId, [uuidOf(uploadId) ?? fail(404, 'upload_not_found')]);
  const [a] = [...attached.files.values()];
  return { value: `file:${a!.url.slice('/api/files/'.length)}`, undo: attached.undo };
}

// --- the daily purge ---------------------------------------------------------------------------------

/**
 * The daily cron's purge of expired uploads (an hour after their creation, never attached), in up
 * to UPLOAD_PURGE_ROUNDS rounds of two D1 batches:
 * 1. claim: at most UPLOAD_PURGE_BATCH pending or uploaded uploads past their hour become `expired`
 *    in one guarded statement, before any byte is touched (an attach landing first wins; one landing
 *    after is refused: `attachBatch`), and the claimed uploads that still hold a staged `files` row
 *    (this round's and any a failed shard left from before) are read with their shards;
 * 2. their chunks are deleted through those shards (one Files call each, told to `onFilesCalls`
 *    before they are made: they count against the run's 50 subrequests, index.ts);
 * 3. free: their reservations go back (`files_bytes`, `file_shards`), their page-less `files` rows
 *    are deleted and `file_id` cleared. A failing shard keeps its uploads claimed for the next run.
 * The first round also retags the chunks of up to RETAG_RETRIES attached uploads whose retag failed
 * at attach time (P7-R82) and deletes attached and expired rows over 30 days old. A second round runs
 * only when the first claimed a full batch.
 */
export async function purgeExpiredUploads(env: Env, now: number, onFilesCalls: (n: number) => void = () => {}): Promise<{ expired: number }> {
  const db = env.DB;
  let filesCalls = 0;
  let expired = 0;
  for (let round = 0; round < UPLOAD_PURGE_ROUNDS; round++) {
    const first = round === 0;
    const [claimed, backlog, retags] = await db.batch([
      db.prepare(
        `UPDATE file_uploads SET status = 'expired'
         WHERE id IN (SELECT id FROM file_uploads WHERE status IN ('pending', 'uploaded') AND expires_at <= ?1 ORDER BY expires_at LIMIT ?2) RETURNING id`,
      ).bind(now, UPLOAD_PURGE_BATCH),
      db.prepare(
        `SELECT u.id, u.file_id, f.shard FROM file_uploads u LEFT JOIN files f ON f.id = u.file_id AND f.page_id IS NULL
         WHERE u.status = 'expired' AND u.file_id IS NOT NULL LIMIT ?1`,
      ).bind(2 * UPLOAD_PURGE_BATCH),
      first
        ? db.prepare(
          `SELECT u.id, u.file_id, f.shard, f.page_id FROM file_uploads u JOIN files f ON f.id = u.file_id
           WHERE u.retag_pending = 1 AND u.status = 'attached' AND f.page_id IS NOT NULL ORDER BY u.created_at LIMIT ?1`,
        ).bind(RETAG_RETRIES)
        : db.prepare('SELECT 1 WHERE 0'),
    ]);
    expired += claimed!.results.length;
    const rows = backlog!.results as { id: string; file_id: string; shard: number | null }[];
    const byShard = new Map<number, string[]>();
    for (const r of rows) if (r.shard !== null) byShard.set(r.shard, [...(byShard.get(r.shard) ?? []), r.file_id]);
    const shards = [...byShard.keys()];
    const pending = (retags!.results ?? []) as { id: string; file_id: string; shard: number; page_id: string }[];
    const retagGroups = new Map<string, { shard: number; page: string; files: string[]; ids: string[] }>();
    for (const r of pending) {
      const k = `${r.shard}/${r.page_id}`;
      const g = retagGroups.get(k) ?? { shard: r.shard, page: r.page_id, files: [], ids: [] };
      g.files.push(r.file_id);
      g.ids.push(r.id);
      retagGroups.set(k, g);
    }
    const groups = [...retagGroups.values()];
    filesCalls += shards.length + groups.length;
    onFilesCalls(filesCalls);
    const settled = await Promise.allSettled([
      ...shards.map((n) => filesStub(env, n).deleteFiles(byShard.get(n)!)),
      ...groups.map((g) => filesStub(env, g.shard).retag(g.files, g.page)),
    ]);
    const failed = new Set(shards.filter((_, i) => settled[i]!.status === 'rejected'));
    for (const n of failed) console.error('UPLOAD_PURGE_SHARD_FAILED', n);
    const retagged = groups.filter((_, i) => settled[shards.length + i]!.status === 'fulfilled').flatMap((g) => g.ids);
    // A claimed upload whose staged row is already gone (a send cleaned it) only has its file_id cleared.
    const done = rows.filter((r) => r.shard === null || !failed.has(r.shard));
    const ids = JSON.stringify(done.map((r) => r.id));
    const files = JSON.stringify(done.filter((r) => r.shard !== null).map((r) => r.file_id));
    const staged = `SELECT id FROM files WHERE id IN (SELECT value FROM json_each(?2)) AND page_id IS NULL`;
    await db.batch([
      db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) - (SELECT COALESCE(SUM(size), 0) FROM files WHERE id IN (${staged})) WHERE key = 'files_bytes'`).bind(ids, files),
      db.prepare(
        `UPDATE file_shards SET bytes = bytes - (SELECT COALESCE(SUM(size), 0) FROM files WHERE id IN (${staged}) AND shard = file_shards.shard)
         WHERE shard IN (SELECT shard FROM files WHERE id IN (${staged}))`,
      ).bind(ids, files),
      db.prepare(`DELETE FROM files WHERE id IN (${staged})`).bind(ids, files),
      db.prepare(`UPDATE file_uploads SET file_id = NULL WHERE id IN (SELECT value FROM json_each(?1)) AND status = 'expired'`).bind(ids),
      db.prepare(`UPDATE file_uploads SET retag_pending = 0 WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(retagged)),
      // A marked upload whose file is gone (its page purged before the retag): nothing left to retag, so the 30-day cleanup may take it (N2).
      first
        ? db.prepare(
          `UPDATE file_uploads SET retag_pending = 0 WHERE retag_pending = 1 AND status = 'attached'
             AND NOT EXISTS (SELECT 1 FROM files f WHERE f.id = file_uploads.file_id AND f.page_id IS NOT NULL)`,
        )
        : db.prepare('SELECT 1 WHERE 0'),
      first
        ? db.prepare(
          `DELETE FROM file_uploads WHERE id IN (SELECT id FROM file_uploads WHERE status IN ('attached', 'expired') AND created_at < ?1
             AND retag_pending = 0 AND (status = 'attached' OR file_id IS NULL) LIMIT 1000)`,
        ).bind(now - UPLOAD_ROW_DAYS * 86_400_000)
        : db.prepare('SELECT 1 WHERE 0'),
    ]);
    if (claimed!.results.length < UPLOAD_PURGE_BATCH) break;
  }
  return { expired };
}
