import { createExecutionContext, createScheduledController, env, runInDurableObject, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { normalizeForSearch, writeBlocks, type Level, type Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import worker from '../src/index';
import { PARAM_MAX_CHARS } from '../src/databases/purged';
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

  it('a page below that the caller does not have full on keeps the whole subtree (403 purge_no_full_below)', async () => {
    const page = await pageFor([[owner, 'full'], [member, 'full']], 'Üst');
    const below = await insertPage({ title: 'Kendi izinli', createdBy: owner.id, parent: page });
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(below),
      e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${below}`, `u:${owner.id}`, 'full'),
    ]);
    await trash(member, page);
    const res = await purge(member, page);
    expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([403, 'purge_no_full_below']);
    expect(await exists(page)).toBe(true);
    expect(await exists(below)).toBe(true);
    expect((await purge(owner, page)).status).toBe(200);
    expect(await exists(below)).toBe(false);
  });
});

describe('row grants (Plan 5b): a grant never trashes, restores or purges', () => {
  it('a full grant never purges', async () => {
    const parent = await pageFor([[owner, 'full']], 'Görev üstü');
    const made = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: parent }, title: 'Görevler', properties: [{ name: 'Sorumlu', type: 'people' }] });
    expect(made.status).toBe(201);
    const created = (await made.json()) as { page: { id: string }; database: { schema: Schema } };
    const dbId = created.page.id;
    const sorumlu = created.database.schema.properties.find((p) => p.name === 'Sorumlu')!.id;
    expect((await send('PATCH', `/api/databases/${dbId}/schema`, owner, { ops: [{ op: 'update', id: sorumlu, config: { row_access: 'full' } }] })).status).toBe(200);
    const listed = (await (await send('POST', `/api/databases/${dbId}/rows`, owner, { rows: [{ title: 'A' }] })).json()) as { rows: { id: string }[] };
    const a = listed.rows[0]!.id;
    // The guest is listed on A (written straight into D1: the triggers derive the grant): full on A, nothing else.
    await e.DB.prepare(`UPDATE pages SET props = json_set(COALESCE(props, '{}'), '$."' || ?2 || '"', json(?3)) WHERE id = ?1`).bind(a, sorumlu, JSON.stringify([guest.id])).run();
    const page = async () => e.DB.prepare('SELECT id, trashed_at, props FROM pages WHERE id = ?').bind(a).first();
    const answer = async (res: Response) => [res.status, ((await res.json()) as { code: string }).code];
    const get = await send('GET', `/api/pages/${a}`, guest);
    expect([get.status, ((await get.json()) as { page: { level: string } }).page.level]).toEqual([200, 'full']);

    // Live: the guest can neither trash nor purge it.
    const live = await page();
    expect(await answer(await send('DELETE', `/api/pages/${a}`, guest))).toEqual([403, 'forbidden']);
    expect(await answer(await purge(guest, a))).toEqual([404, 'page_not_found']);
    expect(await page()).toEqual(live);
    // In the trash: neither restore nor purge.
    await trash(owner, a);
    const trashed = await page();
    expect(await answer(await send('POST', `/api/pages/${a}/restore`, guest, {}))).toEqual([403, 'forbidden']);
    expect(await answer(await purge(guest, a))).toEqual([404, 'page_not_found']);
    expect(await page()).toEqual(trashed);
    expect(await trashIds(guest)).not.toContain(a);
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
    // The answer counts nothing: it would tell of pages the caller cannot see (PR8-R1 a).
    expect(await res.json()).toEqual({ ok: true });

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
    expect(await res.json()).toEqual({ ok: true });
    expect([await exists(a), await exists(b), await exists(c)]).toEqual([false, false, false]);
    expect(await exists(d)).toBe(true);
    expect(await exists(other)).toBe(true);
    // The database still reads; the rows left are the live one (the trashed D is not listed).
    const q = await send('POST', `/api/databases/${dbId}/query`, owner, {});
    expect(q.status).toBe(200);
    expect(((await q.json()) as { rows: { id: string }[] }).rows.map((r) => r.id)).toEqual([other]);
  });
});

/**
 * What the largest purge spends on backlinks (Plan 6 Task 6, F37): its 1,998 `page_links` rows (one
 * per row deleted) and one more statement over the set. Re-measured 2026-12-02: 7,047 written (was
 * 5,049), ~71,300 read (was ~60,300), 4 D1 calls.
 */
const PURGE_LINKS_WRITTEN = 2_000;
const PURGE_LINKS_READ = 8_000;

describe('the container block index (Plan 7 Task 5)', () => {
  it("purgeStatements deletes the purged pages' block_index rows (the button and the cron alike); other pages keep theirs", async () => {
    const toggle = () => ({ id: crypto.randomUUID(), type: 'toggleListItem', props: {}, content: [{ type: 'text', text: 'Aç', styles: {} }], children: [{ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [], children: [] }] });
    const root = await pageFor([[owner, 'full']], 'Bloklu kök');
    const child = await insertPage({ title: 'Bloklu alt', createdBy: owner.id, parent: root });
    const kept = await pageFor([[owner, 'full']], 'Kalan');
    const byCron = await pageFor([[owner, 'full']], 'Cronla');
    const bodies: Record<string, ReturnType<typeof toggle>> = {};
    for (const id of [root, child, kept, byCron]) {
      bodies[id] = toggle();
      expect((await send('PUT', `/api/pages/${id}/content`, owner, { mode: 'replace', blocks: [bodies[id]] })).status).toBe(200);
    }
    const rows = (id: string) => count('SELECT COUNT(*) AS n FROM block_index WHERE page_id = ?', id);
    expect([await rows(root), await rows(child), await rows(kept), await rows(byCron)]).toEqual([1, 1, 1, 1]);
    await trash(owner, root);
    expect((await purge(owner, root)).status).toBe(200);
    expect([await rows(root), await rows(child), await rows(kept)]).toEqual([0, 0, 1]);
    // The daily cron's purge runs the same statements.
    await trash(owner, byCron);
    await e.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id = ?').bind(Date.now() - 31 * 86_400_000, byCron).run();
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: '17 3 * * *' }), e as never);
    expect(await exists(byCron)).toBe(false);
    expect(await rows(byCron)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM block_index WHERE block_id = ?', bodies[kept]!.id)).toBe(1);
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
    // Backlinks (Plan 6 Task 6, F37): every page links to the root, and a page outside to each of them.
    const outside = await pageFor([[owner, 'full']], 'Dışarıdan bağlanan');
    await e.DB.prepare(
      `INSERT INTO page_links (from_id, to_id) SELECT id, ?1 FROM pages WHERE parent_id = ?1 UNION ALL SELECT ?2, id FROM pages WHERE parent_id = ?1`,
    ).bind(page, outside).run();
    expect(await count('SELECT COUNT(*) AS n FROM page_links WHERE to_id = ?1 OR from_id = ?2', page, outside)).toBe(2 * (PURGE_MAX_PAGES - 1));
    await trash(owner, page);
    const counting = countingDb(e.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`${ORIGIN}/api/trash/${page}`, { method: 'DELETE', headers: { cookie: owner.cookie } }), { ...e, DB: counting.db } as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    console.log(`purge of ${PURGE_MAX_PAGES} pages: ${counting.rowsWritten()} rows written, ${counting.rowsRead()} read, ${counting.calls()} D1 calls`);
    // Measured 2026-12-01 (fix round 1): 5,049 rows written, ~52,300 read, 4 D1 calls (session, purge batch, the drain's two).
    // Re-measured 2026-12-02 with comment_threads in purgeStatements (Plan 6 Task 3, F37): 5,049 written
    // (no thread rows here), ~60,300 read (each statement walks the 1,000-page set again), 4 D1 calls.
    // Re-measured with block_index in purgeStatements (Plan 7 Task 5): the delete probes its page index per page, no measurable read.
    // Re-measured 2026-12-04 (Plan 8 Task 12's planner audit): ~69,300 read. The "nothing below is live"
    // check reads the subtree's own pages (`+s.trashed_at`, ~3 a page) instead of every live page of the
    // workspace through the trashed_at index, which was cheaper only in a workspace this small.
    expect(counting.rowsWritten()).toBeLessThanOrEqual(5_500 + PURGE_LINKS_WRITTEN);
    expect(counting.rowsRead()).toBeLessThanOrEqual(72_000 + PURGE_LINKS_READ);
    expect(counting.calls()).toBeLessThanOrEqual(4);
    expect(await count(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ?`, page)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM page_links WHERE to_id = ?1 OR from_id = ?2', page, outside)).toBe(0);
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
    // Session, the purge batch, the Workspace DO (no rows here: not called), the drain's two.
    expect(n.d1).toBe(4);
    await e.DB.batch([e.DB.prepare('DELETE FROM room_purge_queue'), e.DB.prepare('DELETE FROM file_shards WHERE shard > 0')]);
  });
});

// ---- fix round 1 (PR #8 review, ruling PR8-R1) ----

const json = async (res: Response) => (await res.json()) as any;
const codeOf = async (res: Response) => [res.status, ((await res.json()) as { code?: string }).code];
/** A database under `parent` (a page id) with `rows` titles; answers its id, schema and row ids. */
async function dbWith(who: Who, parent: string, title: string, rows: string[]) {
  const made = await send('POST', '/api/databases', who, { parent: { kind: 'page', id: parent }, title });
  expect(made.status).toBe(201);
  const id = (await json(made)).page.id as string;
  const out = rows.length ? (await json(await send('POST', `/api/databases/${id}/rows`, who, { rows: rows.map((t) => ({ title: t })) }))).rows as { id: string }[] : [];
  return { id, rows: out.map((r) => r.id) };
}
async function schemaOps(who: Who, db: string, list: unknown[]): Promise<Schema> {
  const res = await send('PATCH', `/api/databases/${db}/schema`, who, { ops: list });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
  return (await json(res)).schema as Schema;
}
const pid = (s: Schema, name: string) => s.properties.find((p) => p.name === name)!.id;
const props = async (row: string) => JSON.parse(((await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(row).first('props')) as string | null) ?? '{}') as Record<string, unknown>;
const workspaceStub = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
/** Makes every due database version due now and runs the DO's alarm work (it writes the versions). */
const snapshotNow = () =>
  runInDurableObject(workspaceStub(), async (inst: Workspace, state) => {
    state.storage.sql.exec('UPDATE snapshot_due SET first_at = 0, last_at = 0');
    await inst.alarm();
  });
/** Rows read by one DELETE /api/trash/:id through the real Worker (the session lookup included). */
async function purgeCost(who: Who, id: string) {
  const counting = countingDb(e.DB);
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${ORIGIN}/api/trash/${id}`, { method: 'DELETE', headers: { cookie: who.cookie } }), { ...e, DB: counting.db } as never, ctx);
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: await res.json(), rows: counting.rowsRead(), written: counting.rowsWritten() };
}

describe('fix round 1: access over the whole subtree, checked before any walk (PR8-R1 a)', () => {
  it('full on a row is not enough for its sub-items the caller cannot see (403); nothing goes, and the owner may', async () => {
    const host = (await json(await send('POST', '/api/pages', owner, { parent: { kind: 'private', id: owner.id }, title: 'Özel üst' }))).page.id as string;
    const { id: db, rows: [a, b] } = await dbWith(owner, host, 'Özel tablo', ['A', 'B gizli']);
    const schema = await schemaOps(owner, db, [{ op: 'sub_items', on: true, parent_name: 'Üst öğe', children_name: 'Alt öğeler' }]);
    expect((await send('PATCH', `/api/pages/${b}/properties`, owner, { values: { [pid(schema, 'Üst öğe')]: [a] } })).status).toBe(200);
    expect((await send('PUT', `/api/pages/${a}/share`, owner, { principal: `u:${member.id}`, level: 'full' })).status).toBe(200);
    expect((await send('GET', `/api/pages/${b}`, member)).status).toBe(404);
    await trash(owner, a!);
    expect(await e.DB.prepare('SELECT trashed_at FROM pages WHERE id = ?').bind(b).first('trashed_at')).not.toBeNull();
    expect(await trashIds(member)).toContain(a);
    expect(await trashIds(member)).not.toContain(b);

    expect(await codeOf(await purge(member, a!))).toEqual([403, 'purge_no_full_below']);
    expect([await exists(a!), await exists(b!)]).toEqual([true, true]);
    const ok = await purge(owner, a!);
    expect([ok.status, await ok.json()]).toEqual([200, { ok: true }]);
    expect([await exists(a!), await exists(b!)]).toEqual([false, false]);
  });

  it('a guest against a trashed 5,000-page subtree reads what a missing page costs; the owner’s 413 walks at most the cap', async () => {
    const page = await pageFor([[owner, 'full']], 'Beş bin');
    await bulkUnder(page, 5000);
    await trash(owner, page);
    const small = await pageFor([[owner, 'full']], 'Tek sayfa');
    await trash(owner, small);
    const missing = await purgeCost(guest, crypto.randomUUID());
    const hiddenSmall = await purgeCost(guest, small);
    const hidden = await purgeCost(guest, page);
    const visible = await purgeCost(member, page);
    expect([missing.status, missing.body]).toEqual([404, NOT_FOUND]);
    expect([hidden.status, hidden.body]).toEqual([404, NOT_FOUND]);
    expect([hiddenSmall.status, hiddenSmall.body]).toEqual([404, NOT_FOUND]);
    expect([visible.status, visible.body]).toEqual([404, NOT_FOUND]);
    console.log(`refused: missing ${missing.rows} rows, hidden ${hidden.rows}, member ${visible.rows}`);
    // Nothing of the 5,000 below is read (before the fix: 165,180 rows): a hidden trashed page costs
    // the same whatever it holds, and only its own row, grants and access test more than a missing one.
    expect(hidden.rows).toBe(hiddenSmall.rows);
    expect(hidden.rows - missing.rows).toBeLessThanOrEqual(50);
    expect(visible.rows - missing.rows).toBeLessThanOrEqual(50);
    expect(hidden.written + visible.written + missing.written).toBe(0);
    const big = await purgeCost(owner, page);
    console.log(`413: ${big.rows} rows read, ${big.written} written`);
    expect(big.status).toBe(413);
    expect(big.rows).toBeLessThanOrEqual(20_000);
    expect(big.written).toBe(0);
    expect(await count(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ?`, page)).toBe(5000);
  });
});

describe('fix round 1: who hears of it (review M6)', () => {
  it('someone who saw only a page below (a guest with a shared child) gets the gone change row too', async () => {
    const top = (await json(await send('POST', '/api/pages', owner, { parent: { kind: 'private', id: owner.id }, title: 'Üstü gizli' }))).page.id as string;
    const kid = (await json(await send('POST', '/api/pages', owner, { parent: { kind: 'page', id: top }, title: 'Misafire açık alt' }))).page.id as string;
    expect((await send('PUT', `/api/pages/${kid}/share`, owner, { principal: `u:${guest.id}`, level: 'view' })).status).toBe(200);
    expect((await send('GET', `/api/pages/${top}`, guest)).status).toBe(404);
    await trash(owner, top);
    const since = ((await json(await send('GET', '/api/changes?since=0', guest))) as { seq: number }).seq;
    expect((await purge(owner, top)).status).toBe(200);
    const changes = (await json(await send('GET', `/api/changes?since=${since}`, guest))) as { changes: { page_id: string; kind: string }[] };
    expect(changes.changes).toContainEqual({ seq: expect.any(Number), page_id: '', kind: 'gone' });
  });
});

describe('fix round 1: only what the trash lists (PR8-R1 b)', () => {
  it('a row of a trashed database and a page under a trashed page are 409 parent_trashed; restoring brings them back whole', async () => {
    const ts = await createTeamspace(owner, 'Kök alanı', 'open');
    const host = await insertPage({ title: 'Ev', createdBy: owner.id, teamspace: ts });
    const { id: db, rows: [r1, r2] } = await dbWith(owner, host, 'Tablo', ['R1', 'R2']);
    expect((await send('POST', `/api/databases/${db}/query`, owner, {})).status).toBe(200);
    const child = await insertPage({ title: 'Alt', createdBy: owner.id, parent: host });
    await trash(owner, host);
    expect(await codeOf(await purge(owner, r1!))).toEqual([409, 'parent_trashed']);
    expect(await codeOf(await purge(owner, child))).toEqual([409, 'parent_trashed']);
    expect(await codeOf(await purge(owner, db))).toEqual([409, 'parent_trashed']);
    expect((await send('POST', `/api/pages/${host}/restore`, owner, {})).status).toBe(200);
    const q = await json(await send('POST', `/api/databases/${db}/query`, owner, {}));
    expect((q.rows as { id: string }[]).map((r) => r.id).sort()).toEqual([r1, r2].sort());
    expect([await exists(r1!), await exists(child)]).toEqual([true, true]);
  });
});

describe('fix round 1: a permanent delete is final (PR8-R1 c)', () => {
  it('a database version that held a row deleted for good neither shows nor brings it back; nor its id in relations', async () => {
    const parent = await pageFor([[owner, 'full']], 'Sürümlü');
    const { id: db, rows: [keep, gone] } = await dbWith(owner, parent, 'Sürüm tablosu', ['Kalan', 'Giden']);
    const schema = await schemaOps(owner, db, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: db } } }]);
    expect((await send('PATCH', `/api/pages/${keep}/properties`, owner, { values: { [pid(schema, 'Bağ')]: [gone] } })).status).toBe(200);
    await snapshotNow();
    const versions = (await json(await send('GET', `/api/pages/${db}/history`, owner))).versions as { id: string }[];
    expect(versions.length).toBeGreaterThan(0);
    const vid = versions[0]!.id;
    const shown = async () => ((await json(await send('GET', `/api/pages/${db}/history/${vid}`, owner))).rows as { id: string }[]).map((r) => r.id);
    expect((await shown()).sort()).toEqual([keep, gone].sort());

    await trash(owner, gone!);
    expect((await purge(owner, gone!)).status).toBe(200);
    expect(await count('SELECT COUNT(*) AS n FROM purged_rows WHERE row_id = ? AND database_id = ?', gone, db)).toBe(1);
    expect(await shown()).toEqual([keep]);
    const restored = await send('POST', `/api/pages/${db}/history/${vid}/restore`, owner, {});
    expect(restored.status).toBe(200);
    expect((await json(restored)).recreated).toBe(0);
    expect(await exists(gone!)).toBe(false);
    expect((await props(keep!))[pid(schema, 'Bağ')]).toBeUndefined();
    const q = await json(await send('POST', `/api/databases/${db}/query`, owner, {}));
    expect((q.rows as { id: string }[]).map((r) => r.id)).toEqual([keep]);
  });

  it('a database deleted for good takes its tombstones with it', async () => {
    const parent = await pageFor([[owner, 'full']], 'Mezarlık');
    const { id: db, rows: [r] } = await dbWith(owner, parent, 'Geçici tablo', ['Tek']);
    await trash(owner, r!);
    expect((await purge(owner, r!)).status).toBe(200);
    expect(await count('SELECT COUNT(*) AS n FROM purged_rows WHERE database_id = ?', db)).toBe(1);
    await trash(owner, parent);
    expect((await purge(owner, parent)).status).toBe(200);
    expect(await count('SELECT COUNT(*) AS n FROM purged_rows WHERE database_id = ?', db)).toBe(0);
  });
});

describe('fix round 1: uploads racing a purge (PR8-R1 d)', () => {
  it('a page deleted for good while its upload streams: 404, no row, no chunk, the bytes and shard back', async () => {
    const page = await pageFor([[owner, 'full']], 'Yükleme yarışı');
    const bytesBefore = await filesBytes();
    const shardBefore = await shardBytes();
    const MB = 1024 * 1024;
    let step = 0;
    let rowAtPurge = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        step++;
        if (step === 1) return c.enqueue(new Uint8Array(MB).fill(1));
        // The first megabyte is stored: the page goes to the trash and is deleted for good.
        rowAtPurge = await count('SELECT COUNT(*) AS n FROM files WHERE page_id = ?', page);
        await trash(owner, page);
        expect((await purge(owner, page)).status).toBe(200);
        c.enqueue(new Uint8Array(MB).fill(2));
        c.close();
      },
    });
    const res = await SELF.fetch(`${ORIGIN}/api/files?${new URLSearchParams({ page, name: 'yaris.bin' })}`, {
      method: 'POST',
      headers: { cookie: owner.cookie, 'content-type': 'application/octet-stream', 'content-length': String(2 * MB) },
      body,
      duplex: 'half',
    } as RequestInit);
    expect(rowAtPurge).toBe(1);
    expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([404, 'page_not_found']);
    expect(await count('SELECT COUNT(*) AS n FROM files WHERE page_id = ?', page)).toBe(0);
    expect(await chunksOf(page)).toBe(0);
    expect(await filesBytes()).toBe(bytesBefore);
    expect(await shardBytes()).toBe(shardBefore);
  });

  it('an upload to a page in the trash is refused before anything is reserved', async () => {
    const page = await pageFor([[owner, 'full']], 'Çöpe yükleme');
    await trash(owner, page);
    const res = await SELF.fetch(`${ORIGIN}/api/files?${new URLSearchParams({ page, name: 'x.bin' })}`, {
      method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/octet-stream' }, body: new Uint8Array(10),
    });
    expect(res.status).toBe(404);
    expect(await count('SELECT COUNT(*) AS n FROM files WHERE page_id = ?', page)).toBe(0);
  });
});

describe('fix round 1: relation values lose the deleted rows (PR8-R1 e)', () => {
  it('two databases and a one-way third: the button and the cron both take the ids out of other rows’ relations', async () => {
    const parent = await pageFor([[owner, 'full']], 'İlişkiler');
    const { id: dbA, rows: [a1] } = await dbWith(owner, parent, 'A', ['a1']);
    const { id: dbB, rows: [b1, b2, b3] } = await dbWith(owner, parent, 'B', ['b1', 'b2', 'b3']);
    const { id: dbC, rows: [c1] } = await dbWith(owner, parent, 'C', ['c1']);
    const sa = await schemaOps(owner, dbA, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: dbB }, two_way: true, partner_name: 'Geri' } }]);
    const sc = await schemaOps(owner, dbC, [{ op: 'add', property: { name: 'Tek yön', type: 'relation', config: { target: dbB } } }]);
    const sb = JSON.parse((await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(dbB).first('schema')) as string) as Schema;
    const bag = pid(sa, 'Bağ');
    const tek = pid(sc, 'Tek yön');
    expect((await send('PATCH', `/api/pages/${a1}/properties`, owner, { values: { [bag]: [b1, b2, b3] } })).status).toBe(200);
    expect((await send('PATCH', `/api/pages/${c1}/properties`, owner, { values: { [tek]: [b1, b2] } })).status).toBe(200);
    expect((await props(b1!))[pid(sb, 'Geri')]).toEqual([a1]);

    // The button.
    await trash(owner, b1!);
    expect((await purge(owner, b1!)).status).toBe(200);
    expect((await props(a1!))[bag]).toEqual([b2, b3]);
    expect((await props(c1!))[tek]).toEqual([b2]);
    // The rows read through the database say so too.
    const shownA = await json(await send('POST', `/api/databases/${dbA}/query`, owner, {}));
    expect(JSON.stringify(shownA)).not.toContain(b1);

    // The cron's 30-day purge.
    await trash(owner, b2!);
    await e.DB.prepare('UPDATE pages SET trashed_at = 1 WHERE id = ?').bind(b2).run();
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: '17 3 * * *' }), env as never);
    expect(await exists(b2!)).toBe(false);
    expect((await props(a1!))[bag]).toEqual([b3]);
    expect((await props(c1!))[tek]).toBeUndefined();
    // The cron also started the search backfill (migrations leave meta.backfill not done): it would
    // step every second over this file's thousands of pages, its alarms landing in later tests.
    await stopBackfill();
  });
});

describe('go-live fix: the relation cleanup of a purged row reads what names it, not every row of the related database (F23)', () => {
  it('a one-way relation from a 600-row database: the holder loses the id, and the cleanup reads far fewer rows than the database holds', async () => {
    const parent = await pageFor([[owner, 'full']], 'Dizin');
    const { id: dbB, rows: [b1, b2] } = await dbWith(owner, parent, 'Hedef', ['b1', 'b2']);
    const { id: dbC, rows: [c1] } = await dbWith(owner, parent, 'Büyük bağlı', ['c1']);
    const sc = await schemaOps(owner, dbC, [{ op: 'add', property: { name: 'Tek yön', type: 'relation', config: { target: dbB } } }]);
    const tek = pid(sc, 'Tek yön');
    const space = (await e.DB.prepare('SELECT space_kind, space_id, acl_id FROM pages WHERE id = ?').bind(dbC).first()) as { space_kind: string; space_id: string; acl_id: string };
    // 600 more rows of the related database, written by plain SQL as an import does: each names b2.
    await e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
       INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, props)
       SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
              ?1, 'database', 'row', ?2, ?3, ?4, 'Satır ' || i, 'satir ' || i, '', ?5, 1, ?5, 1, json_object(?6, json_array(?7)) FROM n`,
    ).bind(dbC, space.space_kind, space.space_id, space.acl_id, owner.id, tek, b2).run();
    expect((await send('PATCH', `/api/pages/${c1}/properties`, owner, { values: { [tek]: [b1, b2] } })).status).toBe(200);
    // The index follows the writes (insert by SQL, update through the API).
    expect(await count('SELECT COUNT(*) AS n FROM relation_refs WHERE to_id = ?', b2)).toBe(601);
    expect(await count('SELECT COUNT(*) AS n FROM relation_refs WHERE to_id = ?', b1)).toBe(1);

    await trash(owner, b1!);
    const counting = countingDb(e.DB);
    const res = await withDoDb(counting.db, () => purge(owner, b1!));
    expect(res.status).toBe(200);
    expect((await props(c1!))[tek]).toEqual([b2]);
    // The index lost the purged row's entries once the holder was rewritten; the 600 others keep b2.
    expect(await count('SELECT COUNT(*) AS n FROM relation_refs WHERE to_id = ?', b1)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM relation_refs WHERE to_id = ?', b2)).toBe(601);
    const scans = counting.statements().filter((st) => /json_each\(pages\.props\)|relation_refs/.test(st.sql));
    expect(scans.length).toBeGreaterThan(0);
    // Before the index this statement read every row of the 601-row database (~1,800 reads).
    expect(Math.max(...scans.map((st) => st.rowsRead))).toBeLessThan(60);
    // A row deleted for good leaves no entry as a holder either.
    await trash(owner, c1!);
    expect((await purge(owner, c1!)).status).toBe(200);
    expect(await count('SELECT COUNT(*) AS n FROM relation_refs WHERE from_id = ?', c1)).toBe(0);
  });
});

// ---- fix round 2 (re-review 1, ruling PR8-R2) ----

/** The Workspace DO's env, swapped for a test (its D1 binding is read on each use) and put back. */
async function withDoDb<T>(db: D1Database, run: () => Promise<T>): Promise<T> {
  const real = await runInDurableObject(workspaceStub(), (inst: Workspace) => (inst as unknown as { env: Env }).env);
  await runInDurableObject(workspaceStub(), (inst: Workspace) => void ((inst as unknown as { env: Env }).env = { ...real, DB: db }));
  try {
    return await run();
  } finally {
    await runInDurableObject(workspaceStub(), (inst: Workspace) => void ((inst as unknown as { env: Env }).env = real));
  }
}
/** A D1 binding whose relation-property read for the cleanup fails (as a D1 outage would), the rest real. */
function failingCleanupDb(real: D1Database, seen: { n: number }): D1Database {
  return new Proxy(real, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => {
        if (sql.includes("x.value ->> '$.config.target' IN (SELECT value FROM json_each(?1))")) {
          seen.n++;
          throw new Error('D1_ERROR: simulated outage');
        }
        return target.prepare(sql);
      };
      const v = Reflect.get(target, key);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}
/** Ends the search backfill a cron run started (meta.backfill 'done', no step due) and sets the DO's alarm from what is left. */
async function stopBackfill() {
  await e.DB.prepare(`UPDATE meta SET value = 'done' WHERE key = 'backfill'`).run();
  await runInDurableObject(workspaceStub(), async (inst: Workspace, state) => {
    await state.storage.delete(['backfill_at', 'backfill_tries']);
    await (inst as unknown as { schedule(): Promise<void> }).schedule();
  });
}
/** Runs the DO's alarm with the cleanup retry made due now. */
const cleanupRetryNow = () =>
  runInDurableObject(workspaceStub(), async (inst: Workspace, state) => {
    if ((await state.storage.get('purge_cleanup_at')) !== undefined) await state.storage.put('purge_cleanup_at', 0);
    await inst.alarm();
    return {
      pending: state.storage.sql.exec('SELECT COUNT(*) AS n FROM purge_cleanup').one().n as number,
      tries: (await state.storage.get<number>('purge_cleanup_tries')) ?? 0,
      at: (await state.storage.get<number>('purge_cleanup_at')) ?? null,
    };
  });

describe('fix round 2 (PR8-R2)', () => {
  it('the relation cleanup writes as the system: the purging member is not an editor of a related database they cannot see', async () => {
    const host = (await json(await send('POST', '/api/pages', owner, { parent: { kind: 'private', id: owner.id }, title: 'Sahibin tabloları' }))).page.id as string;
    const { id: dbB, rows: [b1] } = await dbWith(owner, host, 'Paylaşılan satırlar', ['b1']);
    const { id: dbA, rows: [a1] } = await dbWith(owner, host, 'Gizli tablo', ['a1']);
    const sa = await schemaOps(owner, dbA, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: dbB } } }]);
    expect((await send('PATCH', `/api/pages/${a1}/properties`, owner, { values: { [pid(sa, 'Bağ')]: [b1] } })).status).toBe(200);
    expect((await send('PUT', `/api/pages/${b1}/share`, owner, { principal: `u:${member.id}`, level: 'full' })).status).toBe(200);
    expect((await send('GET', `/api/pages/${dbA}`, member)).status).toBe(404);
    await snapshotNow();
    const seq = await count('SELECT COALESCE(MAX(seq), 0) AS n FROM changes');
    await trash(member, b1!);
    expect((await purge(member, b1!)).status).toBe(200);
    expect((await props(a1!))[pid(sa, 'Bağ')]).toBeUndefined();
    const rows = (await e.DB.prepare(`SELECT actor_id FROM changes WHERE seq > ?1 AND page_id = ?2`).bind(seq, dbA).all<{ actor_id: string }>()).results;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.actor_id === 'system')).toBe(true);
    const due = await runInDurableObject(workspaceStub(), (_i: Workspace, state) =>
      state.storage.sql.exec<{ actors: string }>('SELECT actors FROM snapshot_due WHERE db_id = ?', dbA).toArray()[0]?.actors ?? '[]');
    expect(JSON.parse(due)).not.toContain(member.id);
    await snapshotNow();
    const versions = (await json(await send('GET', `/api/pages/${dbA}/history`, owner))).versions as { actors: { id: string }[] }[];
    expect(versions.flatMap((v) => v.actors.map((a) => a.id))).not.toContain(member.id);
  });

  it('restoring a version with a relation the database has dropped since does not bring back the ids deleted for good', async () => {
    const parent = await pageFor([[owner, 'full']], 'Eski ilişki');
    const { id: dbB, rows: [b1, b2] } = await dbWith(owner, parent, 'Hedefler', ['b1', 'b2']);
    const { id: dbA, rows: [a1] } = await dbWith(owner, parent, 'Kaynak', ['a1']);
    const sa = await schemaOps(owner, dbA, [{ op: 'add', property: { name: 'Eski bağ', type: 'relation', config: { target: dbB } } }]);
    const old = pid(sa, 'Eski bağ');
    expect((await send('PATCH', `/api/pages/${a1}/properties`, owner, { values: { [old]: [b1, b2] } })).status).toBe(200);
    await snapshotNow();
    const vid = ((await json(await send('GET', `/api/pages/${dbA}/history`, owner))).versions as { id: string }[])[0]!.id;
    // The relation goes, then b1 is deleted for good: A has no relation to B now.
    await schemaOps(owner, dbA, [{ op: 'delete', id: old }]);
    await trash(owner, b1!);
    expect((await purge(owner, b1!)).status).toBe(200);
    const restored = await send('POST', `/api/pages/${dbA}/history/${vid}/restore`, owner, {});
    expect(restored.status).toBe(200);
    expect((await props(a1!))[old]).toEqual([b2]);
  });

  it('a cleanup larger than one D1 value is cut into parameters under the 2 MB limit, and every id leaves', async () => {
    const parent = await pageFor([[owner, 'full']], 'Büyük temizlik');
    const { id: dbB } = await dbWith(owner, parent, 'Silinenler', []);
    const { id: dbA, rows } = await dbWith(owner, parent, 'Tutanlar', Array.from({ length: 12 }, (_, i) => `t${i}`));
    const sa = await schemaOps(owner, dbA, [{ op: 'add', property: { name: 'Çok', type: 'relation', config: { target: dbB } } }]);
    const rel = pid(sa, 'Çok');
    // 20,000 purged ids (~780 KB as one list); 12 rows each name 1,500 of them and keep 2,000 live
    // ones (~80 KB of values left per row, ~0.95 MB of rewritten values in all).
    const gone = Array.from({ length: 20_000 }, () => crypto.randomUUID());
    const kept = rows.map(() => Array.from({ length: 2000 }, () => crypto.randomUUID()));
    await e.DB.batch(rows.map((id, i) => e.DB.prepare(`UPDATE pages SET props = ?2 WHERE id = ?1`).bind(id, JSON.stringify({ [rel]: [...gone.slice(i * 1500, i * 1500 + 1500), ...kept[i]!] }))));
    let largest = 0;
    const tracing = new Proxy(e.DB, {
      get(target, key) {
        if (key === 'prepare') return (sql: string) => {
          const st = target.prepare(sql);
          const bind = st.bind.bind(st);
          return Object.assign(st, {
            bind: (...v: unknown[]) => {
              for (const x of v) if (typeof x === 'string') largest = Math.max(largest, x.length);
              return bind(...v);
            },
          });
        };
        const v = Reflect.get(target, key);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const out = await withDoDb(tracing, () =>
      runInDurableObject(workspaceStub(), (inst: Workspace) => inst.purgedRows(gone.map((id) => ({ id, db: dbB })))));
    expect(out).toEqual({ databases: 1, pending: false });
    expect(largest).toBeGreaterThan(0);
    expect(largest).toBeLessThanOrEqual(PARAM_MAX_CHARS);
    for (const [i, id] of rows.entries()) expect((await props(id))[rel]).toEqual(kept[i]);
  });

  it('a failed cleanup stays pending and the alarm retries it with backoff; after 8 tries it waits for the next purge', async () => {
    const parent = await pageFor([[owner, 'full']], 'Yeniden dene');
    const { id: dbB, rows: [b1, b2] } = await dbWith(owner, parent, 'Hedef', ['b1', 'b2']);
    const { id: dbA, rows: [a1] } = await dbWith(owner, parent, 'Kaynak', ['a1']);
    const sa = await schemaOps(owner, dbA, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: dbB } } }]);
    const rel = pid(sa, 'Bağ');
    expect((await send('PATCH', `/api/pages/${a1}/properties`, owner, { values: { [rel]: [b1, b2] } })).status).toBe(200);
    const seen = { n: 0 };
    // No other timed job of the DO (a backfill step) may fire while the alarm is checked (CI flake, 2026-12-02).
    expect(await runInDurableObject(workspaceStub(), (_i: Workspace, st) => st.storage.get('backfill_at'))).toBeUndefined();
    await withDoDb(failingCleanupDb(e.DB, seen), async () => {
      await trash(owner, b1!);
      // The purge itself stands; only the cleanup waits.
      expect((await purge(owner, b1!)).status).toBe(200);
      expect(await exists(b1!)).toBe(false);
      expect(seen.n).toBe(1);
      expect((await props(a1!))[rel]).toEqual([b1, b2]);
      const before = Date.now();
      const first = await runInDurableObject(workspaceStub(), async (_i: Workspace, state) => ({
        tries: await state.storage.get<number>('purge_cleanup_tries'),
        at: (await state.storage.get<number>('purge_cleanup_at'))!,
        alarm: await state.storage.getAlarm(),
      }));
      expect(first.tries).toBe(1);
      // 30 s doubling: the first retry about a minute on.
      expect(first.at).toBeGreaterThan(before + 50_000);
      expect(first.alarm).not.toBeNull();
      expect(first.alarm!).toBeLessThanOrEqual(first.at);
      // Still failing: each due alarm tries once more, until the eighth gives up (no retry is due then).
      let state = { pending: 0, tries: 0, at: null as number | null };
      for (let i = 2; i <= 8; i++) {
        state = await cleanupRetryNow();
        expect(state.tries).toBe(i);
      }
      expect(state.pending).toBe(1);
      expect(state.at).toBeNull();
      expect(seen.n).toBe(8);
      // An alarm with nothing due does not try.
      await cleanupRetryNow();
      expect(seen.n).toBe(8);
    });
    // D1 is back; the retry that is due (here: forced) cleans it up.
    await runInDurableObject(workspaceStub(), (_i: Workspace, s) => s.storage.put('purge_cleanup_at', 0));
    const after = await cleanupRetryNow();
    expect(after).toEqual({ pending: 0, tries: 0, at: null });
    expect((await props(a1!))[rel]).toEqual([b2]);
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

// ---- Plan 5 tables (merge of PR #8 into plan-05-views) ----

const linkCount = (id: string) => count('SELECT COUNT(*) AS n FROM linked_views WHERE id = ?', id);
/** A linked view of `db` on page `host` (POST /api/linked-views): its id. */
async function linkOf(who: Who, host: string, db: string): Promise<string> {
  const res = await send('POST', '/api/linked-views', who, { host, block: crypto.randomUUID(), database: db });
  expect(res.status, JSON.stringify(await res.clone().json())).toBeLessThan(300);
  return (await json(res)).link.id as string;
}
const dbVersions = async (db: string) =>
  (await e.DB.prepare('SELECT version, views_version FROM databases WHERE page_id = ?').bind(db).first<{ version: number; views_version: number }>())!;

describe('Plan 5 tables: a permanent delete takes them too', () => {
  it('a host deleted for good takes the linked views it holds (a soft-deleted one too) and its inline database with its layout; links elsewhere stay', async () => {
    const source = await pageFor([[owner, 'full']], 'Bağ kaynağı');
    const { id: db } = await dbWith(owner, source, 'Gösterilen', ['s1']);
    const host = await pageFor([[owner, 'full']], 'Silinecek ev');
    const elsewhere = await pageFor([[owner, 'full']], 'Kalan ev');
    const onHost = await linkOf(owner, host, db);
    const softOnHost = await linkOf(owner, host, db);
    await e.DB.prepare('UPDATE linked_views SET deleted_at = ? WHERE id = ?').bind(Date.now(), softOnHost).run();
    const kept = await linkOf(owner, elsewhere, db);
    // An inline database in the host's body, with a row page layout.
    const made = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: host }, title: 'Satır içi', inline: true });
    expect(made.status).toBe(201);
    const inlineDb = (await json(made)).page.id as string;
    expect((await e.DB.prepare('SELECT inline FROM databases WHERE page_id = ?').bind(inlineDb).first('inline'))).toBe(1);
    const lay = await send('PATCH', `/api/databases/${inlineDb}/layout`, owner, { layout: {} });
    expect(lay.status).toBe(200);

    await trash(owner, host);
    expect((await purge(owner, host)).status).toBe(200);
    expect([await linkCount(onHost), await linkCount(softOnHost), await linkCount(kept)]).toEqual([0, 0, 1]);
    expect([await exists(host), await exists(inlineDb)]).toEqual([false, false]);
    expect(await count('SELECT COUNT(*) AS n FROM databases WHERE page_id = ?', inlineDb)).toBe(0);
    // The database shown elsewhere still reads through its link.
    expect((await send('GET', `/api/linked-views/${kept}?database=${db}`, owner)).status).toBe(200);
  });

  it('a database deleted for good takes the links that show it on pages that stay', async () => {
    const parent = await pageFor([[owner, 'full']], 'Silinecek tablo üstü');
    const { id: db } = await dbWith(owner, parent, 'Silinecek tablo', ['x']);
    const host = await pageFor([[owner, 'full']], 'Canlı ev');
    const shown = await linkOf(owner, host, db);
    await trash(owner, db);
    expect((await purge(owner, db)).status).toBe(200);
    expect(await linkCount(shown)).toBe(0);
    expect(await exists(host)).toBe(true);
  });

  it('rows deleted for good: their database’s version and views version stay, a related database moves once with its rows stamped (the row trigger stays off), and views keep reading', async () => {
    const parent = await pageFor([[owner, 'full']], 'Sürüm üstü');
    const { id: dbA, rows: [a1] } = await dbWith(owner, parent, 'Sürüm A', ['a1']);
    const { id: dbB, rows: [b1, b2] } = await dbWith(owner, parent, 'Sürüm B', ['b1', 'b2']);
    const sa = await schemaOps(owner, dbA, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: dbB } } }]);
    const bag = pid(sa, 'Bağ');
    expect((await send('PATCH', `/api/pages/${a1}/properties`, owner, { values: { [bag]: [b1, b2] } })).status).toBe(200);
    // A gallery view and a cover on the row (0019's trigger fires on `cover`): both written before the trash.
    const viewRes = await send('PATCH', `/api/databases/${dbB}/views`, owner, { ops: [{ op: 'add', view: { type: 'gallery', name: 'Galeri' } }] });
    expect(viewRes.status).toBe(200);
    const gallery = ((await json(viewRes)).views as { id: string; type: string }[]).find((v) => v.type === 'gallery')!;
    expect(gallery).toBeDefined();
    const beforeCover = (await dbVersions(dbB)).version;
    expect((await send('PATCH', `/api/pages/${b1}`, owner, { cover: 'color:red' })).status).toBe(200);
    expect((await dbVersions(dbB)).version).toBe(beforeCover + 1);
    await trash(owner, b1!);

    const beforeB = await dbVersions(dbB);
    const beforeA = await dbVersions(dbA);
    expect((await purge(owner, b1!)).status).toBe(200);
    // The purged row was already out of the DO's cache (trashed rows are dropped): nothing to bump.
    expect(await dbVersions(dbB)).toEqual(beforeB);
    // The relation cleanup moved A once and stamped its changed row with that version.
    const afterA = await dbVersions(dbA);
    expect(afterA).toEqual({ version: beforeA.version + 1, views_version: beforeA.views_version });
    expect(await e.DB.prepare('SELECT dbv FROM pages WHERE id = ?').bind(a1).first('dbv')).toBe(afterA.version);
    expect((await props(a1!))[bag]).toEqual([b2]);
    // Both databases keep reading through the DO, the gallery view included.
    const qB = await send('POST', `/api/databases/${dbB}/query`, owner, { view_id: gallery.id });
    expect(qB.status).toBe(200);
    expect(((await json(qB)).rows as { id: string }[]).map((r) => r.id)).toEqual([b2]);
    const qA = await send('POST', `/api/databases/${dbA}/query`, owner, {});
    expect(qA.status).toBe(200);
    expect(JSON.stringify(await json(qA))).not.toContain(b1);
  });
});
