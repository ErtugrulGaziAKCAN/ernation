import { isObj, uploadOfAddress, uuidOf, type Block } from '@ernation/shared';
import { Hono, type Context } from 'hono';
import { pageAccess } from '../acl/acl';
import { fail, jsonBody } from '../auth/http';
import type { AuthUser } from '../auth/session';
import type { AppEnv, Env } from '../env';
import { filesStub } from '../files/files-do';
import { ADD_TO_SHARD, cleanMime, fileName, MB, reserveFilesSql, storeBytes, unreserve } from '../files/routes';
import { requireLive, requireTemplateWrite } from '../pages/write';
import { v1User } from './door';

// Staged file uploads of the Notion-shaped API (Plan 7 Task 7, P7-R21/F14; spec §4, §8):
// - POST /v1/file_uploads {mode?: 'single_part', filename, content_type?} → a `pending` upload,
//   valid for an hour (`expiry_time`), sent once to its `upload_url`;
// - POST /v1/file_uploads/:id/send (multipart `file`, at most 20 MB and the workspace's
//   `max_file_mb`) → `uploaded`: the bytes stream into a Files shard as a `files` row with no page
//   (`file_uploads.file_id`), so they are reserved in `files_bytes` and `file_shards` like any file,
//   under the upload (the daily recount sees them too);
// - GET /v1/file_uploads/:id.
// An upload is its creator's alone: anyone else's id is 404 upload_not_found, as an unknown one.
// Attaching it (a files value, a media block, an icon or a cover: `attachUploads`) needs the
// content-write level on the live target page (PR8-R1 d) and gives its `files` row that page in one
// D1 batch (the staging reservation becomes the page's; the bytes are not copied), then tags its
// chunks with the page so the page's purge deletes them. An upload attaches once. The daily cron
// drops the expired ones (`purgeExpiredUploads`).

export const v1FileUploads = new Hono<AppEnv>();

/** How long an upload waits for its bytes and its attach. */
export const UPLOAD_TTL_MS = 3_600_000;
/** Notion's single-part limit; the workspace's `max_file_mb` may be lower. */
export const MAX_UPLOAD_MB = 20;
/** Room for the multipart envelope around the file. */
const ENVELOPE_BYTES = 65_536;
/** Uploads one write may attach (one D1 batch, one Files call per shard). */
export const MAX_ATTACH = 25;
/** Expired uploads one cron run drops (the rest by the next runs). */
export const UPLOAD_PURGE_BATCH = 200;
/** D1 calls one `purgeExpiredUploads` makes: the read and the write batch (its Files calls are counted per run, index.ts). */
export const UPLOAD_PURGE_D1_CALLS = 2;
/** Attached and expired upload rows are kept this long (for GET), then deleted by the cron. */
const UPLOAD_ROW_DAYS = 30;

type UploadRow = {
  id: string; user_id: string; filename: string; content_type: string; size: number | null; file_id: string | null;
  status: 'pending' | 'uploaded' | 'attached' | 'expired'; created_at: number; expires_at: number;
};

const iso = (ms: number) => new Date(ms).toISOString();

/** The status a reader sees: a pending or uploaded upload past its time is `expired` before the cron drops it. */
const shownStatus = (r: UploadRow, now: number) => ((r.status === 'pending' || r.status === 'uploaded') && r.expires_at <= now ? 'expired' : r.status);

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
    content_type: r.content_type,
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
  const contentType = cleanMime(body.content_type as string | undefined);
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
  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    fail(400, 'invalid_file');
  }
  const file = form.get('file');
  if (file === null || typeof file === 'string') fail(400, 'invalid_file');
  const size = file.size;
  if (size > MAX_UPLOAD_MB * MB) fail(400, 'file_too_large', { params: { max: MAX_UPLOAD_MB } });

  // The staged file: a `files` row with no page, reserved as any upload is (the per-file limit, the
  // total, its shard), only while this upload is still pending, unsent and in time.
  const fileId = crypto.randomUUID();
  const chunks = Math.max(1, Math.ceil(size / (1024 * 1024)));
  const pending = `EXISTS (SELECT 1 FROM file_uploads u WHERE u.id = ?9 AND u.user_id = ?7 AND u.status = 'pending' AND u.file_id IS NULL AND u.expires_at > ?8)`;
  const [reserved, , , , limits, placed] = await db.batch([
    db.prepare(
      reserveFilesSql({ columns: '?1, NULL, ?3, ?4, ?5, ?6, ?7, ?8, pick.n', from: 'pick', where: pending, total: '?5', pick: { size: '?5', prefer: null }, maxFile: '?5' }),
    ).bind(fileId, null, up.filename, up.content_type, size, chunks, me.id, now, up.id),
    db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) + ?2 WHERE key = 'files_bytes' AND EXISTS (SELECT 1 FROM files WHERE id = ?1)`).bind(fileId, size),
    db.prepare(ADD_TO_SHARD).bind(fileId),
    db.prepare(`UPDATE file_uploads SET file_id = ?1, size = ?2 WHERE id = ?3 AND EXISTS (SELECT 1 FROM files WHERE id = ?1)`).bind(fileId, size, up.id),
    db.prepare(`SELECT CAST(value AS INTEGER) AS max FROM meta WHERE key = 'max_file_mb'`),
    db.prepare('SELECT shard FROM files WHERE id = ?1').bind(fileId),
  ]);
  if (!reserved!.meta.changes) {
    const max = (limits!.results[0] as { max: number }).max;
    if (size > max * MB) fail(400, 'file_too_large', { params: { max } });
    const again = await db.prepare('SELECT status, file_id, expires_at FROM file_uploads WHERE id = ?1').bind(up.id).first<UploadRow>();
    if (again && again.expires_at <= Date.now()) fail(400, 'upload_expired');
    if (again && (again.status !== 'pending' || again.file_id !== null)) fail(400, 'invalid_request');
    fail(413, 'storage_full');
  }
  const shard = (placed!.results[0] as { shard: number }).shard;
  try {
    // The chunks are tagged with the upload until an attach gives them a page.
    await storeBytes(c.env, fileId, up.id, shard, file.stream(), size);
  } catch (e) {
    // storeBytes gave the reservation back; the upload waits for a send again.
    await db.prepare('UPDATE file_uploads SET file_id = NULL, size = NULL WHERE id = ?1 AND file_id = ?2').bind(up.id, fileId).run().catch(() => {});
    throw e;
  }
  const done = await db.prepare(
    `UPDATE file_uploads SET status = 'uploaded' WHERE id = ?1 AND file_id = ?2 AND status = 'pending' RETURNING *`,
  ).bind(up.id, fileId).first<UploadRow>();
  if (!done) {
    // The cron dropped it as expired meanwhile: its bytes go too.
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
 * page (a template's: `edit` and the web session, as its files); every upload the caller's, sent,
 * unexpired and not attached yet (404 upload_not_found for an unknown, someone else's or an
 * attached one; 409 upload_not_ready before its send; 400 upload_expired after its hour), all or
 * none. One D1 batch reads them with the access; one gives their `files` rows the page and marks
 * them `attached`, guarded by the page being live (a page trashed or deleted meanwhile refuses with
 * 404 page_not_found and the staging reservations stay until they expire); then one Files call per
 * shard tags their chunks with the page. `undo` puts them back as staged uploads (the caller's write
 * that needed them was refused).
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
  // All or none: every upload still the caller's, sent and in time, and the page still live.
  const all = `(SELECT COUNT(*) FROM file_uploads u WHERE u.id IN (SELECT value FROM json_each(?1)) AND u.user_id = ?2 AND u.status = 'uploaded' AND u.expires_at > ?3) = ?4
    AND EXISTS (SELECT 1 FROM pages lp WHERE lp.id = ?5 AND lp.trashed_at IS NULL)`;
  const [moved, marked, live] = await db.batch([
    db.prepare(`UPDATE files SET page_id = ?5 WHERE id IN (SELECT value FROM json_each(?6)) AND page_id IS NULL AND ${all}`).bind(json, me.id, now, list.length, target, JSON.stringify(fileIds)),
    db.prepare(`UPDATE file_uploads SET status = 'attached' WHERE id IN (SELECT value FROM json_each(?1)) AND ${all}`).bind(json, me.id, now, list.length, target),
    db.prepare('SELECT 1 AS live FROM pages WHERE id = ?1 AND trashed_at IS NULL').bind(target),
  ]);
  if (marked!.meta.changes !== list.length || moved!.meta.changes !== list.length) {
    if (!live!.results.length) fail(404, 'page_not_found');
    fail(404, 'upload_not_found');
  }
  const byShard = new Map<number, string[]>();
  for (const id of list) {
    const r = found.get(id)!;
    byShard.set(r.shard!, [...(byShard.get(r.shard!) ?? []), r.file_id!]);
  }
  await retag(env, byShard, () => target);
  const files = new Map(list.map((id) => {
    const r = found.get(id)!;
    return [id, { url: `/api/files/${target}/${r.file_id}`, name: r.filename, mime: r.content_type }] as const;
  }));
  return {
    files,
    async undo() {
      try {
        await db.batch([
          db.prepare(`UPDATE files SET page_id = NULL WHERE id IN (SELECT value FROM json_each(?1)) AND page_id = ?2`).bind(JSON.stringify(fileIds), target),
          db.prepare(`UPDATE file_uploads SET status = 'uploaded' WHERE id IN (SELECT value FROM json_each(?1)) AND user_id = ?2 AND status = 'attached'`).bind(json, me.id),
        ]);
        const back = new Map(list.map((id) => [found.get(id)!.file_id!, id]));
        await retag(env, byShard, (fileId) => back.get(fileId)!);
      } catch (e) {
        // The files stay on the page (its purge takes them); the uploads are spent.
        console.error('UPLOAD_UNDO_FAILED', e instanceof Error ? e.name : typeof e);
      }
    },
  };
}

/** Tags the chunks of each shard's files with `pageOf(file)`; a failure is logged (the page's purge would then leave them for the recount to report). */
async function retag(env: Env, byShard: Map<number, string[]>, pageOf: (fileId: string) => string): Promise<void> {
  const calls: Promise<unknown>[] = [];
  for (const [shard, fileIds] of byShard) {
    const stub = filesStub(env, shard);
    // One page per call: group the shard's files by their new tag.
    const byPage = new Map<string, string[]>();
    for (const f of fileIds) byPage.set(pageOf(f), [...(byPage.get(pageOf(f)) ?? []), f]);
    for (const [page, list] of byPage) calls.push(stub.retag(list, page));
  }
  for (const r of await Promise.allSettled(calls)) if (r.status === 'rejected') console.error('FILES_RETAG_FAILED', String(r.reason).slice(0, 200));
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
 * The daily cron's purge of expired uploads (an hour after their creation, still pending or
 * uploaded): their staged chunks are deleted through the Files shards that hold them (one call
 * per shard, `onFilesCalls` told how many before they are made: they count against the run's 50
 * subrequests), then one D1 batch gives their reservations back (`files_bytes`, `file_shards`),
 * deletes their `files` rows (only while they still have no page) and marks them `expired`; rows
 * attached or expired over 30 days ago are deleted. A failing shard keeps its uploads for the next
 * run. At most UPLOAD_PURGE_BATCH a run; UPLOAD_PURGE_D1_CALLS D1 calls.
 */
export async function purgeExpiredUploads(env: Env, now: number, onFilesCalls: (n: number) => void = () => {}): Promise<{ expired: number }> {
  const db = env.DB;
  const due = await db.prepare(
    `SELECT u.id, u.file_id, f.shard FROM file_uploads u LEFT JOIN files f ON f.id = u.file_id AND f.page_id IS NULL
     WHERE u.status IN ('pending', 'uploaded') AND u.expires_at <= ?1 ORDER BY u.expires_at LIMIT ?2`,
  ).bind(now, UPLOAD_PURGE_BATCH).all<{ id: string; file_id: string | null; shard: number | null }>();
  const rows = due.results;
  const byShard = new Map<number, string[]>();
  for (const r of rows) if (r.file_id !== null && r.shard !== null) byShard.set(r.shard, [...(byShard.get(r.shard) ?? []), r.file_id]);
  const shards = [...byShard.keys()];
  onFilesCalls(shards.length);
  const settled = await Promise.allSettled(shards.map((s) => filesStub(env, s).deleteFiles(byShard.get(s)!)));
  const failed = new Set(shards.filter((_, i) => settled[i]!.status === 'rejected'));
  for (const s of failed) console.error('UPLOAD_PURGE_SHARD_FAILED', s);
  const done = rows.filter((r) => r.shard === null || r.file_id === null || !failed.has(r.shard));
  const ids = JSON.stringify(done.map((r) => r.id));
  const files = JSON.stringify(done.flatMap((r) => (r.file_id !== null && r.shard !== null ? [r.file_id] : [])));
  // The staged files of these uploads: rows still without a page.
  const staged = `SELECT id FROM files WHERE id IN (SELECT value FROM json_each(?2)) AND page_id IS NULL`;
  await db.batch([
    db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) - (SELECT COALESCE(SUM(size), 0) FROM files WHERE id IN (${staged})) WHERE key = 'files_bytes'`).bind(ids, files),
    db.prepare(
      `UPDATE file_shards SET bytes = bytes - (SELECT COALESCE(SUM(size), 0) FROM files WHERE id IN (${staged}) AND shard = file_shards.shard)
       WHERE shard IN (SELECT shard FROM files WHERE id IN (${staged}))`,
    ).bind(ids, files),
    db.prepare(`DELETE FROM files WHERE id IN (${staged})`).bind(ids, files),
    db.prepare(`UPDATE file_uploads SET status = 'expired' WHERE id IN (SELECT value FROM json_each(?1)) AND status IN ('pending', 'uploaded')`).bind(ids),
    db.prepare(`DELETE FROM file_uploads WHERE status IN ('attached', 'expired') AND created_at < ?1`).bind(now - UPLOAD_ROW_DAYS * 86_400_000),
  ]);
  return { expired: done.length };
}
