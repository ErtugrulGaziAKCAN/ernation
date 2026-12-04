import { createExecutionContext, env, SELF, waitOnExecutionContext } from 'cloudflare:test';
import type { Block, StatusConfig } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import type { Env } from '../src/env';
import { dbHelpers, ops, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, newUser, ORIGIN, send, sha256Hex, type Who } from './helpers';

// Plan 7 Task 9c: the Notion response fields Atlas's compatibility check 2 found missing (the
// recorded 2025-09-03 goldens), one test per field group: pages' `is_archived` and `workspace`
// parent; data sources' `is_inline`, `database_type` and `database_parent` (with `block_id`);
// status `default_option`; search's `created_by` and `files` properties; `users/me`'s
// `bot.workspace_id` and `bot.workspace_limits`. Hidden still reads as missing: a new field never
// names a parent (or a block of it) the caller cannot see, and costs no extra D1 call.

const V = '2025-09-03';
const e = env as unknown as Env;
const MB = 1024 * 1024;
let owner: Who;
let member: Who;
let genel = '';
let memberToken = '';
let memberRead = '';

const place = { owner: null as unknown as Who, teamspace: '' };
const { newDb, pageFor } = dbHelpers(() => place);

async function mint(who: Who, label: string, capabilities?: string[]): Promise<string> {
  const res = await send('POST', '/api/tokens', who, { label, ...(capabilities ? { capabilities } : {}) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

function v1(method: string, path: string, token: string, body?: unknown) {
  return SELF.fetch(ORIGIN + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'notion-version': V, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
async function v1ok(method: string, path: string, token: string, body?: unknown): Promise<any> {
  const res = await v1(method, path, token, body);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return JSON.parse(text);
}

/** rows_read and D1 calls of one /v1 call (the door's token lookup included). */
async function cost(method: string, path: string, token: string, body?: unknown) {
  const counted = countingDb(e.DB);
  const ctx = createExecutionContext();
  const req = new Request(ORIGIN + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'notion-version': V, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await app.fetch(req, { ...env, DB: counted.db } as never, ctx);
  await waitOnExecutionContext(ctx);
  expect(res.status, await res.clone().text()).toBe(200);
  return { reads: counted.rowsRead(), calls: counted.calls(), body: (await res.json()) as any };
}

const block = (type: string, props: Record<string, unknown> = {}, children: Block[] = [], id: string = crypto.randomUUID()): Block =>
  ({ id, type, props, content: type === 'paragraph' || type === 'toggleListItem' ? [{ type: 'text', text: 'x', styles: {} }] : undefined, children }) as unknown as Block;
/** A page body written through its room (the D1 copy lands at once, with the nested databases' blocks). */
async function setBody(page: string, blocks: Block[]) {
  const res = await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks });
  expect(res.status, await res.clone().text()).toBe(200);
}
const searchSources = (token: string, query: string) => v1ok('POST', '/v1/search', token, { query, filter: { property: 'object', value: 'data_source' } });
const resultOf = (list: { results: { id: string }[] }, id: string) => list.results.find((r) => r.id === id) as any;

beforeAll(async () => {
  owner = await bootstrapOwner('owner@v1shapes.test');
  genel = await createTeamspace(owner, 'Genel', 'open');
  member = await newUser(owner, 'member@v1shapes.test', 'member');
  place.owner = owner;
  place.teamspace = genel;
  memberToken = await mint(member, 'Atlas');
  memberRead = await mint(member, 'Atlas okuma', ['read_content']);
});

describe('pages: is_archived and the workspace parent', () => {
  it('pages, rows, query results, listings and search pages carry is_archived: false (an archived teamspace hides its pages); a top-level page has the workspace parent', async () => {
    const top = await insertPage({ title: 'Kural sayfası', createdBy: owner.id, teamspace: genel });
    const mine = await insertPage({ title: 'Kendi notum', createdBy: member.id, privateOf: member.id });
    const db = await newDb(owner, 'Arşivsiz', [{ name: 'Notlar', type: 'rich_text' }], [[member, 'edit']]);
    const [row, gone] = await rows(owner, db.id, [{ title: 'Satır bir' }, { title: 'Çöpteki satır' }]);
    await v1ok('PATCH', `/v1/pages/${gone.id}`, memberToken, { in_trash: true });

    const page = await v1ok('GET', `/v1/pages/${top}`, memberRead);
    expect(page).toMatchObject({ is_archived: false, in_trash: false, archived: false, parent: { type: 'workspace', workspace: true } });
    expect(await v1ok('GET', `/v1/pages/${mine}`, memberRead)).toMatchObject({ is_archived: false, parent: { type: 'workspace', workspace: true } });
    expect(await v1ok('GET', `/v1/pages/${row.id}`, memberRead)).toMatchObject({ is_archived: false, in_trash: false });
    // Trash is `in_trash`; ErNation has no page archive apart from it.
    expect(await v1ok('GET', `/v1/pages/${gone.id}`, memberRead)).toMatchObject({ is_archived: false, in_trash: true, archived: true });
    const q = await v1ok('POST', `/v1/data_sources/${db.id}/query`, memberRead, {});
    expect(q.results.length).toBeGreaterThan(0);
    for (const r of q.results) expect(r.is_archived).toBe(false);
    const listing = await v1ok('POST', `/v1/data_sources/${db.id}/query?filter_properties=title`, memberRead, {});
    for (const r of listing.results) expect(r.is_archived).toBe(false);
    const found = await v1ok('POST', '/v1/search', memberRead, { query: 'Kural sayfası', filter: { property: 'object', value: 'page' } });
    expect(resultOf(found, top)).toMatchObject({ is_archived: false, parent: { type: 'workspace', workspace: true } });

    // An archived teamspace's pages are hidden (404), so no page a caller reads is archived.
    const old = await createTeamspace(owner, 'Eski alan', 'open');
    const oldPage = await insertPage({ title: 'Eski sayfa', createdBy: owner.id, teamspace: old });
    await e.DB.prepare('UPDATE teamspaces SET archived_at = ? WHERE id = ?').bind(Date.now(), old).run();
    expect((await v1('GET', `/v1/pages/${oldPage}`, await mint(owner, 'Sahip'))).status).toBe(404);
  });
});

describe('data sources: is_inline, database_type and database_parent', () => {
  it('a full-page database at the top of its page: is_inline false, database_type null, database_parent the page (GET and search alike)', async () => {
    const db = await newDb(owner, 'Tam sayfa kaynak', [], [[member, 'edit']]);
    const ds = await v1ok('GET', `/v1/data_sources/${db.id}`, memberRead);
    expect(ds).toMatchObject({ is_inline: false, database_type: null, database_parent: { type: 'page_id', page_id: db.parent } });
    const hit = resultOf(await searchSources(memberRead, 'Tam sayfa kaynak'), db.id);
    expect(hit).toMatchObject({ is_inline: false, database_type: null, database_parent: { type: 'page_id', page_id: db.parent } });
    expect((await v1ok('GET', `/v1/databases/${db.id}`, memberRead)).parent).toEqual({ type: 'page_id', page_id: db.parent });
  });

  it('an inline database in a column and a full-page one in a toggle: database_parent is the block that holds it (GET, search, the database object)', async () => {
    const page = await pageFor([[owner, 'full'], [member, 'edit']], 'Sütunlu sayfa');
    const made = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: page }, title: 'Sütundaki kaynak', inline: true, properties: [], subpage_block: false });
    expect(made.status).toBe(201);
    const inline = ((await made.json()) as { page: { id: string } }).page.id;
    const full = await newDb(owner, 'Açılırdaki kaynak', [], [], { parent: page, subpageBlock: false });
    const column = crypto.randomUUID();
    const toggle = crypto.randomUUID();
    await setBody(page, [
      block('paragraph'),
      block('columnList', {}, [
        block('column', { width: 1 }, [block('paragraph'), block('database', { databaseId: inline, linkId: '' })], column),
        block('column', { width: 1 }, [block('paragraph')]),
      ]),
      block('toggleListItem', {}, [block('subpage', { pageId: full.id, label: 'Açılırdaki kaynak' })], toggle),
    ]);

    const a = await v1ok('GET', `/v1/data_sources/${inline}`, memberRead);
    expect(a).toMatchObject({ is_inline: true, database_type: null, database_parent: { type: 'block_id', block_id: column } });
    const b = await v1ok('GET', `/v1/data_sources/${full.id}`, memberRead);
    expect(b).toMatchObject({ is_inline: false, database_parent: { type: 'block_id', block_id: toggle } });
    expect((await v1ok('GET', `/v1/databases/${inline}`, memberRead)).parent).toEqual({ type: 'block_id', block_id: column });
    const list = await searchSources(memberRead, 'kaynak');
    expect(resultOf(list, inline)).toMatchObject({ is_inline: true, database_type: null, database_parent: { type: 'block_id', block_id: column } });
    expect(resultOf(list, full.id)).toMatchObject({ is_inline: false, database_parent: { type: 'block_id', block_id: toggle } });

    // Moved to the top of the body: the page again (the room's next copy writes it back).
    await setBody(page, [block('database', { databaseId: inline, linkId: '' }), block('columnList', {}, [block('column', {}, [block('paragraph')], column), block('column', {}, [block('paragraph')])])]);
    expect((await v1ok('GET', `/v1/data_sources/${inline}`, memberRead)).database_parent).toEqual({ type: 'page_id', page_id: page });
    expect(resultOf(await searchSources(memberRead, 'Sütundaki kaynak'), inline).database_parent).toEqual({ type: 'page_id', page_id: page });
    // Moved to another page: whatever the old page's block was, it is not trusted there.
    const elsewhere = await pageFor([[owner, 'full'], [member, 'edit']], 'Yeni yer');
    expect((await send('POST', `/api/pages/${full.id}/move`, owner, { parent: { kind: 'page', id: elsewhere } })).status).toBe(200);
    // A stale stored block (the old page's toggle, still in the old page's index) reads as the new page.
    await e.DB.prepare('UPDATE databases SET parent_block = ?2 WHERE page_id = ?1').bind(full.id, toggle).run();
    expect((await v1ok('GET', `/v1/data_sources/${full.id}`, memberRead)).database_parent).toEqual({ type: 'page_id', page_id: elsewhere });
    expect(resultOf(await searchSources(memberRead, 'Açılırdaki kaynak'), full.id).database_parent).toEqual({ type: 'page_id', page_id: elsewhere });
  });

  it('a database whose page the caller cannot see: database_parent (and parent) read as the workspace, naming neither the page nor its blocks', async () => {
    const secret = await pageFor([[owner, 'full']], 'Gizli üst sayfa');
    const db = await newDb(owner, 'Paylaşılan kaynak', [], [], { parent: secret, subpageBlock: false });
    const column = crypto.randomUUID();
    await setBody(secret, [block('columnList', {}, [block('column', {}, [block('subpage', { pageId: db.id, label: 'Paylaşılan kaynak' })], column), block('column', {}, [block('paragraph')])])]);
    const shared = await send('PUT', `/api/pages/${db.id}/share`, owner, { principal: `u:${member.id}`, level: 'view' });
    expect(shared.status, await shared.clone().text()).toBe(200);
    const ds = await v1ok('GET', `/v1/data_sources/${db.id}`, memberRead);
    expect(ds.database_parent).toEqual({ type: 'workspace', workspace: true });
    const hit = resultOf(await searchSources(memberRead, 'Paylaşılan kaynak'), db.id);
    expect(hit.database_parent).toEqual({ type: 'workspace', workspace: true });
    const object = await v1ok('GET', `/v1/databases/${db.id}`, memberRead);
    expect(object.parent).toEqual({ type: 'workspace', workspace: true });
    for (const text of [JSON.stringify(ds), JSON.stringify(hit), JSON.stringify(object)]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(column);
    }
    // The owner sees the page, so the column.
    expect((await v1ok('GET', `/v1/data_sources/${db.id}`, await mint(owner, 'Sahip kaynak'))).database_parent).toEqual({ type: 'block_id', block_id: column });
  });

  it('a database inside a template stays missing for a token (P7-R57/P7-R68): no data source, no search result', async () => {
    const db = await newDb(owner, 'Şablonlu kaynak', [], [[member, 'edit']]);
    const made = await send('POST', `/api/databases/${db.id}/templates`, owner, { title: 'Şablon' });
    expect(made.status).toBe(201);
    const tpl = ((await made.json()) as { template: { id: string } }).template.id;
    const res = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: tpl }, title: 'Şablon içi kaynak', inline: true, properties: [], subpage_block: false });
    expect(res.status).toBe(201);
    const inner = ((await res.json()) as { page: { id: string } }).page.id;
    await setBody(tpl, [block('columnList', {}, [block('column', {}, [block('database', { databaseId: inner, linkId: '' })]), block('column', {}, [block('paragraph')])])]);
    expect((await v1('GET', `/v1/data_sources/${inner}`, memberRead)).status).toBe(404);
    expect(resultOf(await searchSources(memberRead, 'Şablon içi kaynak'), inner)).toBeUndefined();
  });

  it('the block parent costs no extra D1 call and reads at most one index row: a nested database reads as a top-level one does (GET, search)', async () => {
    const page = await pageFor([[owner, 'full'], [member, 'edit']], 'Ölçülen sayfa');
    const nested = await newDb(owner, 'Ölçülen iç kaynak', [], [], { parent: page, subpageBlock: false });
    const flat = await newDb(owner, 'Ölçülen düz kaynak', [], [], { parent: page, subpageBlock: false });
    const body: Block[] = [];
    for (let i = 0; i < 300; i++) body.push(block('paragraph'));
    body.push(block('subpage', { pageId: flat.id, label: 'Ölçülen düz kaynak' }));
    body.push(block('columnList', {}, [block('column', {}, [block('subpage', { pageId: nested.id, label: 'Ölçülen iç kaynak' })]), block('column', {}, [block('paragraph')])]));
    await setBody(page, body);
    const inner = await cost('GET', `/v1/data_sources/${nested.id}`, memberRead);
    expect(inner.body.database_parent.type).toBe('block_id');
    const top = await cost('GET', `/v1/data_sources/${flat.id}`, memberRead);
    expect(top.body.database_parent.type).toBe('page_id');
    const innerFound = await cost('POST', '/v1/search', memberRead, { query: 'Ölçülen iç kaynak', filter: { property: 'object', value: 'data_source' } });
    expect(resultOf(innerFound.body, nested.id).database_parent.type).toBe('block_id');
    const topFound = await cost('POST', '/v1/search', memberRead, { query: 'Ölçülen düz kaynak', filter: { property: 'object', value: 'data_source' } });
    expect(resultOf(topFound.body, flat.id).database_parent.type).toBe('page_id');
    const out = Object.fromEntries(Object.entries({ inner, top, innerFound, topFound }).map(([k, v]) => [k, { reads: v.reads, calls: v.calls }]));
    console.log('v1 shapes rows_read', JSON.stringify(out));
    // The token and the data source batch; the page body is never read (300 blocks here).
    expect(inner.calls).toBe(2);
    expect(top.calls).toBe(2);
    expect(inner.reads - top.reads).toBeLessThanOrEqual(1);
    expect(innerFound.calls).toBe(topFound.calls);
    expect(innerFound.reads - topFound.reads).toBeLessThanOrEqual(1);
    expect(inner.reads).toBeLessThan(60);
  });
});

describe('status: default_option', () => {
  it('a status property names its default option (by name, as Notion does) in GET data source and search', async () => {
    const db = await newDb(owner, 'Durumlu kaynak', [{ name: 'Durum', type: 'status' }], [[member, 'edit']]);
    const status = db.schema.properties.find((p) => p.name === 'Durum')!;
    const cfg = status.config as StatusConfig;
    const name = cfg.options.find((o) => o.id === cfg.default)!.name;
    const ds = await v1ok('GET', `/v1/data_sources/${db.id}`, memberRead);
    expect(ds.properties.Durum.status.default_option).toBe(name);
    // Another default (Plan 4's schema op) reads as that option's name.
    const other = cfg.options.find((o) => o.id !== cfg.default)!;
    await ops(owner, db.id, [{ op: 'update', id: status.id, config: { ...cfg, default: other.id } }]);
    const hit = resultOf(await searchSources(memberRead, 'Durumlu kaynak'), db.id);
    expect(hit.properties.Durum.status.default_option).toBe(other.name);
  });
});

describe('search: created_by and files properties', () => {
  it('a data source result lists created_by and files properties with their (empty) Notion configs', async () => {
    const db = await newDb(owner, 'Dosyalı kaynak', [{ name: 'Ekler', type: 'files' }, { name: 'Oluşturan', type: 'created_by' }], [[member, 'edit']]);
    const hit = resultOf(await searchSources(memberRead, 'Dosyalı kaynak'), db.id);
    expect(hit.properties.Ekler).toMatchObject({ type: 'files', files: {} });
    expect(hit.properties['Oluşturan']).toMatchObject({ type: 'created_by', created_by: {} });
  });
});

describe('users/me: bot.workspace_id and bot.workspace_limits', () => {
  it('names the workspace by one stable id and its upload limit (the smaller of 20 MB and the workspace limit); the owner stays the token\'s person; one D1 call', async () => {
    const id = await (async () => {
      const t = await mint(member, 'Kimlik');
      return { token: t, row: (await e.DB.prepare('SELECT id FROM api_tokens WHERE token_hash = ?').bind(await sha256Hex(t)).first<{ id: string }>())!.id };
    })();
    const me = await cost('GET', '/v1/users/me', id.token);
    expect(me.calls).toBe(2);
    const workspaceId = (await e.DB.prepare(`SELECT value FROM meta WHERE key = 'workspace_id'`).first<{ value: string }>())!.value;
    expect(workspaceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(me.body).toEqual({
      object: 'user', id: id.row, type: 'bot', name: 'Kimlik', avatar_url: null,
      bot: {
        owner: { type: 'user', user: { object: 'user', id: member.id } },
        workspace_name: expect.any(String),
        workspace_id: workspaceId,
        workspace_limits: { max_file_upload_size_in_bytes: 20 * MB },
      },
    });
    // Another token (with or without read_user_email) names the same workspace; no email appears.
    const other = await v1ok('GET', '/v1/users/me', await mint(owner, 'E-postalı', ['read_content', 'read_user_info', 'read_user_email']));
    expect(other.bot.workspace_id).toBe(workspaceId);
    expect(JSON.stringify(other)).not.toContain('@');
    // A lower workspace limit is the limit.
    expect((await send('PATCH', '/api/workspace', owner, { max_file_mb: 5 })).status).toBe(200);
    expect((await v1ok('GET', '/v1/users/me', memberToken)).bot.workspace_limits).toEqual({ max_file_upload_size_in_bytes: 5 * MB });
    expect((await send('PATCH', '/api/workspace', owner, { max_file_mb: 20 })).status).toBe(200);
  });
});

describe('parent_block upkeep (review round 2)', () => {
  const d1Body = async (page: string) => JSON.parse((await e.DB.prepare('SELECT content_json FROM pages WHERE id = ?').bind(page).first<string>('content_json')) ?? '[]') as Block[];
  /** The id of the block holding page or database `id`'s own block in `blocks` (null at the top, undefined when absent). */
  function holderOf(blocks: Block[], id: string, parent: string | null = null): string | null | undefined {
    for (const b of blocks) {
      const p = b.props as Record<string, unknown>;
      if ((b.type === 'subpage' && p.pageId === id) || (b.type === 'database' && p.databaseId === id && !p.linkId)) return parent;
      const inner = holderOf(b.children ?? [], id, b.id);
      if (inner !== undefined) return inner;
    }
    return undefined;
  }

  it('finding 1: a database moved away (into a page whose room already copied) and back to the top of its old page reads that page, not its old column', async () => {
    const p = await pageFor([[owner, 'full'], [member, 'edit']], 'Gidip dönülen sayfa');
    const q = await pageFor([[owner, 'full'], [member, 'edit']], 'Uğranan sayfa');
    const db = await newDb(owner, 'Gidip dönen kaynak', [], [], { parent: p, subpageBlock: false });
    const column = crypto.randomUUID();
    await setBody(p, [block('columnList', {}, [block('column', {}, [block('paragraph'), block('subpage', { pageId: db.id, label: 'Gidip dönen kaynak' })], column), block('column', {}, [block('paragraph')])])]);
    await setBody(q, [block('paragraph')]);
    expect((await v1ok('GET', `/v1/data_sources/${db.id}`, memberRead)).database_parent).toEqual({ type: 'block_id', block_id: column });
    const move = async (to: string) => expect((await send('POST', `/api/pages/${db.id}/move`, owner, { parent: { kind: 'page', id: to } })).status).toBe(200);
    await move(q);
    const { until } = await import('./room-client');
    await until(async () => holderOf(await d1Body(q), db.id) === null && holderOf(await d1Body(p), db.id) === undefined, 5000, 'the move relinks');
    await move(p);
    await until(async () => holderOf(await d1Body(p), db.id) === null, 5000, 'the move back relinks at the top');
    // The column is still in P (it holds a paragraph) and in P's index; the database is at the top.
    expect((await v1ok('GET', `/v1/data_sources/${db.id}`, memberRead)).database_parent).toEqual({ type: 'page_id', page_id: p });
    expect(resultOf(await searchSources(memberRead, 'Gidip dönen kaynak'), db.id).database_parent).toEqual({ type: 'page_id', page_id: p });
    expect((await v1ok('GET', `/v1/databases/${db.id}`, memberRead)).parent).toEqual({ type: 'page_id', page_id: p });
  });

  it('finding 2: a duplicated page\'s nested database names the copy\'s column at once (no edit, no blocks read)', async () => {
    const p = await pageFor([[owner, 'full'], [member, 'edit']], 'Çoğaltılan sayfa');
    const db = await newDb(owner, 'Çoğaltılan kaynak', [], [], { parent: p, subpageBlock: false });
    await setBody(p, [block('columnList', {}, [block('column', {}, [block('subpage', { pageId: db.id, label: 'Çoğaltılan kaynak' })]), block('column', {}, [block('paragraph')])])]);
    const res = await send('POST', `/api/pages/${p}/duplicate`, owner, {});
    expect(res.status, await res.clone().text()).toBe(201);
    const copy = ((await res.json()) as { page: { id: string } }).page.id;
    const dbCopy = (await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'database'`).bind(copy).first<{ id: string }>())!.id;
    const holder = holderOf(await d1Body(copy), dbCopy);
    expect(typeof holder).toBe('string');
    // Written with the copy itself (the copy's room may wake later, or never): stored and indexed when the duplicate answers.
    const stored = await e.DB.prepare('SELECT d.parent_block AS b, (SELECT page_id FROM block_index WHERE block_id = d.parent_block) AS ix FROM databases d WHERE d.page_id = ?').bind(dbCopy).first<{ b: string | null; ix: string | null }>();
    expect(stored).toEqual({ b: holder, ix: copy });
    expect((await v1ok('GET', `/v1/data_sources/${dbCopy}`, memberRead)).database_parent).toEqual({ type: 'block_id', block_id: holder });
    // The original keeps its own.
    expect((await v1ok('GET', `/v1/data_sources/${db.id}`, memberRead)).database_parent.type).toBe('block_id');
  });

  it('finding 2: a template applied to a row gives the row\'s inline database copy its column at once', async () => {
    const host = await newDb(owner, 'Şablonlu ana tablo', [], [[member, 'edit']]);
    const made = await send('POST', `/api/databases/${host.id}/templates`, owner, { title: 'Sütunlu şablon' });
    expect(made.status).toBe(201);
    const tpl = ((await made.json()) as { template: { id: string } }).template.id;
    const inner = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: tpl }, title: 'Şablondaki kaynak', inline: true, properties: [], subpage_block: false });
    expect(inner.status).toBe(201);
    const innerId = ((await inner.json()) as { page: { id: string } }).page.id;
    await setBody(tpl, [block('columnList', {}, [block('column', {}, [block('database', { databaseId: innerId, linkId: '' })]), block('column', {}, [block('paragraph')])])]);
    const [row] = await rows(owner, host.id, [{ title: '' }]);
    const applied = await send('POST', `/api/pages/${row.id}/apply-template`, owner, { template: tpl, tz: 'UTC' });
    expect(applied.status, await applied.clone().text()).toBe(200);
    const dbCopy = (await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'database'`).bind(row.id).first<{ id: string }>())!.id;
    const holder = holderOf(await d1Body(row.id), dbCopy);
    expect(typeof holder).toBe('string');
    const stored = await e.DB.prepare('SELECT d.parent_block AS b, (SELECT page_id FROM block_index WHERE block_id = d.parent_block) AS ix FROM databases d WHERE d.page_id = ?').bind(dbCopy).first<{ b: string | null; ix: string | null }>();
    expect(stored).toEqual({ b: holder, ix: row.id });
    expect((await v1ok('GET', `/v1/data_sources/${dbCopy}`, memberRead)).database_parent).toEqual({ type: 'block_id', block_id: holder });
  });
});
