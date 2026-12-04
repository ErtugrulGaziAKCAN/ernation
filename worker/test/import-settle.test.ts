import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { readBlocks, THREADS_MAP, type Block } from '@ernation/shared';
import * as Y from 'yjs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { checkRoomAccess } from '../src/rooms/access';
import type { PageRoom } from '../src/rooms/page-room';
import { json } from './db-helpers';
import { bootstrapOwner, newUser, ORIGIN, send, sha256Hex, type Who } from './helpers';
import { workspaceStub } from './import-helpers';
import { connectRoom } from './room-client';

// Plan 8 Task 4: bodies of existing pages through their rooms, comment threads through threadOp
// mode `import`, deduplicated files, settle (formulas and rollups, capped and resumable) and the
// read-back (`values`, `manifest`). An invented workspace: teamspace "Takım", Ayşe and Bora mapped
// from Notion, Can a placeholder (he left), databases "Yük" (205 rows, a light and a heavy formula,
// a relation into "Bağ" and a rollup counting it), "Zor" (one row genuinely too complex) and "Saat"
// (a now() formula).

const e = env as unknown as Env;
let owner: Who;
let ayse: Who;
let bora: Who;
let can = '';
let run = '';
let key = '';

const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
const h = () => hex(32);
const uuid = () => crypto.randomUUID();
const T0 = 1_700_000_000_000;
type Rec = Record<string, unknown>;

const meta = (id: string, title: string, more: Rec = {}) => ({
  id, title, icon: null, cover: null, position: 'a0', created_by: ayse.id, created_at: T0, edited_by: bora.id, edited_at: T0 + 60_000, locked: false, hash: h(), ...more,
});
const paragraph = (text: string, id = uuid()) => ({ id, type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] });
const pageRec = (id: string, more: Rec = {}): Rec => ({ kind: 'page', ...meta(id, 'Sayfa'), parent: { kind: 'teamspace', id: TS }, acl: 'inherit', content: [paragraph('Merhaba')], ...more });
const dbRec = (id: string, title: string, properties: Rec[], more: Rec = {}): Rec => ({
  kind: 'database', ...meta(id, title), parent: { kind: 'teamspace', id: TS }, acl: 'inherit', data_source_id: id, inline: false,
  schema: { properties: [{ id: 'title', type: 'title', name: 'Ad' }, ...properties], sub_items: null },
  views: [{ id: uuid(), name: '', type: 'table' }], uid_prefix: null, next_unique_id: 1, content: null, ...more,
});
const rowRec = (id: string, db: string, title: string, props: Rec = {}, more: Rec = {}): Rec => ({ kind: 'row', ...meta(id, title), db, props, unique_num: null, content: null, ...more });
const comment = (author: string, text: string, more: Rec = {}) => ({ id: uuid(), author, body: [paragraph(text)], created_at: T0 + 5_000, edited_at: null, ...more });
const threadRec = (page: string, comments: Rec[], more: Rec = {}): Rec => ({ kind: 'thread', id: uuid(), page, anchor: { kind: 'page' }, resolved_at: null, comments, hash: h(), ...more });

type Result = { id: string; status: string; code?: string; params?: Rec };
type Answer = { applied: number; unchanged: number; deferred: number; rows_written: number; subrequests: number; results: Result[] };
const auth = () => ({ authorization: `Bearer ${key}` });
async function batch(records: unknown[]): Promise<Answer> {
  const res = await SELF.fetch(`${ORIGIN}/api/import/batch`, {
    method: 'POST', headers: { 'content-type': 'application/x-ndjson', ...auth() }, body: records.map((r) => JSON.stringify(r)).join('\n') + '\n',
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Answer;
}
const statusOf = (a: Answer, id: string) => a.results.find((r) => r.id === id);
const one = async (sql: string, ...binds: unknown[]) => e.DB.prepare(sql).bind(...binds).first<Record<string, any>>();
const count = async (sql: string, ...binds: unknown[]) => (await one(sql, ...binds))!.n as number;
const room = (page: string) => e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(page));

/** POST /api/import/file: the name in a multipart field, the bytes in `file` (P8-R90). */
function upload(page: string, sourceKey: string, name: string, bytes: Uint8Array, type = 'text/plain') {
  const form = new FormData();
  form.append('name', name);
  form.append('file', new Blob([bytes], { type }), 'blob');
  return SELF.fetch(`${ORIGIN}/api/import/file?page=${page}&source_key=${sourceKey}`, { method: 'POST', headers: auth(), body: form });
}
type Settled = { done: boolean; cursor: string | null; rows_written: number; steps_used: number; wall_ms: number; problems: { row: string; property: string; code: string }[] };
async function settle(db: string, cursor?: string | null): Promise<Settled> {
  const res = await SELF.fetch(`${ORIGIN}/api/import/settle/${db}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...auth() }, body: JSON.stringify(cursor ? { cursor } : {}),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Settled;
}
/** Settles `db` to the end: every call's answer. */
async function settleAll(db: string): Promise<Settled[]> {
  const out: Settled[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 20; i++) {
    const s = await settle(db, cursor);
    out.push(s);
    if (s.done) return out;
    cursor = s.cursor;
  }
  throw new Error('settle never finished');
}
const computedOf = async (row: string) => JSON.parse((await one('SELECT computed FROM pages WHERE id = ?', row))!.computed ?? 'null') as Record<string, any> | null;

const TS = uuid();
const YUK = uuid();
const BAG = uuid();
const BAG_ROWS = [uuid(), uuid()];
const YUK_ROWS = Array.from({ length: 205 }, () => uuid());
/** About 78,000 formula steps a row (5,000 list items, 7 joins each): under the 100,000 a run gets. */
const HEAVY = 'repeat("a", 5000).split("").map(current + "b" + "c" + "d" + "e" + "f" + "g" + "h").length()';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@yerlesim.test');
  ayse = await newUser(owner, 'ayse@yerlesim.test', 'member');
  bora = await newUser(owner, 'bora@yerlesim.test', 'member');
  const opened = await send('POST', '/api/import/runs', owner, {});
  expect(opened.status, await opened.clone().text()).toBe(201);
  const o = await json(opened);
  [run, key] = [o.run.id, o.key];
  const canNotion = uuid();
  const people = await SELF.fetch(`${ORIGIN}/api/import/users`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...auth() },
    body: JSON.stringify({ users: [
      { notion_id: uuid(), email: 'ayse@yerlesim.test', name: 'Ayşe', avatar_url: null, bot: false },
      { notion_id: uuid(), email: 'bora@yerlesim.test', name: 'Bora', avatar_url: null, bot: false },
      { notion_id: canNotion, email: 'can@yerlesim.test', name: 'Can', avatar_url: null, bot: false, accept_placeholder: true },
      { notion_id: uuid(), email: 'sahip@yerlesim.test', name: 'Sahip', avatar_url: null, bot: false },
    ] }),
  });
  expect(people.status, await people.clone().text()).toBe(200);
  can = ((await people.json()) as { map: Record<string, { user_id: string }> }).map[canNotion]!.user_id;
  const ts = { kind: 'teamspace', id: TS, source_id: TS, mode: 'new', name: 'Takım', icon: null, access: 'open', is_default: false,
    members: [{ user: owner.id, role: 'owner' }, { user: ayse.id, role: 'member' }, { user: bora.id, role: 'member' }], hash: h() };
  const a = await batch([ts, dbRec(YUK, 'Yük', [{ id: 'puan', type: 'number', name: 'Puan' }]), dbRec(BAG, 'Bağ', [])]);
  expect(a.applied, JSON.stringify(a.results)).toBe(3);
  const schemas = {
    kind: 'schemas', id: `schemas:${[YUK, BAG].sort()[0]}`, hash: h(), schemas: [
      { db: YUK, views: [{ id: uuid(), name: '', type: 'table' }], schema: { sub_items: null, properties: [
        { id: 'title', type: 'title', name: 'Ad' }, { id: 'puan', type: 'number', name: 'Puan' },
        { id: 'iki', type: 'formula', name: 'İki kat', config: { expression: 'prop("Puan") * 2' } },
        { id: 'agir', type: 'formula', name: 'Ağır', config: { expression: HEAVY } },
        { id: 'bag', type: 'relation', name: 'Bağ', config: { target: BAG } },
        { id: 'say', type: 'rollup', name: 'Bağ sayısı', config: { relation: 'bag', target: 'title', function: 'count' } },
      ] } },
      { db: BAG, views: [{ id: uuid(), name: '', type: 'table' }], schema: { sub_items: null, properties: [{ id: 'title', type: 'title', name: 'Ad' }] } },
    ],
  };
  expect((await batch([schemas])).applied).toBe(1);
  expect((await batch(BAG_ROWS.map((id, i) => rowRec(id, BAG, `Bağ ${i}`)))).applied).toBe(2);
  const rows = YUK_ROWS.map((id, i) => rowRec(id, YUK, `Satır ${i}`, { puan: i, bag: BAG_ROWS }, {
    unique_num: null, created_at: T0 + i, edited_at: T0 + 10_000 + i, ...(i === 0 ? { content: [paragraph('Merhaba dünya')] } : {}),
  }));
  for (let i = 0; i < rows.length; i += 13) expect((await batch(rows.slice(i, i + 13))).applied).toBe(Math.min(13, rows.length - i));
});

describe('bodies and threads through the page room', () => {
  it('importContent and the import threadOp write a locked (import_run) page that people can only view', async () => {
    const page = uuid();
    const rec = pageRec(page, { title: 'Kilitli' });
    expect((await batch([rec, threadRec(page, [comment(ayse.id, 'İlk yorum')])])).applied).toBe(2);
    const changed = { ...rec, content: [paragraph('Yeni gövde')], hash: h() };
    const delta = await batch([changed]);
    expect(statusOf(delta, page), JSON.stringify(delta.results)).toMatchObject({ status: 'applied' });
    expect(JSON.parse((await one('SELECT content_json FROM pages WHERE id = ?', page))!.content_json)[0].content[0].text).toBe('Yeni gövde');
    expect((await one('SELECT import_run FROM pages WHERE id = ?', page))!.import_run).toBe(run);
    expect(await count('SELECT COUNT(*) AS n FROM comment_threads WHERE page_id = ?', page)).toBe(1);
    // People only view it: no body write, no comment, a view-only room.
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'append', markdown: 'x' })).status).toBe(409);
    const t = await send('POST', `/api/pages/${page}/threads`, owner, { initialComment: { body: [paragraph('Ben de')] }, metadata: { anchor: 'page' } });
    expect((await json(t)).code).toBe('import_locked');
    const hash = await sha256Hex(/^ern_session=(.*)$/.exec(owner.cookie)![1]!);
    expect((await checkRoomAccess(e.DB, page, { kind: 'session', hash }))?.level).toBe('view');
    // The item stores the new hash once the room wrote it: the same record again changes nothing.
    expect((await one('SELECT hash FROM import_items WHERE source_id = ?', page))!.hash).toBe(changed.hash);
    expect(statusOf(await batch([changed]), page)?.status).toBe('unchanged');
  });

  it('a delta body for a page with a live room goes through the room and keeps its threads', async () => {
    const page = uuid();
    const kept = paragraph('Kalan blok', 'blok-kalan');
    const rec = pageRec(page, { title: 'Canlı', content: [kept, paragraph('Eski metin')] });
    const onPage = threadRec(page, [comment(ayse.id, 'Sayfaya')]);
    const onBlock = threadRec(page, [comment(bora.id, 'Bloğa')], { anchor: { kind: 'block', block: 'blok-kalan' } });
    expect((await batch([rec, onPage, onBlock])).applied).toBe(3);
    const c = await connectRoom(page, { cookie: owner.cookie });
    await c.synced;
    const historyBefore = await count('SELECT COUNT(*) AS n FROM history WHERE page_id = ?', page);
    const a = await batch([{ ...rec, content: [kept, paragraph('Notion’da değişti')], edited_at: T0 + 90_000, hash: h() }]);
    expect(statusOf(a, page)?.status, JSON.stringify(a.results)).toBe('applied');
    // D1 holds the room's body when the call answers.
    const d1 = (await one('SELECT content_md, content_edited_at FROM pages WHERE id = ?', page))!;
    const live = await runInDurableObject(room(page), (inst: PageRoom) => ({
      md: inst.currentMarkdown().markdown, threads: [...inst.document.getMap(THREADS_MAP).keys()].sort(), snap: inst.clock.snapFirstAt, dirty: inst.clock.d1Dirty,
    }));
    expect(d1.content_md).toBe(live.md);
    expect(d1.content_md).toContain('Notion’da değişti');
    expect(d1.content_edited_at).toBe(T0 + 90_000);
    expect(live.threads).toEqual([onPage.id, onBlock.id].sort());
    // No version: no history row and no snapshot scheduled (F42).
    expect(live.snap).toBeNull();
    expect(live.dirty).toBe(false);
    expect(await count('SELECT COUNT(*) AS n FROM history WHERE page_id = ?', page)).toBe(historyBefore);
    expect(await runInDurableObject(room(page), (inst: PageRoom) => (inst as unknown as { ctx: DurableObjectState }).ctx.storage.getAlarm())).toBeNull();
    // The open editor got the new body live.
    await c.roundTrip();
    expect(JSON.stringify(readBlocks(c.doc))).toContain('Notion’da değişti');
    expect((c.doc.getMap(THREADS_MAP) as Y.Map<unknown>).size).toBe(2);
    c.close();
  });

  it('a thread keeps its ids, author and times and sends no notification', async () => {
    const page = uuid();
    await batch([pageRec(page, { title: 'Yorumlu' })]);
    const seq = async () => (await one('SELECT inbox_seq FROM users WHERE id = ?', owner.id))!.inbox_seq as number;
    const before = await seq();
    const mention = { id: uuid(), type: 'paragraph', props: {}, content: [{ type: 'mention', props: { kind: 'user', id: owner.id } }, { type: 'text', text: ' bakar mısın', styles: {} }], children: [] };
    const first = comment(ayse.id, 'Soru', { created_at: T0 + 1_000 });
    const second = { ...comment(bora.id, 'Cevap', { created_at: T0 + 2_000, edited_at: T0 + 3_000 }), body: [mention] };
    const t = threadRec(page, [first, second], { resolved_at: null });
    // D1 first: while the room cannot write D1, the thread is deferred and the map stays empty.
    await runInDurableObject(room(page), (inst: PageRoom) => {
      const self = inst as unknown as { env: Env };
      self.env = { ...self.env, DB: new Proxy(e.DB, { get: (tg, k) => (k === 'batch' ? () => Promise.reject(new Error('D1 down')) : Reflect.get(tg, k)) }) };
    });
    const failed = await batch([t]);
    expect(statusOf(failed, t.id as string)?.status).toBe('deferred');
    expect(await count('SELECT COUNT(*) AS n FROM comment_threads WHERE id = ?', t.id)).toBe(0);
    expect(await runInDurableObject(room(page), (inst: PageRoom) => inst.document.getMap(THREADS_MAP).size)).toBe(0);
    await runInDurableObject(room(page), (inst: PageRoom) => {
      const self = inst as unknown as { env: Env };
      self.env = { ...self.env, DB: e.DB };
    });
    expect(statusOf(await batch([t]), t.id as string)?.status).toBe('applied');
    expect(await one('SELECT id, page_id, anchor, created_by, created_at, resolved_at, deleted_at FROM comment_threads WHERE id = ?', t.id)).toEqual({
      id: t.id, page_id: page, anchor: 'page', created_by: ayse.id, created_at: T0 + 1_000, resolved_at: null, deleted_at: null,
    });
    const cs = await e.DB.prepare('SELECT id, author_id, created_at, edited_at, via FROM comments WHERE thread_id = ? ORDER BY created_at').bind(t.id).all();
    expect(cs.results).toEqual([
      { id: first.id, author_id: ayse.id, created_at: T0 + 1_000, edited_at: null, via: null },
      { id: second.id, author_id: bora.id, created_at: T0 + 2_000, edited_at: T0 + 3_000, via: null },
    ]);
    expect(await count('SELECT COUNT(*) AS n FROM notifications WHERE page_id = ?', page)).toBe(0);
    expect(await seq()).toBe(before);
    const y = await runInDurableObject(room(page), (inst: PageRoom) => JSON.stringify(inst.document.getMap(THREADS_MAP).toJSON()));
    expect(y).toContain(first.id);
    expect(y).toContain(second.id);
    // The same thread again: unchanged, nothing written.
    expect(statusOf(await batch([t]), t.id as string)?.status).toBe('unchanged');
    // A delta (a new comment) keeps the thread and adds it.
    const third = comment(ayse.id, 'Ek', { created_at: T0 + 4_000 });
    expect(statusOf(await batch([{ ...t, comments: [first, second, third], hash: h() }]), t.id as string)?.status).toBe('applied');
    expect(await count('SELECT COUNT(*) AS n FROM comments WHERE thread_id = ?', t.id)).toBe(3);
    expect(await count('SELECT COUNT(*) AS n FROM notifications WHERE page_id = ?', page)).toBe(0);
  });

  it('a block-anchored thread points at the block id', async () => {
    const page = uuid();
    await batch([pageRec(page, { title: 'Bloklu', content: [paragraph('Hedef blok', 'blok-hedef')] })]);
    const t = threadRec(page, [comment(ayse.id, 'Burası')], { anchor: { kind: 'block', block: 'blok-hedef' } });
    expect(statusOf(await batch([t]), t.id as string)?.status).toBe('applied');
    expect(await one('SELECT anchor, block_id FROM comment_threads WHERE id = ?', t.id)).toEqual({ anchor: 'block', block_id: 'blok-hedef' });
    expect(await one('SELECT block_id FROM comments WHERE thread_id = ?', t.id)).toEqual({ block_id: 'blok-hedef' });
    const meta = await runInDurableObject(room(page), (inst: PageRoom) => (inst.document.getMap(THREADS_MAP).get(t.id as string) as Y.Map<unknown>).get('metadata'));
    expect(meta).toEqual({ anchor: 'block', block: 'blok-hedef' });
    // A block the body does not have is refused, and nothing is written.
    const lost = threadRec(page, [comment(ayse.id, 'Yok')], { anchor: { kind: 'block', block: 'blok-yok' } });
    expect(statusOf(await batch([lost]), lost.id as string)).toMatchObject({ status: 'refused', code: 'comment_anchor_invalid' });
    expect(await count('SELECT COUNT(*) AS n FROM comment_threads WHERE id = ?', lost.id)).toBe(0);
  });

  it('a comment over Plan 6’s caps is refused (the CLI cuts first)', async () => {
    const page = uuid();
    await batch([pageRec(page, { title: 'Uzun yorum' })]);
    const big = threadRec(page, [comment(ayse.id, 'ç'.repeat(10_001))]);
    const a = await batch([big]);
    expect(statusOf(a, big.id as string)).toMatchObject({ status: 'refused', params: { reason: 'comment_too_large' } });
  });
});

describe('files (POST /api/import/file)', () => {
  it('a file is stored once per source_key', async () => {
    const page = uuid();
    const other = uuid();
    await batch([pageRec(page, { title: 'Dosyalı' }), pageRec(other, { title: 'Başka' })]);
    const bytes = new TextEncoder().encode('Notion’dan gelen dosya');
    const sk = hex(32);
    const meta0 = Number((await one(`SELECT value FROM meta WHERE key = 'files_bytes'`))!.value);
    const shard0 = (await one('SELECT COALESCE(SUM(bytes), 0) AS b FROM file_shards'))!.b as number;
    const first = await upload(page, sk, 'rapor.txt', bytes);
    expect(first.status, await first.clone().text()).toBe(201);
    const a = (await first.json()) as { file: { id: string; url: string; ref: string }; rows_written: number };
    expect(a.file.url).toBe(`/api/files/${page}/${a.file.id}`);
    expect(a.file.ref).toBe(`file:${page}/${a.file.id}`);
    expect(a.rows_written).toBeGreaterThan(0);
    const second = await upload(page, sk, 'rapor.txt', bytes);
    expect(second.status).toBe(200);
    expect(((await second.json()) as { file: { id: string }; rows_written: number })).toMatchObject({ file: { id: a.file.id }, rows_written: 0 });
    expect(await count('SELECT COUNT(*) AS n FROM files WHERE page_id = ?', page)).toBe(1);
    expect(Number((await one(`SELECT value FROM meta WHERE key = 'files_bytes'`))!.value)).toBe(meta0 + bytes.byteLength);
    expect((await one('SELECT COALESCE(SUM(bytes), 0) AS b FROM file_shards'))!.b).toBe(shard0 + bytes.byteLength);
    expect(await one('SELECT name, mime, size, created_by FROM files WHERE id = ?', a.file.id)).toEqual({ name: 'rapor.txt', mime: 'text/plain', size: bytes.byteLength, created_by: owner.id });
    const got = await send('GET', a.file.url, owner);
    expect(await got.text()).toBe('Notion’dan gelen dosya');
    // Another page's copy of the same Notion file is its own (P8-R90: once per owner page).
    const third = await upload(other, sk, 'rapor.txt', bytes);
    expect(third.status).toBe(201);
    expect(((await third.json()) as { file: { id: string } }).file.id).not.toBe(a.file.id);
  });

  it('a file over max_file_mb → 413 file_too_large', async () => {
    const page = uuid();
    await batch([pageRec(page, { title: 'Büyük dosya' })]);
    await e.DB.prepare(`UPDATE meta SET value = '1' WHERE key = 'max_file_mb'`).run();
    try {
      const res = await upload(page, hex(32), 'video.mp4', new Uint8Array(1024 * 1024 + 10), 'video/mp4');
      expect(res.status).toBe(413);
      expect((await json(res)).code).toBe('file_too_large');
      expect(await count('SELECT COUNT(*) AS n FROM files WHERE page_id = ?', page)).toBe(0);
    } finally {
      await e.DB.prepare(`UPDATE meta SET value = '20' WHERE key = 'max_file_mb'`).run();
    }
  });

  it('an upload onto a trashed page is refused as /api/files does', async () => {
    const page = uuid();
    await batch([pageRec(page, { title: 'Çöpe gidecek' })]);
    expect((await batch([{ kind: 'trash', id: page, hash: h() }])).applied).toBe(1);
    const res = await upload(page, hex(32), 'a.txt', new TextEncoder().encode('x'));
    expect(res.status).toBe(404);
    expect((await json(res)).code).toBe('page_not_found');
    // A page that is no run item is unknown to the key (F7).
    const ordinary = (await json(await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: TS }, title: 'Sıradan' }))).page.id as string;
    expect((await upload(ordinary, hex(32), 'a.txt', new TextEncoder().encode('x'))).status).toBe(404);
    // A name only in the query string is no name (P8-R90: names travel in the body).
    const form = new FormData();
    form.append('file', new Blob(['x']), 'blob');
    const q = await SELF.fetch(`${ORIGIN}/api/import/file?page=${page}&source_key=${hex(32)}&name=a.txt`, { method: 'POST', headers: auth(), body: form });
    expect(q.status).toBe(400);
  });
});

describe('settle (POST /api/import/settle/:dbId)', () => {
  it('a cold read of an imported database computes nothing before settle (P8-R80)', async () => {
    await runInDurableObject(workspaceStub(), (w: Workspace) => w.cache.evict(YUK));
    const res = await send('POST', `/api/databases/${YUK}/query`, owner, { page_size: 10, tz: 'Europe/Istanbul', locale: 'tr', week_start: 'monday' });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await count(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ? AND computed IS NOT NULL`, YUK)).toBe(0);
  });

  it('settle stops at the step cap and resumes from its cursor', async () => {
    const calls = await settleAll(YUK);
    // 205 rows × ~78,000 steps ≈ 16 M steps: at most 5 M a call.
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const c of calls) expect(c.steps_used).toBeLessThanOrEqual(5_000_000);
    expect(calls.slice(0, -1).every((c) => !c.done && c.cursor !== null)).toBe(true);
    expect(calls.at(-1)).toMatchObject({ done: true, cursor: null });
    expect(calls.reduce((n, c) => n + c.rows_written, 0)).toBeGreaterThanOrEqual(205);
    expect(calls.flatMap((c) => c.problems)).toEqual([]);
    const all = await e.DB.prepare(`SELECT id, props, computed FROM pages WHERE parent_id = ? AND kind = 'row'`).bind(YUK).all<{ id: string; props: string; computed: string }>();
    expect(all.results).toHaveLength(205);
    for (const r of all.results) {
      const c = JSON.parse(r.computed);
      expect(JSON.stringify(c)).not.toContain('too_complex');
      expect(c.iki).toEqual({ t: 'number', v: JSON.parse(r.props).puan * 2 });
      expect(c.agir).toEqual({ t: 'number', v: 5000 });
      expect(c.say).toEqual({ t: 'number', v: 2 });
    }
    // Settled again: nothing changes, nothing is written.
    const again = await settleAll(YUK);
    expect(again.reduce((n, c) => n + c.rows_written, 0), JSON.stringify(again)).toBe(0);
    // Settle wrote no row version: the database's version is the one the import left, and synced records it.
    const d = (await one('SELECT version, synced FROM databases WHERE page_id = ?', YUK))!;
    expect(JSON.parse(d.synced).self).toBe(d.version);
  });

  it('a genuinely too complex row is stored and listed as too_complex', async () => {
    const db = uuid();
    const [easy, hard] = [uuid(), uuid()];
    const tooHeavy = 'repeat("a", 9999).split("").map(current + "b" + "c" + "d" + "e" + "f" + "g" + "h" + "i" + "j" + "k").length()';
    await batch([dbRec(db, 'Zor', [{ id: 'puan', type: 'number', name: 'Puan' }, { id: 'f', type: 'formula', name: 'F', config: { expression: `if(prop("Puan") > 1000, ${tooHeavy}, prop("Puan"))` } }])]);
    await batch([rowRec(easy, db, 'Kolay', { puan: 3 }), rowRec(hard, db, 'Zor', { puan: 2000 })]);
    const calls = await settleAll(db);
    expect(calls.flatMap((c) => c.problems)).toEqual([{ row: hard, property: 'f', code: 'too_complex' }]);
    expect((await computedOf(hard))!.f).toEqual({ t: 'error', code: 'too_complex' });
    expect((await computedOf(easy))!.f).toEqual({ t: 'number', v: 3 });
  });

  it('a row that alone needs more than a step’s budget is computed with a whole call’s budget, so settle moves on', async () => {
    const db = uuid();
    const rows = [uuid(), uuid(), uuid()];
    await batch([dbRec(db, 'İki ağır', [{ id: 'a', type: 'formula', name: 'A', config: { expression: HEAVY } }, { id: 'b', type: 'formula', name: 'B', config: { expression: HEAVY } }])]);
    await batch(rows.map((id, i) => rowRec(id, db, `Satır ${i}`)));
    const setSteps = (n: number) => runInDurableObject(workspaceStub(), (w: Workspace) => void (w.settleSteps = n));
    await setSteps(120_000);
    try {
      const calls = await settleAll(db);
      expect(calls).toHaveLength(3); // one row a step
      for (const id of rows) expect(await computedOf(id)).toEqual({ a: { t: 'number', v: 5000 }, b: { t: 'number', v: 5000 } });
    } finally {
      await setSteps(5_000_000);
    }
  });

  it('settle drops a relation id whose page does not exist and lists it', async () => {
    const db = uuid();
    const row = uuid();
    const ghost = uuid();
    await batch([dbRec(db, 'Hayalet', [])]);
    // One component with Bağ (validated together, F3).
    const s = await batch([{ kind: 'schemas', id: `schemas:${[db, BAG].sort()[0]}`, hash: h(), schemas: [
      { db, views: [{ id: uuid(), name: '', type: 'table' }], schema: { sub_items: null, properties: [
        { id: 'title', type: 'title', name: 'Ad' }, { id: 'rel', type: 'relation', name: 'Bağ', config: { target: BAG } },
        { id: 'say', type: 'rollup', name: 'Say', config: { relation: 'rel', target: 'title', function: 'count' } },
      ] } },
      { db: BAG, views: [{ id: uuid(), name: '', type: 'table' }], schema: { sub_items: null, properties: [{ id: 'title', type: 'title', name: 'Ad' }] } },
    ] }]);
    expect(s.applied, JSON.stringify(s.results)).toBe(1);
    expect((await batch([rowRec(row, db, 'Eksik bağlı', { rel: [BAG_ROWS[0], ghost] })])).applied).toBe(1);
    const calls = await settleAll(db);
    expect(calls.flatMap((c) => c.problems)).toEqual([{ row, property: 'rel', code: 'relation_target_missing' }]);
    expect(JSON.parse((await one('SELECT props FROM pages WHERE id = ?', row))!.props).rel).toEqual([BAG_ROWS[0]]);
    expect((await computedOf(row))!.say).toEqual({ t: 'number', v: 1 });
  });
});

describe('read-back', () => {
  type Values = { rows: { id: string; title: string; values: Rec; computed: Rec; unique_num: number | null; created_by: string; created_at: number; edited_by: string; edited_at: number; content_chars: number; trashed: boolean }[]; next: string | null };
  const values = async (db: string, q = '') => {
    const res = await SELF.fetch(`${ORIGIN}/api/import/values/${db}${q}`, { headers: auth() });
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as Values;
  };

  it('values pages 200 rows with computed values, unique_num, authors, times and content_chars', async () => {
    const first = await values(YUK);
    expect(first.rows).toHaveLength(200);
    expect(first.next).not.toBeNull();
    const rest = await values(YUK, `?cursor=${first.next}`);
    expect(rest.rows).toHaveLength(5);
    expect(rest.next).toBeNull();
    const all = [...first.rows, ...rest.rows];
    expect(new Set(all.map((r) => r.id))).toEqual(new Set(YUK_ROWS));
    const r0 = all.find((r) => r.id === YUK_ROWS[0])!;
    expect(r0).toMatchObject({
      title: 'Satır 0', values: { puan: 0, bag: BAG_ROWS }, unique_num: null, created_by: ayse.id, created_at: T0, edited_by: bora.id, edited_at: T0 + 10_000,
      content_chars: 'Merhaba dünya'.length, trashed: false,
    });
    expect(r0.computed).toMatchObject({ iki: { t: 'number', v: 0 }, say: { t: 'number', v: 2 } });
    expect(all.find((r) => r.id === YUK_ROWS[1])!.content_chars).toBe(0);
  });

  it('values at a reference time recomputes now() formulas at that time', async () => {
    const db = uuid();
    const row = uuid();
    await batch([dbRec(db, 'Saat', [{ id: 'simdi', type: 'formula', name: 'Şimdi', config: { expression: 'now()' } }])]);
    await batch([rowRec(row, db, 'Zamanlı')]);
    await settleAll(db);
    const at = Date.UTC(2025, 0, 1, 12, 0);
    const v = await values(db, `?at=${at}&tz=Europe/Istanbul`);
    expect(JSON.stringify(v.rows[0]!.computed.simdi)).toContain('2025-01-01T15:00');
    const utc = await values(db, `?at=${at}&tz=UTC`);
    expect(JSON.stringify(utc.rows[0]!.computed.simdi)).toContain('2025-01-01T12:00');
  });

  it('manifest items carry content_chars, threads, comments, files and bytes', async () => {
    const page = uuid();
    await batch([pageRec(page, { title: 'Sayımlı', content: [paragraph('Beş on')] })]);
    await batch([threadRec(page, [comment(ayse.id, 'Bir'), comment(bora.id, 'İki')]), threadRec(page, [comment(ayse.id, 'Üç')])]);
    const bytes = new TextEncoder().encode('12345');
    expect((await upload(page, hex(32), 'b.txt', bytes)).status).toBe(201);
    const items: Rec[] = [];
    let cursor = '';
    for (let i = 0; i < 10; i++) {
      const res = await SELF.fetch(`${ORIGIN}/api/import/manifest?cursor=${cursor}`, { headers: auth() });
      expect(res.status).toBe(200);
      const m = (await res.json()) as { items: Rec[]; next: string | null };
      items.push(...m.items);
      if (!m.next) break;
      cursor = m.next;
    }
    expect(items.find((x) => x.source_id === page)).toMatchObject({ kind: 'page', content_chars: 'Beş on'.length, threads: 2, comments: 3, files: 1, bytes: 5 });
    expect(items.find((x) => x.source_id === YUK_ROWS[0])).toMatchObject({ kind: 'row', content_chars: 'Merhaba dünya'.length, threads: 0, comments: 0, files: 0, bytes: 0 });
    expect(items.every((x) => typeof x.hash === 'string')).toBe(true);
    // Run items only (F7): an ordinary page never appears.
    expect(items.some((x) => x.kind === 'thread')).toBe(true);
  });
});

describe('after close (Task 2 review M7)', () => {
  it('an imported comment that mentions a placeholder stays editable by its author; a new placeholder mention is refused', async () => {
    const page = uuid();
    await batch([pageRec(page, { title: 'Ayrılan kişi' })]);
    const mentionCan = { id: uuid(), type: 'paragraph', props: {}, content: [{ type: 'mention', props: { kind: 'user', id: can } }, { type: 'text', text: ' ile konuştuk', styles: {} }], children: [] };
    const c = { ...comment(ayse.id, ''), body: [mentionCan] };
    const t = threadRec(page, [c]);
    expect(statusOf(await batch([t]), t.id as string)?.status).toBe('applied');
    const closed = await send('POST', `/api/import/runs/${run}/close`, owner, {});
    expect(closed.status, await closed.clone().text()).toBe(200);
    const edited = { ...mentionCan, content: [...mentionCan.content, { type: 'text', text: ', tamam', styles: {} }] };
    const res = await send('PUT', `/api/pages/${page}/threads/${t.id}/comments/${c.id}`, ayse, { comment: { body: [edited] } });
    expect(res.status, await res.clone().text()).toBe(200);
    // Bora's comment adding the placeholder anew is refused (new mentions must be listable).
    const b = await send('POST', `/api/pages/${page}/threads/${t.id}/comments`, bora, { comment: { body: [paragraph('ok')] } });
    expect(b.status, await b.clone().text()).toBe(200);
    const bid = ((await json(b)) as { comments: { id: string }[] }).comments.at(-1)!.id;
    const bad = await send('PUT', `/api/pages/${page}/threads/${t.id}/comments/${bid}`, bora, { comment: { body: [mentionCan] } });
    expect(bad.status).toBe(400);
  });
});
