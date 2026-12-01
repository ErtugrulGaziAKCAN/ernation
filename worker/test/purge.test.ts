import { createExecutionContext, env, runInDurableObject, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { normalizeForSearch, writeBlocks, type Level, type Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { PURGE_MAX_PAGES } from '../src/pages/write';
import { room, type PageRoom } from '../src/rooms/page-room';
import { bootstrapOwner, countingDb, countingEnv, createTeamspace, insertPage, newUser, NOT_FOUND, ORIGIN, send, type Who } from './helpers';

// "Kalıcı olarak sil" (DELETE /api/trash/:id): a trashed page and its whole trashed subtree are
// deleted for good through the cron purge's own statements (purgeTrash), with their rooms and file
// chunks drained right away as far as the request's 50 subrequests reach (the rest by the cron).
// `full` on the page (a private page's owner has it); anyone else gets the missing page's answer.

const e = env as unknown as Env;
let owner: Who;
let member: Who;
let guest: Who;
let stranger: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@kalici.test');
  member = await newUser(owner, 'uye@kalici.test', 'member');
  guest = await newUser(owner, 'misafir@kalici.test', 'guest');
  stranger = await newUser(owner, 'yabanci@kalici.test', 'member');
  ts = await createTeamspace(owner, 'Kalıcı alan', 'closed');
});

/** A teamspace page with its own ACL: exactly the given people at the given levels. */
async function pageFor(grants: [Who, Level][], title = 'Kök'): Promise<string> {
  const id = await insertPage({ title, createdBy: owner.id, teamspace: ts });
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
  return id;
}

const purge = (who: Who, id: string) => send('DELETE', `/api/trash/${id}`, who);
const trash = async (who: Who, id: string) => expect((await send('DELETE', `/api/pages/${id}`, who)).status).toBe(200);
const exists = async (id: string) => (await e.DB.prepare('SELECT 1 FROM pages WHERE id = ?').bind(id).first()) !== null;
const count = async (sql: string, ...binds: unknown[]) => Number(await e.DB.prepare(sql).bind(...binds).first('n'));
const filesBytes = async () => Number(await e.DB.prepare(`SELECT value FROM meta WHERE key = 'files_bytes'`).first('value'));
const shardBytes = async (shard = 0) => Number(await e.DB.prepare('SELECT bytes FROM file_shards WHERE shard = ?').bind(shard).first('bytes'));
const chunksOf = (pageId: string) =>
  runInDurableObject(e.FILES.get(e.FILES.idFromName('files')), (_i, state) => state.storage.sql.exec('SELECT COUNT(*) AS n FROM chunks WHERE page_id = ?', pageId).one().n as number);
const trashIds = async (who: Who) => ((await (await send('GET', '/api/trash', who)).json()) as { pages: { id: string }[] }).pages.map((p) => p.id);

async function upload(who: Who, pageId: string, size: number): Promise<string> {
  const res = await SELF.fetch(`${ORIGIN}/api/files?${new URLSearchParams({ page: pageId, name: 'ek.bin' })}`, {
    method: 'POST',
    headers: { cookie: who.cookie, 'content-type': 'application/octet-stream' },
    body: new Uint8Array(size).fill(7),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { file: { id: string } }).file.id;
}

/** Gives page `id` a stored room, as an opened page's room has (a seed and a pending alarm). */
async function openRoom(id: string) {
  const stub = await room(e, id);
  await runInDurableObject(stub, async (inst: PageRoom, state) => {
    writeBlocks(inst.document, [], 'replace', { uid: owner.id });
    await inst.onSave();
    expect(state.storage.sql.exec('SELECT COUNT(*) AS n FROM ydoc').one().n).toBe(1);
  });
  return stub;
}
const roomEmpty = (stub: DurableObjectStub<PageRoom>) =>
  runInDurableObject(stub, async (_inst, state) =>
    (await state.storage.getAlarm()) === null
    && state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('ydoc', 'clock')`).toArray().length === 0);

describe('who may delete for good', () => {
  it('a guest, a member below full and a stranger get the missing page’s answer; nothing is deleted', async () => {
    const page = await pageFor([[owner, 'full'], [member, 'edit'], [guest, 'view']], 'Paylaşılan çöp');
    await trash(owner, page);
    const missing = await purge(owner, crypto.randomUUID());
    expect([missing.status, await missing.json()]).toEqual([404, NOT_FOUND]);
    for (const who of [member, guest, stranger]) {
      const res = await purge(who, page);
      expect([res.status, await res.json()]).toEqual([404, NOT_FOUND]);
    }
    const bad = await purge(owner, 'not-a-page');
    expect([bad.status, await bad.json()]).toEqual([404, NOT_FOUND]);
    expect(await exists(page)).toBe(true);
    expect(await trashIds(owner)).toContain(page);
  });

  it('a member with full on a teamspace page may; a live page is 409 not_in_trash for whoever has full', async () => {
    const page = await pageFor([[owner, 'full'], [member, 'full']], 'Üyenin tam izni');
    const live = await purge(member, page);
    expect(live.status).toBe(409);
    expect(((await live.json()) as { code: string }).code).toBe('not_in_trash');
    await trash(member, page);
    const res = await purge(member, page);
    expect(res.status).toBe(200);
    expect(await exists(page)).toBe(false);
  });

  it('a page below that the caller does not have full on keeps the whole subtree (403 forbidden)', async () => {
    const page = await pageFor([[owner, 'full'], [member, 'full']], 'Üst');
    const below = await insertPage({ title: 'Kendi izinli', createdBy: owner.id, parent: page });
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(below),
      e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${below}`, `u:${owner.id}`, 'full'),
    ]);
    await trash(member, page);
    const res = await purge(member, page);
    expect(res.status).toBe(403);
    expect(await exists(page)).toBe(true);
    expect(await exists(below)).toBe(true);
    expect((await purge(owner, page)).status).toBe(200);
    expect(await exists(below)).toBe(false);
  });
});

describe('what goes', () => {
  it('the owner deletes a private page for good: its subtree, a database with its rows, files and shard bytes, history, favorites, rooms, search rows, grants', async () => {
    // A private page with its own permissions (shared with the member), a child, a database under
    // the child with two rows, and a page under a row.
    const priv = (await (await send('POST', '/api/pages', owner, { parent: { kind: 'private', id: owner.id }, title: 'Kalıcıyok özel' })).json()) as { page: { id: string } };
    const root = priv.page.id;
    expect((await send('PUT', `/api/pages/${root}/share`, owner, { principal: `u:${member.id}`, level: 'edit' })).status).toBe(200);
    const child = (await (await send('POST', '/api/pages', owner, { parent: { kind: 'page', id: root }, title: 'Kalıcıyok alt' })).json()) as { page: { id: string } };
    const db = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: child.page.id }, title: 'Kalıcıyok tablo' });
    expect(db.status).toBe(201);
    const dbId = ((await db.json()) as { page: { id: string } }).page.id;
    const made = await send('POST', `/api/databases/${dbId}/rows`, owner, { rows: [{ title: 'Satır 1' }, { title: 'Satır 2' }] });
    expect(made.status).toBe(201);
    const [r1, r2] = ((await made.json()) as { rows: { id: string }[] }).rows;
    const under = (await (await send('POST', '/api/pages', owner, { parent: { kind: 'page', id: r1!.id }, title: 'Kalıcıyok satır altı' })).json()) as { page: { id: string } };
    const ids = [root, child.page.id, dbId, r1!.id, r2!.id, under.page.id];

    const keep = (await (await send('POST', '/api/pages', owner, { parent: { kind: 'private', id: owner.id }, title: 'Kalacak' })).json()) as { page: { id: string } };
    await upload(owner, keep.page.id, 11);
    const bytesBefore = await filesBytes();
    const shardBefore = await shardBytes();
    await upload(owner, root, 1000);
    await upload(owner, under.page.id, 234);
    expect(await filesBytes()).toBe(bytesBefore + 1234);
    expect(await chunksOf(root)).toBe(1);
    await e.DB.prepare(`INSERT INTO history (id, page_id, at, actors, kind, snapshot, bytes) VALUES (?1, ?2, 1, '[]', 'auto', x'00', 1)`).bind(crypto.randomUUID(), root).run();
    expect((await send('PUT', `/api/favorites/${root}`, owner, {})).status).toBe(200);
    expect((await send('PUT', `/api/favorites/${root}`, member, {})).status).toBe(200);
    const rooms = [await openRoom(root), await openRoom(child.page.id)];
    expect(await count(`SELECT COUNT(*) AS n FROM pages_fts WHERE pages_fts MATCH ?`, normalizeForSearch('kalıcıyok'))).toBeGreaterThanOrEqual(4);

    await trash(owner, root);
    expect(await trashIds(owner)).toContain(root);
    const memberSeq = ((await (await send('GET', '/api/changes?since=0', member)).json()) as { seq: number }).seq;

    const res = await purge(owner, root);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, pages: 6 });

    for (const id of ids) expect(await exists(id), id).toBe(false);
    expect(await exists(keep.page.id)).toBe(true);
    expect(await count('SELECT COUNT(*) AS n FROM databases WHERE page_id = ?', dbId)).toBe(0);
    expect(await count(`SELECT COUNT(*) AS n FROM files WHERE page_id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids))).toBe(0);
    expect(await filesBytes()).toBe(bytesBefore);
    expect(await shardBytes()).toBe(shardBefore);
    expect(await chunksOf(root)).toBe(0);
    expect(await chunksOf(under.page.id)).toBe(0);
    expect(await chunksOf(keep.page.id)).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM history WHERE page_id = ?', root)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM favorites WHERE page_id = ?', root)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM acl_grants WHERE acl_id = ?', `c:${root}`)).toBe(0);
    expect(await count(`SELECT COUNT(*) AS n FROM pages_fts WHERE pages_fts MATCH ?`, normalizeForSearch('kalıcıyok'))).toBe(0);
    for (const stub of rooms) expect(await roomEmpty(stub)).toBe(true);
    expect(await count(`SELECT COUNT(*) AS n FROM room_purge_queue WHERE page_id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids))).toBe(0);
    expect(await trashIds(owner)).not.toContain(root);

    // Other clients learn of it from the change log (a `gone` row, the page's id masked: it is gone).
    const changes = (await (await send('GET', `/api/changes?since=${memberSeq}`, member)).json()) as { changes: { page_id: string; kind: string }[] };
    expect(changes.changes).toContainEqual({ seq: expect.any(Number), page_id: '', kind: 'gone' });
    // A second delete finds nothing.
    const again = await purge(owner, root);
    expect([again.status, await again.json()]).toEqual([404, NOT_FOUND]);
  });

  it('a row goes with the sub-items trashed with it; a sub-item trashed on its own stays; partners keep reading', async () => {
    const parent = await pageFor([[owner, 'full']], 'Alt öğe üstü');
    const made = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: parent }, title: 'Görevler' });
    const dbId = ((await made.json()) as { page: { id: string } }).page.id;
    const opsRes = await send('PATCH', `/api/databases/${dbId}/schema`, owner, { ops: [{ op: 'sub_items', on: true, parent_name: 'Üst öğe', children_name: 'Alt öğeler' }] });
    expect(opsRes.status).toBe(200);
    const schema = ((await opsRes.json()) as { schema: Schema }).schema;
    const parentProp = schema.properties.find((p) => p.name === 'Üst öğe')!.id;
    const rows = ((await (await send('POST', `/api/databases/${dbId}/rows`, owner, { rows: [{ title: 'A' }, { title: 'B' }, { title: 'C' }, { title: 'D' }, { title: 'E' }] })).json()) as { rows: { id: string }[] }).rows;
    const [a, b, c, d, other] = rows.map((r) => r.id) as [string, string, string, string, string];
    // B and D under A, C under B; D is trashed first on its own.
    for (const [kid, up] of [[b, a], [c, b], [d, a]] as const) {
      expect((await send('PATCH', `/api/pages/${kid}/properties`, owner, { values: { [parentProp]: [up] } })).status).toBe(200);
    }
    await trash(owner, d);
    await trash(owner, a);
    expect((await e.DB.prepare('SELECT trashed_at FROM pages WHERE id = ?').bind(c).first('trashed_at'))).not.toBeNull();

    const res = await purge(owner, a);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, pages: 3 });
    expect([await exists(a), await exists(b), await exists(c)]).toEqual([false, false, false]);
    expect(await exists(d)).toBe(true);
    expect(await exists(other)).toBe(true);
    // The database still reads; the rows left are the live one (the trashed D is not listed).
    const q = await send('POST', `/api/databases/${dbId}/query`, owner, {});
    expect(q.status).toBe(200);
    expect(((await q.json()) as { rows: { id: string }[] }).rows.map((r) => r.id)).toEqual([other]);
  });
});

describe('limits (free plan)', () => {
  it(`a subtree over PURGE_MAX_PAGES (${PURGE_MAX_PAGES}) is refused (413) and left to the cron; nothing is deleted`, async () => {
    const page = await pageFor([[owner, 'full']], 'Çok büyük');
    await bulkUnder(page, PURGE_MAX_PAGES);
    await trash(owner, page);
    const res = await purge(owner, page);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: 'purge_too_large', params: { max: PURGE_MAX_PAGES } });
    expect(await count(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ?`, page)).toBe(PURGE_MAX_PAGES);
    expect(await count('SELECT COUNT(*) AS n FROM room_purge_queue')).toBe(0);
  });

  it('the largest subtree: rows written, rows read and D1 calls within the measured bounds (spec §12)', async () => {
    const page = await pageFor([[owner, 'full']], 'En büyük');
    await bulkUnder(page, PURGE_MAX_PAGES - 1);
    await trash(owner, page);
    const counting = countingDb(e.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`${ORIGIN}/api/trash/${page}`, { method: 'DELETE', headers: { cookie: owner.cookie } }), { ...e, DB: counting.db } as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, pages: PURGE_MAX_PAGES });
    console.log(`purge of ${PURGE_MAX_PAGES} pages: ${counting.rowsWritten()} rows written, ${counting.rowsRead()} read, ${counting.calls()} D1 calls`);
    // Measured 2026-12-01: 4,050 rows written, 53,327 read, 4 D1 calls (session, purge batch, the drain's two).
    expect(counting.rowsWritten()).toBeLessThanOrEqual(5_000);
    expect(counting.rowsRead()).toBeLessThanOrEqual(75_000);
    expect(counting.calls()).toBeLessThanOrEqual(4);
    expect(await count(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ?`, page)).toBe(0);
    // The rooms the request could not drain wait for the cron.
    expect(await count('SELECT COUNT(*) AS n FROM room_purge_queue')).toBeGreaterThan(0);
    await e.DB.prepare('DELETE FROM room_purge_queue').run();
  });

  it('a request spends at most the free plan’s 50 subrequests: D1, rooms and every Files shard', async () => {
    const page = await pageFor([[owner, 'full']], 'Alt istekler');
    await bulkUnder(page, 60);
    await trash(owner, page);
    await e.DB.batch(Array.from({ length: 8 }, (_, i) => e.DB.prepare('INSERT OR IGNORE INTO file_shards (shard, bytes) VALUES (?, 0)').bind(i)));
    const { counted, n } = countingEnv(e as never);
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`${ORIGIN}/api/trash/${page}`, { method: 'DELETE', headers: { cookie: owner.cookie } }), counted as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(n.files).toBe(8);
    expect(n.rooms).toBeGreaterThan(0);
    expect(n.d1 + n.rooms + n.files).toBeLessThanOrEqual(50);
    const left = await count('SELECT COUNT(*) AS n FROM room_purge_queue');
    expect(left).toBe(61 - n.rooms);
    await e.DB.batch([e.DB.prepare('DELETE FROM room_purge_queue'), e.DB.prepare('DELETE FROM file_shards WHERE shard > 0')]);
  });
});

/** `n` pages straight under `parent` (its space and ACL), in one statement. */
async function bulkUnder(parent: string, n: number) {
  const uuid = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;
  await e.DB.prepare(
    `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?2)
     INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at)
     SELECT ${uuid}, p.id, 'page', p.space_kind, p.space_id, p.acl_id, 'Alt ' || i, 'alt ' || i, '', printf('a%06d', i), ?3, ?4, ?3, ?4 FROM k, pages p WHERE p.id = ?1`,
  ).bind(parent, n, owner.id, Date.now()).run();
}
