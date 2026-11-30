import { createExecutionContext, env, runInDurableObject, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { errorMessage, type Level } from '@ernation/shared';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { Files } from '../src/files/files-do';
import { FILES_TOTAL_BYTES } from '../src/files/routes';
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

function upload(who: Who, pageId: string, body: BodyInit | null, opts: { name?: string; mime?: string; headers?: Record<string, string> } = {}) {
  const q = new URLSearchParams({ page: pageId, name: opts.name ?? 'rapor.bin' });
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

const stub = () => e.FILES.get(e.FILES.idFromName('files'));
/** Runs `fn` inside the workspace's Files object. */
const inFiles = <R>(fn: (inst: Files, state: DurableObjectState) => R | Promise<R>) => runInDurableObject<Files, R>(stub(), fn);
const chunkCount = (where: { file?: string; page?: string }) =>
  inFiles((_i, state) =>
    where.file
      ? (state.storage.sql.exec('SELECT COUNT(*) AS n FROM chunks WHERE file_id = ?', where.file).one().n as number)
      : (state.storage.sql.exec('SELECT COUNT(*) AS n FROM chunks WHERE page_id = ?', where.page!).one().n as number));
const filesBytes = async () => Number(await e.DB.prepare(`SELECT value FROM meta WHERE key = 'files_bytes'`).first('value'));
const fileRows = async (pageId: string) =>
  (await e.DB.prepare('SELECT id, size, chunks FROM files WHERE page_id = ?').bind(pageId).all<{ id: string; size: number; chunks: number }>()).results;
const setMeta = (key: string, value: string) => e.DB.prepare('UPDATE meta SET value = ?2 WHERE key = ?1').bind(key, value).run();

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

  it('an upload is 3 D1 calls reading 17 rows, a download 2 reading 13 (session included)', async () => {
    const page = await shared();
    const data = bytes(2 * MB);
    const up = await costOf(new Request(`${ORIGIN}/api/files?page=${page}&name=a.bin`, {
      method: 'POST', headers: { cookie: editor.cookie, 'content-type': 'image/png', 'content-length': String(data.byteLength) }, body: data,
    }));
    const [file] = await fileRows(page);
    const down = await costOf(new Request(`${ORIGIN}/api/files/${page}/${file!.id}`, { headers: { cookie: viewer.cookie } }));
    expect({ up, down }).toEqual({ up: { status: 201, calls: 3, rows: 17 }, down: { status: 200, calls: 2, rows: 13 } });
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
    // A declared length the body does not match, shorter and longer.
    for (const [declared, real] of [[2 * MB, MB + 5], [100, 5000]] as const) {
      const res = await upload(editor, page, streamOf(real), { headers: { 'content-length': String(declared) } });
      expect(await errorOf(res)).toMatchObject({ status: 400, code: 'invalid_file' });
    }
    expect(await fileRows(page)).toEqual([]);
    expect(await filesBytes()).toBe(before);
    expect(await chunkCount({ page })).toBe(0);
  });

  it('a stream that breaks mid-upload (the client went away) leaves no row, no bytes counted and no chunks', async () => {
    const page = await shared();
    const before = await filesBytes();
    // The body the object reads fails after 1.5 MB, as a request body does when its client disconnects.
    const real = Files.prototype.put;
    const put = vi.spyOn(Files.prototype, 'put').mockImplementation(function (this: Files, id, pageId, body, size) {
      const reader = body.getReader();
      let seen = 0;
      const broken = new ReadableStream<Uint8Array>({
        async pull(ctrl) {
          if (seen >= 1.5 * MB) throw new Error('client went away');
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
    expect(res.status).toBe(500);
    await res.arrayBuffer();
    expect(await fileRows(page)).toEqual([]);
    expect(await filesBytes()).toBe(before);
    expect(await chunkCount({ page })).toBe(0);
  });
});

describe('the Files object', () => {
  it('put removes what it wrote when the stream fails, get gives null for an unknown file', async () => {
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
    await expect(inFiles((inst) => inst.put(id, page, broken, 3 * MB))).rejects.toThrow();
    expect(await chunkCount({ file: id })).toBe(0);
    expect(await inFiles((inst) => inst.get(id))).toBeNull();
  });

  it('deleteFile and deleteForPages drop the chunks', async () => {
    const [a, b, p] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    await inFiles(async (inst) => {
      expect(await inst.put(a, p, new Blob([bytes(MB + 1)]).stream(), MB + 1)).toEqual({ ok: true, chunks: 2 });
      expect(await inst.put(b, p, new Blob([bytes(10)]).stream(), 10)).toEqual({ ok: true, chunks: 1 });
      expect(await inst.put(crypto.randomUUID(), p, new Blob([bytes(10)]).stream(), 11)).toEqual({ ok: false, reason: 'length_mismatch' });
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
