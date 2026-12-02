import { env, runInDurableObject, SELF } from 'cloudflare:test';
import type { Level, Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import type { Workspace } from '../src/databases/workspace-do';
import { connectLive, dbHelpers, json, ops, pid, query, refusal, rows } from './db-helpers';
import { aclInvariantViolations, bootstrapOwner, countingDb, createTeamspace, mintToken, newUser, ORIGIN, send, type Who } from './helpers';
import { ok as mcpOk, refused as mcpRefused } from './mcp-helpers';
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
    const { id: db, schema } = await newDb(ali, 'Görevler', [{ name: 'Durum', type: 'status' }, { name: 'No', type: 'unique_id', config: { prefix: 'GRV' } }, { name: 'Not', type: 'rich_text' }]);
    const [first] = await rows(ali, db, [{ title: 'Var olan' }]);
    const page = await newPage(ali, parent, 'Bir sayfa');
    const sub = await newPage(ali, page, 'Alt sayfa');
    await e.DB.prepare(
      `INSERT INTO comments (id, page_id, thread_id, author_id, body, created_at) VALUES (?1, ?2, ?1, ?3, '[]', 1)`,
    ).bind(crypto.randomUUID(), page, ali.id).run();
    // Its own share: kept as a row's own permissions.
    const shared = await newPage(ali, parent, 'Paylaşılmış sayfa');
    await ownAcl(shared, [[ali, 'full'], [can, 'view']]);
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
    expect(await titles(can, db).catch(() => [])).toEqual([]);
    expect((await send('GET', `/api/pages/${shared}`, can)).status).toBe(200);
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
    // Templates do not exist for an agent (P7-R68): neither moved out nor named.
    const tpl = (await json(await send('POST', `/api/databases/${db}/templates`, ali, { title: 'MCP şablonu' }))).template.id as string;
    expect(await mcpRefused(token, 'move-pages', { ids: [tpl], parent: { type: 'page', id: parent } })).toBe('page_not_found');
    expect((await stored(tpl))!.kind).toBe('row');
  });
});
