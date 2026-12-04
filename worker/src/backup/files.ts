import { Hono } from 'hono';
import { fail } from '../auth/http';
import type { AppEnv } from '../env';
import { filesStub } from '../files/files-do';
import { FILES_MAX_SHARDS } from '../files/routes';
import { requireBackupKey } from './door';

// The backup door's file routes (Plan 9 Task 2, F15, F32): every file is read from the shard its row names
// (`files.shard`), never from shard 0 by assumption.

export const backupFiles = new Hono<AppEnv>();

/** Ids one `missing` call takes. */
const MISSING_MAX = 1000;
const MISSING_BODY_MAX = 64 * 1024;

async function boundedText(req: Request, max: number): Promise<string> {
  if (Number(req.headers.get('content-length') ?? 0) > max) fail(413, 'request_too_large');
  const text = await req.text();
  if (new TextEncoder().encode(text).byteLength > max) fail(413, 'request_too_large');
  return text;
}
/** Chunk-holding file ids one `orphans` answer reads from a shard. */
const ORPHANS_PAGE = 1000;

/**
 * GET /files/orphans?after=<JSON [shard, id]> → `{ ids, next }`: file ids that have chunks in a shard but no
 * `files` row (a staged upload has a row, page-less, so it is never one). One shard slice (≤ 1,000 ids) per
 * answer, walking shards 0..MAX(file_shards.shard); `next` is the place to continue from, null at the end.
 * 2 D1 calls and 1 Files call.
 */
backupFiles.get('/orphans', requireBackupKey, async (c) => {
  const raw = c.req.query('after');
  let shard = 0;
  let after = '';
  if (raw !== undefined) {
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch {
      v = null;
    }
    if (!Array.isArray(v) || v.length !== 2 || !Number.isInteger(v[0]) || (v[0] as number) < 0 || (v[0] as number) >= FILES_MAX_SHARDS || typeof v[1] !== 'string') fail(400, 'invalid_request');
    [shard, after] = v as [number, string];
  }
  const last = (await c.env.DB.prepare('SELECT COALESCE(MAX(shard), 0) AS m FROM file_shards').first<{ m: number }>())?.m ?? 0;
  const listed = await filesStub(c.env, shard).listFiles(after, ORPHANS_PAGE);
  const have = new Set(
    listed.length === 0 ? [] : (await c.env.DB.prepare('SELECT id FROM files WHERE id IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(listed)).all<{ id: string }>()).results.map((r) => r.id),
  );
  const ids = listed.filter((id) => !have.has(id));
  const next: [number, string] | null = listed.length === ORPHANS_PAGE ? [shard, listed.at(-1)!] : shard < last ? [shard + 1, ''] : null;
  return c.json({ ids, next }, 200, { 'cache-control': 'no-store' });
});

/**
 * POST /files/missing, body: a JSON array of ≤ 1,000 file ids → `{ missing }`: ids that have a `files` row of
 * size > 0 but no first chunk in their shard (an empty file has no chunks by nature). Ids with no row are left
 * out. 1 D1 call and one Files call per shard used.
 */
backupFiles.post('/missing', requireBackupKey, async (c) => {
  // 1,000 ids of 36 characters fit well under 64 KiB; refused by declared and by real size before parsing.
  const text = await boundedText(c.req.raw, MISSING_BODY_MAX);
  const body: unknown = (() => { try { return JSON.parse(text); } catch { return null; } })();
  if (!Array.isArray(body) || body.some((id) => typeof id !== 'string')) fail(400, 'invalid_request');
  const ids = [...new Set(body as string[])];
  if (ids.length > MISSING_MAX || (body as string[]).length > MISSING_MAX) fail(413, 'request_too_large');
  if (ids.length === 0) return c.json({ missing: [] });
  const rows = (await c.env.DB.prepare('SELECT id, shard FROM files WHERE size > 0 AND id IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(ids)).all<{ id: string; shard: number }>()).results;
  const byShard = new Map<number, string[]>();
  for (const r of rows) byShard.set(r.shard, [...(byShard.get(r.shard) ?? []), r.id]);
  const missing: string[] = [];
  await Promise.all(
    [...byShard].map(async ([shard, list]) => {
      const present = new Set(await filesStub(c.env, shard).has(list));
      for (const id of list) if (!present.has(id)) missing.push(id);
    }),
  );
  return c.json({ missing: missing.sort() }, 200, { 'cache-control': 'no-store' });
});

/**
 * GET /files/:id → the file's bytes streamed from its shard, `Content-Length` and `X-Page-Id` (empty for a
 * staged upload). No row, or a row of size > 0 with no chunks → 404 `file_not_found`: the tool treats only
 * this code as "purged since the table was read" (P9-R55). 1 D1 call and 1 Files call.
 */
backupFiles.get('/:id', requireBackupKey, async (c) => {
  const row = await c.env.DB.prepare('SELECT page_id, size, shard FROM files WHERE id = ?1').bind(c.req.param('id')).first<{ page_id: string | null; size: number; shard: number }>();
  if (!row) fail(404, 'file_not_found');
  const headers = { 'content-type': 'application/octet-stream', 'content-length': String(row!.size), 'x-page-id': row!.page_id ?? '', 'cache-control': 'no-store' };
  if (row!.size === 0) return new Response(null, { status: 200, headers });
  const stream = await filesStub(c.env, row!.shard).get(c.req.param('id'));
  if (!stream) fail(404, 'file_not_found');
  return new Response(stream, { status: 200, headers });
});

