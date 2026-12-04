import { env, runInDurableObject, SELF } from 'cloudflare:test';
import type { Level, Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import type { Workspace } from '../src/databases/workspace-do';
import { connectLive, dbHelpers, json, ops, pid, query, refusal, rows } from './db-helpers';
import { aclInvariantViolations, bootstrapOwner, countingDb, createTeamspace, mintToken, newUser, ORIGIN, send, type Who } from './helpers';
import { ok as mcpOk, refused as mcpRefused, rpc } from './mcp-helpers';
import { until } from './room-client';

// Pages into rows and rows into pages (Plan 7 Task 4b, as Notion): POST /api/pages/:id/move under a
// database makes the page a row of it; a row moved under a page, a teamspace or a private section
// becomes a page. The page keeps its id, body, comments, history, sub-pages and own shares.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@satirlar.test');
  ali = await newUser(owner, 'ali@satirlar.test', 'member');
  bea = await newUser(owner, 'bea@satirlar.test', 'member');
  can = await newUser(owner, 'can@satirlar.test', 'member');
  ts = await createTeamspace(owner, 'Satır alanı', 'closed');
});

const { newDb, pageFor } = dbHelpers(() => ({ owner, teamspace: ts }));

const move = (who: Who, id: string, parent: unknown, after?: string | null) =>
  send('POST', `/api/pages/${id}/move`, who, after === undefined ? { parent } : { parent, after });
const under = (id: string) => ({ kind: 'page', id });
async function moved(who: Who, id: string, parent: unknown, after?: string | null) {
  const res = await move(who, id, parent, after);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await json(res)).page as Record<string, any>;
}
async function newPage(who: Who, parent: string, title: string): Promise<string> {
  const res = await send('POST', '/api/pages', who, { parent: under(parent), title });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await json(res)).page.id as string;
}
const stored = (id: string) =>
  e.DB.prepare(
    `SELECT id, kind, parent_id, parent_kind, title, props, search_props, unique_num, acl_id, perm_custom, under_row, content_md, position, space_id FROM pages WHERE id = ?`,
  ).bind(id).first<Record<string, any>>();
const treeIds = async (who: Who) => ((await json(await send('GET', '/api/tree', who))).pages as { id: string }[]).map((p) => p.id);
const titles = async (who: Who, db: string) => (await query(who, db)).rows.map((r) => r.title);
const top = async () => (await e.DB.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM changes').first<number>('s'))!;
const changesSince = async (seq: number) =>
  (await e.DB.prepare('SELECT page_id, kind FROM changes WHERE seq > ? ORDER BY seq').bind(seq).all<{ page_id: string; kind: string }>()).results;
const schemaOf = async (db: string) => JSON.parse((await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(db).first<string>('schema'))!) as Schema;
const propsOf = async (id: string) => JSON.parse((await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(id).first<string>('props')) ?? '{}') as Record<string, unknown>;
async function ownAcl(id: string, grants: [Who, Level][]): Promise<void> {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}
const workspaceStub = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));

describe('a page moved into a database becomes its row', () => {
  it('keeps its id, title, body, comments, sub-pages and own shares; starts with the defaults and the next unique id', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'edit']], 'Kaynaklar');
    // Can sees the database, Bea does not.
    const { id: db, schema } = await newDb(ali, 'Görevler', [{ name: 'Durum', type: 'status' }, { name: 'No', type: 'unique_id', config: { prefix: 'GRV' } }, { name: 'Not', type: 'rich_text' }], [[can, 'view']]);
    const [first] = await rows(ali, db, [{ title: 'Var olan' }]);
    const page = await newPage(ali, parent, 'Bir sayfa');
    const sub = await newPage(ali, page, 'Alt sayfa');
    await e.DB.prepare(
      `INSERT INTO comments (id, page_id, thread_id, author_id, body, created_at) VALUES (?1, ?2, ?1, ?3, '[]', 1)`,
    ).bind(crypto.randomUUID(), page, ali.id).run();
    // Its own share: kept as a row's own permissions.
    const shared = await newPage(ali, parent, 'Paylaşılmış sayfa');
    await ownAcl(shared, [[ali, 'full'], [bea, 'view']]);
    expect(await treeIds(ali)).toContain(page);
    // The body as the room copied it (the sub-page's block): the move leaves it as it is.
    await until(async () => ((await stored(page))!.content_md ?? '').includes(sub));
    const body = (await stored(page))!.content_md as string;
    const since = await top();

    const out = await moved(ali, page, under(db));
    expect(out).toMatchObject({ id: page, kind: 'row', parent_id: db, title: 'Bir sayfa' });
    const row = (await stored(page))!;
    const durum = schema.properties.find((p) => p.name === 'Durum') as { id: string; config: { default: string } };
    expect(row).toMatchObject({ kind: 'row', parent_kind: 'database', parent_id: db, content_md: body, unique_num: 2, under_row: 0 });
    expect(JSON.parse(row.props)).toEqual({ [durum.id]: durum.config.default });
    // Its search text is what a new row's is (rows.ts createRows).
    expect(row.search_props).toBe((await stored(first.id))!.search_props);
    // It inherits the database's access, as every row.
    expect(row.acl_id).toBe((await e.DB.prepare('SELECT acl_id FROM pages WHERE id = ?').bind(db).first('acl_id')));
    expect(await e.DB.prepare('SELECT next_unique_id FROM databases WHERE page_id = ?').bind(db).first('next_unique_id')).toBe(3);
    // The sub-page stays under it, now below a row (out of the sidebar).
    expect(await stored(sub)).toMatchObject({ parent_id: page, parent_kind: 'page', under_row: 1 });
    expect(await treeIds(ali)).not.toContain(page);
    expect(await treeIds(ali)).not.toContain(sub);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM comments WHERE page_id = ?').bind(page).first('n')).toBe(1);
    // The database's rows: the new one last, with its values as a row's.
    const q = await query(ali, db);
    expect(q.rows.map((r) => r.title)).toEqual(['Var olan', 'Bir sayfa']);
    expect(q.rows[1]).toMatchObject({ id: page, unique_id: 'GRV-2' });
    expect(q.rows[1].position > first.position).toBe(true);
    // The change log: the page moved (the sidebar refetches) and the database's rows changed.
    const log = await changesSince(since);
    expect(log).toContainEqual({ page_id: page, kind: 'move' });
    expect(log).toContainEqual({ page_id: db, kind: 'row' });

    // A page with its own permissions keeps them as a row.
    await moved(ali, shared, under(db));
    expect(await stored(shared)).toMatchObject({ kind: 'row', acl_id: `c:${shared}`, perm_custom: 1 });
    // Its own share stays its only one: Can, who reads the database, does not get the row; Bea, granted on it, reads it.
    expect(await titles(can, db)).toEqual(['Var olan', 'Bir sayfa']);
    expect(await titles(ali, db)).toEqual(['Var olan', 'Bir sayfa', 'Paylaşılmış sayfa']);
    expect((await send('GET', `/api/pages/${shared}`, can)).status).toBe(404);
    expect((await send('GET', `/api/pages/${shared}`, bea)).status).toBe(200);
    expect(await aclInvariantViolations()).toEqual([]);
  });

  it('lands after a row the mover names; a page that is not a row target is refused as before', async () => {
    const { id: db } = await newDb(ali, 'Sıralı');
    const [a, b] = await rows(ali, db, [{ title: 'A' }, { title: 'B' }]);
    const parent = await pageFor([[ali, 'full']], 'Sıra kaynağı');
    const page = await newPage(ali, parent, 'Araya');
    expect(await refusal(await move(ali, page, under(db), crypto.randomUUID()))).toEqual({ status: 400, code: 'invalid_position' });
    await moved(ali, page, under(db), a.id);
    expect(await titles(ali, db)).toEqual(['A', 'Araya', 'B']);
    void b;
    // A page under itself stays a cycle.
    const inner = await newDb(ali, 'İç', [], [], { parent: page });
    expect(await refusal(await move(ali, page, under(inner.id)))).toEqual({ status: 409, code: 'move_cycle' });
  });

  it('a database moved into a database goes under a new row named after it, with its rows', async () => {
    const parent = await pageFor([[ali, 'full']], 'Veritabanları');
    const { id: target } = await newDb(ali, 'Hedef', [{ name: 'No', type: 'unique_id' }], [], { parent });
    const { id: inner } = await newDb(ali, 'Taşınan tablo', [], [], { parent });
    await rows(ali, inner, [{ title: 'iç satır' }]);
    const out = await moved(ali, inner, under(target));
    expect(out).toMatchObject({ id: inner, kind: 'database' });
    const db = (await stored(inner))!;
    const wrapper = (await stored(db.parent_id))!;
    expect(wrapper).toMatchObject({ kind: 'row', parent_id: target, title: 'Taşınan tablo', unique_num: 1 });
    expect(db).toMatchObject({ parent_kind: 'page', under_row: 1 });
    expect(await titles(ali, target)).toEqual(['Taşınan tablo']);
    expect(await titles(ali, inner)).toEqual(['iç satır']);
    expect(await treeIds(ali)).not.toContain(inner);
  });

  it('a page holding an inline database moves with it', async () => {
    const parent = await pageFor([[ali, 'full']], 'Satır içi');
    const { id: target } = await newDb(ali, 'Hedef 2', [], [], { parent });
    const page = await newPage(ali, parent, 'İçinde tablo olan');
    const { id: inline } = await newDb(ali, 'Satır içi tablo', [], [], { parent: page });
    const [r] = await rows(ali, inline, [{ title: 'r' }]);
    await moved(ali, page, under(target));
    expect(await stored(inline)).toMatchObject({ parent_id: page, under_row: 1 });
    expect(await stored(r.id)).toMatchObject({ parent_id: inline, under_row: 1 });
    expect(await titles(ali, inline)).toEqual(['r']);
  });

  it('needs full on the page and edit on the database; a hidden database is missing', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'full']], 'İzinler');
    const { id: viewOnly } = await newDb(ali, 'Salt okunur', [], [[bea, 'view']]);
    const { id: hidden } = await newDb(ali, 'Gizli', []);
    const { id: open } = await newDb(ali, 'Açık', [], [[bea, 'edit']]);
    const page = await newPage(bea, parent, 'Bea sayfası');
    expect(await refusal(await move(bea, page, under(viewOnly)))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await move(bea, page, under(hidden)))).toEqual({ status: 404, code: 'page_not_found' });
    // `edit` on the page only: moving needs full.
    const aliPage = await newPage(ali, parent, 'Ali sayfası');
    await ownAcl(aliPage, [[ali, 'full'], [bea, 'edit']]);
    expect(await refusal(await move(bea, aliPage, under(open)))).toEqual({ status: 403, code: 'forbidden' });
    expect((await stored(page))!.kind).toBe('page');
    await moved(bea, page, under(open));
  });

  it('live: the database socket hears of the new row', async () => {
    const parent = await pageFor([[ali, 'full']], 'Canlı');
    const { id: db } = await newDb(ali, 'Canlı tablo', [], [], { parent });
    const live = await connectLive(db, ali);
    try {
      const page = await newPage(ali, parent, 'Gelen');
      await moved(ali, page, under(db));
      await until(() => live.messages.some((m) => m.t === 'changed' && m.db === db));
    } finally {
      live.close();
    }
  });
});

describe('a row moved out of its database becomes a page', () => {
  it('drops its values, keeps its title and body; other rows’ relations and rollups lose it', async () => {
    const parent = await pageFor([[ali, 'full']], 'Çıkış');
    const { id: a } = await newDb(ali, 'Projeler', [{ name: 'Puan', type: 'number' }], [], { parent });
    const { id: b } = await newDb(ali, 'Görevler B', [], [], { parent });
    const sa = await ops(ali, a, [{ op: 'add', property: { name: 'Görevler', type: 'relation', config: { target: b }, two_way: true, partner_name: 'Proje' } }]);
    const sb = await schemaOf(b);
    const sb2 = await ops(ali, b, [{ op: 'add', property: { name: 'Proje sayısı', type: 'rollup', config: { relation: pid(sb, 'Proje'), target: 'title', function: 'count' } } }]);
    const [p1] = await rows(ali, a, [{ title: 'p1', values: { [pid(sa, 'Puan')]: 5 } }]);
    const [t1] = await rows(ali, b, [{ title: 't1' }]);
    expect((await send('PATCH', `/api/pages/${t1.id}/properties`, ali, { values: { [pid(sb, 'Proje')]: [p1.id] } })).status).toBe(200);
    expect((await propsOf(p1.id))[pid(sa, 'Görevler')]).toEqual([t1.id]);
    await e.DB.prepare(`UPDATE pages SET content_md = 'Proje gövdesi' WHERE id = ?`).bind(p1.id).run();
    const since = await top();

    const out = await moved(ali, p1.id, under(parent));
    expect(out).toMatchObject({ id: p1.id, kind: 'page', parent_id: parent, title: 'p1' });
    expect(await stored(p1.id)).toMatchObject({ kind: 'page', parent_kind: 'page', props: null, search_props: null, unique_num: null, content_md: 'Proje gövdesi' });
    expect(await titles(ali, a)).toEqual([]);
    expect(await treeIds(ali)).toContain(p1.id);
    // The relation naming it is gone from the other side, and the rollup counts it no more.
    await until(async () => (await propsOf(t1.id))[pid(sb, 'Proje')] === undefined);
    const tq = await query(ali, b);
    expect(tq.rows[0].values[pid(sb2, 'Proje sayısı')]).toEqual({ t: 'number', v: 0 });
    const log = await changesSince(since);
    expect(log).toContainEqual({ page_id: p1.id, kind: 'move' });
    expect(log).toContainEqual({ page_id: a, kind: 'row' });
    expect(await aclInvariantViolations()).toEqual([]);
  });

  it('its sub-pages come into the sidebar with it; it can go back in as a new row', async () => {
    const parent = await pageFor([[ali, 'full']], 'Geri dönüş');
    const { id: db } = await newDb(ali, 'Liste', [{ name: 'Not', type: 'rich_text' }], [], { parent });
    const [r] = await rows(ali, db, [{ title: 'Satır', values: {} }]);
    const sub = await newPage(ali, r.id, 'Satırın alt sayfası');
    expect(await stored(sub)).toMatchObject({ under_row: 1 });
    await moved(ali, r.id, { kind: 'private', id: ali.id });
    expect(await stored(r.id)).toMatchObject({ kind: 'page', parent_kind: 'private', under_row: 0 });
    expect(await stored(sub)).toMatchObject({ under_row: 0 });
    expect(await treeIds(ali)).toEqual(expect.arrayContaining([r.id, sub]));
    await moved(ali, r.id, under(db));
    expect(await titles(ali, db)).toEqual(['Satır']);
    expect(await stored(sub)).toMatchObject({ under_row: 1 });
  });

  it('a row moved into another database becomes its row with fresh values', async () => {
    const parent = await pageFor([[ali, 'full']], 'Satırdan satıra');
    const { id: a } = await newDb(ali, 'Kaynak', [{ name: 'Sayı', type: 'number' }], [], { parent });
    const { id: b, schema: sb } = await newDb(ali, 'Varış', [{ name: 'Durum', type: 'status' }], [], { parent });
    const sa = await schemaOf(a);
    const [r] = await rows(ali, a, [{ title: 'gezgin', values: { [pid(sa, 'Sayı')]: 7 } }]);
    await moved(ali, r.id, under(b));
    expect(await titles(ali, a)).toEqual([]);
    expect(await titles(ali, b)).toEqual(['gezgin']);
    const durum = sb.properties[1] as unknown as { id: string; config: { default: string } };
    expect(await propsOf(r.id)).toEqual({ [durum.id]: durum.config.default });
    // Into its own database: nothing changes.
    const before = await stored(r.id);
    await moved(ali, r.id, under(b));
    expect(await stored(r.id)).toEqual(before);
  });

  it('needs edit on its database; a template stays in it', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'full']], 'Şablonlu');
    const { id: db } = await newDb(ali, 'Kilitli kaynak', [], [[bea, 'view']]);
    const [r] = await rows(ali, db, [{ title: 'kendi izni' }]);
    // Bea has full on the row through its own permissions, but only view on the database.
    await ownAcl(r.id, [[ali, 'full'], [bea, 'full']]);
    expect(await refusal(await move(bea, r.id, under(parent)))).toEqual({ status: 403, code: 'forbidden' });
    const tpl = await send('POST', `/api/databases/${db}/templates`, ali, { title: 'Şablon' });
    expect(tpl.status, await tpl.clone().text()).toBe(201);
    const tplId = (await json(tpl)).template.id as string;
    expect(await refusal(await move(ali, tplId, under(parent)))).toEqual({ status: 400, code: 'template_not_movable' });
  });

  it('costs a small, fixed number of D1 writes in the DO for one page', async () => {
    const parent = await pageFor([[ali, 'full']], 'Maliyet');
    const { id: db } = await newDb(ali, 'Maliyet tablosu', [{ name: 'Durum', type: 'status' }], [], { parent });
    const page = await newPage(ali, parent, 'Tek sayfa');
    const counted = countingDb(e.DB);
    const real = await runInDurableObject(workspaceStub(), (inst: Workspace) => (inst as unknown as { env: Env }).env);
    await runInDurableObject(workspaceStub(), (inst: Workspace) => void ((inst as unknown as { env: Env }).env = { ...real, DB: counted.db }));
    try {
      await moved(ali, page, under(db));
    } finally {
      await runInDurableObject(workspaceStub(), (inst: Workspace) => void ((inst as unknown as { env: Env }).env = real));
    }
    // The row update (with its FTS and trigger writes), the ACL update, the change rows and meta.seq.
    // Measured: 13 rows written, 4 D1 calls (the cache, the move's read and write batches, the recompute).
    expect(counted.rowsWritten()).toBeLessThanOrEqual(20);
    expect(counted.calls()).toBeLessThanOrEqual(6);
  });
});

describe('/v1 and MCP', () => {
  const v1 = (method: string, path: string, token: string, body?: unknown) =>
    SELF.fetch(ORIGIN + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  it('PATCH /v1/pages/:id with a data source parent makes a row; a hidden data source is missing', async () => {
    const token = await mintToken(ali);
    const parent = await pageFor([[ali, 'full']], 'v1 kaynak');
    const { id: db } = await newDb(ali, 'v1 tablo', [], [], { parent });
    const { id: hidden } = await newDb(owner, 'Ali görmez');
    const page = await newPage(ali, parent, 'v1 sayfası');
    const res = await v1('PATCH', `/v1/pages/${page}`, token, { parent: { data_source_id: db } });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await json(res)).parent).toMatchObject({ type: 'data_source_id', data_source_id: db });
    expect(await titles(ali, db)).toEqual(['v1 sayfası']);
    const other = await newPage(ali, parent, 'v1 ikinci');
    const miss = await v1('PATCH', `/v1/pages/${other}`, token, { parent: { database_id: hidden } });
    expect(miss.status).toBe(404);
    expect((await stored(other))!.kind).toBe('page');
  });

  it('MCP move-pages takes a database parent, and moves rows out', async () => {
    const token = await mintToken(ali);
    const parent = await pageFor([[ali, 'full']], 'MCP kaynak');
    const { id: db } = await newDb(ali, 'MCP tablo', [], [], { parent });
    const a = await newPage(ali, parent, 'MCP a');
    const b = await newPage(ali, parent, 'MCP b');
    const out = await mcpOk(token, 'move-pages', { ids: [a, b], parent: { type: 'database', id: db } });
    expect(out.pages.map((p: { id: string }) => p.id)).toEqual([a, b]);
    expect(await titles(ali, db)).toEqual(['MCP a', 'MCP b']);
    await mcpOk(token, 'move-pages', { ids: [a], parent: { type: 'page', id: parent } });
    expect(await titles(ali, db)).toEqual(['MCP b']);
    expect((await stored(a))!.kind).toBe('page');
    expect(await mcpRefused(token, 'move-pages', { ids: [a], parent: { type: 'database', id: crypto.randomUUID() } })).toBe('page_not_found');
    // The parent's type is the contract: a database named as a page, or a page named as a database, is refused (review 6).
    expect(await mcpRefused(token, 'move-pages', { ids: [a], parent: { type: 'page', id: db } })).toBe('invalid_parent');
    expect(await mcpRefused(token, 'move-pages', { ids: [b], parent: { type: 'database', id: parent } })).toBe('invalid_parent');
    expect((await stored(a))!.kind).toBe('page');
    expect((await stored(b))!).toMatchObject({ kind: 'row', parent_id: db });
    // Moving a row out drops its values: the tool says it is destructive (review 5).
    const listed = await rpc(token, 'tools/list');
    expect(listed.body.result.tools.find((t: { name: string }) => t.name === 'move-pages').annotations.destructiveHint).toBe(true);
    // Templates do not exist for an agent (P7-R68): neither moved out nor named.
    const tpl = (await json(await send('POST', `/api/databases/${db}/templates`, ali, { title: 'MCP şablonu' }))).template.id as string;
    expect(await mcpRefused(token, 'move-pages', { ids: [tpl], parent: { type: 'page', id: parent } })).toBe('page_not_found');
    expect((await stored(tpl))!.kind).toBe('row');
  });
});

// ---- review round 1 (P7-R97) ----

const ws = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
/** Makes every due database version due now and runs the DO's alarm work. */
const snapshotNow = () =>
  runInDurableObject(ws(), async (inst: Workspace, state) => {
    state.storage.sql.exec('UPDATE snapshot_due SET first_at = 0, last_at = 0');
    await inst.alarm();
  });
async function lastVersion(db: string): Promise<string> {
  const res = await send('GET', `/api/pages/${db}/history`, ali);
  expect(res.status).toBe(200);
  return ((await json(res)).versions as { id: string }[])[0]!.id;
}
async function upload(page: string): Promise<string> {
  const up = await SELF.fetch(`${ORIGIN}/api/files?page=${page}&name=a.bin`, {
    method: 'POST', headers: { cookie: ali.cookie, 'content-type': 'application/octet-stream' }, body: new Uint8Array([7, 8, 9]),
  });
  expect(up.status).toBe(201);
  return ((await up.json()) as { file: { url: string } }).file.url;
}
const fileBytes = async (url: string) => {
  const got = await SELF.fetch(ORIGIN + url, { headers: { cookie: ali.cookie } });
  return got.status === 200 ? [...new Uint8Array(await got.arrayBuffer())] : got.status;
};

describe('a database version restore after a row left (P7-R97)', () => {
  for (const where of ['a page', 'another database'] as const) {
    it(`never touches a row that became ${where}: no room reset, no file delete, no 500`, async () => {
      const parent = await pageFor([[ali, 'full']], `Sürüm ${where}`);
      const { id: db, schema } = await newDb(ali, 'Sürümlü', [{ name: 'Sayı', type: 'number' }], [], { parent });
      const { id: other } = await newDb(ali, 'Öteki', [], [], { parent });
      const [x, y] = await rows(ali, db, [{ title: 'Giden', values: { [pid(schema, 'Sayı')]: 1 } }, { title: 'Kalan' }]);
      expect((await send('PUT', `/api/pages/${x.id}/content`, ali, { mode: 'replace', markdown: 'Gidenin gövdesi' })).status).toBe(200);
      const url = await upload(x.id);
      await snapshotNow();
      const v = await lastVersion(db);
      await moved(ali, x.id, under(where === 'a page' ? parent : other));
      const before = await stored(x.id);

      const res = await send('POST', `/api/pages/${db}/history/${v}/restore`, ali, {});
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await json(res)).toMatchObject({ left: 1, recreated: 0 });
      expect(await stored(x.id)).toEqual(before);
      expect(before!.content_md).toContain('Gidenin gövdesi');
      expect(await fileBytes(url)).toEqual([7, 8, 9]);
      expect(await titles(ali, db)).toEqual(['Kalan']);
      // The version's preview leaves it out too.
      const preview = await json(await send('GET', `/api/pages/${db}/history/${v}`, ali));
      expect(preview.rows.map((r: { id: string }) => r.id)).toEqual([y.id]);
    });
  }

  it('a row that left and came back is restored as any row of the database (round 2)', async () => {
    const parent = await pageFor([[ali, 'full']], 'Dönen satır');
    const { id: db, schema } = await newDb(ali, 'Dönülen', [{ name: 'Sayı', type: 'number' }], [], { parent });
    const n = pid(schema, 'Sayı');
    const [x] = await rows(ali, db, [{ title: 'Dönen', values: { [n]: 5 } }]);
    await snapshotNow();
    const v = await lastVersion(db);
    await moved(ali, x.id, under(parent));
    await moved(ali, x.id, under(db));
    expect(await propsOf(x.id)).toEqual({});
    const res = await send('POST', `/api/pages/${db}/history/${v}/restore`, ali, {});
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await json(res)).toMatchObject({ restored: 1, left: 0, recreated: 0 });
    expect(await propsOf(x.id)).toEqual({ [n]: 5 });
    expect(await stored(x.id)).toMatchObject({ kind: 'row', parent_id: db });
  });

  for (const where of ['a page', 'another database'] as const) {
    it(`a row that left as ${where} and was then trashed stays left and in the trash (round 2)`, async () => {
      const parent = await pageFor([[ali, 'full']], `Çöpe giden ${where}`);
      const { id: db } = await newDb(ali, 'Çöpün kaynağı', [], [], { parent });
      const { id: other } = await newDb(ali, 'Çöpün varışı', [], [], { parent });
      const [x] = await rows(ali, db, [{ title: 'Giden çöp' }, { title: 'Kalan' }]);
      const url = await upload(x.id);
      await snapshotNow();
      const v = await lastVersion(db);
      await moved(ali, x.id, under(where === 'a page' ? parent : other));
      expect((await send('DELETE', `/api/pages/${x.id}`, ali)).status).toBe(200);
      const before = await stored(x.id);
      const res = await send('POST', `/api/pages/${db}/history/${v}/restore`, ali, {});
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await json(res)).toMatchObject({ left: 1, recreated: 0 });
      expect(await stored(x.id)).toEqual(before);
      expect((await e.DB.prepare('SELECT trashed_at FROM pages WHERE id = ?').bind(x.id).first('trashed_at'))).not.toBeNull();
      expect(await fileBytes(url)).toEqual([7, 8, 9]);
    });
  }

  it('restoring the database a row moved into leaves it where it is now (round 2)', async () => {
    const parent = await pageFor([[ali, 'full']], 'Varışın sürümü');
    const { id: a } = await newDb(ali, 'Çıkış A', [], [], { parent });
    const { id: b } = await newDb(ali, 'Varış B', [], [], { parent });
    const [x] = await rows(ali, a, [{ title: 'A’dan B’ye' }]);
    await moved(ali, x.id, under(b));
    await snapshotNow();
    const vb = await lastVersion(b);
    // Back to A: B's version holds x, which is A's row now.
    await moved(ali, x.id, under(a));
    const url = await upload(x.id);
    const before = await stored(x.id);
    const res = await send('POST', `/api/pages/${b}/history/${vb}/restore`, ali, {});
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await json(res)).toMatchObject({ left: 1, recreated: 0 });
    expect(await stored(x.id)).toEqual(before);
    expect(await titles(ali, a)).toEqual(['A’dan B’ye']);
    expect(await titles(ali, b)).toEqual([]);
    expect(await fileBytes(url)).toEqual([7, 8, 9]);
  });

  it('a related database’s restore never puts the left row back in a relation (P7-R97 3)', async () => {
    const parent = await pageFor([[ali, 'full']], 'İlişki sürümü');
    const { id: a } = await newDb(ali, 'A sürüm', [], [], { parent });
    const { id: b } = await newDb(ali, 'B sürüm', [], [], { parent });
    const sa = await ops(ali, a, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: b }, two_way: true, partner_name: 'Geri' } }]);
    const [r] = await rows(ali, a, [{ title: 'r' }]);
    const [x, keep] = await rows(ali, b, [{ title: 'x' }, { title: 'kalan' }]);
    expect((await send('PATCH', `/api/pages/${r.id}/properties`, ali, { values: { [pid(sa, 'Bağ')]: [x.id, keep.id] } })).status).toBe(200);
    await snapshotNow();
    const v = await lastVersion(a);
    await moved(ali, x.id, under(parent));
    await until(async () => JSON.stringify((await propsOf(r.id))[pid(sa, 'Bağ')]) === JSON.stringify([keep.id]));
    expect((await send('PATCH', `/api/pages/${r.id}/properties`, ali, { values: { [pid(sa, 'Bağ')]: [] } })).status).toBe(200);
    const res = await send('POST', `/api/pages/${a}/history/${v}/restore`, ali, {});
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await propsOf(r.id))[pid(sa, 'Bağ')]).toEqual([keep.id]);
    expect(await stored(x.id)).toMatchObject({ kind: 'page', props: null });
  });
});

describe('the move-out cleanup (P7-R97 4)', () => {
  it('a retried cleanup removes only the relations that named the row when it left', async () => {
    const parent = await pageFor([[ali, 'full']], 'Yeniden deneme');
    const { id: a } = await newDb(ali, 'Bağlayan', [], [], { parent });
    const { id: b } = await newDb(ali, 'Bağlanan', [], [], { parent });
    const sa = await ops(ali, a, [{ op: 'add', property: { name: 'Hedef', type: 'relation', config: { target: b } } }]);
    const bag = pid(sa, 'Hedef');
    const [r1, r2] = await rows(ali, a, [{ title: 'r1' }, { title: 'r2' }]);
    const [x] = await rows(ali, b, [{ title: 'x' }]);
    expect((await send('PATCH', `/api/pages/${r1.id}/properties`, ali, { values: { [bag]: [x.id] } })).status).toBe(200);
    // The cleanup's write fails once: it stays pending for the alarm.
    const real = await runInDurableObject(ws(), (inst: Workspace) => (inst as unknown as { env: Env }).env);
    const failing = new Proxy(real.DB, {
      get(t, k) {
        if (k === 'prepare') return (sql: string) => {
          if (sql.includes('UPDATE pages SET props = (SELECT u.value FROM json_each(?1) u')) throw new Error('D1_ERROR: simulated outage');
          return t.prepare(sql);
        };
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    await runInDurableObject(ws(), (inst: Workspace) => void ((inst as unknown as { env: Env }).env = { ...real, DB: failing as D1Database }));
    try {
      await moved(ali, x.id, under(parent));
    } finally {
      await runInDurableObject(ws(), (inst: Workspace) => void ((inst as unknown as { env: Env }).env = real));
    }
    expect((await propsOf(r1.id))[bag]).toEqual([x.id]);
    // It comes back and r2 links it; then the retry runs.
    await moved(ali, x.id, under(b));
    expect((await send('PATCH', `/api/pages/${r2.id}/properties`, ali, { values: { [bag]: [x.id] } })).status).toBe(200);
    await runInDurableObject(ws(), async (inst: Workspace, state) => {
      await state.storage.put('purge_cleanup_at', 0);
      await inst.alarm();
    });
    expect((await propsOf(r2.id))[bag]).toEqual([x.id]);
  });
});

describe('the change log names a row that left (P7-R97 9)', () => {
  it('rows=1 gets a `left` entry for the row: with its id for a reader who sees it, as "" for one who does not', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'view']], 'Ayrılan');
    const { id: db } = await newDb(ali, 'Kaynak tablo', [], [], { parent });
    const [x, z] = await rows(ali, db, [{ title: 'görünen' }, { title: 'gizlenen' }]);
    const since = await top();
    await moved(ali, x.id, under(parent));
    await moved(ali, z.id, { kind: 'private', id: ali.id });
    const poll = async (who: Who) => (await json(await send('GET', `/api/changes?since=${since}&rows=1`, who))).changes as { page_id: string; kind: string }[];
    const forBea = (await poll(bea)).filter((c) => c.kind === 'left');
    expect(forBea).toEqual([expect.objectContaining({ page_id: x.id, kind: 'left' }), expect.objectContaining({ page_id: '', kind: 'left' })]);
    expect((await poll(ali)).filter((c) => c.kind === 'left').map((c) => c.page_id)).toEqual([x.id, z.id]);
  });

  it('a row moved into another database: the `left` entry names the source it left (`ds`) and the one it is in (`to_ds`) (round 2)', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'view']], 'Satırdan satıra günlük');
    const { id: a } = await newDb(ali, 'Eski kaynak', [], [], { parent });
    const { id: b } = await newDb(ali, 'Yeni kaynak', [], [], { parent });
    const { id: hidden } = await newDb(ali, 'Beanın görmediği');
    const [x, y] = await rows(ali, a, [{ title: 'gezen' }, { title: 'saklanan' }]);
    const since = await top();
    await moved(ali, x.id, under(b));
    await moved(ali, y.id, under(hidden));
    const poll = async (who: Who) => ((await json(await send('GET', `/api/changes?since=${since}&rows=1`, who))).changes as Record<string, unknown>[]).filter((c) => c.kind === 'left');
    // Bea sees A and B: x left A for B; y left A for a database she cannot see (no id, no to_ds).
    expect(await poll(bea)).toEqual([
      { seq: expect.any(Number), page_id: x.id, kind: 'left', ds: a, to_ds: b },
      { seq: expect.any(Number), page_id: '', kind: 'left', ds: a },
    ]);
    expect((await poll(ali)).map((c) => [c.page_id, c.ds, c.to_ds])).toEqual([[x.id, a, b], [y.id, a, hidden]]);
    // The default poll names no data source and no database id in its kind.
    const plain = (await json(await send('GET', `/api/changes?since=${since}`, ali))).changes as Record<string, unknown>[];
    expect(plain.filter((c) => c.kind === 'left')).toEqual([
      { seq: expect.any(Number), page_id: x.id, kind: 'left' },
      { seq: expect.any(Number), page_id: y.id, kind: 'left' },
    ]);
  });
});

describe('PATCH /v1/pages with parent and properties (P7-R91)', () => {
  const v1 = (method: string, path: string, token: string, body?: unknown) =>
    SELF.fetch(ORIGIN + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const rich = (content: string) => [{ type: 'text', text: { content } }];

  it('moves the page into the data source, then writes the values under its schema; a bad value is refused before the move', async () => {
    const token = await mintToken(ali);
    const parent = await pageFor([[ali, 'full']], 'Birlikte');
    const { id: db } = await newDb(ali, 'Birlikte tablo', [{ name: 'Puan', type: 'number' }, { name: 'Not', type: 'rich_text' }], [], { parent });
    const page = await newPage(ali, parent, 'Birlikte sayfa');
    // A property the database does not have: refused before anything moves (P7-R64).
    const bad = await v1('PATCH', `/v1/pages/${page}`, token, { parent: { data_source_id: db }, properties: { Yok: { number: 1 } } });
    expect(bad.status).toBe(400);
    expect((await stored(page))!.kind).toBe('page');
    const res = await v1('PATCH', `/v1/pages/${page}`, token, { parent: { data_source_id: db }, properties: { Puan: { number: 4 }, Not: { rich_text: rich('not') } } });
    expect(res.status, await res.clone().text()).toBe(200);
    const out = await json(res);
    expect(out.properties.Puan.number).toBe(4);
    expect(out.properties.Not.rich_text[0].plain_text).toBe('not');
    // And out again, renamed in the same request (a page takes only its title).
    const back = await v1('PATCH', `/v1/pages/${page}`, token, { parent: { page_id: parent }, properties: { title: { title: rich('Geri geldi') } } });
    expect(back.status, await back.clone().text()).toBe(200);
    expect(await stored(page)).toMatchObject({ kind: 'page', title: 'Geri geldi', props: null });
    // properties_if_unchanged_since has no row to hold against before the move.
    expect((await v1('PATCH', `/v1/pages/${page}`, token, { parent: { data_source_id: db }, properties: { Puan: { number: 1 } }, properties_if_unchanged_since: Date.now() })).status).toBe(400);
  });

  it('a value write refused after the move reports the move: the page is the row, the error says so', async () => {
    const token = await mintToken(ali);
    const parent = await pageFor([[ali, 'full']], 'Yarım');
    const { id: other } = await newDb(ali, 'İlişki hedefi', [], [], { parent });
    const { id: db } = await newDb(ali, 'Yarım tablo', [], [], { parent });
    await ops(ali, db, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: other } } }]);
    const page = await newPage(ali, parent, 'Yarım sayfa');
    // A visible page that is no row of the relation's target: the DO refuses the value after the move.
    const res = await v1('PATCH', `/v1/pages/${page}`, token, { parent: { data_source_id: db }, properties: { Bağ: { relation: [{ id: parent }] } } });
    const body = await json(res);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(body).toMatchObject({ object: 'error', ernation_partial: { moved: true, page_id: page } });
    expect(await stored(page)).toMatchObject({ kind: 'row', parent_id: db });
  });
});

describe('review round 1 coverage (finding 8)', () => {
  it('a row moved in gets its formulas computed', async () => {
    const parent = await pageFor([[ali, 'full']], 'Formüllü');
    const { id: db } = await newDb(ali, 'Formül tablosu', [], [], { parent });
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Ünlem', type: 'formula', config: { expression: 'prop("Ad") + "!"' } } }]);
    const page = await newPage(ali, parent, 'Merhaba');
    await moved(ali, page, under(db));
    expect((await query(ali, db)).rows[0].values[pid(s, 'Ünlem')]).toEqual({ t: 'text', v: 'Merhaba!' });
  });

  it('moving out cleans one-way relations from another database, a self relation and sub-items', async () => {
    const parent = await pageFor([[ali, 'full']], 'Temizlik türleri');
    const { id: a } = await newDb(ali, 'Ağaç', [], [], { parent });
    const { id: c } = await newDb(ali, 'Tek yönlü', [], [], { parent });
    await ops(ali, a, [{ op: 'sub_items', on: true, parent_name: 'Üst', children_name: 'Alt' }]);
    const sa = await ops(ali, a, [{ op: 'add', property: { name: 'Kendi', type: 'relation', config: { target: a } } }]);
    const sc = await ops(ali, c, [{ op: 'add', property: { name: 'Tek', type: 'relation', config: { target: a } } }]);
    const [p, child, q] = await rows(ali, a, [{ title: 'p' }, { title: 'çocuk' }, { title: 'q' }]);
    const [t] = await rows(ali, c, [{ title: 't' }]);
    const w = async (row: string, values: Record<string, unknown>) => expect((await send('PATCH', `/api/pages/${row}/properties`, ali, { values })).status).toBe(200);
    await w(child.id, { [pid(sa, 'Üst')]: [p.id] });
    await w(q.id, { [pid(sa, 'Kendi')]: [p.id] });
    await w(t.id, { [pid(sc, 'Tek')]: [p.id] });
    await moved(ali, p.id, under(parent));
    expect(await propsOf(child.id)).toEqual({});
    expect(await propsOf(q.id)).toEqual({});
    expect(await propsOf(t.id)).toEqual({});
  });

  it('a database into itself, or into a database inside its own row, is a cycle', async () => {
    const parent = await pageFor([[ali, 'full']], 'Döngü');
    const { id: a } = await newDb(ali, 'Dış', [], [], { parent });
    const [r] = await rows(ali, a, [{ title: 'satır' }]);
    const { id: inner } = await newDb(ali, 'Satırdaki', [], [], { parent: r.id });
    expect(await refusal(await move(ali, a, under(a)))).toEqual({ status: 409, code: 'move_cycle' });
    expect(await refusal(await move(ali, a, under(inner)))).toEqual({ status: 409, code: 'move_cycle' });
    expect(await titles(ali, inner)).toEqual([]);
  });

  it('a token cannot move into a database that is template content (404)', async () => {
    const token = await mintToken(ali);
    const parent = await pageFor([[ali, 'full']], 'Şablon hedefi');
    const { id: db } = await newDb(ali, 'Şablonlu tablo', [], [], { parent });
    const tpl = (await json(await send('POST', `/api/databases/${db}/templates`, ali, { title: 'Şablon' }))).template.id as string;
    const { id: inTemplate } = await newDb(ali, 'Şablondaki tablo', [], [], { parent: tpl });
    const page = await newPage(ali, parent, 'Ajanın sayfası');
    expect(await mcpRefused(token, 'move-pages', { ids: [page], parent: { type: 'database', id: inTemplate } })).toBe('page_not_found');
    expect((await stored(page))!.kind).toBe('page');
  });

  it('the subpage block leaves the old parent’s body and comes to the new one', async () => {
    const parent = await pageFor([[ali, 'full']], 'Bloklar');
    const { id: db } = await newDb(ali, 'Blok tablosu', [], [], { parent });
    const page = await newPage(ali, parent, 'Bloklu');
    const body = async (id: string) => (await stored(id))!.content_md ?? '';
    await until(async () => (await body(parent)).includes(page));
    await moved(ali, page, under(db));
    await until(async () => !(await body(parent)).includes(page));
    await moved(ali, page, under(parent));
    await until(async () => (await body(parent)).includes(page));
  });

  it('the DO refuses a move whose databases changed since the Worker read them (409)', async () => {
    const parent = await pageFor([[ali, 'full']], 'Yarış');
    const { id: db } = await newDb(ali, 'Yarış tablosu', [], [], { parent });
    const { id: other } = await newDb(ali, 'Başka tablo', [], [], { parent });
    const page = await newPage(ali, parent, 'Yarışan');
    const r = await runInDurableObject(ws(), (inst: Workspace) =>
      inst.movePage({ id: ali.id, role: 'member', via: 'session' }, page, { parent: { kind: 'page', id: db } }, { into: other, out: null }));
    expect(r).toMatchObject({ ok: false, status: 409, code: 'page_conflict' });
    expect((await stored(page))!.kind).toBe('page');
  });
});
