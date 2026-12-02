import { createExecutionContext, createScheduledController, env, runInDurableObject, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { errorMessage, type Level } from '@ernation/shared';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { Files } from '../src/files/files-do';
import { FILES_FULL_MARGIN, FILES_MAX_SHARDS, FILES_SHARD_BYTES, FILES_TOTAL_BYTES } from '../src/files/routes';
import { purgeTrash } from '../src/pages/write';
import { drainRoomPurges } from '../src/rooms/purge';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, newUser, ORIGIN, send, type Who } from './helpers';

// Files (Plan 3 Task 8): bytes in 1 MB chunks of the one `Files` Durable Object, the row and the
// quota in D1. Upload needs the content-write level on a live page, download `view`; the
// workspace total (FILES_TOTAL_BYTES) and the per-file limit (meta.max_file_mb) are reserved
// in one D1 batch before any byte is stored.

const e = env as unknown as Env;
const MB = 1024 * 1024;
let owner: Who;
let editor: Who;
let viewer: Who;
let stranger: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@dosya.test');
  editor = await newUser(owner, 'yazan@dosya.test', 'member');
  viewer = await newUser(owner, 'okuyan@dosya.test', 'member');
  stranger = await newUser(owner, 'yabanci@dosya.test', 'member');
  ts = await createTeamspace(owner, 'Dosya alanı', 'closed');
});

/** A teamspace page with its own ACL: exactly the given people at the given levels. */
async function pageFor(grants: [Who, Level][]): Promise<string> {
  const id = await insertPage({ title: 'Ekli sayfa', createdBy: owner.id, teamspace: ts });
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) =>
      e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
  return id;
}
const shared = () => pageFor([[editor, 'edit_content'], [viewer, 'view']]);

/** Deterministic bytes, different per offset (so a wrong slice shows). */
function bytes(n: number, seed = 7): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed + (i >> 10)) & 0xff;
  return b;
}

type Uploaded = { id: string; url: string; name: string; mime: string; size: number };

function upload(who: Who, pageId: string, body: BodyInit | null, opts: { name?: string; mime?: string; headers?: Record<string, string>; for?: string } = {}) {
  const q = new URLSearchParams({ page: pageId, name: opts.name ?? 'rapor.bin', ...(opts.for ? { for: opts.for } : {}) });
  return SELF.fetch(`${ORIGIN}/api/files?${q}`, {
    method: 'POST',
    headers: { cookie: who.cookie, 'content-type': opts.mime ?? 'application/octet-stream', ...opts.headers },
    body,
  });
}
async function uploaded(who: Who, pageId: string, body: Uint8Array, opts: { name?: string; mime?: string } = {}): Promise<Uploaded> {
  const res = await upload(who, pageId, body, opts);
  expect(res.status).toBe(201);
  return ((await res.json()) as { file: Uploaded }).file;
}
const download = (who: Who, url: string, headers: Record<string, string> = {}) =>
  SELF.fetch(ORIGIN + url, { headers: { cookie: who.cookie, ...headers } });

async function errorOf(res: Response) {
  const body = (await res.json()) as { code: string; error: string; params?: Record<string, unknown> };
  expect(body.error).toBe(errorMessage(body.code as never, body.params));
  return { status: res.status, code: body.code, params: body.params };
}

/** Shard 0 is the original object (`idFromName('files')`); shard n is `files-<n>`. */
const stub = (shard = 0) => e.FILES.get(e.FILES.idFromName(shard === 0 ? 'files' : `files-${shard}`));
/** Runs `fn` inside a Files object (shard 0 unless named). */
const inFiles = <R>(fn: (inst: Files, state: DurableObjectState) => R | Promise<R>, shard = 0) => runInDurableObject<Files, R>(stub(shard), fn);
const chunkCount = (where: { file?: string; page?: string }, shard = 0) =>
  inFiles((_i, state) =>
    where.file
      ? (state.storage.sql.exec('SELECT COUNT(*) AS n FROM chunks WHERE file_id = ?', where.file).one().n as number)
      : (state.storage.sql.exec('SELECT COUNT(*) AS n FROM chunks WHERE page_id = ?', where.page!).one().n as number), shard);
const filesBytes = async () => Number(await e.DB.prepare(`SELECT value FROM meta WHERE key = 'files_bytes'`).first('value'));
const fileRows = async (pageId: string) =>
  (await e.DB.prepare('SELECT id, size, chunks FROM files WHERE page_id = ?').bind(pageId).all<{ id: string; size: number; chunks: number }>()).results;
const setMeta = (key: string, value: string) => e.DB.prepare('UPDATE meta SET value = ?2 WHERE key = ?1').bind(key, value).run();
const rowsSum = async () => Number(await e.DB.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM files').first('n'));

/** A D1 binding that shows `onBatch` the SQL of every batch before running it (it may throw to fail the batch). */
function tracingDb(db: D1Database, onBatch: (sqls: string[]) => void) {
  const sqlOf = new WeakMap<object, string>();
  const tag = (s: D1PreparedStatement, sql: string): D1PreparedStatement => {
    sqlOf.set(s, sql);
    const bind = s.bind.bind(s);
    return Object.assign(s, { bind: (...v: unknown[]) => tag(bind(...v), sql) });
  };
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => tag(target.prepare(sql), sql);
      if (prop === 'batch') {
        return async (stmts: D1PreparedStatement[]) => {
          onBatch(stmts.map((s) => sqlOf.get(s) ?? ''));
          return target.batch(stmts);
        };
      }
      const v = Reflect.get(target, prop);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

/** One upload through the real Worker with its own D1 binding and execution context; `waits` counts waitUntil calls. */
async function rawUpload(who: Who, pageId: string, body: Uint8Array, db: D1Database, declared = body.byteLength) {
  const ctx = createExecutionContext();
  const waits = { n: 0 };
  const counted = { waitUntil: (p: Promise<unknown>) => (waits.n++, ctx.waitUntil(p)), passThroughOnException: () => ctx.passThroughOnException(), props: {} };
  const req = new Request(`${ORIGIN}/api/files?page=${pageId}&name=a.bin`, {
    method: 'POST', headers: { cookie: who.cookie, 'content-type': 'application/octet-stream', 'content-length': String(declared) }, body,
  });
  const run = worker.fetch(req, { ...env, DB: db } as never, counted as never);
  return { waits, run, done: async () => { const res = await run; await res.arrayBuffer(); await waitOnExecutionContext(ctx); return res; } };
}

describe('upload and download', () => {
  it('an editor uploads a 2.5 MB file in 3 chunks and downloads the same bytes', async () => {
    const page = await shared();
    const before = await filesBytes();
    const data = bytes(2.5 * MB);
    const file = await uploaded(editor, page, data, { name: 'Çeyrek raporu.pdf', mime: 'application/pdf' });
    expect(file).toEqual({ id: expect.any(String), url: `/api/files/${page}/${file.id}`, name: 'Çeyrek raporu.pdf', mime: 'application/pdf', size: data.byteLength });
    expect(await chunkCount({ file: file.id })).toBe(3);
    expect(await fileRows(page)).toEqual([{ id: file.id, size: data.byteLength, chunks: 3 }]);
    expect(await filesBytes()).toBe(before + data.byteLength);

    const res = await download(editor, file.url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(data.byteLength));
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(data);
  });

  it('Range request returns 206 and the right slice', async () => {
    const page = await shared();
    const data = bytes(2.5 * MB, 3);
    const file = await uploaded(editor, page, data);
    // Across the first chunk boundary.
    const res = await download(viewer, file.url, { range: `bytes=${MB - 10}-${MB + 9}` });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe(`bytes ${MB - 10}-${MB + 9}/${data.byteLength}`);
    expect(res.headers.get('content-length')).toBe('20');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(data.slice(MB - 10, MB + 10));
    // Open end and suffix forms.
    const tail = await download(viewer, file.url, { range: `bytes=${2 * MB}-` });
    expect(tail.status).toBe(206);
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(data.slice(2 * MB));
    const last = await download(viewer, file.url, { range: 'bytes=-5' });
    expect(last.headers.get('content-range')).toBe(`bytes ${data.byteLength - 5}-${data.byteLength - 1}/${data.byteLength}`);
    expect(new Uint8Array(await last.arrayBuffer())).toEqual(data.slice(-5));
    // Past the end: 416 with the size.
    const past = await download(viewer, file.url, { range: `bytes=${data.byteLength}-` });
    expect(past.status).toBe(416);
    expect(past.headers.get('content-range')).toBe(`bytes */${data.byteLength}`);
    await past.body?.cancel();
  });

  it('a viewer can download, cannot upload (403)', async () => {
    const page = await shared();
    const file = await uploaded(editor, page, bytes(1000));
    const res = await download(viewer, file.url);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes(1000));
    expect(await errorOf(await upload(viewer, page, bytes(10)))).toMatchObject({ status: 403, code: 'forbidden' });
    expect(await fileRows(page)).toHaveLength(1);
  });

  it('a commenter uploads with for=comment; without it → 403', async () => {
    const page = await pageFor([[editor, 'edit_content'], [viewer, 'comment'], [stranger, 'view']]);
    expect(await errorOf(await upload(viewer, page, bytes(10)))).toMatchObject({ status: 403, code: 'forbidden' });
    const res = await upload(viewer, page, bytes(500), { for: 'comment', name: 'ek.png', mime: 'image/png' });
    expect(res.status).toBe(201);
    const { file } = (await res.json()) as { file: Uploaded };
    expect(new Uint8Array(await (await download(viewer, file.url)).arrayBuffer())).toEqual(bytes(500));
    // A viewer still cannot attach anything, comment or not.
    expect(await errorOf(await upload(stranger, page, bytes(10), { for: 'comment' }))).toMatchObject({ status: 403, code: 'forbidden' });
    expect(await fileRows(page)).toHaveLength(1);
  });

  it('someone without access gets 404 page_not_found', async () => {
    const page = await shared();
    const file = await uploaded(editor, page, bytes(100));
    expect(await errorOf(await download(stranger, file.url))).toMatchObject({ status: 404, code: 'page_not_found' });
    expect(await errorOf(await upload(stranger, page, bytes(10)))).toMatchObject({ status: 404, code: 'page_not_found' });
    expect(await errorOf(await upload(editor, 'not-a-page', bytes(10)))).toMatchObject({ status: 404, code: 'page_not_found' });
  });

  it('a trashed page takes no uploads (404) and keeps serving its files', async () => {
    const page = await shared();
    const file = await uploaded(editor, page, bytes(100));
    await e.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id = ?').bind(Date.now(), page).run();
    expect(await errorOf(await upload(editor, page, bytes(10)))).toMatchObject({ status: 404, code: 'page_not_found' });
    const res = await download(viewer, file.url);
    expect(res.status).toBe(200);
    await res.arrayBuffer();
  });

  it('a file fetched under another page id → 404 file_not_found', async () => {
    const a = await shared();
    const b = await shared();
    const file = await uploaded(editor, a, bytes(100));
    expect(await errorOf(await download(viewer, `/api/files/${b}/${file.id}`))).toMatchObject({ status: 404, code: 'file_not_found' });
    expect(await errorOf(await download(viewer, `/api/files/${a}/${crypto.randomUUID()}`))).toMatchObject({ status: 404, code: 'file_not_found' });
  });

  it('an empty file is stored as one empty chunk and served with length 0', async () => {
    const page = await shared();
    const file = await uploaded(editor, page, new Uint8Array(0), { name: 'boş.txt', mime: 'text/plain' });
    expect(file.size).toBe(0);
    expect(await chunkCount({ file: file.id })).toBe(1);
    const res = await download(viewer, file.url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe('0');
    expect((await res.arrayBuffer()).byteLength).toBe(0);
  });

  it('downloads need a session or a token', async () => {
    const page = await shared();
    const file = await uploaded(editor, page, bytes(10));
    expect((await SELF.fetch(ORIGIN + file.url)).status).toBe(401);
  });
});

describe('D1 cost (spec §12)', () => {
  /** D1 calls and rows read by one request through the real Worker (session lookup included). */
  async function costOf(req: Request) {
    const counting = countingDb(e.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(req, { ...env, DB: counting.db } as never, ctx);
    await res.arrayBuffer();
    await waitOnExecutionContext(ctx);
    return { status: res.status, calls: counting.calls(), rows: counting.rowsRead() };
  }

  it('an upload is 4 D1 calls reading 36 rows (17 before shards: + the shard pick and its bytes; + the live-page check and the settle after the bytes, PR8-R1 d), a download 2 reading 13 (session included)', async () => {
    const page = await shared();
    const data = bytes(2 * MB);
    const up = await costOf(new Request(`${ORIGIN}/api/files?page=${page}&name=a.bin`, {
      method: 'POST', headers: { cookie: editor.cookie, 'content-type': 'image/png', 'content-length': String(data.byteLength) }, body: data,
    }));
    const [file] = await fileRows(page);
    const down = await costOf(new Request(`${ORIGIN}/api/files/${page}/${file!.id}`, { headers: { cookie: viewer.cookie } }));
    expect({ up, down }).toEqual({ up: { status: 201, calls: 4, rows: 36 }, down: { status: 200, calls: 2, rows: 13 } });
  });
});

describe('limits', () => {
  it('over max_file_mb → 413 file_too_large and nothing counted', async () => {
    const page = await shared();
    await setMeta('max_file_mb', '1');
    try {
      const before = await filesBytes();
      expect(await errorOf(await upload(editor, page, bytes(MB + 1)))).toEqual({ status: 413, code: 'file_too_large', params: { max: 1 } });
      expect(await fileRows(page)).toEqual([]);
      expect(await filesBytes()).toBe(before);
      expect(await chunkCount({ page })).toBe(0);
      // Exactly the limit is fine.
      await uploaded(editor, page, bytes(MB));
    } finally {
      await setMeta('max_file_mb', '20');
    }
  });

  it('over the total → 413 storage_full', async () => {
    const page = await shared();
    const real = await filesBytes();
    await setMeta('files_bytes', String(FILES_TOTAL_BYTES - 10));
    try {
      expect(await errorOf(await upload(editor, page, bytes(11)))).toMatchObject({ status: 413, code: 'storage_full' });
      expect(await fileRows(page)).toEqual([]);
      expect(await filesBytes()).toBe(FILES_TOTAL_BYTES - 10);
      await uploaded(editor, page, bytes(10));
      expect(await filesBytes()).toBe(FILES_TOTAL_BYTES);
    } finally {
      await setMeta('files_bytes', String(real));
    }
    expect(FILES_TOTAL_BYTES).toBe(4 * 1024 ** 3);
  });

  it('two uploads at once near the total: only one fits and files_bytes stays exact', async () => {
    const page = await shared();
    const real = await filesBytes();
    await setMeta('files_bytes', String(FILES_TOTAL_BYTES - 15));
    try {
      const [a, b] = await Promise.all([upload(editor, page, bytes(10)), upload(editor, page, bytes(10, 9))]);
      expect([a.status, b.status].sort()).toEqual([201, 413]);
      expect((await errorOf(a.status === 413 ? a : b)).code).toBe('storage_full');
      await (a.status === 201 ? a : b).arrayBuffer();
      expect(await filesBytes()).toBe(FILES_TOTAL_BYTES - 5);
      expect(await fileRows(page)).toHaveLength(1);
    } finally {
      await setMeta('files_bytes', String(real));
    }
  });

  it('the upload is under waitUntil before its reservation batch starts, so a disconnect cannot leak it', async () => {
    const page = await shared();
    let up: Awaited<ReturnType<typeof rawUpload>> | undefined;
    const atReservation: number[] = [];
    const db = tracingDb(e.DB, (sqls) => {
      if (sqls.some((s) => s.includes('INSERT INTO files'))) atReservation.push(up!.waits.n);
    });
    up = await rawUpload(editor, page, bytes(1000), db);
    expect((await up.done()).status).toBe(201);
    expect(atReservation).toEqual([1]);
  });

  it('a rollback that fails is logged (FILES_UNRESERVE_FAILED) and the upload is still refused', async () => {
    const page = await shared();
    const before = await filesBytes();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = tracingDb(e.DB, (sqls) => {
      if (sqls.some((s) => s.startsWith('DELETE FROM files'))) throw new Error('D1_ERROR: simulated rollback failure');
    });
    try {
      // A declared length the body does not reach: the object answers length_mismatch, the rollback fails.
      const up = await rawUpload(editor, page, bytes(50), db, 100);
      const res = await up.done();
      expect(res.status).toBe(400);
      expect(logged).toHaveBeenCalledWith('FILES_UNRESERVE_FAILED', expect.stringMatching(/^[0-9a-f-]{36}$/), 'Error');
    } finally {
      logged.mockRestore();
    }
    // The reservation stayed (row and bytes): consistent with each other, so the recount keeps it.
    const [row] = await fileRows(page);
    expect(row).toMatchObject({ size: 100 });
    expect(await filesBytes()).toBe(before + 100);
    expect(await chunkCount({ page })).toBe(0);
    await e.DB.batch([e.DB.prepare('DELETE FROM files WHERE id = ?').bind(row!.id), e.DB.prepare(`UPDATE meta SET value = ? WHERE key = 'files_bytes'`).bind(String(before))]);
  });

  it('the daily cron recounts files_bytes from the files rows', async () => {
    const page = await shared();
    await uploaded(editor, page, bytes(123));
    const sum = await rowsSum();
    await setMeta('files_bytes', String(sum + 4567));
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: '17 3 * * *' }), env as never);
    expect(await filesBytes()).toBe(sum);
    await setMeta('files_bytes', '-20');
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: '17 3 * * *' }), env as never);
    expect(await filesBytes()).toBe(sum);
  });

  it('missing or false Content-Length → refused, reservation removed', async () => {
    const page = await shared();
    const before = await filesBytes();
    // A JS stream: the runtime knows no length for it.
    const streamOf = (n: number) => {
      const data = bytes(n);
      let at = 0;
      return new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (at >= n) return ctrl.close();
          ctrl.enqueue(data.slice(at, at + 64 * 1024));
          at += 64 * 1024;
        },
      });
    };
    // A streamed body without a length (chunked).
    const missing = await upload(editor, page, streamOf(5000));
    expect(await errorOf(missing)).toMatchObject({ status: 411, code: 'invalid_file' });
    // A declared length the body does not match, shorter and longer (a longer body read past its
    // length is cancelled: the object-level test below shows it stops at once).
    for (const [declared, real] of [[2 * MB, MB + 5], [100, 200]] as const) {
      const res = await upload(editor, page, streamOf(real), { headers: { 'content-length': String(declared) } });
      expect(await errorOf(res)).toMatchObject({ status: 400, code: 'invalid_file' });
    }
    expect(await fileRows(page)).toEqual([]);
    expect(await filesBytes()).toBe(before);
    expect(await chunkCount({ page })).toBe(0);
  });

  it('a stream that breaks mid-upload (the client went away) → 400, no row, no bytes counted and no chunks', async () => {
    const page = await shared();
    const before = await filesBytes();
    // The body the object reads fails after 1.5 MB, as a request body does when its client disconnects.
    const real = Files.prototype.put;
    const put = vi.spyOn(Files.prototype, 'put').mockImplementation(function (this: Files, id, pageId, body, size) {
      const reader = body.getReader();
      let seen = 0;
      const broken = new ReadableStream<Uint8Array>({
        async pull(ctrl) {
          if (seen >= 1.5 * MB) {
            await reader.cancel();
            throw new Error('client went away');
          }
          const { done, value } = await reader.read();
          if (done) return ctrl.close();
          seen += value.byteLength;
          ctrl.enqueue(value);
        },
      });
      return real.call(this, id, pageId, broken, size);
    });
    let res: Response;
    try {
      res = await upload(editor, page, bytes(3 * MB));
      expect(put).toHaveBeenCalledOnce();
    } finally {
      put.mockRestore();
    }
    expect(await errorOf(res)).toMatchObject({ status: 400, code: 'invalid_file' });
    expect(await fileRows(page)).toEqual([]);
    expect(await filesBytes()).toBe(before);
    expect(await chunkCount({ page })).toBe(0);
  });
});

describe('the Files object', () => {
  it('put removes what it wrote when the stream fails (stream_error), get gives null for an unknown file', async () => {
    const id = crypto.randomUUID();
    const page = crypto.randomUUID();
    let sent = 0;
    const broken = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (sent >= 2 * MB) return ctrl.error(new Error('gone'));
        ctrl.enqueue(bytes(512 * 1024, sent));
        sent += 512 * 1024;
      },
    });
    expect(await inFiles((inst) => inst.put(id, page, broken, 3 * MB))).toEqual({ ok: false, reason: 'stream_error' });
    expect(await chunkCount({ file: id })).toBe(0);
    expect(await inFiles((inst) => inst.get(id))).toBeNull();
  });

  it('put stops reading a body at the first bytes past its size', async () => {
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        pulls++;
        ctrl.enqueue(bytes(64 * 1024, pulls));
      },
    });
    const id = crypto.randomUUID();
    expect(await inFiles((inst) => inst.put(id, crypto.randomUUID(), endless, MB + 100))).toEqual({ ok: false, reason: 'length_mismatch' });
    expect(pulls).toBeLessThanOrEqual(18); // 17 reads pass MB + 100; one more may be queued
    expect(await chunkCount({ file: id })).toBe(0);
  });

  it('deleteFile and deleteForPages drop the chunks', async () => {
    const [a, b, p] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    await inFiles(async (inst) => {
      expect(await inst.put(a, p, new Blob([bytes(MB + 1)]).stream(), MB + 1)).toEqual({ ok: true, chunks: 2, bytes: MB + 1 });
      expect(await inst.put(b, p, new Blob([bytes(10)]).stream(), 10)).toEqual({ ok: true, chunks: 1, bytes: 10 });
      expect(await inst.put(crypto.randomUUID(), p, new Blob([bytes(10)]).stream(), 11)).toEqual({ ok: false, reason: 'length_mismatch' });
      // `upTo` (a multipart part, /v1/file_uploads): a body up to the size is kept as it is.
      const c = crypto.randomUUID();
      expect(await inst.put(c, p, new Blob([bytes(MB + 3)]).stream(), MB + 5, { upTo: true })).toEqual({ ok: true, chunks: 2, bytes: MB + 3 });
      expect(await inst.get(c).then((st) => new Response(st).arrayBuffer()).then((x) => x.byteLength)).toBe(MB + 3);
      await inst.deleteFile(c);
      await inst.deleteFile(b);
    });
    expect(await chunkCount({ file: b })).toBe(0);
    expect(await chunkCount({ page: p })).toBe(2);
    expect(await inFiles((inst) => inst.deleteForPages([p, crypto.randomUUID()]))).toBe(2);
    expect(await chunkCount({ page: p })).toBe(0);
  });
});

describe('safe serving', () => {
  it('an SVG or HTML upload is served sandboxed or as an attachment', async () => {
    const page = await shared();
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const s = await uploaded(editor, page, svg, { name: 'logo.svg', mime: 'image/svg+xml' });
    const sres = await download(viewer, s.url);
    expect(sres.headers.get('content-type')).toBe('image/svg+xml');
    expect(sres.headers.get('content-disposition')).toBe('inline');
    expect(sres.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'");
    expect(sres.headers.get('x-content-type-options')).toBe('nosniff');
    expect(sres.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    await sres.arrayBuffer();

    const html = new TextEncoder().encode('<html><script>alert(1)</script></html>');
    const h = await uploaded(editor, page, html, { name: 'x.png', mime: 'text/html; charset=utf-8' });
    expect(h.mime).toBe('text/html');
    const hres = await download(viewer, h.url);
    expect(hres.headers.get('content-type')).toBe('application/octet-stream');
    expect(hres.headers.get('content-disposition')).toBe(`attachment; filename="x.png"; filename*=UTF-8''x.png`);
    expect(hres.headers.get('x-content-type-options')).toBe('nosniff');
    expect(hres.headers.get('content-security-policy')).toBeNull();
    expect(new Uint8Array(await hres.arrayBuffer())).toEqual(html);
  });

  it('images, video, audio and PDF are inline under a no-script policy', async () => {
    const page = await shared();
    for (const mime of ['image/png', 'video/mp4', 'audio/mpeg', 'application/pdf']) {
      const f = await uploaded(editor, page, bytes(20), { mime });
      const res = await download(viewer, f.url);
      expect(res.headers.get('content-type'), mime).toBe(mime);
      expect(res.headers.get('content-disposition'), mime).toBe('inline');
      expect(res.headers.get('content-security-policy'), mime).toBe("default-src 'none'; frame-ancestors 'self'");
      await res.arrayBuffer();
    }
  });

  it('an attachment name keeps its letters in filename* (RFC 5987) and an ASCII fallback', async () => {
    const page = await shared();
    const f = await uploaded(editor, page, bytes(20), { name: 'Şirket "özet" (1)*.zip', mime: 'application/zip' });
    const res = await download(viewer, f.url);
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename="_irket __zet_ (1)*.zip"; filename*=UTF-8''%C5%9Eirket%20%22%C3%B6zet%22%20%281%29%2A.zip`,
    );
    await res.arrayBuffer();
  });

  it('a name is required and a missing or odd type is stored as application/octet-stream', async () => {
    const page = await shared();
    expect(await errorOf(await upload(editor, page, bytes(10), { name: '  ' }))).toMatchObject({ status: 400, code: 'invalid_file' });
    const f = await uploaded(editor, page, bytes(10), { mime: 'not a type' });
    expect(f.mime).toBe('application/octet-stream');
  });

  it('a name over 255 characters is cut before its extension, not refused', async () => {
    const page = await shared();
    expect((await uploaded(editor, page, bytes(5), { name: `${'ş'.repeat(300)}.pdf` })).name).toBe(`${'ş'.repeat(251)}.pdf`);
    expect((await uploaded(editor, page, bytes(5), { name: 'k'.repeat(400) })).name).toBe('k'.repeat(255));
    // An "extension" too long to be one is cut like the rest.
    expect((await uploaded(editor, page, bytes(5), { name: `${'x'.repeat(300)}.${'y'.repeat(30)}` })).name).toBe('x'.repeat(255));
    expect((await uploaded(editor, page, bytes(5), { name: `${'d'.repeat(255)}.txt` })).name).toBe(`${'d'.repeat(251)}.txt`);
  });
});

describe('purge and settings', () => {
  it('purging the page deletes its chunks and lowers files_bytes', async () => {
    const page = await shared();
    const keep = await shared();
    const f1 = await uploaded(editor, page, bytes(MB + 3));
    await uploaded(editor, page, bytes(30));
    const kept = await uploaded(editor, keep, bytes(40));
    const before = await filesBytes();
    const now = Date.now();
    await e.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id = ?').bind(now - 40 * 86_400_000, page).run();

    await purgeTrash(e.DB, now);
    expect(await fileRows(page)).toEqual([]);
    expect(await filesBytes()).toBe(before - (MB + 3) - 30);
    expect(await fileRows(keep)).toHaveLength(1);

    expect(await chunkCount({ page })).toBe(3);
    await drainRoomPurges(e, now);
    expect(await chunkCount({ page })).toBe(0);
    expect(await chunkCount({ file: f1.id })).toBe(0);
    expect(await chunkCount({ file: kept.id })).toBe(1);
    expect(await e.DB.prepare('SELECT 1 FROM room_purge_queue WHERE page_id = ?').bind(page).first()).toBeNull();
  });

  it('owner sets max_file_mb 50; a member’s PATCH → 403; 0 → 400 invalid_file_limit', async () => {
    const tree = async (who: Who) => ((await (await send('GET', '/api/tree', who)).json()) as { workspace: { max_file_mb: number } }).workspace;
    expect((await tree(editor)).max_file_mb).toBe(20);
    try {
      const res = await send('PATCH', '/api/workspace', owner, { max_file_mb: 50 });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { workspace: { max_file_mb: number } }).workspace.max_file_mb).toBe(50);
      expect((await tree(editor)).max_file_mb).toBe(50);
      expect(await errorOf(await send('PATCH', '/api/workspace', editor, { max_file_mb: 10 }))).toMatchObject({ status: 403, code: 'forbidden' });
      for (const bad of [0, 101, 2.5, '20', null]) {
        expect(await errorOf(await send('PATCH', '/api/workspace', owner, { max_file_mb: bad })), String(bad)).toMatchObject({ status: 400, code: 'invalid_file_limit' });
      }
      expect((await tree(owner)).max_file_mb).toBe(50);
    } finally {
      await setMeta('max_file_mb', '20');
    }
  });
});

describe('HEAD and copies (Plan 3 Task 9 fix round 1)', () => {
  it('HEAD answers from the files row with the GET headers and never calls the Files object', async () => {
    const page = await shared();
    const f = await uploaded(editor, page, bytes(3000), { name: 'özet.pdf', mime: 'application/pdf' });
    const get = vi.spyOn(Files.prototype, 'get');
    try {
      const res = await SELF.fetch(ORIGIN + f.url, { method: 'HEAD', headers: { cookie: viewer.cookie } });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-length')).toBe('3000');
      expect(res.headers.get('content-type')).toBe('application/pdf');
      expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'self'");
      expect(res.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
      expect(await res.text()).toBe('');
      expect(get).not.toHaveBeenCalled();
      // Access is checked as for GET.
      expect((await SELF.fetch(ORIGIN + f.url, { method: 'HEAD', headers: { cookie: stranger.cookie } })).status).toBe(404);
    } finally {
      get.mockRestore();
    }
  });

  const copy = (who: Who, body: unknown) =>
    SELF.fetch(`${ORIGIN}/api/files/copy`, { method: 'POST', headers: { cookie: who.cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('copy: the same bytes under the target page, counted once more in files_bytes', async () => {
    const from = await shared();
    const to = await shared();
    const data = bytes(MB + 1234, 3);
    const f = await uploaded(editor, from, data, { name: 'harita.png', mime: 'image/png' });
    const before = await filesBytes();
    const res = await copy(editor, { url: f.url, page: to });
    expect(res.status).toBe(201);
    const made = ((await res.json()) as { file: Uploaded }).file;
    expect(made).toMatchObject({ name: 'harita.png', mime: 'image/png', size: data.byteLength });
    expect(made.url).toBe(`/api/files/${to}/${made.id}`);
    expect(made.id).not.toBe(f.id);
    expect(await filesBytes()).toBe(before + data.byteLength);
    expect(await chunkCount({ file: made.id })).toBe(2);
    const got = await download(viewer, made.url);
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(data);
    // The copy outlives the origin's purge.
    const now = Date.now();
    await e.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id = ?').bind(now - 40 * 86_400_000, from).run();
    await purgeTrash(e.DB, now);
    await drainRoomPurges(e, now);
    expect((await download(viewer, f.url)).status).toBe(404);
    expect(new Uint8Array(await (await download(viewer, made.url)).arrayBuffer())).toEqual(data);
  });

  it('copy needs content-write on the target page and view on the source page', async () => {
    const from = await pageFor([[editor, 'edit_content'], [viewer, 'view']]);
    const to = await pageFor([[editor, 'view'], [viewer, 'edit_content']]);
    const hidden = await pageFor([[editor, 'edit_content']]);
    const f = await uploaded(editor, from, bytes(10));
    const g = await uploaded(editor, hidden, bytes(10));
    const before = await filesBytes();
    expect(await errorOf(await copy(editor, { url: f.url, page: to }))).toMatchObject({ status: 403, code: 'forbidden' });
    // The viewer may read the source and write the target.
    expect((await copy(viewer, { url: f.url, page: to })).status).toBe(201);
    // A source page the caller cannot see is not found, like its files.
    expect(await errorOf(await copy(viewer, { url: g.url, page: to }))).toMatchObject({ status: 404, code: 'file_not_found' });
    expect(await errorOf(await copy(viewer, { url: `/api/files/${from}/${g.id}`, page: to }))).toMatchObject({ status: 404, code: 'file_not_found' });
    for (const url of ['https://example.test/a.png', `/api/files/${from}/../${f.id}`, 42]) {
      expect(await errorOf(await copy(viewer, { url, page: to }))).toMatchObject({ status: 400, code: 'invalid_file' });
    }
    expect(await errorOf(await copy(stranger, { url: f.url, page: to }))).toMatchObject({ status: 404, code: 'page_not_found' });
    expect(await filesBytes()).toBe(before + 10);
  });

  it('copy reserves quota like an upload: file_too_large and storage_full, nothing counted', async () => {
    const from = await shared();
    const to = await shared();
    const f = await uploaded(editor, from, bytes(2 * MB));
    const before = await filesBytes();
    await setMeta('max_file_mb', '1');
    try {
      expect(await errorOf(await copy(editor, { url: f.url, page: to }))).toMatchObject({ status: 413, code: 'file_too_large', params: { max: 1 } });
    } finally {
      await setMeta('max_file_mb', '20');
    }
    const real = await filesBytes();
    await setMeta('files_bytes', String(FILES_TOTAL_BYTES - MB));
    try {
      expect(await errorOf(await copy(editor, { url: f.url, page: to }))).toMatchObject({ status: 413, code: 'storage_full' });
      expect(await filesBytes()).toBe(FILES_TOTAL_BYTES - MB);
    } finally {
      await setMeta('files_bytes', String(real));
    }
    expect(await filesBytes()).toBe(before);
    expect(await fileRows(to)).toEqual([]);
  });

  it('Files.copy copies every chunk under the new id and page', async () => {
    const page = await shared();
    const f = await uploaded(editor, page, bytes(2 * MB + 5));
    const n = await stub().copy(f.id, 'kopya-1', 'hedef-sayfa');
    expect(n).toBe(3);
    expect(await chunkCount({ file: 'kopya-1' })).toBe(3);
    expect(await chunkCount({ page: 'hedef-sayfa' })).toBe(3);
    expect(await stub().copy('yok', 'kopya-2', 'hedef-sayfa')).toBe(0);
  });
});

describe('copy route (Task 9 fix round 2)', () => {
  /** One copy through the real Worker with its own D1 binding and execution context; `waits` counts waitUntil calls. */
  function rawCopy(who: Who, body: unknown, db: D1Database) {
    const ctx = createExecutionContext();
    const waits = { n: 0 };
    const counted = { waitUntil: (p: Promise<unknown>) => (waits.n++, ctx.waitUntil(p)), passThroughOnException: () => ctx.passThroughOnException(), props: {} };
    const req = new Request(`${ORIGIN}/api/files/copy`, { method: 'POST', headers: { cookie: who.cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const run = worker.fetch(req, { ...env, DB: db } as never, counted as never);
    return {
      waits,
      done: async () => {
        const res = await run;
        const text = await res.text();
        await waitOnExecutionContext(ctx);
        return { status: res.status, code: (JSON.parse(text) as { code?: string }).code };
      },
    };
  }

  it('the copy is under waitUntil before its reservation batch starts, so a disconnect cannot leak it', async () => {
    const from = await shared();
    const to = await shared();
    const f = await uploaded(editor, from, bytes(500));
    let cp: ReturnType<typeof rawCopy> | undefined;
    const atReservation: number[] = [];
    const db = tracingDb(e.DB, (sqls) => {
      if (sqls.some((s) => s.includes('INSERT INTO files'))) atReservation.push(cp!.waits.n);
    });
    cp = rawCopy(editor, { url: f.url, page: to }, db);
    expect((await cp.done()).status).toBe(201);
    expect(atReservation).toEqual([1]);
  });

  it('a source file purged between the access read and the reservation is file_not_found, not a quota error', async () => {
    const from = await shared();
    const to = await shared();
    const f = await uploaded(editor, from, bytes(500));
    const before = await filesBytes();
    // The purge lands just before the reservation batch.
    const db = tracingDb(e.DB, (sqls) => {
      if (sqls.some((s) => s.includes('INSERT INTO files'))) throw new Error('skip');
    });
    const racing = new Proxy(db, {
      get(target, prop) {
        if (prop === 'batch') {
          return async (stmts: D1PreparedStatement[]) => {
            try {
              return await (target.batch as (s: D1PreparedStatement[]) => Promise<D1Result[]>)(stmts);
            } catch (err) {
              if ((err as Error).message !== 'skip') throw err;
              await e.DB.prepare('DELETE FROM files WHERE id = ?').bind(f.id).run();
              return e.DB.batch(stmts);
            }
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    expect(await rawCopy(editor, { url: f.url, page: to }, racing as D1Database).done()).toEqual({ status: 404, code: 'file_not_found' });
    expect(await filesBytes()).toBe(before);
    expect(await fileRows(to)).toEqual([]);
  });
});

describe('shards (F1: a SQLite DO holds 1 GB on the Free plan)', () => {
  const copy = (who: Who, body: unknown) =>
    SELF.fetch(`${ORIGIN}/api/files/copy`, { method: 'POST', headers: { cookie: who.cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const shardBytes = async () =>
    Object.fromEntries((await e.DB.prepare('SELECT shard, bytes FROM file_shards ORDER BY shard').all<{ shard: number; bytes: number }>()).results.map((r) => [r.shard, r.bytes]));
  const shardOf = (id: string) => e.DB.prepare('SELECT shard FROM files WHERE id = ?').bind(id).first<number>('shard');
  /** Sets every shard's byte count to `bytes` (0..n-1 given, the rest left), runs `fn`, then recounts them from the rows. */
  async function withShards(bytes: number[], fn: () => Promise<void>) {
    await e.DB.batch(bytes.map((b, i) =>
      e.DB.prepare('INSERT INTO file_shards (shard, bytes) VALUES (?1, ?2) ON CONFLICT(shard) DO UPDATE SET bytes = excluded.bytes').bind(i, b)));
    try {
      await fn();
    } finally {
      await e.DB.batch([
        e.DB.prepare('UPDATE file_shards SET bytes = (SELECT COALESCE(SUM(size), 0) FROM files WHERE files.shard = file_shards.shard)'),
      ]);
    }
  }

  it('the limits: 8 shards of 900 MB, the 4 GiB total stays', () => {
    expect(FILES_MAX_SHARDS).toBe(8);
    expect(FILES_SHARD_BYTES).toBe(900_000_000);
    expect(FILES_TOTAL_BYTES).toBe(4 * 1024 ** 3);
  });

  it('an upload goes to the first shard under 900 MB (by D1 bytes) and is served from it: GET, range GET and HEAD', async () => {
    const page = await shared();
    const data = bytes(MB + 10, 3);
    await withShards([FILES_SHARD_BYTES - 100], async () => {
      const f = await uploaded(editor, page, data);
      expect(await shardOf(f.id)).toBe(1);
      expect((await shardBytes())[1]).toBeGreaterThanOrEqual(MB + 10);
      expect(await chunkCount({ file: f.id }, 1)).toBe(2);
      expect(await chunkCount({ file: f.id }, 0)).toBe(0);
      const got = await download(viewer, f.url);
      expect(new Uint8Array(await got.arrayBuffer())).toEqual(data);
      const part = await download(viewer, f.url, { range: `bytes=${MB - 2}-${MB + 1}` });
      expect(part.status).toBe(206);
      expect(new Uint8Array(await part.arrayBuffer())).toEqual(data.slice(MB - 2, MB + 2));
      const head = await SELF.fetch(ORIGIN + f.url, { method: 'HEAD', headers: { cookie: viewer.cookie } });
      expect(head.headers.get('content-length')).toBe(String(MB + 10));
    });
  });

  it('a file uploaded before shards existed (shard 0) is still served from the original object', async () => {
    const page = await shared();
    const f = await uploaded(editor, page, bytes(77));
    expect(await shardOf(f.id)).toBe(0);
    expect(new Uint8Array(await (await download(viewer, f.url)).arrayBuffer())).toEqual(bytes(77));
  });

  it('every shard full → 413 storage_full under the 4 GiB total, nothing reserved', async () => {
    const page = await shared();
    const before = await filesBytes();
    await withShards(Array.from({ length: FILES_MAX_SHARDS }, () => FILES_SHARD_BYTES - 5), async () => {
      expect(await errorOf(await upload(editor, page, bytes(10)))).toMatchObject({ status: 413, code: 'storage_full' });
      expect(await fileRows(page)).toEqual([]);
      expect(await filesBytes()).toBe(before);
    });
  });

  it('a copy stays in its source shard when that has room, else streams into the first shard with room', async () => {
    const from = await shared();
    const to = await shared();
    const data = bytes(2 * MB + 7, 9);
    const f = await uploaded(editor, from, data);
    expect(await shardOf(f.id)).toBe(0);
    const same = (await (await copy(editor, { url: f.url, page: to })).json()) as { file: Uploaded };
    expect(await shardOf(same.file.id)).toBe(0);
    await withShards([FILES_SHARD_BYTES - MB], async () => {
      const res = await copy(editor, { url: f.url, page: to });
      expect(res.status).toBe(201);
      const other = ((await res.json()) as { file: Uploaded }).file;
      expect(await shardOf(other.id)).toBe(1);
      expect(await chunkCount({ file: other.id }, 1)).toBe(3);
      expect(new Uint8Array(await (await download(viewer, other.url)).arrayBuffer())).toEqual(data);
    });
  });

  it('a purge deletes the chunks in every shard and gives the bytes back per shard', async () => {
    const page = await shared();
    const a = await uploaded(editor, page, bytes(40));
    let b!: Uploaded;
    await withShards([FILES_SHARD_BYTES], async () => {
      b = await uploaded(editor, page, bytes(60));
    });
    expect([await shardOf(a.id), await shardOf(b.id)]).toEqual([0, 1]);
    const before = await shardBytes();
    const now = Date.now();
    await e.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id = ?').bind(now - 40 * 86_400_000, page).run();
    await purgeTrash(e.DB, now);
    const after = await shardBytes();
    expect([before[0]! - after[0]!, before[1]! - after[1]!]).toEqual([40, 60]);
    expect([await chunkCount({ page }, 0), await chunkCount({ page }, 1)]).toEqual([1, 1]);
    await drainRoomPurges(e, now);
    expect([await chunkCount({ page }, 0), await chunkCount({ page }, 1)]).toEqual([0, 0]);
  });

  it('the daily cron recounts every shard from the files rows', async () => {
    const page = await shared();
    await uploaded(editor, page, bytes(50));
    const real = await shardBytes();
    await e.DB.prepare('UPDATE file_shards SET bytes = bytes + 999 WHERE shard = 0').run();
    await e.DB.prepare('INSERT OR REPLACE INTO file_shards (shard, bytes) VALUES (5, 1234)').run();
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: '17 3 * * *' }), env as never);
    const now = await shardBytes();
    expect(now[0]).toBe(real[0]);
    expect(now[5]).toBe(0);
  });

  it('a Files object out of storage (SQLITE_FULL) → 413 storage_full, the reservation removed, the shard skipped from then on', async () => {
    const page = await shared();
    const before = await filesBytes();
    // The DO's own error, as SQLite reports a full database (it cannot be produced in the test runtime).
    await inFiles((inst) => {
      const real = (inst as unknown as { writeChunk: (...a: unknown[]) => void }).writeChunk;
      (inst as unknown as { writeChunk: (...a: unknown[]) => void }).writeChunk = () => {
        throw new Error('SQLITE_FULL: database or disk is full');
      };
      (inst as unknown as { restoreWrite: () => void }).restoreWrite = () => {
        (inst as unknown as { writeChunk: unknown }).writeChunk = real;
      };
    });
    try {
      expect(await errorOf(await upload(editor, page, bytes(MB + 1)))).toMatchObject({ status: 413, code: 'storage_full' });
      expect(await fileRows(page)).toEqual([]);
      expect(await filesBytes()).toBe(before);
      expect(await chunkCount({ page })).toBe(0);
      // Shard 0 is now counted full: the next upload goes to shard 1.
      const f = await uploaded(editor, page, bytes(20));
      expect(await shardOf(f.id)).toBe(1);
      // N7: the daily recount puts the true sums back but keeps shard 0 full (sticky), so an upload
      // after it still goes to shard 1 instead of failing with 413 on shard 0.
      await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: '17 3 * * *' }), env as never);
      expect(await e.DB.prepare('SELECT full_bytes IS NOT NULL AS full FROM file_shards WHERE shard = 0').first('full')).toBe(1);
      const g = await uploaded(editor, page, bytes(30));
      expect(await shardOf(g.id)).toBe(1);
    } finally {
      await inFiles((inst) => (inst as unknown as { restoreWrite: () => void }).restoreWrite());
      await e.DB.prepare('UPDATE file_shards SET full_bytes = NULL, bytes = (SELECT COALESCE(SUM(size), 0) FROM files WHERE files.shard = file_shards.shard)').run();
    }
  });

  it('a full shard is offered again only once its real usage dropped well below where it filled (N7)', async () => {
    const page = await shared();
    await uploaded(editor, page, bytes(10));
    const sum = Number(await e.DB.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM files WHERE shard = 0').first('n'));
    const run = () => worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: '17 3 * * *' }), env as never);
    try {
      // Filled at about today's usage: the recount keeps it full.
      await e.DB.prepare('UPDATE file_shards SET full_bytes = ?1 WHERE shard = 0').bind(sum).run();
      await run();
      expect(await e.DB.prepare('SELECT full_bytes FROM file_shards WHERE shard = 0').first('full_bytes')).toBe(sum);
      // Filled when it held FILES_FULL_MARGIN more than now (a purge freed that much): free again.
      await e.DB.prepare('UPDATE file_shards SET full_bytes = ?1 WHERE shard = 0').bind(sum + FILES_FULL_MARGIN + 1).run();
      await run();
      expect(await e.DB.prepare('SELECT full_bytes FROM file_shards WHERE shard = 0').first('full_bytes')).toBeNull();
    } finally {
      await e.DB.prepare('UPDATE file_shards SET full_bytes = NULL').run();
    }
  });
});
