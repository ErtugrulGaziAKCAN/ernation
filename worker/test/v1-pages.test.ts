import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { blocksToMarkdown, commentMarkKey, COMMENT_MARK_ATTRS, FRAGMENT, markdownToBlocks, readBlocks, THREADS_MAP, type Level, type Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { Env } from '../src/env';
import type { PageRoom } from '../src/rooms/page-room';
import { dbHelpers, json, ops, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, insertPage, newUser, ORIGIN, send, type Who } from './helpers';
import { connectRoom } from './room-client';

// Pages over /v1 (Plan 7 Task 4; spec §8): Notion's page object, page writes through the
// functions /api and MCP use, the Markdown endpoints with hidden references masked, and anchor /
// match content edits that keep comment marks (P7-R24/F17).

const e = env as unknown as Env;
const V = '2025-09-03';
let owner: Who;
let ali: Who;
let bea: Who;
let guest: Who;
let dan: Who;
let ts = '';
let aliToken = '';
let beaToken = '';
let guestToken = '';
let readToken = '';

async function mint(who: Who, capabilities?: string[]): Promise<string> {
  const res = await send('POST', '/api/tokens', who, { label: 'v1 sayfa', ...(capabilities ? { capabilities } : {}) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

function v1(method: string, path: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
  return SELF.fetch(ORIGIN + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'notion-version': V, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
async function ok(res: Response, status = 200): Promise<any> {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text);
}
async function notionError(res: Response): Promise<{ status: number; code: string; ernation_code: string }> {
  const body = (await res.json()) as { object: string; status: number; code: string; ernation_code: string };
  expect(body.object).toBe('error');
  return { status: res.status, code: body.code, ernation_code: body.ernation_code };
}
const rich = (content: string) => [{ type: 'text', text: { content } }];

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@v1sayfa.test');
  ali = await newUser(owner, 'ali@v1sayfa.test', 'member');
  bea = await newUser(owner, 'bea@v1sayfa.test', 'member');
  dan = await newUser(owner, 'dan@v1sayfa.test', 'member');
  guest = await newUser(owner, 'misafir@v1sayfa.test', 'guest');
  ts = await createTeamspace(owner, 'v1 sayfa alanı', 'closed');
  aliToken = await mint(ali);
  beaToken = await mint(bea);
  guestToken = await mint(guest);
  readToken = await mint(bea, ['read_content']);
});

const { newDb, pageFor } = dbHelpers(() => ({ owner, teamspace: ts }));

async function ownAcl(id: string, grants: [Who, Level][]): Promise<void> {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}

/** A page under a fresh page ali owns (bea at `level`), with `markdown` as its body. */
async function bodyPage(markdown: string, level: Level = 'edit'): Promise<string> {
  const parent = await pageFor([[ali, 'full'], [bea, level]]);
  const id = await insertPage({ title: 'Gövdeli sayfa', createdBy: ali.id, parent });
  if (markdown) expect((await send('PUT', `/api/pages/${id}/content`, ali, { mode: 'replace', markdown })).status).toBe(200);
  return id;
}

/** The Görevler database: Durum (select), Not (rich text), Sorumlu (people), Proje (relation to Projeler). */
async function tasks(others: [Who, Level][] = [[bea, 'edit_content']]) {
  const projects = await newDb(ali, 'Projeler', [], []);
  const db = await newDb(ali, 'Görevler', [
    { name: 'Durum', type: 'select', config: { options: [{ name: 'Açık' }] } },
    { name: 'Not', type: 'rich_text' },
    { name: 'Sorumlu', type: 'people' },
  ], others);
  const schema = await ops(ali, db.id, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projects.id } } }]);
  const p = (name: string) => schema.properties.find((x) => x.name === name)!;
  return { db: db.id, projects: projects.id, schema, p };
}

const roomOf = (page: string) => e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(page));
/** Every Y.XmlText of a body, in order. */
function textsOf(doc: Y.Doc): Y.XmlText[] {
  const out: Y.XmlText[] = [];
  const walk = (el: Y.XmlElement | Y.XmlFragment) => {
    for (const c of el.toArray()) {
      if (c instanceof Y.XmlText) out.push(c);
      else if (c instanceof Y.XmlElement) walk(c);
    }
  };
  walk(doc.getXmlFragment(FRAGMENT));
  return out;
}

/** An inline comment by ali on characters `from..to` of the body's `n`-th text. */
async function comment(page: string, n: number, from: number, to: number): Promise<string> {
  const client = await connectRoom(page, { cookie: ali.cookie });
  await client.synced;
  const t = textsOf(client.doc)[n]!;
  const rel = (i: number) => JSON.parse(JSON.stringify(Y.createRelativePositionFromTypeIndex(t, i)));
  const made = await send('POST', `/api/pages/${page}/threads`, ali, { initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Yorum', styles: {} }] }] }, metadata: { anchor: 'text', quote: '' } });
  expect(made.status, await made.clone().text()).toBe(200);
  const thread = ((await made.json()) as { id: string }).id;
  const placed = await send('POST', `/api/pages/${page}/threads/${thread}/addToDocument`, ali, { selection: { yjs: { anchor: rel(from), head: rel(to) } } });
  expect(placed.status, await placed.clone().text()).toBe(200);
  client.close();
  return thread;
}
const deltasOf = (page: string) =>
  runInDurableObject(roomOf(page), (inst: PageRoom) => textsOf(inst.document).map((t) => t.toDelta() as { insert: string; attributes?: Record<string, unknown> }[]));
const threadsOf = (page: string) => runInDurableObject(roomOf(page), (inst: PageRoom) => Object.keys(inst.document.getMap(THREADS_MAP).toJSON()).sort());

describe('GET /v1/pages/:id', () => {
  it('GET a row page has properties and parent data_source_id; GET a plain page has only title', async () => {
    const { db, p } = await tasks();
    const acik = (p('Durum').config as { options: { id: string }[] }).options[0]!.id;
    const [row] = await rows<{ id: string }>(ali, db, [{ title: 'Ödev', values: { [p('Durum').id]: acik, [p('Not').id]: [{ type: 'text', text: 'Bir not', styles: {} }], [p('Sorumlu').id]: [bea.id] } }]);
    const page = await ok(await v1('GET', `/v1/pages/${row!.id}`, beaToken));
    expect(page).toMatchObject({
      object: 'page', id: row!.id, in_trash: false, archived: false, is_locked: false, url: `${ORIGIN}/p/${row!.id}`,
      parent: { type: 'data_source_id', data_source_id: db, database_id: db },
      created_by: { object: 'user', id: ali.id },
    });
    expect(page.properties.Ad.title[0].plain_text).toBe('Ödev');
    expect(page.properties.Durum).toMatchObject({ type: 'select', select: { id: acik, name: 'Açık' } });
    expect(page.properties.Not.rich_text[0].plain_text).toBe('Bir not');
    expect(page.properties.Sorumlu).toMatchObject({ type: 'people', people: [{ object: 'user', id: bea.id }], has_more: false });
    expect(page.properties.Proje).toMatchObject({ type: 'relation', relation: [], has_more: false });
    // An undashed id reads the same page.
    expect((await ok(await v1('GET', `/v1/pages/${row!.id.replace(/-/g, '')}`, beaToken))).id).toBe(row!.id);

    const parent = await pageFor([[ali, 'full'], [bea, 'view']], 'Üst');
    const plain = await insertPage({ title: 'Düz sayfa', createdBy: ali.id, parent });
    const got = await ok(await v1('GET', `/v1/pages/${plain}`, beaToken));
    expect(Object.keys(got.properties)).toEqual(['title']);
    expect(got.properties.title).toMatchObject({ id: 'title', type: 'title', title: [{ plain_text: 'Düz sayfa' }] });
    expect(got.parent).toEqual({ type: 'page_id', page_id: parent });
    // A database is not a page; a hidden page and a missing one read alike.
    expect(await notionError(await v1('GET', `/v1/pages/${db}`, beaToken))).toEqual({ status: 400, code: 'validation_error', ernation_code: 'not_a_page' });
    const hidden = await insertPage({ title: 'Gizli', createdBy: ali.id, privateOf: ali.id });
    const a = await v1('GET', `/v1/pages/${hidden}`, beaToken);
    const b = await v1('GET', `/v1/pages/${crypto.randomUUID()}`, beaToken);
    expect(await notionError(a)).toEqual({ status: 404, code: 'object_not_found', ernation_code: 'page_not_found' });
    expect(await notionError(b)).toEqual({ status: 404, code: 'object_not_found', ernation_code: 'page_not_found' });
  });

  it('a row whose database the token cannot see has a workspace parent', async () => {
    const { id: db } = await newDb(ali, 'Kapalı görevler', [{ name: 'Puan', type: 'number' }], []);
    const [shared] = await rows<{ id: string }>(ali, db, [{ title: 'Paylaşılan' }]);
    await ownAcl(shared!.id, [[ali, 'full'], [bea, 'view']]);
    const res = await v1('GET', `/v1/pages/${shared!.id}`, beaToken);
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const page = JSON.parse(text);
    expect(page.parent).toEqual({ type: 'workspace', workspace: true });
    expect(page.properties.Ad.title[0].plain_text).toBe('Paylaşılan');
    expect(text).not.toContain(db);
    expect(text).not.toContain('Kapalı görevler');
  });
});

describe('POST /v1/pages', () => {
  it('POST a row with Notion property values creates it (select by name adds the option)', async () => {
    const { db } = await tasks();
    const res = await v1('POST', '/v1/pages', beaToken, {
      parent: { data_source_id: db },
      properties: { Ad: { title: rich('Yeni görev') }, Durum: { select: { name: 'Yeni seçenek' } }, Not: { rich_text: rich('Notlu') }, Sorumlu: { people: [{ id: ali.id }] } },
      markdown: '## Ayrıntı\nGövde metni',
    });
    const page = await ok(res);
    expect(page.parent).toEqual({ type: 'data_source_id', data_source_id: db, database_id: db });
    expect(page.properties.Ad.title[0].plain_text).toBe('Yeni görev');
    expect(page.properties.Durum.select.name).toBe('Yeni seçenek');
    expect(page.properties.Not.rich_text[0].plain_text).toBe('Notlu');
    const schema = (await json(await send('GET', `/api/databases/${db}`, ali))).database.schema as Schema;
    expect((schema.properties.find((x) => x.name === 'Durum')!.config as { options: { name: string }[] }).options.map((o) => o.name)).toEqual(['Açık', 'Yeni seçenek']);
    const md = await ok(await v1('GET', `/v1/pages/${page.id}/markdown`, beaToken));
    expect(md.markdown).toBe('## Ayrıntı\nGövde metni');
    // database_id names the same data source; a page parent makes a page with only a title.
    expect((await ok(await v1('POST', '/v1/pages', beaToken, { parent: { database_id: db }, properties: { Ad: { title: rich('İkinci') } } }))).parent.database_id).toBe(db);
    const under = await pageFor([[ali, 'full'], [bea, 'edit']]);
    const child = await ok(await v1('POST', '/v1/pages', beaToken, { parent: { page_id: under }, properties: { title: { title: rich('Alt sayfa') } }, icon: { type: 'emoji', emoji: '📌' } }));
    expect(child).toMatchObject({ parent: { type: 'page_id', page_id: under }, icon: { type: 'emoji', emoji: '📌' }, properties: { title: { title: [{ plain_text: 'Alt sayfa' }] } } });
  });

  it('a 2,001-character text object is refused', async () => {
    const { db } = await tasks();
    const long = await v1('POST', '/v1/pages', beaToken, { parent: { data_source_id: db }, properties: { Ad: { title: rich('x') }, Not: { rich_text: rich('a'.repeat(2001)) } } });
    expect(await notionError(long)).toEqual({ status: 400, code: 'validation_error', ernation_code: 'text_too_long' });
    const before = await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE parent_id = ?').bind(db).first<number>('n');
    expect(before).toBe(0);
    // An insert_content-less token cannot create.
    expect(await notionError(await v1('POST', '/v1/pages', readToken, { parent: { data_source_id: db }, properties: {} }))).toEqual({ status: 403, code: 'restricted_resource', ernation_code: 'capability_missing' });
  });
});

describe('PATCH /v1/pages/:id', () => {
  it('a member PATCHes a relation with only the visible ids → the hidden target stays', async () => {
    const { db, projects, p } = await tasks();
    const [web, mobil] = await rows<{ id: string }>(ali, projects, [{ title: 'Web' }, { title: 'Mobil' }]);
    const [row] = await rows<{ id: string }>(ali, db, [{ title: 'Bağlı', values: { [p('Proje').id]: [web!.id, mobil!.id] } }]);
    // Bea sees the task and the Web project only.
    await ownAcl(web!.id, [[ali, 'full'], [bea, 'view']]);
    const read = await ok(await v1('GET', `/v1/pages/${row!.id}`, beaToken));
    expect(read.properties.Proje.relation).toEqual([{ id: web!.id }]);
    const written = await ok(await v1('PATCH', `/v1/pages/${row!.id}`, beaToken, { properties: { Proje: read.properties.Proje } }));
    expect(written.properties.Proje.relation).toEqual([{ id: web!.id }]);
    const stored = await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(row!.id).first<string>('props');
    expect(JSON.parse(stored!)[p('Proje').id]).toEqual([web!.id, mobil!.id]);
    // A {hidden: n} item never reaches the write, and [] keeps the unseen target.
    await ok(await v1('PATCH', `/v1/pages/${row!.id}`, beaToken, { properties: { Proje: { relation: [{ hidden: 1 }, { $hidden: 0 }] } } }));
    expect(JSON.parse((await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(row!.id).first<string>('props'))!)[p('Proje').id]).toEqual([mobil!.id]);
  });

  it('a people write of a non-listable person is refused as the app\'s agent write refuses it', async () => {
    const { db, p } = await tasks([[bea, 'edit_content'], [guest, 'edit_content']]);
    const [row] = await rows<{ id: string }>(ali, db, [{ title: 'Kişili' }]);
    const v1Refusal = await notionError(await v1('PATCH', `/v1/pages/${row!.id}`, guestToken, { properties: { Sorumlu: { people: [{ id: dan.id }] } } }));
    const api = await send('PATCH', `/api/pages/${row!.id}/properties`, guest, { values: { [p('Sorumlu').id]: [dan.id] } });
    const apiCode = ((await api.json()) as { code: string }).code;
    expect(v1Refusal).toEqual({ status: api.status, code: 'validation_error', ernation_code: apiCode });
    // Someone the guest may list is written.
    const w = await ok(await v1('PATCH', `/v1/pages/${row!.id}`, guestToken, { properties: { Sorumlu: { people: [{ id: ali.id }] } } }));
    expect(w.properties.Sorumlu.people.map((x: { id: string }) => x.id)).toEqual([ali.id]);
  });

  it('PATCH properties with a stale properties_if_unchanged_since → 409 conflict_error', async () => {
    const { db } = await tasks([[bea, 'edit']]);
    const [row] = await rows<{ id: string }>(ali, db, [{ title: 'Kilitli zaman' }]);
    const first = await ok(await v1('PATCH', `/v1/pages/${row!.id}`, beaToken, { properties: { Not: { rich_text: rich('bir') } } }));
    const at = Date.parse(first.last_edited_time) - 1000;
    await ok(await v1('PATCH', `/v1/pages/${row!.id}`, beaToken, { properties: { Not: { rich_text: rich('iki') } } }));
    const stale = await v1('PATCH', `/v1/pages/${row!.id}`, beaToken, { properties: { Not: { rich_text: rich('üç') } }, properties_if_unchanged_since: new Date(at).toISOString() });
    expect(await notionError(stale)).toEqual({ status: 409, code: 'conflict_error', ernation_code: 'page_conflict' });
    // Title, icon and lock go through the page write.
    const renamed = await ok(await v1('PATCH', `/v1/pages/${row!.id}`, beaToken, { properties: { Ad: { title: rich('Yeni ad') } }, icon: { type: 'emoji', emoji: '🔥' } }));
    expect(renamed).toMatchObject({ icon: { type: 'emoji', emoji: '🔥' }, properties: { Ad: { title: [{ plain_text: 'Yeni ad' }] } } });
  });

  it('a refused PATCH writes nothing: no restore before a bad property, no icon before a stale properties clock (P7-R64)', async () => {
    const { db } = await tasks([[bea, 'full']]);
    const [row] = await rows<{ id: string }>(ali, db, [{ title: 'Kalan' }]);
    const first = await ok(await v1('PATCH', `/v1/pages/${row!.id}`, beaToken, { properties: { Not: { rich_text: rich('bir') } } }));
    await ok(await v1('PATCH', `/v1/pages/${row!.id}`, beaToken, { properties: { Not: { rich_text: rich('iki') } } }));
    const stale = await v1('PATCH', `/v1/pages/${row!.id}`, beaToken, { icon: { type: 'emoji', emoji: '🐢' }, properties: { Not: { rich_text: rich('üç') } }, properties_if_unchanged_since: new Date(Date.parse(first.last_edited_time) - 1000).toISOString() });
    expect(await notionError(stale)).toEqual({ status: 409, code: 'conflict_error', ernation_code: 'page_conflict' });
    expect(await e.DB.prepare('SELECT icon FROM pages WHERE id = ?').bind(row!.id).first<string | null>('icon')).toBeNull();
    await ok(await v1('PATCH', `/v1/pages/${row!.id}`, beaToken, { in_trash: true }));
    const bad = await v1('PATCH', `/v1/pages/${row!.id}`, beaToken, { in_trash: false, properties: { Yok: { rich_text: rich('x') } } });
    expect(await notionError(bad)).toMatchObject({ status: 400, code: 'validation_error', ernation_code: 'property_not_found' });
    expect(await e.DB.prepare('SELECT trashed_at FROM pages WHERE id = ?').bind(row!.id).first<number | null>('trashed_at')).not.toBeNull();
  });

  it('PATCH in_trash true then false trashes and restores', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'full']]);
    const page = await insertPage({ title: 'Çöpe gidecek', createdBy: ali.id, parent });
    expect((await ok(await v1('PATCH', `/v1/pages/${page}`, beaToken, { in_trash: true }))).in_trash).toBe(true);
    expect((await e.DB.prepare('SELECT trashed_at FROM pages WHERE id = ?').bind(page).first<number>('trashed_at'))).not.toBeNull();
    const back = await ok(await v1('PATCH', `/v1/pages/${page}`, beaToken, { archived: false }));
    expect(back).toMatchObject({ in_trash: false, archived: false });
    expect(await notionError(await v1('PATCH', `/v1/pages/${page}`, readToken, { in_trash: true }))).toEqual({ status: 403, code: 'restricted_resource', ernation_code: 'capability_missing' });
  });
});

describe('POST /v1/pages/:id/move', () => {
  it('a page moves under another page; a workspace parent is refused; under a data source it becomes a row (Task 4b)', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'full']]);
    const page = await insertPage({ title: 'Taşınan', createdBy: ali.id, parent });
    const target = await insertPage({ title: 'Hedef', createdBy: ali.id, parent });
    const moved = await ok(await v1('POST', `/v1/pages/${page}/move`, beaToken, { parent: { page_id: target } }));
    expect(moved.parent).toEqual({ type: 'page_id', page_id: target });
    expect(await notionError(await v1('POST', `/v1/pages/${page}/move`, beaToken, { parent: { type: 'workspace', workspace: true } }))).toEqual({ status: 400, code: 'validation_error', ernation_code: 'workspace_parent' });
    const { db } = await tasks([[bea, 'full']]);
    const row = await ok(await v1('POST', `/v1/pages/${page}/move`, beaToken, { parent: { data_source_id: db } }));
    expect(row.parent).toMatchObject({ type: 'data_source_id', data_source_id: db });
    // Back under a page through PATCH's `parent` (Notion's shape): a page again.
    const back = await ok(await v1('PATCH', `/v1/pages/${page}`, beaToken, { parent: { page_id: target } }));
    expect(back.parent).toEqual({ type: 'page_id', page_id: target });
    // A parent with properties (P7-R91): moved first, then the values written under the database's schema.
    const filled = await ok(await v1('PATCH', `/v1/pages/${page}`, beaToken, { parent: { database_id: db }, properties: { Not: { rich_text: rich('taşındı') }, Ad: { title: rich('Yeni ad') } } }));
    expect(filled.parent).toMatchObject({ type: 'data_source_id', data_source_id: db });
    expect(filled.properties.Not.rich_text[0].plain_text).toBe('taşındı');
    expect(filled.properties.Ad.title[0].plain_text).toBe('Yeni ad');
  });
});

describe('the Markdown endpoints', () => {
  it('GET markdown in windows joins to the body', async () => {
    const page = await bodyPage('');
    const unit = (i: number) => `Paragraf ${i} ${'kelime '.repeat(40)}\n- madde ${i}\n## Başlık ${i}`;
    const md = blocksToMarkdown(markdownToBlocks(Array.from({ length: 3_000 }, (_, i) => unit(i)).join('\n'), () => crypto.randomUUID()));
    expect(md.length).toBeGreaterThan(800_000);
    await e.DB.prepare('UPDATE pages SET content_md = ? WHERE id = ?').bind(md, page).run();
    const parts: string[] = [];
    let offset = 0;
    for (let n = 0; n < 10; n++) {
      const r = await ok(await v1('GET', `/v1/pages/${page}/markdown${offset ? `?start_offset=${offset}` : ''}`, beaToken));
      expect(r).toMatchObject({ object: 'page_markdown', id: page });
      parts.push(r.markdown);
      expect(r.markdown.length).toBeLessThanOrEqual(400_000);
      if (!r.truncated) {
        expect(r.next_offset).toBeNull();
        break;
      }
      expect(r.next_offset).toBeGreaterThan(offset);
      offset = r.next_offset;
    }
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.join('')).toBe(md);
    expect(await notionError(await v1('GET', `/v1/pages/${page}/markdown?start_offset=-1`, beaToken))).toMatchObject({ status: 400, code: 'validation_error' });
    // One code for a database on the markdown read and write (P7-R67).
    const { db } = await tasks();
    const dbCode = { status: 400, code: 'validation_error', ernation_code: 'database_has_no_content' };
    expect(await notionError(await v1('GET', `/v1/pages/${db}/markdown`, beaToken))).toEqual(dbCode);
    expect(await notionError(await v1('PATCH', `/v1/pages/${db}/markdown`, beaToken, { type: 'insert_content', insert_content: { content: 'x' } }))).toEqual(dbCode);
  });

  it('GET markdown renders a mention of a hidden page as "Erişilemeyen sayfa" with no id or link', async () => {
    const secret = await insertPage({ title: 'Gizli proje', createdBy: ali.id, privateOf: ali.id });
    const open = await insertPage({ title: 'Açık sayfa', createdBy: ali.id, teamspace: ts });
    const table = '| a | b |\n| --- | --- |\n| 1 | 2 |\n';
    const page = await bodyPage(`${table}\nBak: <mention-page id="${secret}">Gizli proje</mention-page> ve [bağ](/p/${secret}) ile <mention-page id="${open}">Açık sayfa</mention-page>\n<page id="${secret}">Gizli proje</page>\n- son`);
    await send('POST', `/api/teamspaces/${ts}/members`, owner, { user_id: bea.id, role: 'member' });
    for (const [lang, label] of [['tr', 'Erişilemeyen sayfa'], ['en', 'Inaccessible page']] as const) {
      const res = await v1('GET', `/v1/pages/${page}/markdown`, beaToken, undefined, lang === 'en' ? { 'accept-language': 'en-US' } : {});
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(text).not.toContain(secret);
      expect(text).not.toContain('Gizli proje');
      // Only the blocks naming the hidden page change; the table (and the blank line after it) stays as it was.
      expect(JSON.parse(text).markdown).toBe(`${table}\nBak: <hidden-page>${label}</hidden-page> ve <hidden-page>bağ</hidden-page> ile <mention-page id="${open}">Açık sayfa</mention-page>\n<page hidden>${label}</page>\n- son`);
    }
    // Its owner reads it whole.
    expect((await ok(await v1('GET', `/v1/pages/${page}/markdown`, aliToken))).markdown).toContain(secret);
  });

  it('PATCH markdown insert_content after a heading keeps an inline comment on another block', async () => {
    const page = await bodyPage('## Notlar\nBirinci paragraf metni\n## Değişiklik günlüğü\nSon satır');
    const thread = await comment(page, 1, 0, 7);
    const r = await ok(await v1('PATCH', `/v1/pages/${page}/markdown`, beaToken, { type: 'insert_content', insert_content: { content: '- 2 Aralık: yeni madde', after: '## Değişiklik günlüğü' } }));
    expect(r).toMatchObject({ object: 'page_markdown', id: page, warnings: [] });
    expect(new Date(r.edited_at).toISOString()).toBe(r.edited_at);
    expect((await ok(await v1('GET', `/v1/pages/${page}/markdown`, beaToken))).markdown).toBe('## Notlar\nBirinci paragraf metni\n## Değişiklik günlüğü\n- 2 Aralık: yeni madde\nSon satır');
    const deltas = await deltasOf(page);
    expect(deltas[1]).toEqual([{ insert: 'Birinci', attributes: { [commentMarkKey(thread)]: COMMENT_MARK_ATTRS(thread) } }, { insert: ' paragraf metni' }]);
    expect(await threadsOf(page)).toEqual([thread]);
  });

  it('PATCH markdown update_content inside a ```mermaid diagram and a code block in any language (Task 9c round 1): matched and updated, the rest of the page kept', async () => {
    const page = await bodyPage('Bağımlılıklar\n\n```mermaid\ngraph TD\n  A[Hub] --> B[Atlas]\n```\n\n```python\nx = 1\n```');
    const r = await ok(await v1('PATCH', `/v1/pages/${page}/markdown`, beaToken, { type: 'update_content', update_content: { content_updates: [
      { old_str: 'A[Hub] --> B[Atlas]', new_str: 'A[Hub] --> B[Atlas]\n  B --> C[ErNation]' },
      { old_str: 'x = 1', new_str: 'x = 2' },
    ] } }));
    expect(r.warnings).toEqual([]);
    const md = (await ok(await v1('GET', `/v1/pages/${page}/markdown`, beaToken))).markdown as string;
    expect(md).toContain('```mermaid\ngraph TD\n  A[Hub] --> B[Atlas]\n  B --> C[ErNation]\n```');
    expect(md).toContain('x = 2');
    expect(md).toContain('Bağımlılıklar');
    // The D1 copy has it too (the room copied it at once).
    expect(await e.DB.prepare('SELECT content_md FROM pages WHERE id = ?').bind(page).first<string>('content_md')).toContain('B --> C[ErNation]');
  });

  it('PATCH markdown update_content: an inline comment on the edited paragraph outside the replaced text survives; one inside it ends at the range edge', async () => {
    const page = await bodyPage('Başlık satırı\nBirinci paragraf metni');
    const outside = await comment(page, 1, 0, 7); // "Birinci"
    const across = await comment(page, 1, 8, 22); // "paragraf metni"
    const ids = await runInDurableObject(roomOf(page), (inst: PageRoom) => readBlocks(inst.document).map((b) => b.id));
    const r = await ok(await v1('PATCH', `/v1/pages/${page}/markdown`, beaToken, { type: 'update_content', update_content: { content_updates: [{ old_str: 'paragraf', new_str: 'bölüm' }, { old_str: 'yok böyle', new_str: 'x' }] } }));
    expect(r.warnings).toEqual(['Not found: “yok böyle”']);
    expect(await deltasOf(page)).toEqual([
      [{ insert: 'Başlık satırı' }],
      [
        { insert: 'Birinci', attributes: { [commentMarkKey(outside)]: COMMENT_MARK_ATTRS(outside) } },
        { insert: ' bölüm' },
        { insert: ' metni', attributes: { [commentMarkKey(across)]: COMMENT_MARK_ATTRS(across) } },
      ],
    ]);
    // The block keeps its id; the threads and the D1 copy (search included) follow.
    expect(await runInDurableObject(roomOf(page), (inst: PageRoom) => readBlocks(inst.document).map((b) => b.id))).toEqual(ids);
    expect(await threadsOf(page)).toEqual([outside, across].sort());
    const row = await e.DB.prepare('SELECT content_md, search_body FROM pages WHERE id = ?').bind(page).first<{ content_md: string; search_body: string }>();
    expect(row!.content_md).toBe('Başlık satırı\nBirinci bölüm metni');
    expect(row!.search_body).toContain('bolum');
    // A match across two blocks, a missing anchor and an ambiguous match are refused.
    const refused = async (body: unknown) => notionError(await v1('PATCH', `/v1/pages/${page}/markdown`, beaToken, body));
    expect(await refused({ type: 'update_content', update_content: { content_updates: [{ old_str: 'satırı\nBirinci', new_str: 'x' }] } })).toEqual({ status: 400, code: 'validation_error', ernation_code: 'match_spans_blocks' });
    expect(await refused({ type: 'update_content', update_content: { content_updates: [{ old_str: 'hiç', new_str: 'x' }] } })).toEqual({ status: 400, code: 'validation_error', ernation_code: 'match_not_found' });
    expect(await refused({ type: 'update_content', update_content: { content_updates: [{ old_str: 'i', new_str: 'x' }] } })).toEqual({ status: 400, code: 'validation_error', ernation_code: 'anchor_ambiguous' });
    expect(await refused({ type: 'insert_content', insert_content: { content: 'x', after: '## Yok' } })).toEqual({ status: 400, code: 'validation_error', ernation_code: 'anchor_not_found' });
    // A stale if_unchanged_since: 409.
    expect(await refused({ type: 'replace_content', replace_content: { new_str: 'x' }, if_unchanged_since: 1 })).toEqual({ status: 409, code: 'conflict_error', ernation_code: 'page_conflict' });
    // At most 50 updates a request (P7-R61).
    const many = Array.from({ length: 51 }, (_, i) => ({ old_str: `yok ${i}`, new_str: 'x' }));
    expect(await refused({ type: 'update_content', update_content: { content_updates: many } })).toEqual({ status: 400, code: 'validation_error', ernation_code: 'too_many_edits' });
  });

  it('a body edit keeps a hidden reference: a placeholder left in place by an update keeps it; a body holding one is refused (P7-R63); a drop or a new reference is refused with the markdown to merge into', async () => {
    const secret = await insertPage({ title: 'Gizli hedef', createdBy: ali.id, privateOf: ali.id });
    const page = await bodyPage(`Önce <mention-page id="${secret}">Gizli hedef</mention-page> sonra`);
    const read = await ok(await v1('GET', `/v1/pages/${page}/markdown`, beaToken));
    expect(read.markdown).toBe('Önce <hidden-page>Erişilemeyen sayfa</hidden-page> sonra');
    // An update around the placeholder, with the read's own clock (P7-R67).
    await ok(await v1('PATCH', `/v1/pages/${page}/markdown`, beaToken, { type: 'update_content', update_content: { content_updates: [{ old_str: 'Önce <hidden-page>Erişilemeyen sayfa</hidden-page>', new_str: 'Şimdi <hidden-page>Erişilemeyen sayfa</hidden-page>' }] }, if_unchanged_since: read.edited_at }));
    expect((await ok(await v1('GET', `/v1/pages/${page}/markdown`, aliToken))).markdown).toBe(`Şimdi <mention-page id="${secret}">Gizli hedef</mention-page> sonra`);
    // The read written back whole holds a placeholder: refused, fail closed.
    const back = await ok(await v1('GET', `/v1/pages/${page}/markdown`, beaToken));
    expect(await notionError(await v1('PATCH', `/v1/pages/${page}/markdown`, beaToken, { type: 'replace_content', replace_content: { new_str: back.markdown } })))
      .toEqual({ status: 400, code: 'validation_error', ernation_code: 'hidden_placeholder_in_body' });
    expect(await notionError(await v1('PATCH', `/v1/pages/${page}/markdown`, beaToken, { type: 'insert_content', insert_content: { content: '<hidden-page>Erişilemeyen sayfa</hidden-page>' } })))
      .toEqual({ status: 400, code: 'validation_error', ernation_code: 'hidden_placeholder_in_body' });
    // Dropping it: 409 with the body to merge into and its time.
    const dropped = await v1('PATCH', `/v1/pages/${page}/markdown`, beaToken, { type: 'replace_content', replace_content: { new_str: 'Hepsi silindi' } });
    const body = (await dropped.json()) as Record<string, string>;
    expect(dropped.status).toBe(409);
    expect(body).toMatchObject({ code: 'conflict_error', ernation_code: 'content_reference_changed', current_markdown: back.markdown, edited_at: back.edited_at });
    expect(JSON.stringify(body)).not.toContain(secret);
    const added = await v1('PATCH', `/v1/pages/${page}/markdown`, beaToken, { type: 'insert_content', insert_content: { content: `[yeni](${ORIGIN}/p/${secret.replace(/-/g, '')})` } });
    expect(await notionError(added)).toEqual({ status: 409, code: 'conflict_error', ernation_code: 'content_reference_changed' });
    expect((await ok(await v1('GET', `/v1/pages/${page}/markdown`, aliToken))).markdown).toBe(`Şimdi <mention-page id="${secret}">Gizli hedef</mention-page> sonra`);
    // A stale clock: the masked body to merge into.
    const stale = await v1('PATCH', `/v1/pages/${page}/markdown`, beaToken, { type: 'insert_content', insert_content: { content: 'x' }, if_unchanged_since: 1 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ ernation_code: 'page_conflict', current_markdown: back.markdown, edited_at: back.edited_at });
  });

  it('a hidden page and a missing one read byte for byte alike, on /v1 and MCP', async () => {
    const secret = await insertPage({ title: 'Gizli', createdBy: ali.id, privateOf: ali.id });
    const missing = crypto.randomUUID();
    const body = (id: string) => `Bak <mention-page id="${id}">Ad</mention-page> ve [bağ](/p/${id})\n<page id="${id}">Ad</page>\n<image src="/api/files/${id}/${crypto.randomUUID()}"/>`;
    const a = await bodyPage(body(secret));
    const b = await bodyPage(body(missing));
    const ra = await ok(await v1('GET', `/v1/pages/${a}/markdown`, beaToken));
    const rb = await ok(await v1('GET', `/v1/pages/${b}/markdown`, beaToken));
    expect(ra.markdown).toBe(rb.markdown);
    expect(ra.markdown).toBe('Bak <hidden-page>Erişilemeyen sayfa</hidden-page> ve <hidden-page>bağ</hidden-page>\n<page hidden>Erişilemeyen sayfa</page>\n<image hidden/>');
    const mcp = async (id: string) => {
      const r = await SELF.fetch(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${beaToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fetch', arguments: { id } } }),
      });
      const text = await r.text();
      const line = text.split('\n').find((l) => l.startsWith('data: ')) ?? text;
      return JSON.parse(JSON.parse(line.replace(/^data: /, '')).result.content[0].text).content as string;
    };
    expect(await mcp(a)).toBe(ra.markdown);
    expect(await mcp(b)).toBe(ra.markdown);
  });

  it('an access token reads /api content masked too, and its /api conflict reply is masked (P7-R66)', async () => {
    const secret = await insertPage({ title: 'Gizli plan', createdBy: ali.id, privateOf: ali.id });
    const page = await bodyPage(`Bak <mention-page id="${secret}">Gizli plan</mention-page>`);
    const api = (path: string, init: RequestInit = {}) => SELF.fetch(ORIGIN + path, { ...init, headers: { authorization: `Bearer ${beaToken}`, 'content-type': 'application/json', ...(init.headers ?? {}) } });
    const md = (await (await api(`/api/pages/${page}/content?format=markdown`)).json()) as { content: string; edited_at: number };
    expect(md.content).toBe('Bak <hidden-page>Erişilemeyen sayfa</hidden-page>');
    const json = await (await api(`/api/pages/${page}/content?format=json`)).text();
    expect(json).not.toContain(secret);
    expect(json).not.toContain('Gizli plan');
    // The person's own session (the app) reads it masked too (P5b-R43, final review H1), its conflict reply as well.
    expect(((await (await send('GET', `/api/pages/${page}/content`, bea)).json()) as { content: string }).content).toBe('Bak <hidden-page>Erişilemeyen sayfa</hidden-page>');
    const sessionConflict = await send('PUT', `/api/pages/${page}/content`, bea, { mode: 'append', markdown: 'x', if_unchanged_since: 1 });
    expect(sessionConflict.status).toBe(409);
    const sessionBody = await sessionConflict.text();
    expect(sessionBody).not.toContain(secret);
    expect(sessionBody).not.toContain('Gizli plan');
    const conflict = await api(`/api/pages/${page}/content`, { method: 'PUT', body: JSON.stringify({ mode: 'append', markdown: 'x', if_unchanged_since: 1 }) });
    const body = await conflict.text();
    expect(conflict.status).toBe(409);
    expect(JSON.parse(body)).toMatchObject({ code: 'page_conflict', current_markdown: 'Bak <hidden-page>Erişilemeyen sayfa</hidden-page>' });
    expect(body).not.toContain(secret);
    // A block write's conflict (the app's shapes) is masked for a token as well.
    const blocks = await api(`/api/pages/${page}/content`, { method: 'PUT', body: JSON.stringify({ mode: 'append', blocks: [], if_unchanged_since: 1 }) });
    expect(blocks.status).toBe(409);
    expect(await blocks.text()).not.toContain(secret);
  });

  it('a link naming a hidden row in its query (?peek=, any other id) is masked on MCP fetch, /v1 markdown and a token /api read; a view (?v=) is not a page', async () => {
    const { id: db } = await newDb(ali, 'Görülen tablo', [], [[bea, 'view']]);
    const [shown, hidden] = await rows<{ id: string }>(ali, db, [{ title: 'Açık satır' }, { title: 'Gizli satır' }]);
    await ownAcl(hidden!.id, [[ali, 'full']]);
    const view = crypto.randomUUID();
    const page = await bodyPage(`[bak](/p/${db}?peek=${hidden!.id})\n[öbür](/p/${db}?satir=${hidden!.id})\n[açık](/p/${db}?peek=${shown!.id})\n[görünüm](/p/${db}?v=${view})`);
    const expected = `<hidden-page>bak</hidden-page>\n<hidden-page>öbür</hidden-page>\n[açık](/p/${db}?peek=${shown!.id})\n[görünüm](/p/${db}?v=${view})`;
    expect((await ok(await v1('GET', `/v1/pages/${page}/markdown`, beaToken))).markdown).toBe(expected);
    const api = (await (await SELF.fetch(`${ORIGIN}/api/pages/${page}/content?format=markdown`, { headers: { authorization: `Bearer ${beaToken}` } })).json()) as { content: string };
    expect(api.content).toBe(expected);
    const r = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${beaToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fetch', arguments: { id: page } } }),
    });
    const text = await r.text();
    expect(text).not.toContain(hidden!.id);
    const line = text.split('\n').find((l) => l.startsWith('data: ')) ?? text;
    expect(JSON.parse(JSON.parse(line.replace(/^data: /, '')).result.content[0].text).content).toBe(expected);
  });

  it('a masked part dense with hidden references ends early; the parts join to the whole masked body, on /v1 and a token /api read', async () => {
    const secret = await insertPage({ title: 'Gizli', createdBy: ali.id, privateOf: ali.id });
    const lines = Array.from({ length: 800 }, (_, i) => `Satır ${i}: <mention-page id="${secret}">Gizli</mention-page> ${'metin '.repeat(6)}son`);
    const page = await bodyPage(lines.join('\n'));
    const masked = lines.map((l) => l.replace(`<mention-page id="${secret}">Gizli</mention-page>`, '<hidden-page>Erişilemeyen sayfa</hidden-page>')).join('\n');
    const walk = async (read: (offset: number) => Promise<{ markdown: string; next: number | null }>) => {
      const parts: string[] = [];
      let offset = 0;
      for (let n = 0; n < 50; n++) {
        const r = await read(offset);
        parts.push(r.markdown);
        if (r.next === null) break;
        offset = r.next;
      }
      return parts;
    };
    const viaV1 = await walk(async (o) => {
      const r = await ok(await v1('GET', `/v1/pages/${page}/markdown${o ? `?start_offset=${o}` : ''}`, beaToken));
      return { markdown: r.markdown, next: r.next_offset };
    });
    // The body is ~80,000 characters, under one 200,000-character part: it is cut only by the masking budget.
    expect(viaV1.length).toBeGreaterThan(2);
    expect(viaV1.join('')).toBe(masked);
    const viaApi = await walk(async (o) => {
      const r = (await (await SELF.fetch(`${ORIGIN}/api/pages/${page}/content?format=markdown${o ? `&start_offset=${o}` : ''}`, { headers: { authorization: `Bearer ${beaToken}` } })).json()) as { content: string; next_offset: number | null };
      return { markdown: r.content, next: r.next_offset };
    });
    expect(viaApi.join('')).toBe(masked);
    expect(viaApi.length).toBe(viaV1.length);
  });

  it('a body D1 could not hold is refused before the page exists (413 page_content_full), nothing left in the trash', async () => {
    const under = await pageFor([[ali, 'full'], [bea, 'edit']]);
    const res = await v1('POST', '/v1/pages', beaToken, { parent: { page_id: under }, properties: { title: { title: rich('Dolu') } }, markdown: 'a\n'.repeat(99_999) + 'a' });
    expect(await notionError(res)).toEqual({ status: 413, code: 'validation_error', ernation_code: 'page_content_full' });
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE parent_id = ?').bind(under).first<number>('n')).toBe(0);
  });

  it('token edits on one room past its budget get 429 room_busy with Retry-After (P7-R70)', async () => {
    const page = await bodyPage('Bütçe');
    await runInDurableObject(roomOf(page), (inst: PageRoom) => {
      inst.editCostMs = () => 2_500;
    });
    await ok(await v1('PATCH', `/v1/pages/${page}/markdown`, beaToken, { type: 'insert_content', insert_content: { content: 'bir' } }));
    const busy = await v1('PATCH', `/v1/pages/${page}/markdown`, beaToken, { type: 'insert_content', insert_content: { content: 'iki' } });
    expect(busy.status).toBe(429);
    expect(Number(busy.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(((await busy.json()) as { ernation_code: string }).ernation_code).toBe('room_busy');
    // The web session's own write is not refused.
    expect((await send('PUT', `/api/pages/${page}/content`, bea, { mode: 'append', markdown: 'oturum' })).status).toBe(200);
  });

  it('a body holding a placeholder is refused on every write path, and a refused body creates nothing (P7-R63, P7-R64)', async () => {
    const under = await pageFor([[ali, 'full'], [bea, 'edit']]);
    const kids = async () => (await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE parent_id = ?').bind(under).first<number>('n'))!;
    const create = (markdown: string) => v1('POST', '/v1/pages', beaToken, { parent: { page_id: under }, properties: { title: { title: rich('Yeni') } }, markdown });
    expect(await notionError(await create('a <hidden-page>Erişilemeyen sayfa</hidden-page>'))).toEqual({ status: 400, code: 'validation_error', ernation_code: 'hidden_placeholder_in_body' });
    const secret = await insertPage({ title: 'Gizli', createdBy: ali.id, privateOf: ali.id });
    expect(await notionError(await create(`<mention-page id="${secret}">x</mention-page>`))).toEqual({ status: 409, code: 'conflict_error', ernation_code: 'content_reference_changed' });
    expect(await notionError(await create('x'.repeat(200_001)))).toEqual({ status: 413, code: 'validation_error', ernation_code: 'content_too_large' });
    const { db } = await tasks();
    expect(await notionError(await v1('POST', '/v1/pages', beaToken, { parent: { data_source_id: db }, properties: { Ad: { title: rich('x') } }, markdown: '<page hidden>x</page>' })))
      .toEqual({ status: 400, code: 'validation_error', ernation_code: 'hidden_placeholder_in_body' });
    // A cover is a page write: an edit_content member cannot add a row with one, and no row is left.
    expect(await notionError(await v1('POST', '/v1/pages', beaToken, { parent: { data_source_id: db }, properties: {}, cover: { type: 'external', external: { url: 'https://ornek.test/k.png' } } })))
      .toEqual({ status: 403, code: 'restricted_resource', ernation_code: 'forbidden' });
    expect(await kids()).toBe(0);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE parent_id = ?').bind(db).first<number>('n')).toBe(0);
    // The generic /api write and MCP create-pages refuse it too.
    const page = await bodyPage('Gövde');
    for (const who of [bea]) {
      const r = await send('PUT', `/api/pages/${page}/content`, who, { mode: 'append', markdown: '<image hidden/>' });
      expect([r.status, ((await r.json()) as { code: string }).code]).toEqual([400, 'hidden_placeholder_in_body']);
    }
    const viaToken = await SELF.fetch(`${ORIGIN}/api/pages/${page}/content`, { method: 'PUT', headers: { authorization: `Bearer ${beaToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'replace', markdown: 'x <hidden-page>y</hidden-page>' }) });
    expect([viaToken.status, ((await viaToken.json()) as { code: string }).code]).toEqual([400, 'hidden_placeholder_in_body']);
    expect((await ok(await v1('GET', `/v1/pages/${page}/markdown`, beaToken))).markdown).toBe('Gövde');
  });

  it('markdown insert of a <database> tag and a button follows Plan 5 and Plan 6 rules', async () => {
    const page = await bodyPage('Gövde');
    const { id: child } = await newDb(ali, 'Satır içi', [], [], { parent: page, subpageBlock: false });
    const { id: elsewhere } = await newDb(ali, 'Başka yerde', [], [[bea, 'view']]);
    const insert = (content: string) => v1('PATCH', `/v1/pages/${page}/markdown`, beaToken, { type: 'insert_content', insert_content: { content } });
    // The page's own inline database is kept; another page's is dropped, never created (F13), as PUT content does.
    await ok(await insert(`<database id="${child}"/>\n<database id="${elsewhere}"/>\nSon`));
    expect((await ok(await v1('GET', `/v1/pages/${page}/markdown`, beaToken))).markdown).toBe(`Gövde\n<database id="${child}"/>\nSon`);
    // A button whose template holds a sub-page is refused exactly as a content write refuses it.
    const button = '```ernation-button name="Ekle"\n<page id="' + child + '">x</page>\n```';
    const viaV1 = await notionError(await insert(button));
    const viaApi = await send('PUT', `/api/pages/${page}/content`, bea, { mode: 'append', markdown: button });
    expect(viaV1).toEqual({ status: viaApi.status, code: 'validation_error', ernation_code: ((await viaApi.json()) as { code: string }).code });
    // A plain button is written.
    await ok(await insert('```ernation-button name="Ekle"\n- [ ] yapılacak\n```'));
    expect((await ok(await v1('GET', `/v1/pages/${page}/markdown`, beaToken))).markdown).toContain('ernation-button name="Ekle"');
  });

  it('a read_content token cannot PATCH; a template body takes no token write (a template is a missing page to a token, P7-R68)', async () => {
    const page = await bodyPage('Okunur');
    expect((await ok(await v1('GET', `/v1/pages/${page}/markdown`, readToken))).markdown).toBe('Okunur');
    expect(await notionError(await v1('PATCH', `/v1/pages/${page}/markdown`, readToken, { type: 'replace_content', replace_content: { new_str: 'x' } })))
      .toEqual({ status: 403, code: 'restricted_resource', ernation_code: 'capability_missing' });
    const { db } = await tasks([[bea, 'full']]);
    const made = await send('POST', `/api/databases/${db}/templates`, ali, { title: 'Şablon' });
    expect(made.status).toBe(201);
    const tpl = ((await made.json()) as { template: { id: string } }).template.id;
    expect(await notionError(await v1('PATCH', `/v1/pages/${tpl}/markdown`, beaToken, { type: 'insert_content', insert_content: { content: 'ajan' } })))
      .toEqual({ status: 404, code: 'object_not_found', ernation_code: 'page_not_found' });
  });
});

// Task 3 + Task 4 merge: /v1 property writes go through the Workspace DO's hiddenPlan (P7-R75), as
// MCP's do. A token reads a url naming a page it cannot see as null, a file naming one left out and a
// mention of one as a `$hidden` placeholder; written back, none of them deletes the hidden value, and a
// forged placeholder or a new reference to a hidden page is refused (409) with nothing written.
describe('hidden data on /v1 property writes (hiddenPlan, P7-R75)', () => {
  /** A database with a url, a files and a rich text property, and a row ali wrote naming ali's private page. */
  async function hiddenRow() {
    const secret = await insertPage({ title: 'Gizli proje', createdBy: ali.id, privateOf: ali.id });
    const seen = await insertPage({ title: 'Açık sayfa', createdBy: ali.id, teamspace: ts });
    await send('POST', `/api/teamspaces/${ts}/members`, owner, { user_id: bea.id, role: 'member' });
    const db = await newDb(ali, 'Gizli bağlar', [
      { name: 'Bağlantı', type: 'url' },
      { name: 'Ekler', type: 'files' },
      { name: 'Not', type: 'rich_text' },
    ], [[bea, 'edit_content']]);
    const p = (name: string) => db.schema.properties.find((x) => x.name === name)!.id;
    const [row] = await rows<{ id: string }>(ali, db.id, [{
      title: 'Gizli satır',
      values: {
        [p('Bağlantı')]: `${ORIGIN}/p/${secret}`,
        [p('Ekler')]: [{ name: 'gizli.pdf', url: `${ORIGIN}/p/${secret}` }, { name: 'açık.pdf', url: 'https://example.com/acik.pdf' }],
        [p('Not')]: [{ type: 'text', text: 'Bak: ', styles: {} }, { type: 'mention', props: { kind: 'page', id: secret, date: '', label: 'Gizli proje' } }],
      },
    }]);
    return { db: db.id, row: row!.id, secret, seen, p };
  }
  const propsOf = async (id: string) => (await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(id).first<string>('props'))!;
  const rowCount = async (db: string) => (await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE parent_id = ?').bind(db).first<number>('n'))!;
  const placeholder = (n: number) => ({ type: 'text', text: { content: 'Erişilemeyen sayfa', link: null }, plain_text: 'Erişilemeyen sayfa', $hidden: n });

  it('PATCH: a masked url, file list and text written back keep their hidden values; replacing the hidden url, a forged placeholder or a new hidden reference is refused and writes nothing', async () => {
    const h = await hiddenRow();
    const read = await ok(await v1('GET', `/v1/pages/${h.row}`, beaToken));
    const text = JSON.stringify(read);
    expect(text).not.toContain(h.secret);
    expect(read.properties.Bağlantı.url).toBeNull();
    expect(read.properties.Ekler.files.map((f: { name: string }) => f.name)).toEqual(['açık.pdf']);
    expect(read.properties.Not.rich_text.map((t: { plain_text: string }) => t.plain_text).join('')).toBe('Bak: Erişilemeyen sayfa');
    const before = await propsOf(h.row);

    // Written back as read: the hidden url, file and mention all stay.
    await ok(await v1('PATCH', `/v1/pages/${h.row}`, beaToken, { properties: { Bağlantı: read.properties.Bağlantı, Ekler: read.properties.Ekler, Not: read.properties.Not } }));
    const kept = JSON.parse(await propsOf(h.row));
    expect(kept[h.p('Bağlantı')]).toBe(`${ORIGIN}/p/${h.secret}`);
    expect(kept[h.p('Ekler')].map((f: { name: string }) => f.name)).toEqual(['gizli.pdf', 'açık.pdf']);
    expect(kept[h.p('Not')]).toEqual(JSON.parse(before)[h.p('Not')]);
    // A new file list applies around the hidden file, which keeps its place.
    await ok(await v1('PATCH', `/v1/pages/${h.row}`, beaToken, { properties: { Ekler: { files: [{ name: 'yeni.pdf', type: 'external', external: { url: 'https://example.com/yeni.pdf' } }] } } }));
    expect(JSON.parse(await propsOf(h.row))[h.p('Ekler')].map((f: { name: string }) => f.name)).toEqual(['gizli.pdf', 'yeni.pdf']);

    const now = await propsOf(h.row);
    const changed = { status: 409, code: 'conflict_error', ernation_code: 'hidden_reference_changed' };
    // A url or file naming a page the writer cannot see: the same code as text (P7-R87).
    const unseen = changed;
    const refusals: [Record<string, unknown>, typeof changed][] = [
      // One value field cannot keep the hidden url and take a new one (the DO's hiddenPlan).
      [{ Bağlantı: { url: 'https://example.com/baska' } }, changed],
      // A second placeholder that stands for nothing stored.
      [{ Not: { rich_text: [...read.properties.Not.rich_text, placeholder(1)] } }, changed],
      // The placeholder dropped: the hidden mention would be deleted.
      [{ Not: { rich_text: rich('Bak: hiçbir şey') } }, changed],
      // A new mention of the hidden page, and new references to it in a url and in a file.
      [{ Not: { rich_text: [...read.properties.Not.rich_text, { type: 'mention', mention: { type: 'page', page: { id: h.secret } } }] } }, changed],
      [{ Bağlantı: { url: `${ORIGIN}/p/${h.secret}?x=1` } }, unseen],
      [{ Ekler: { files: [{ name: 'sahte.pdf', type: 'external', external: { url: `${ORIGIN}/p/${h.secret}` } }] } }, unseen],
    ];
    for (const [properties, want] of refusals) {
      expect(await notionError(await v1('PATCH', `/v1/pages/${h.row}`, beaToken, { properties })), JSON.stringify(properties)).toEqual(want);
      expect(await propsOf(h.row), JSON.stringify(properties)).toBe(now);
    }
    // A visible reference is written.
    await ok(await v1('PATCH', `/v1/pages/${h.row}`, beaToken, { properties: { Not: { rich_text: [...read.properties.Not.rich_text, { type: 'mention', mention: { type: 'page', page: { id: h.seen } } }] } } }));
    const last = JSON.parse(await propsOf(h.row))[h.p('Not')] as { type: string; props?: { id: string } }[];
    expect(last.filter((i) => i.type === 'mention').map((i) => i.props!.id)).toEqual([h.secret, h.seen]);
  });

  it('POST: a new row refuses a forged placeholder and any reference to a page the token cannot see (409); no row is created', async () => {
    const h = await hiddenRow();
    const count = await rowCount(h.db);
    const changed = { status: 409, code: 'conflict_error', ernation_code: 'hidden_reference_changed' };
    const unseen = changed;
    const refusals: [Record<string, unknown>, typeof changed][] = [
      [{ Not: { rich_text: [placeholder(0)] } }, changed],
      [{ Not: { rich_text: [{ type: 'mention', mention: { type: 'page', page: { id: h.secret } } }] } }, changed],
      [{ Bağlantı: { url: `${ORIGIN}/p/${h.secret}` } }, unseen],
      [{ Ekler: { files: [{ name: 'sahte.pdf', type: 'external', external: { url: `${ORIGIN}/p/${h.secret}` } }] } }, unseen],
    ];
    for (const [properties, want] of refusals) {
      expect(await notionError(await v1('POST', '/v1/pages', beaToken, { parent: { data_source_id: h.db }, properties: { Ad: { title: rich('Yazılmamalı') }, ...properties } })), JSON.stringify(properties)).toEqual(want);
      expect(await rowCount(h.db), JSON.stringify(properties)).toBe(count);
    }
    await ok(await v1('POST', '/v1/pages', beaToken, { parent: { data_source_id: h.db }, properties: { Ad: { title: rich('Yazılır') }, Bağlantı: { url: `${ORIGIN}/p/${h.seen}` } } }));
    expect(await rowCount(h.db)).toBe(count + 1);
  });

  it('the DO refuses what the Worker let through: its stored-form hiddenPlan checks a /v1 write against the row as it is now', async () => {
    // The Worker merges a /v1 text against the stored value it read; between that read and the DO's
    // write the value may change. The DO checks the written value against the row it holds.
    const h = await hiddenRow();
    const ws = e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
    const by = { id: bea.id, role: 'member' as const };
    const before = await propsOf(h.row);
    const notion = { origin: ORIGIN };
    const cases: Record<string, unknown>[] = [
      // An id-less mention (a placeholder that reached the store) is forged.
      { [h.p('Not')]: [{ type: 'mention', props: { kind: 'page', id: '', date: '', label: 'Erişilemeyen sayfa' } }] },
      // The stored hidden mention dropped, or a second one added.
      { [h.p('Not')]: [{ type: 'text', text: 'yok', styles: {} }] },
      { [h.p('Not')]: [{ type: 'mention', props: { kind: 'page', id: h.secret, date: '', label: 'x' } }, { type: 'mention', props: { kind: 'page', id: h.secret, date: '', label: 'x' } }] },
      { [h.p('Bağlantı')]: 'https://example.com/baska' },
      // A new file naming the hidden page.
      { [h.p('Ekler')]: [{ name: 'sahte.pdf', url: `${ORIGIN}/p/${h.secret}?y=1` }] },
    ];
    for (const values of cases) {
      const r = await ws.writeValues(by, h.row, values, { notion });
      expect(r, JSON.stringify(values)).toMatchObject({ ok: false, status: 409, code: 'hidden_reference_changed' });
      expect(await propsOf(h.row)).toBe(before);
    }
    const made = await ws.createRows(by, h.db, [{ title: 'Sahte', values: { [h.p('Not')]: [{ type: 'mention', props: { kind: 'page', id: '', date: '', label: 'Erişilemeyen sayfa' } }] } }], { pages: true, notion });
    expect(made).toMatchObject({ ok: false, status: 409, code: 'hidden_reference_changed' });
    // A null url (as read) keeps the hidden one.
    expect(await ws.writeValues(by, h.row, { [h.p('Bağlantı')]: null }, { notion })).toMatchObject({ ok: true });
    expect(JSON.parse(await propsOf(h.row))[h.p('Bağlantı')]).toBe(`${ORIGIN}/p/${h.secret}`);
  });
});
