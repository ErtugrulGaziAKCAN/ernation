import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { filesStub } from '../src/files/files-do';
import { backupDoor } from './backup-door-helpers';

// Plan 9 Task 2 (F15, F32): the backup door's file routes read each file from its own shard (`files.shard`),
// never assume shard 0, and tell the tool which chunks have no row (orphans) and which rows have no chunks.

const e = env as unknown as Env;
const U = '00000000-0000-4000-8000-0000000000c1';
const MB = 1024 * 1024;
const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);

async function page(): Promise<string> {
  const id = crypto.randomUUID();
  await e.DB.prepare(
    `INSERT INTO pages (id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
     VALUES (?1, 'teamspace', 'page', 'teamspace', 'ts', 't:ts', 'Dosyalı', 'dosyalı', '', ?2, 1, ?2, 1)`,
  ).bind(id, U).run();
  return id;
}

/** A file: its chunks in `shard` and (unless `row: false`) its `files` row. */
async function store(pageId: string | null, shard: number, data: Uint8Array, opts: { row?: boolean; id?: string } = {}): Promise<string> {
  const id = opts.id ?? crypto.randomUUID();
  const put = await filesStub(e, shard).put(id, pageId ?? 'staged', new Response(data).body!, data.byteLength);
  expect(put.ok).toBe(true);
  if (opts.row !== false) {
    await e.DB.prepare('INSERT INTO files (id, page_id, name, mime, size, chunks, created_by, created_at, shard) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8)')
      .bind(id, pageId, 'ek.bin', 'application/octet-stream', data.byteLength, Math.ceil(data.byteLength / MB), U, shard).run();
  }
  return id;
}

describe('the backup door’s file routes', () => {
  it('a 3 MB file in shard 1 streams back byte-identical with X-Page-Id', async () => {
    const p = await page();
    const data = bytes(3 * MB, 7);
    const id = await store(p, 1, data);
    const res = await backupDoor(`/api/backup/files/${id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-page-id')).toBe(p);
    expect(res.headers.get('content-length')).toBe(String(data.byteLength));
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(data);
  });

  it('an empty file streams 0 bytes', async () => {
    const p = await page();
    const id = crypto.randomUUID();
    await e.DB.prepare('INSERT INTO files (id, page_id, name, mime, size, chunks, created_by, created_at, shard) VALUES (?1, ?2, ?3, ?4, 0, 0, ?5, 1, 0)')
      .bind(id, p, 'bos.txt', 'text/plain', U).run();
    const res = await backupDoor(`/api/backup/files/${id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe('0');
    expect((await res.arrayBuffer()).byteLength).toBe(0);
  });

  it('a file with no row or no chunks → 404 file_not_found', async () => {
    const p = await page();
    const noRow = await store(p, 0, bytes(10), { row: false });
    const gone = await store(p, 1, bytes(10));
    await filesStub(e, 1).deleteFiles([gone]);
    for (const id of [noRow, gone, crypto.randomUUID()]) {
      const res = await backupDoor(`/api/backup/files/${id}`);
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'file_not_found' });
    }
  });

  it('missing groups ids by shard and lists a files row whose chunks were deleted', async () => {
    const p = await page();
    const a = await store(p, 0, bytes(100));
    const b = await store(p, 1, bytes(100));
    const c = await store(p, 1, bytes(100));
    await filesStub(e, 1).deleteFiles([c]);
    const ghost = crypto.randomUUID();
    const res = await backupDoor('/api/backup/files/missing', { method: 'POST', body: JSON.stringify([a, b, c, ghost]) });
    expect(res.status).toBe(200);
    // `ghost` has no row: it is not a file of this workspace, so only rows whose chunks are gone are listed.
    expect(((await res.json()) as { missing: string[] }).missing.sort()).toEqual([c].sort());
    expect((await backupDoor('/api/backup/files/missing', { method: 'POST', body: JSON.stringify(Array(1001).fill(a)) })).status).toBe(413);
    // The body is capped before it is parsed (64 KiB), declared or real.
    const huge = await backupDoor('/api/backup/files/missing', { method: 'POST', body: JSON.stringify([a.padEnd(70_000, 'x')]) });
    expect(huge.status).toBe(413);
    expect(await huge.json()).toMatchObject({ code: 'request_too_large' });
  });

  it('orphans walks shards 0 and 1 with a [shard, id] cursor and lists chunks whose files row is gone; a staged upload is not an orphan', async () => {
    const p = await page();
    // Shard 1 must be a shard the workspace uses.
    await e.DB.prepare('INSERT OR IGNORE INTO file_shards (shard, bytes) VALUES (0, 0), (1, 0)').run();
    const kept0 = await store(p, 0, bytes(10));
    const orphan0 = await store(p, 0, bytes(10), { row: false });
    const orphan1 = await store(p, 1, bytes(10), { row: false });
    const staged = await store(null, 1, bytes(10));
    const seen: string[] = [];
    let after: [number, string] | null = null;
    for (let i = 0; i < 50; i++) {
      const res = await backupDoor(`/api/backup/files/orphans${after ? `?after=${encodeURIComponent(JSON.stringify(after))}` : ''}`);
      expect(res.status).toBe(200);
      const out = (await res.json()) as { ids: string[]; next: [number, string] | null };
      seen.push(...out.ids);
      if (!out.next) break;
      after = out.next;
    }
    expect(seen).toEqual(expect.arrayContaining([orphan0, orphan1]));
    expect(seen).not.toContain(kept0);
    expect(seen).not.toContain(staged);
  });

  it('no key → 401', async () => {
    for (const [path, method] of [['/api/backup/files/x', 'GET'], ['/api/backup/files/missing', 'POST'], ['/api/backup/files/orphans', 'GET'], ['/api/backup/rooms', 'GET'], ['/api/backup/rooms/x/state', 'GET']] as const) {
      const res = await backupDoor(path, { key: null, method, ...(method === 'POST' ? { body: '[]' } : {}) });
      expect(res.status, path).toBe(401);
    }
  });
});
