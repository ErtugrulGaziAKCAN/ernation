import { env, runInDurableObject, SELF } from 'cloudflare:test';
import type { Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { dbHelpers, json, ops, pid, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, insertPage, newUser, ORIGIN, send, type Who } from './helpers';
import { ok as mcpOk, refused as mcpRefused } from './mcp-helpers';
import type { Workspace } from '../src/databases/workspace-do';

// Data sources, databases, queries and property items on /v1 (Plan 7 Task 3; spec §8): Notion's
// shapes over the Workspace DO's masked rows, data source ids (`databases.data_source_id`, else the
// database id), keyset cursors (P7-R31/F24) and the flat sub-item listing (P7-R30/F23). An invented
// "Görevler" database holds a property of every type.

const V = '2025-09-03';
let owner: Who;
let member: Who;
let genel = '';
let ownerToken = '';
let memberToken = '';
let memberRead = '';

const place = { owner: null as unknown as Who, teamspace: '' };
const { newDb, pageFor } = dbHelpers(() => place);

async function mint(who: Who, capabilities?: string[]): Promise<string> {
  const res = await send('POST', '/api/tokens', who, { label: 'Atlas', ...(capabilities ? { capabilities } : {}) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

/** A /v1 call with `token` and Notion-Version. */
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
  expect(res.headers.get('notion-version')).toBe(V);
  return JSON.parse(text);
}
async function v1err(res: Response, status: number, code: string, ernation: string) {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  const body = JSON.parse(text) as { object: string; code: string; ernation_code: string };
  expect(body).toMatchObject({ object: 'error', status, code, ernation_code: ernation });
  return body;
}

type Page = { object: 'page'; id: string; properties: Record<string, { id: string; type: string; [k: string]: unknown }>; parent: Record<string, unknown>; [k: string]: unknown };
type List = { object: 'list'; results: Page[]; next_cursor: string | null; has_more: boolean; type: string; page_or_data_source: object };
const query = (ds: string, token: string, body: Record<string, unknown> = {}, qs = '') => v1ok('POST', `/v1/data_sources/${ds}/query${qs}`, token, body) as Promise<List>;

/** Every page of a query: the ids in order. */
async function walk(ds: string, token: string, body: Record<string, unknown>, between: (page: number, seen: string[]) => Promise<void> = async () => {}) {
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const out: List = await query(ds, token, { ...body, ...(cursor ? { start_cursor: cursor } : {}) });
    seen.push(...out.results.map((r) => r.id));
    if (!out.has_more) {
      expect(out.next_cursor).toBeNull();
      return seen;
    }
    expect(typeof out.next_cursor).toBe('string');
    cursor = out.next_cursor;
    await between(page, seen);
  }
  throw new Error('the walk did not end');
}

const setEdited = (id: string, at: number) => env.DB.prepare('UPDATE pages SET edited_at = ?2 WHERE id = ?1').bind(id, at).run();
const liveRows = async (db: string) =>
  (await env.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' AND trashed_at IS NULL`).bind(db).all<{ id: string }>()).results.map((r) => r.id);

let gorevler: { id: string; schema: Schema; parent: string };
let projeler: { id: string; schema: Schema; parent: string };
let hiddenDb = '';

beforeAll(async () => {
  owner = await bootstrapOwner('owner@v1ds.test');
  genel = await createTeamspace(owner, 'Genel', 'open');
  member = await newUser(owner, 'member@v1ds.test', 'member');
  place.owner = owner;
  place.teamspace = genel;
  ownerToken = await mint(owner);
  memberToken = await mint(member);
  memberRead = await mint(member, ['read_content']);
  projeler = await newDb(owner, 'Projeler', [{ name: 'Bütçe', type: 'number' }], [[member, 'edit']]);
  gorevler = await newDb(
    owner,
    'Görevler',
    [
      { name: 'Notlar', type: 'rich_text' },
      { name: 'Puan', type: 'number' },
      { name: 'Seçim', type: 'select', config: { options: [{ name: 'A' }, { name: 'B' }] } },
      { name: 'Etiketler', type: 'multi_select', config: { options: [{ name: 'acil' }] } },
      { name: 'Durum', type: 'status' },
      { name: 'Tarih', type: 'date' },
      { name: 'Sorumlu', type: 'people' },
      { name: 'Dosyalar', type: 'files' },
      { name: 'Tamam', type: 'checkbox' },
      { name: 'Bağlantı', type: 'url' },
      { name: 'Eposta', type: 'email' },
      { name: 'Telefon', type: 'phone' },
      { name: 'Yer', type: 'place' },
      { name: 'No', type: 'unique_id', config: { prefix: 'GRV' } },
      { name: 'Oluşturma', type: 'created_time' },
      { name: 'Oluşturan', type: 'created_by' },
      { name: 'Düzenleme', type: 'last_edited_time' },
      { name: 'Düzenleyen', type: 'last_edited_by' },
    ],
    [[member, 'edit']],
  );
  // A database only the owner sees, related from Görevler (P7-R12/F5).
  const secret = await newDb(owner, 'Gizli veritabanı');
  hiddenDb = secret.id;
  gorevler.schema = await ops(owner, gorevler.id, [
    { op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler.id }, two_way: true, partner_name: 'Görevler' } },
    { op: 'add', property: { name: 'Gizli', type: 'relation', config: { target: hiddenDb } } },
    { op: 'add', property: { name: 'İki kat', type: 'formula', config: { expression: 'prop("Puan") * 2' } } },
  ]);
  gorevler.schema = await ops(owner, gorevler.id, [{ op: 'add', property: { name: 'Bütçe', type: 'rollup', config: { relation: pid(gorevler.schema, 'Proje'), target: pid(projeler.schema, 'Bütçe'), function: 'sum' } } }]);
});

describe('data sources', () => {
  it('GET data source returns properties by name with Notion types (phone_number) and status groups To-do / In progress / Complete', async () => {
    const ds = await v1ok('GET', `/v1/data_sources/${gorevler.id}`, memberRead);
    expect(ds).toMatchObject({
      object: 'data_source', id: gorevler.id, parent: { type: 'database_id', database_id: gorevler.id },
      in_trash: false, archived: false, url: `${ORIGIN}/p/${gorevler.id}`,
    });
    expect(ds.title.map((t: { plain_text: string }) => t.plain_text).join('')).toBe('Görevler');
    expect(ds.database_parent).toEqual({ type: 'page_id', page_id: gorevler.parent });
    expect(new Date(ds.created_time).toISOString()).toBe(ds.created_time);
    const props = ds.properties as Record<string, { id: string; name: string; type: string; [k: string]: any }>;
    expect(Object.keys(props)).toEqual(expect.arrayContaining(['Ad', 'Notlar', 'Puan', 'Telefon', 'Durum', 'Proje', 'Bütçe', 'İki kat', 'No']));
    expect(props.Telefon!.type).toBe('phone_number');
    expect(props.Ad).toMatchObject({ id: 'title', name: 'Ad', type: 'title', title: {} });
    expect(props.Durum!.status.groups.map((g: { name: string }) => g.name)).toEqual(['To-do', 'In progress', 'Complete']);
    expect(props.Seçim!.select.options.map((o: { name: string }) => o.name)).toEqual(['A', 'B']);
    expect(props.Proje).toMatchObject({ type: 'relation', relation: { data_source_id: projeler.id, database_id: projeler.id, type: 'dual_property', dual_property: { synced_property_name: 'Görevler' } } });
    expect(props.Bütçe).toMatchObject({ type: 'rollup', rollup: { relation_property_name: 'Proje', rollup_property_name: 'Bütçe', function: 'sum' } });
    expect(props.No).toMatchObject({ type: 'unique_id', unique_id: { prefix: 'GRV' } });
    // The database object names its one data source.
    const db = await v1ok('GET', `/v1/databases/${gorevler.id}`, memberRead);
    expect(db).toMatchObject({ object: 'database', id: gorevler.id, is_inline: false, is_locked: false, in_trash: false, parent: { type: 'page_id', page_id: gorevler.parent } });
    expect(db.data_sources).toEqual([{ id: gorevler.id, name: 'Görevler' }]);
  });

  it('a relation to a hidden database shows no data_source_id or database_id in GET data source (P7-R12/F5)', async () => {
    const res = await v1(  'GET', `/v1/data_sources/${gorevler.id}`, memberRead);
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain(hiddenDb);
    const gizli = (JSON.parse(text) as { properties: Record<string, any> }).properties.Gizli;
    expect(gizli).toEqual({ id: expect.any(String), name: 'Gizli', type: 'relation', description: '', relation: { type: 'single_property', single_property: {} } });
    // The owner sees it.
    expect((await v1ok('GET', `/v1/data_sources/${gorevler.id}`, ownerToken)).properties.Gizli.relation.database_id).toBe(hiddenDb);
    // The hidden database itself is not found, as a missing one.
    await v1err(await v1('GET', `/v1/data_sources/${hiddenDb}`, memberRead), 404, 'object_not_found', 'page_not_found');
    await v1err(await v1('GET', `/v1/data_sources/${crypto.randomUUID()}`, memberRead), 404, 'object_not_found', 'page_not_found');
    await v1err(await v1('GET', `/v1/databases/${hiddenDb}`, memberRead), 404, 'object_not_found', 'page_not_found');
  });

  it('a data_source_id set in D1 resolves for GET, query and MCP fetch; the database id resolves too', async () => {
    const db = await newDb(owner, 'Kaynaklı', [], [[member, 'edit']]);
    await rows(owner, db.id, [{ title: 'Bir' }]);
    const ds = crypto.randomUUID();
    await env.DB.prepare('UPDATE databases SET data_source_id = ? WHERE page_id = ?').bind(ds, db.id).run();
    for (const id of [ds, db.id, ds.replace(/-/g, '')]) {
      const got = await v1ok('GET', `/v1/data_sources/${id}`, memberRead);
      expect(got).toMatchObject({ object: 'data_source', id: ds, parent: { type: 'database_id', database_id: db.id } });
      const q = await query(id, memberRead);
      expect(q.results.map((r) => r.id)).toHaveLength(1);
      expect(q.results[0]!.parent).toEqual({ type: 'data_source_id', data_source_id: ds, database_id: db.id });
    }
    expect((await v1ok('GET', `/v1/databases/${db.id}`, memberRead)).data_sources).toEqual([{ id: ds, name: 'Kaynaklı' }]);
    expect((await mcpOk(memberToken, 'fetch', { id: `collection://${ds}` })).id).toBe(db.id);
    expect((await mcpOk(memberToken, 'fetch', { id: ds })).id).toBe(db.id);
  });

  it('PATCH data source adds a two-way relation, renames a property and deletes one; a read_content token cannot PATCH (403 restricted_resource)', async () => {
    const db = await newDb(owner, 'Değişen', [{ name: 'Puan', type: 'number' }, { name: 'Silinecek', type: 'email' }], [[member, 'edit']]);
    const body = {
      title: [{ type: 'text', text: { content: 'Değişti' } }],
      properties: {
        Bağ: { type: 'relation', relation: { data_source_id: projeler.id, type: 'dual_property', dual_property: { synced_property_name: 'Değişenler' } } },
        Puan: { name: 'Skor' },
        Silinecek: null,
      },
    };
    await v1err(await v1('PATCH', `/v1/data_sources/${db.id}`, memberRead, body), 403, 'restricted_resource', 'capability_missing');
    const out = await v1ok('PATCH', `/v1/data_sources/${db.id}`, memberToken, body);
    expect(Object.keys(out.properties).sort()).toEqual(['Ad', 'Bağ', 'Skor'].sort());
    expect(out.properties.Bağ).toMatchObject({ type: 'relation', relation: { data_source_id: projeler.id, type: 'dual_property', dual_property: { synced_property_name: 'Değişenler' } } });
    expect(out.properties.Skor.type).toBe('number');
    expect(out.title.map((t: { plain_text: string }) => t.plain_text).join('')).toBe('Değişti');
    const other = await v1ok('GET', `/v1/data_sources/${projeler.id}`, memberRead);
    expect(other.properties.Değişenler).toMatchObject({ type: 'relation', relation: { database_id: db.id, type: 'dual_property' } });
  });

  it('PATCH data source writing a people property back keeps its row_access, (Plan 5b Task 5: pinned, a v1 client has no row_access field)', async () => {
    const db = await newDb(owner, 'Erişimli', [{ name: 'Sorumlu', type: 'people' }, { name: 'Not', type: 'rich_text' }]);
    const sorumlu = pid(db.schema, 'Sorumlu');
    await ops(owner, db.id, [{ op: 'update', id: sorumlu, config: { row_access: 'edit' } }]);
    // A read written back (Notion's people config has no row access): the level stays and so do the grants.
    const [row] = await rows(owner, db.id, [{ title: 'Satır', values: { [sorumlu]: [member.id] } }]);
    const out = await v1ok('PATCH', `/v1/data_sources/${db.id}`, ownerToken, { properties: { Sorumlu: { people: {} } } });
    expect(out.properties.Sorumlu.type).toBe('people');
    const stored = JSON.parse((await env.DB.prepare('SELECT schema FROM databases WHERE page_id = ?1').bind(db.id).first<string>('schema'))!) as Schema;
    expect(stored.properties.find((p) => p.id === sorumlu)!.config).toMatchObject({ row_access: 'edit' });
    expect(await env.DB.prepare('SELECT level FROM row_access WHERE page_id = ?1 AND user_id = ?2').bind(row.id, member.id).first('level')).toBe('edit');
    // A v1 client has no field to set row_access: a new people property comes with none.
    await v1ok('PATCH', `/v1/data_sources/${db.id}`, ownerToken, { properties: { Gözden: { people: {} } } });
    const after = JSON.parse((await env.DB.prepare('SELECT schema FROM databases WHERE page_id = ?1').bind(db.id).first<string>('schema'))!) as Schema;
    expect(after.properties.find((p) => p.name === 'Gözden')!.config).toMatchObject({ row_access: null });
  });

  it('POST /v1/data_sources → single_data_source; POST /v1/databases under a page creates a database whose data source id equals its id', async () => {
    await v1err(await v1('POST', '/v1/data_sources', memberToken, { parent: { database_id: gorevler.id }, properties: {} }), 400, 'validation_error', 'single_data_source');
    const parent = await pageFor([[member, 'full']], 'Veritabanı evi');
    const made = await v1ok('POST', '/v1/databases', memberToken, {
      parent: { type: 'page_id', page_id: parent },
      title: [{ type: 'text', text: { content: 'Yeni veritabanı' } }],
      icon: { type: 'emoji', emoji: '📚' },
      initial_data_source: { properties: { İsim: { title: {} }, Puan: { number: { format: 'number' } }, Durum: { select: { options: [{ name: 'Açık', color: 'green' }] } } } },
    });
    expect(made).toMatchObject({ object: 'database', parent: { type: 'page_id', page_id: parent }, icon: { type: 'emoji', emoji: '📚' } });
    expect(made.data_sources).toEqual([{ id: made.id, name: 'Yeni veritabanı' }]);
    expect(await env.DB.prepare('SELECT data_source_id FROM databases WHERE page_id = ?').bind(made.id).first('data_source_id')).toBeNull();
    const ds = await v1ok('GET', `/v1/data_sources/${made.id}`, memberToken);
    expect(Object.keys(ds.properties)).toEqual(['İsim', 'Puan', 'Durum']);
    expect(ds.properties.Durum.select.options[0]).toMatchObject({ name: 'Açık', color: 'green' });
    // A workspace parent is refused; so is an insert by a read_content token.
    await v1err(await v1('POST', '/v1/databases', memberToken, { parent: { type: 'workspace', workspace: true }, title: [], initial_data_source: { properties: {} } }), 400, 'validation_error', 'invalid_request');
    await v1err(await v1('POST', '/v1/databases', memberRead, { parent: { type: 'page_id', page_id: parent }, initial_data_source: { properties: {} } }), 403, 'restricted_resource', 'capability_missing');
    // PATCH /v1/databases: title, lock and trash.
    const patched = await v1ok('PATCH', `/v1/databases/${made.id}`, memberToken, { title: [{ type: 'text', text: { content: 'Adı değişti' } }], is_locked: true });
    expect(patched).toMatchObject({ is_locked: true, data_sources: [{ id: made.id, name: 'Adı değişti' }] });
    const trashed = await v1ok('PATCH', `/v1/databases/${made.id}`, memberToken, { in_trash: true });
    expect(trashed).toMatchObject({ in_trash: true, archived: true });
  });
});

describe('queries', () => {
  it("Atlas's query shape: filter_properties=title, page_size 100, last_edited_time on_or_after and an ascending sort", async () => {
    const db = await newDb(owner, 'Atlas biçimi', [{ name: 'Puan', type: 'number' }], [[member, 'edit']]);
    const [a, b, c] = await rows(owner, db.id, [{ title: 'Eski' }, { title: 'Orta' }, { title: 'Yeni' }]);
    const base = Date.parse('2026-11-30T09:00:00Z');
    await setEdited(c.id, base + 3_000);
    await setEdited(a.id, base + 1_000);
    await setEdited(b.id, base + 2_000);
    const body = {
      page_size: 100,
      filter: { timestamp: 'last_edited_time', last_edited_time: { on_or_after: new Date(base + 2_000).toISOString() } },
      sorts: [{ timestamp: 'last_edited_time', direction: 'ascending' }],
    };
    const out = await query(db.id, memberRead, body, '?filter_properties=title');
    expect(out).toMatchObject({ object: 'list', type: 'page_or_data_source', page_or_data_source: {}, has_more: false, next_cursor: null });
    expect(out.results.map((r) => r.id)).toEqual([b.id, c.id]);
    for (const r of out.results) {
      expect(Object.values(r.properties).map((p) => p.id)).toEqual(['title']);
      expect(r.parent).toEqual({ type: 'data_source_id', data_source_id: db.id, database_id: db.id });
      expect(r).toMatchObject({ object: 'page', in_trash: false, archived: false, url: `${ORIGIN}/p/${r.id}` });
    }
    expect(out.results[0]!.last_edited_time).toBe(new Date(base + 2_000).toISOString());
    // Paged one at a time, like Notion: has_more and next_cursor.
    const first = await query(db.id, memberRead, { ...body, page_size: 1 }, '?filter_properties[]=title');
    expect(first.results.map((r) => r.id)).toEqual([b.id]);
    expect(first.has_more).toBe(true);
    const second = await query(db.id, memberRead, { ...body, page_size: 1, start_cursor: first.next_cursor });
    expect(second.results.map((r) => r.id)).toEqual([c.id]);
    expect(second).toMatchObject({ has_more: false, next_cursor: null });
    // Without filter_properties every property is there, keyed by name.
    const full = await query(db.id, memberRead, body);
    expect(Object.keys(full.results[0]!.properties).sort()).toEqual(['Ad', 'Puan']);
  });

  it('on_or_after 10:03Z returns only the 10:05Z row; before and on_or_before at an instant; a date-only value unchanged (P7-R10/F3)', async () => {
    const db = await newDb(owner, 'Anlar', [], [[member, 'edit']]);
    const [a, b] = await rows(owner, db.id, [{ title: 'Onda' }, { title: 'Onu beş geçe' }]);
    await setEdited(a.id, Date.parse('2026-11-30T10:00:00Z'));
    await setEdited(b.id, Date.parse('2026-11-30T10:05:00Z'));
    const ids = async (cond: Record<string, string>) =>
      (await query(db.id, memberRead, { filter: { timestamp: 'last_edited_time', last_edited_time: cond }, sorts: [{ timestamp: 'last_edited_time', direction: 'ascending' }] })).results.map((r) => r.id);
    expect(await ids({ on_or_after: '2026-11-30T10:03:00Z' })).toEqual([b.id]);
    expect(await ids({ on_or_after: '2026-11-30T13:03:00+03:00' })).toEqual([b.id]);
    expect(await ids({ before: '2026-11-30T10:03:00Z' })).toEqual([a.id]);
    expect(await ids({ on_or_before: '2026-11-30T10:00:00Z' })).toEqual([a.id]);
    expect(await ids({ after: '2026-11-30T10:05:00Z' })).toEqual([]);
    // A date-only value keeps day semantics (the workspace's day).
    expect(await ids({ on_or_after: '2026-11-30' })).toEqual([a.id, b.id]);
    expect(await ids({ equals: '2026-11-30' })).toEqual([a.id, b.id]);
    expect(await ids({ before: '2026-11-30' })).toEqual([]);
  });

  for (const [name, sorts] of [
    ['the default order', undefined],
    ['the ascending last_edited_time sort', [{ timestamp: 'last_edited_time', direction: 'ascending' }]],
  ] as const) {
    it(`a cursor walk misses no live row when rows are created, edited and trashed between pages (${name})`, async () => {
      const db = await newDb(owner, `Yürüyüş ${name}`, [{ name: 'Puan', type: 'number' }], [[member, 'edit']]);
      const schema = (await json(await send('GET', `/api/databases/${db.id}`, owner))).database.schema as Schema;
      const made = await rows(owner, db.id, Array.from({ length: 250 }, (_, i) => ({ title: `Satır ${i}` })));
      expect(made).toHaveLength(250);
      const seen = await walk(db.id, memberRead, { page_size: 100, ...(sorts ? { sorts } : {}) }, async (page, seenSoFar) => {
        if (page !== 0) return;
        await rows(owner, db.id, [{ title: 'Ara 1' }, { title: 'Ara 2' }, { title: 'Ara 3' }]);
        const notYet = made.filter((r: { id: string }) => !seenSoFar.includes(r.id)).slice(-2);
        for (const r of notYet) expect((await send('DELETE', `/api/pages/${r.id}`, owner)).status).toBe(200);
        const w = await send('PATCH', `/api/pages/${seenSoFar[0]}/properties`, owner, { values: { [pid(schema, 'Puan')]: 7 } });
        expect(w.status).toBe(200);
      });
      const live = await liveRows(db.id);
      expect(live).toHaveLength(251);
      for (const id of live) expect(seen).toContain(id);
    });
  }

  it('a filter matching only a sub-item does not return its parent (P7-R30/F23)', async () => {
    const db = await newDb(owner, 'Alt öğeli', [], [[member, 'edit']]);
    const schema = await ops(owner, db.id, [{ op: 'sub_items', on: true }]);
    const parentProp = schema.sub_items!.parent;
    const [parent] = await rows(owner, db.id, [{ title: 'Ebeveyn' }]);
    const [child] = await rows(owner, db.id, [{ title: 'Çocuk', values: { [parentProp]: [parent.id] } }]);
    const only = await query(db.id, memberRead, { filter: { property: 'Ad', title: { equals: 'Çocuk' } } });
    expect(only.results.map((r) => r.id)).toEqual([child.id]);
    // Every passing row, parent or child, is listed flat.
    const all = await query(db.id, memberRead);
    expect(all.results.map((r) => r.id).sort()).toEqual([parent.id, child.id].sort());
  });

  it('a malformed start_cursor → 400 validation_error (invalid_cursor); an unknown property in a filter → invalid_filter', async () => {
    await v1err(await v1('POST', `/v1/data_sources/${gorevler.id}/query`, memberRead, { start_cursor: 'not a cursor!' }), 400, 'validation_error', 'invalid_cursor');
    // A web offset cursor, or another database's keyset cursor, is no cursor here.
    const other = await newDb(owner, 'Başka', [], [[member, 'edit']]);
    await rows(owner, other.id, [{ title: '1' }, { title: '2' }]);
    const theirs = (await query(other.id, memberRead, { page_size: 1 })).next_cursor;
    await v1err(await v1('POST', `/v1/data_sources/${gorevler.id}/query`, memberRead, { start_cursor: theirs }), 400, 'validation_error', 'invalid_cursor');
    const web = (await json(await send('POST', `/api/databases/${other.id}/query`, owner, { page_size: 1 }))).next_cursor as string;
    await v1err(await v1('POST', `/v1/data_sources/${other.id}/query`, memberRead, { start_cursor: web }), 400, 'validation_error', 'invalid_cursor');
    const bad = await v1err(await v1('POST', `/v1/data_sources/${gorevler.id}/query`, memberRead, { filter: { property: 'Yok böyle', number: { equals: 1 } } }), 400, 'validation_error', 'invalid_filter');
    expect(bad).toBeTruthy();
    // A page that is no database.
    await v1err(await v1('POST', `/v1/data_sources/${gorevler.parent}/query`, memberRead, {}), 400, 'validation_error', 'not_a_database');
  });
});

describe('property items', () => {
  it('property items page a 30-item relation as 25 + 5; a page object inlines 25 with has_more', async () => {
    const target = await newDb(owner, 'Kaynaklar', [], [[member, 'edit']]);
    const sources = await rows(owner, target.id, Array.from({ length: 30 }, (_, i) => ({ title: `Kaynak ${i}` })));
    const db = await newDb(owner, 'Bağlı', [], [[member, 'edit']]);
    const schema = await ops(owner, db.id, [{ op: 'add', property: { name: 'Kaynak', type: 'relation', config: { target: target.id } } }]);
    const rel = pid(schema, 'Kaynak');
    const [row] = await rows(owner, db.id, [{ title: 'Çok bağlı', values: { [rel]: sources.map((s: { id: string }) => s.id) } }]);
    const first = await v1ok('GET', `/v1/pages/${row.id}/properties/${rel}`, memberRead);
    expect(first).toMatchObject({ object: 'list', type: 'property_item', has_more: true, property_item: { id: rel, type: 'relation', next_url: null } });
    expect(first.results).toHaveLength(25);
    expect(first.results[0]).toEqual({ object: 'property_item', id: rel, type: 'relation', relation: { id: sources[0].id } });
    const rest = await v1ok('GET', `/v1/pages/${row.id}/properties/${rel}?start_cursor=${first.next_cursor}`, memberRead);
    expect(rest.results).toHaveLength(5);
    expect(rest).toMatchObject({ has_more: false, next_cursor: null });
    expect([...first.results, ...rest.results].map((r: { relation: { id: string } }) => r.relation.id)).toEqual(sources.map((s: { id: string }) => s.id));
    const page = (await query(db.id, memberRead)).results[0]!;
    expect(page.properties.Kaynak).toMatchObject({ type: 'relation', has_more: true });
    expect((page.properties.Kaynak as unknown as { relation: unknown[] }).relation).toHaveLength(25);
    // A one-value property is one property_item; the title is a list of its text objects.
    const title = await v1ok('GET', `/v1/pages/${row.id}/properties/title`, memberRead);
    expect(title).toMatchObject({ object: 'list', type: 'property_item', property_item: { id: 'title', type: 'title' } });
    expect(title.results[0]).toMatchObject({ object: 'property_item', id: 'title', type: 'title', title: { plain_text: 'Çok bağlı' } });
    const num = await v1ok('GET', `/v1/pages/${row.id}/properties/${encodeURIComponent(pid(schema, 'Ad'))}`, memberRead);
    expect(num.object).toBe('list');
    await v1err(await v1('GET', `/v1/pages/${row.id}/properties/yok`, memberRead), 404, 'object_not_found', 'property_not_found');
    // People are items too, named for a reader who may list them (P4-R65), never with an email.
    const [assigned] = await rows(owner, gorevler.id, [{ title: 'Atanmış', values: { [pid(gorevler.schema, 'Sorumlu')]: [owner.id, member.id] } }]);
    const people = await v1ok('GET', `/v1/pages/${assigned.id}/properties/${pid(gorevler.schema, 'Sorumlu')}`, memberRead);
    expect(people.results.map((r: { people: { id: string; name?: string } }) => r.people)).toEqual([
      { object: 'user', id: owner.id, name: expect.any(String) },
      { object: 'user', id: member.id, name: expect.any(String) },
    ]);
    expect(JSON.stringify(people)).not.toMatch(/"(person|email)"/);
  });

  it('a property id containing %3A works in /properties/:propId and in filter_properties (P7-R47/F40)', async () => {
    const db = await newDb(owner, 'Kodlar', [{ name: 'Sayı', type: 'number' }, { name: 'Diğer', type: 'number' }], [[member, 'edit']]);
    const old = pid(db.schema, 'Sayı');
    const odd = 'ab%3Acd';
    await env.DB.prepare(`UPDATE databases SET schema = replace(schema, ?2, ?3) WHERE page_id = ?1`).bind(db.id, `"id":"${old}"`, `"id":"${odd}"`).run();
    const [row] = await rows(owner, db.id, [{ title: 'Kodlu' }]);
    expect((await send('PATCH', `/api/pages/${row.id}/properties`, owner, { values: { [odd]: 7 } })).status).toBe(200);
    const item = await v1ok('GET', `/v1/pages/${row.id}/properties/${encodeURIComponent(odd)}`, memberRead);
    expect(item).toEqual({ object: 'property_item', id: odd, type: 'number', number: 7 });
    const out = await query(db.id, memberRead, {}, `?filter_properties=${encodeURIComponent(odd)}`);
    expect(Object.values(out.results[0]!.properties)).toEqual([{ id: odd, type: 'number', number: 7 }]);
    const ds = await v1ok('GET', `/v1/data_sources/${db.id}`, memberRead);
    expect(ds.properties.Sayı.id).toBe(odd);
  });
});

describe('visibility', () => {
  it('a token never sees a row its person cannot see, in query, property items or changes', async () => {
    const db = await newDb(owner, 'Kısıtlı satırlı', [{ name: 'Puan', type: 'number' }], [[member, 'edit']]);
    const since = Number(await env.DB.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM changes').first('s'));
    const [open, hidden] = await rows(owner, db.id, [{ title: 'Açık satır' }, { title: 'Gizli satır' }]);
    await env.DB.batch([
      env.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(hidden.id),
      env.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${hidden.id}`, `u:${owner.id}`, 'full'),
    ]);
    const res = await v1('POST', `/v1/data_sources/${db.id}/query`, memberRead, {});
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain(hidden.id);
    expect(text).not.toContain('Gizli satır');
    expect((JSON.parse(text) as List).results.map((r) => r.id)).toEqual([open.id]);
    // The owner sees both.
    expect((await query(db.id, ownerToken)).results).toHaveLength(2);
    await v1err(await v1('GET', `/v1/pages/${hidden.id}/properties/title`, memberRead), 404, 'object_not_found', 'page_not_found');
    const changes = await SELF.fetch(`${ORIGIN}/api/changes?since=${since}&rows=1`, { headers: { authorization: `Bearer ${memberRead}` } });
    expect(changes.status).toBe(200);
    const log = (await changes.json()) as { changes: { page_id: string; kind: string; ds?: string }[] };
    expect(JSON.stringify(log)).not.toContain(hidden.id);
    const masked = log.changes.filter((c) => c.page_id === '');
    expect(masked.length).toBeGreaterThan(0);
    for (const c of masked) expect(c).not.toHaveProperty('ds');
    expect(log.changes.filter((c) => c.page_id === open.id).every((c) => c.ds === db.id)).toBe(true);
  });
});

/** A template of `db` (Task 8's route) and an inline database under it with one row. */
async function templateDb(db: string) {
  const made = await send('POST', `/api/databases/${db}/templates`, owner, { title: 'Şablon' });
  expect(made.status, await made.clone().text()).toBe(201);
  const tpl = ((await json(made)) as { template: { id: string } }).template.id;
  const res = await send('POST', '/api/databases', owner, {
    parent: { kind: 'page', id: tpl }, title: 'Şablon görevleri', inline: true, properties: [{ name: 'Notlar', type: 'rich_text' }], subpage_block: false,
  });
  expect(res.status, await res.clone().text()).toBe(201);
  const inner = ((await json(res)) as { page: { id: string } }).page.id;
  const [row] = await rows(owner, inner, [{ title: 'Şablon görevi' }]);
  expect(await env.DB.prepare('SELECT under_template FROM pages WHERE id = ?').bind(inner).first('under_template')).toBe(1);
  return { tpl, inner, row: row.id as string };
}

describe('template content (P7-R57)', () => {

  it('a database under a template, its rows and their property items answer as missing in /v1, MCP and the Workspace DO', async () => {
    const db = await newDb(owner, 'Şablonlu kaynak', [], [[member, 'edit']]);
    const { tpl, inner, row } = await templateDb(db.id);
    for (const token of [ownerToken, memberRead]) {
      await v1err(await v1('GET', `/v1/databases/${inner}`, token), 404, 'object_not_found', 'page_not_found');
      await v1err(await v1('GET', `/v1/data_sources/${inner}`, token), 404, 'object_not_found', 'page_not_found');
      await v1err(await v1('POST', `/v1/data_sources/${inner}/query`, token, {}), 404, 'object_not_found', 'page_not_found');
      await v1err(await v1('GET', `/v1/pages/${row}/properties/title`, token), 404, 'object_not_found', 'page_not_found');
      await v1err(await v1('GET', `/v1/pages/${tpl}/properties/title`, token), 404, 'object_not_found', 'page_not_found');
    }
    await v1err(await v1('PATCH', `/v1/databases/${inner}`, ownerToken, { title: [{ type: 'text', text: { content: 'Yeni ad' } }] }), 404, 'object_not_found', 'page_not_found');
    await v1err(await v1('PATCH', `/v1/data_sources/${inner}`, ownerToken, { properties: { Notlar: null } }), 404, 'object_not_found', 'page_not_found');
    // A data source id that names it resolves to nothing either.
    const ds = crypto.randomUUID();
    await env.DB.prepare('UPDATE databases SET data_source_id = ? WHERE page_id = ?').bind(ds, inner).run();
    await v1err(await v1('GET', `/v1/data_sources/${ds}`, ownerToken), 404, 'object_not_found', 'page_not_found');
    // MCP: query and fetch, of the database and of its row.
    expect(await mcpRefused(ownerToken, 'query', { database: inner })).toBe('page_not_found');
    expect(await mcpRefused(ownerToken, 'fetch', { id: inner })).toBe('page_not_found');
    expect(await mcpRefused(ownerToken, 'fetch', { id: row })).toBe('page_not_found');
    // The Workspace DO refuses the agent and Notion formats itself, whatever level the Worker vouched for.
    const out = await runInDurableObject(env.WORKSPACE.get(env.WORKSPACE.idFromName('workspace')), async (inst: Workspace) => {
      const by = { id: owner.id, role: owner.role };
      return {
        notion: await inst.query(by, inner, { format: 'notion', origin: ORIGIN }, { level: 'full' }),
        agent: await inst.query(by, inner, { format: 'agent', by_name: true, origin: ORIGIN }, { level: 'full' }),
        web: await inst.query(by, inner, { page_size: 10, tz: 'UTC', locale: 'tr' }, { level: 'full' }),
        items: await inst.propertyItems(by, row, 'title', { origin: ORIGIN }),
        rows: await inst.rows(by, [row], { format: 'agent', origin: ORIGIN, one: true }),
      };
    });
    expect(out.notion).toMatchObject({ ok: false, status: 404, code: 'page_not_found' });
    expect(out.agent).toMatchObject({ ok: false, status: 404, code: 'page_not_found' });
    expect(out.items).toMatchObject({ ok: false, status: 404, code: 'page_not_found' });
    expect(out.rows).toMatchObject({ ok: false, status: 404, code: 'page_not_found' });
    // The web's template editor still reads it.
    expect(out.web.ok).toBe(true);
    // The database that holds the template answers, without its template row.
    expect((await query(db.id, ownerToken)).results).toEqual([]);
  });

  it('a mention of or a link to template content in a returned value reads as a missing page (P7-R68 N3)', async () => {
    const holder = await newDb(owner, 'Şablonlu kaynak 2', [], [[member, 'edit']]);
    const { tpl, inner } = await templateDb(holder.id);
    const db = await newDb(owner, 'Anan', [{ name: 'Notlar', type: 'rich_text' }, { name: 'Bağlantı', type: 'url' }], [[member, 'edit']]);
    const seen = await pageFor([[owner, 'full']], 'Görülen sayfa');
    const [row] = await rows(owner, db.id, [{
      title: 'Anan satır',
      values: {
        [pid(db.schema, 'Notlar')]: [
          { type: 'mention', props: { kind: 'page', id: inner, date: '', label: 'x' } },
          { type: 'text', text: ' ve ', styles: {} },
          { type: 'mention', props: { kind: 'page', id: seen, date: '', label: 'y' } },
        ],
        [pid(db.schema, 'Bağlantı')]: `${ORIGIN}/p/${tpl}`,
      },
    }]);
    const text = await (await v1('POST', `/v1/data_sources/${db.id}/query`, ownerToken, {})).text();
    expect(text).not.toContain(inner);
    expect(text).not.toContain(tpl);
    expect(text).toContain(seen);
    const page = (JSON.parse(text) as List).results[0]!;
    expect(page.properties['Bağlantı']).toMatchObject({ type: 'url', url: null });
    const items = await v1ok('GET', `/v1/pages/${row.id}/properties/${pid(db.schema, 'Notlar')}`, ownerToken);
    expect(JSON.stringify(items)).not.toContain(inner);
  });
});

describe('review round 1 (Minor)', () => {
  it('m4: the data source object carries icon, cover, created_by, last_edited_by and public_url; the database object public_url', async () => {
    const db = await newDb(owner, 'Biçimli', [], [[member, 'edit']]);
    await send('PATCH', `/api/pages/${db.id}`, owner, { icon: '📚', cover: 'url:https://example.com/kapak.png' });
    const ds = await v1ok('GET', `/v1/data_sources/${db.id}`, memberRead);
    expect(ds).toMatchObject({
      icon: { type: 'emoji', emoji: '📚' }, cover: { type: 'external', external: { url: 'https://example.com/kapak.png' } },
      created_by: { object: 'user', id: owner.id }, last_edited_by: { object: 'user', id: owner.id }, public_url: null,
    });
    expect(await v1ok('GET', `/v1/databases/${db.id}`, memberRead)).toMatchObject({ public_url: null });
  });

  it('m4: a list of property items names its type in property_item; a rollup is a paged list with its result in property_item', async () => {
    const target = await newDb(owner, 'Toplanan', [{ name: 'Tutar', type: 'number' }], [[member, 'edit']]);
    const sources = await rows(owner, target.id, Array.from({ length: 30 }, (_, i) => ({ title: `T${i}`, values: { [pid(target.schema, 'Tutar')]: i } })));
    const db = await newDb(owner, 'Toplayan', [], [[member, 'edit']]);
    let schema = await ops(owner, db.id, [{ op: 'add', property: { name: 'Kaynak', type: 'relation', config: { target: target.id } } }]);
    schema = await ops(owner, db.id, [
      { op: 'add', property: { name: 'Toplam', type: 'rollup', config: { relation: pid(schema, 'Kaynak'), target: pid(target.schema, 'Tutar'), function: 'sum' } } },
      { op: 'add', property: { name: 'Tutarlar', type: 'rollup', config: { relation: pid(schema, 'Kaynak'), target: pid(target.schema, 'Tutar'), function: 'show_original' } } },
    ]);
    const [row] = await rows(owner, db.id, [{ title: 'Toplu', values: { [pid(schema, 'Kaynak')]: sources.map((s: { id: string }) => s.id) } }]);
    const title = await v1ok('GET', `/v1/pages/${row.id}/properties/title`, memberRead);
    expect(title.property_item).toEqual({ id: 'title', type: 'title', next_url: null, title: {} });
    const sum = await v1ok('GET', `/v1/pages/${row.id}/properties/${pid(schema, 'Toplam')}`, memberRead);
    expect(sum).toMatchObject({
      object: 'list', type: 'property_item', results: [], has_more: false, next_cursor: null,
      property_item: { id: pid(schema, 'Toplam'), type: 'rollup', next_url: null, rollup: { type: 'number', number: 435, function: 'sum' } },
    });
    const list = await v1ok('GET', `/v1/pages/${row.id}/properties/${pid(schema, 'Tutarlar')}`, memberRead);
    expect(list).toMatchObject({ object: 'list', type: 'property_item', has_more: true, property_item: { type: 'rollup', rollup: { type: 'array', function: 'show_original' } } });
    expect(list.results).toHaveLength(25);
    expect(list.results[0]).toEqual({ object: 'property_item', id: pid(schema, 'Tutarlar'), type: 'number', number: 0 });
    const rest = await v1ok('GET', `/v1/pages/${row.id}/properties/${pid(schema, 'Tutarlar')}?start_cursor=${list.next_cursor}`, memberRead);
    expect(rest.results.map((r: { number: number }) => r.number)).toEqual([25, 26, 27, 28, 29]);
  });

  it('m5: PATCH /v1/data_sources writes no title when a schema op is refused', async () => {
    const db = await newDb(owner, 'Bütün ya da hiç', [{ name: 'Puan', type: 'number' }], [[member, 'edit']]);
    const res = await v1('PATCH', `/v1/data_sources/${db.id}`, memberToken, {
      title: [{ type: 'text', text: { content: 'Yazılmamalı' } }],
      properties: { Ad: { number: {} } },
    });
    expect(res.status, await res.clone().text()).toBeGreaterThanOrEqual(400);
    expect(await env.DB.prepare('SELECT title FROM pages WHERE id = ?').bind(db.id).first('title')).toBe('Bütün ya da hiç');
  });

  it('m5: PATCH /v1/databases { is_locked: true, is_inline: true } applies both; a refused lock writes nothing else', async () => {
    const db = await newDb(owner, 'Kilit sırası', [], [[member, 'full']]);
    const both = await v1ok('PATCH', `/v1/databases/${db.id}`, memberToken, { is_locked: true, is_inline: true, title: [{ type: 'text', text: { content: 'Kilitli satır içi' } }] });
    expect(both).toMatchObject({ is_locked: true, is_inline: true, data_sources: [{ name: 'Kilitli satır içi' }] });
    // Unlocking comes first: an unlock with a placement change and a rename all land.
    const back = await v1ok('PATCH', `/v1/databases/${db.id}`, memberToken, { is_locked: false, is_inline: false, title: [{ type: 'text', text: { content: 'Açık' } }] });
    expect(back).toMatchObject({ is_locked: false, is_inline: false, data_sources: [{ name: 'Açık' }] });
    // A member with edit (not full) may not lock a database: refused before the title or placement is written.
    const other = await newDb(owner, 'Yalnız düzenleme', [], [[member, 'edit']]);
    await v1err(
      await v1('PATCH', `/v1/databases/${other.id}`, memberToken, { title: [{ type: 'text', text: { content: 'Yazılmamalı' } }], is_inline: true, is_locked: true }),
      403, 'restricted_resource', 'forbidden',
    );
    expect(await env.DB.prepare('SELECT p.title, d.inline FROM pages p JOIN databases d ON d.page_id = p.id WHERE p.id = ?').bind(other.id).first()).toEqual({ title: 'Yalnız düzenleme', inline: 0 });
    // A locked database takes no rename or placement without the unlock: refused before anything is written.
    await v1ok('PATCH', `/v1/databases/${other.id}`, ownerToken, { is_locked: true });
    await v1err(await v1('PATCH', `/v1/databases/${other.id}`, ownerToken, { title: [{ type: 'text', text: { content: 'Yazılmamalı' } }], is_inline: true }), 409, 'conflict_error', 'page_locked');
    expect(await env.DB.prepare('SELECT p.title, d.inline FROM pages p JOIN databases d ON d.page_id = p.id WHERE p.id = ?').bind(other.id).first()).toEqual({ title: 'Yalnız düzenleme', inline: 0 });
  });

  it("m7: a plain page's title is served as property items; any other property of it is not found", async () => {
    const page = await pageFor([[member, 'view']], 'Düz sayfa başlığı');
    const title = await v1ok('GET', `/v1/pages/${page}/properties/title`, memberRead);
    expect(title).toMatchObject({ object: 'list', type: 'property_item', has_more: false, property_item: { id: 'title', type: 'title' } });
    expect(title.results.map((r: { title: { plain_text: string } }) => r.title.plain_text).join('')).toBe('Düz sayfa başlığı');
    await v1err(await v1('GET', `/v1/pages/${page}/properties/abcd`, memberRead), 404, 'object_not_found', 'property_not_found');
    // A plain page the token's person cannot see stays not found.
    const hidden = await pageFor([[owner, 'full']], 'Gizli düz sayfa');
    await v1err(await v1('GET', `/v1/pages/${hidden}/properties/title`, memberRead), 404, 'object_not_found', 'page_not_found');
  });

  it("m8: an icon or cover address naming a page of this workspace must name one the writer sees", async () => {
    const hidden = await pageFor([[owner, 'full']], 'Görülmeyen');
    const seen = await pageFor([[member, 'view']], 'Görülen');
    const db = await newDb(owner, 'Kapaklı', [], [[member, 'edit']]);
    const external = (url: string) => ({ type: 'external', external: { url } });
    await v1err(await v1('PATCH', `/v1/databases/${db.id}`, memberToken, { cover: external(`${ORIGIN}/p/${hidden}`) }), 400, 'validation_error', 'invalid_cover');
    await v1err(await v1('PATCH', `/v1/databases/${db.id}`, memberToken, { icon: external(`${ORIGIN}/api/files/${hidden}/${crypto.randomUUID()}`) }), 400, 'validation_error', 'invalid_icon');
    await v1err(await v1('PATCH', `/v1/databases/${db.id}`, memberToken, { cover: external(`${ORIGIN}/p/${seen}?peek=${hidden}`) }), 400, 'validation_error', 'invalid_cover');
    const parent = await pageFor([[member, 'full']], 'Simge evi');
    await v1err(
      await v1('POST', '/v1/databases', memberToken, { parent: { type: 'page_id', page_id: parent }, icon: external(`${ORIGIN}/p/${hidden}`), initial_data_source: { properties: {} } }),
      400, 'validation_error', 'invalid_icon',
    );
    // A page they see, and any other address, are kept.
    const ok = await v1ok('PATCH', `/v1/databases/${db.id}`, memberToken, { cover: external(`${ORIGIN}/p/${seen}`), icon: external('https://example.com/i.png') });
    expect(ok).toMatchObject({ cover: external(`${ORIGIN}/p/${seen}`), icon: external('https://example.com/i.png') });
  });
});

describe('MCP rich text masks pages the caller cannot see (P7-R72)', () => {
  const PLACEHOLDER = /^<mention-page>(Erişilemeyen sayfa|Inaccessible page)<\/mention-page>$/;
  const mention = (id: string, label: string) => ({ type: 'mention', props: { kind: 'page', id, date: '', label } });
  const text = (t: string) => ({ type: 'text', text: t, styles: {} });

  /** A database with a text property, a hidden page, a page the member sees and a template sub-page. */
  async function fixture() {
    const db = await newDb(owner, 'Anan MCP', [{ name: 'Notlar', type: 'rich_text' }], [[member, 'edit']]);
    const notes = pid(db.schema, 'Notlar');
    const hidden = await pageFor([[owner, 'full']], 'Gizli başlık sayfası');
    const seen = await pageFor([[owner, 'full'], [member, 'view']], 'Görülen sayfa');
    const holder = await newDb(owner, 'Şablon tutan', [], [[member, 'edit']]);
    const { tpl } = await templateDb(holder.id);
    const sub = await send('POST', '/api/pages', owner, { parent: { kind: 'page', id: tpl }, title: 'Şablon alt sayfası', subpage_block: false });
    expect(sub.status, await sub.clone().text()).toBe(201);
    const subId = ((await json(sub)) as { page: { id: string } }).page.id;
    const [withHidden, withTemplate, withMissing, plain] = await rows(owner, db.id, [
      { title: 'Gizliyi anan', values: { [notes]: [mention(hidden, 'Gizli başlık'), text(' / '), mention(seen, 'Görülen'), text(' / '), { type: 'link', href: `/p/${hidden}`, content: [text('gizli bağlantı')] }] } },
      { title: 'Şablonu anan', values: { [notes]: [mention(subId, 'Şablon alt')] } },
      { title: 'Yoku anan', values: { [notes]: [mention(crypto.randomUUID(), 'Silinmiş')] } },
      { title: 'Düz', values: { [notes]: [text('yalnız metin')] } },
    ]);
    return { db, notes, hidden, seen, subId, withHidden, withTemplate, withMissing, plain };
  }
  const parts = (md: string) => md.split(' / ');

  it('fetch and query of a row that mentions a hidden page, a template sub-page or a missing page: each reads as the same placeholder', async () => {
    const f = await fixture();
    const fetched = async (token: string, id: string) => (await mcpOk(token, 'fetch', { id })).properties.Notlar as string;
    // A hidden page (the member's view): no id, no title; the link keeps its text only.
    const h = await fetched(memberToken, f.withHidden.id);
    expect(h).not.toContain(f.hidden);
    expect(h).not.toContain('Gizli başlık');
    const [m, s, l] = parts(h);
    expect(m).toMatch(PLACEHOLDER);
    expect(s).toContain(f.seen);
    expect(l).toBe('<mention-page>gizli bağlantı</mention-page>');
    // A template sub-page, even for its owner's token (P7-R68).
    const t = await fetched(ownerToken, f.withTemplate.id);
    expect(t).not.toContain(f.subId);
    expect(t).toMatch(PLACEHOLDER);
    // A missing page reads exactly the same: hidden looks like missing.
    expect(await fetched(memberToken, f.withMissing.id)).toBe(m);
    expect(t).toBe(m);
    // query: the same values.
    const q = (await mcpOk(memberToken, 'query', { database: f.db.id })) as { rows: { id: string; properties: { Notlar: string } }[] };
    const byId = new Map(q.rows.map((r) => [r.id, r.properties.Notlar]));
    expect(byId.get(f.withHidden.id)).toBe(h);
    expect(byId.get(f.withMissing.id)).toBe(m);
    expect(byId.get(f.withTemplate.id)).toBe(m);
    expect(JSON.stringify(q)).not.toMatch(new RegExp(`${f.hidden}|${f.subId}|Gizli başlık|Şablon alt`));
    // The web session still reads the stored mentions.
    const web = await json(await send('GET', `/api/pages/${f.withHidden.id}/properties`, owner));
    expect(JSON.stringify(web)).toContain(f.hidden);
  });

  it('a masked value written back keeps its hidden references; dropping or forging one is refused (hidden_reference_changed)', async () => {
    const f = await fixture();
    const read = (await mcpOk(memberToken, 'fetch', { id: f.withHidden.id })).properties.Notlar as string;
    await mcpOk(memberToken, 'update-page', { id: f.withHidden.id, properties: { Notlar: `${read} (düzenlendi)` } });
    const stored = JSON.parse((await env.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(f.withHidden.id).first<string>('props'))!) as Record<string, unknown[]>;
    const ids = JSON.stringify(stored[f.notes]);
    expect(ids).toContain(`"id":"${f.hidden}"`);
    expect(ids).toContain(`/p/${f.hidden}`);
    expect(ids).toContain('(düzenlendi)');
    // Dropped, or a new mention of a page the writer cannot see: refused, nothing written.
    expect(await mcpRefused(memberToken, 'update-page', { id: f.withHidden.id, properties: { Notlar: 'hepsi gitti' } })).toBe('hidden_reference_changed');
    expect(await mcpRefused(memberToken, 'update-page', { id: f.plain.id, properties: { Notlar: `<mention-page id="${f.hidden}">x</mention-page>` } })).toBe('hidden_reference_changed');
    expect(JSON.stringify(JSON.parse((await env.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(f.withHidden.id).first<string>('props'))!)[f.notes])).toBe(ids);
    // A value with nothing hidden writes as before.
    await mcpOk(memberToken, 'update-page', { id: f.plain.id, properties: { Notlar: `yeni <mention-page id="${f.seen}">Görülen</mention-page>` } });
  });
});

describe('MCP url, files and new rows keep hidden data (P7-R75)', () => {
  /** A database with text, url and files properties; a page only the owner sees and one the member sees too. */
  async function fixture() {
    const db = await newDb(owner, 'Dosyalı MCP', [{ name: 'Notlar', type: 'rich_text' }, { name: 'Bağlantı', type: 'url' }, { name: 'Dosyalar', type: 'files' }], [[member, 'edit']]);
    const hidden = await pageFor([[owner, 'full']], 'Gizli dosya sayfası');
    const seen = await pageFor([[owner, 'full'], [member, 'view']], 'Görülen dosya sayfası');
    const [row, plain] = await rows(owner, db.id, [{ title: 'Gizli dosyalı' }, { title: 'Düz satır' }]);
    const files = [
      { name: 'gizli.pdf', url: `/api/files/${hidden}/${crypto.randomUUID()}` },
      { name: 'açık.pdf', url: `/api/files/${seen}/${crypto.randomUUID()}` },
    ];
    // Stored as the app keeps them (the agent cannot write them: that is the point).
    await env.DB.prepare('UPDATE pages SET props = ?2 WHERE id = ?1')
      .bind(row.id, JSON.stringify({ [pid(db.schema, 'Bağlantı')]: `${ORIGIN}/p/${hidden}`, [pid(db.schema, 'Dosyalar')]: files }))
      .run();
    return { db, hidden, seen, row: row.id as string, plain: plain.id as string, files };
  }
  const propsOf = async (id: string) => JSON.parse((await env.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(id).first<string>('props')) ?? '{}') as Record<string, any>;
  const rowCount = async (db: string) => Number(await env.DB.prepare(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ? AND kind = 'row'`).bind(db).first('n'));

  it('update-page: a masked url or files value written back keeps its hidden items; a visible change applies and keeps them; a new hidden reference is refused and writes nothing', async () => {
    const f = await fixture();
    const [url, files] = [pid(f.db.schema, 'Bağlantı'), pid(f.db.schema, 'Dosyalar')];
    const read = (await mcpOk(memberToken, 'fetch', { id: f.row })).properties;
    expect(read.Bağlantı).toBeNull();
    expect(read.Dosyalar.map((x: { name: string }) => x.name)).toEqual(['açık.pdf']);
    // Written back as read: nothing hidden is lost.
    await mcpOk(memberToken, 'update-page', { id: f.row, properties: { Bağlantı: read.Bağlantı, Dosyalar: read.Dosyalar } });
    let stored = await propsOf(f.row);
    expect(stored[url]).toBe(`${ORIGIN}/p/${f.hidden}`);
    expect(stored[files].map((x: { name: string }) => x.name)).toEqual(['gizli.pdf', 'açık.pdf']);
    // A visible change applies, the hidden file stays.
    await mcpOk(memberToken, 'update-page', { id: f.row, properties: { Dosyalar: [{ name: 'yeni.pdf', url: 'https://example.com/yeni.pdf' }] } });
    stored = await propsOf(f.row);
    expect(stored[files].map((x: { name: string }) => x.name)).toEqual(['gizli.pdf', 'yeni.pdf']);
    // Replacing the hidden url, or naming a page the member cannot see: refused, nothing written.
    const before = JSON.stringify(stored);
    for (const properties of [
      { Bağlantı: 'https://example.com/baska' },
      { Dosyalar: [{ name: 'sahte.pdf', url: `${ORIGIN}/api/files/${f.hidden}/${crypto.randomUUID()}` }] },
    ]) {
      expect(await mcpRefused(memberToken, 'update-page', { id: f.row, properties }), JSON.stringify(properties)).toBe('hidden_reference_changed');
      expect(JSON.stringify(await propsOf(f.row))).toBe(before);
    }
    const plainBefore = JSON.stringify(await propsOf(f.plain));
    expect(await mcpRefused(memberToken, 'update-page', { id: f.plain, properties: { Bağlantı: `${ORIGIN}/p/${f.hidden}` } })).toBe('hidden_reference_changed');
    expect(JSON.stringify(await propsOf(f.plain))).toBe(plainBefore);
    // An ordinary url still writes.
    await mcpOk(memberToken, 'update-page', { id: f.plain, properties: { Bağlantı: `${ORIGIN}/p/${f.seen}` } });
  });

  it('create-pages refuses a forged placeholder and any reference to a page the agent cannot see (409 hidden_reference_changed); nothing is written', async () => {
    const f = await fixture();
    const holder = await newDb(owner, 'Şablon tutan 3', [], [[member, 'edit']]);
    const { tpl } = await templateDb(holder.id);
    const before = await rowCount(f.db.id);
    const cases: [string, Record<string, unknown>][] = [
      [memberToken, { Notlar: '<mention-page>Inaccessible page</mention-page>' }],
      [memberToken, { Notlar: `<mention-page id="${f.hidden}">x</mention-page>` }],
      [memberToken, { Notlar: `[bağ](${ORIGIN}/p/${f.hidden})` }],
      [memberToken, { Bağlantı: `${ORIGIN}/p/${f.hidden}` }],
      [memberToken, { Dosyalar: [{ name: 'sahte.pdf', url: `${ORIGIN}/api/files/${f.hidden}/${crypto.randomUUID()}` }] }],
      [ownerToken, { Notlar: `<mention-page id="${tpl}">şablon</mention-page>` }],
    ];
    for (const [token, properties] of cases) {
      expect(await mcpRefused(token, 'create-pages', { parent: { type: 'database', id: f.db.id }, pages: [{ title: 'Yazılmamalı', properties }] }), JSON.stringify(properties)).toBe('hidden_reference_changed');
      expect(await rowCount(f.db.id)).toBe(before);
    }
    // References the agent sees are written.
    await mcpOk(memberToken, 'create-pages', {
      parent: { type: 'database', id: f.db.id },
      pages: [{ title: 'Yazılır', properties: { Notlar: `<mention-page id="${f.seen}">Görülen</mention-page>`, Bağlantı: `${ORIGIN}/p/${f.seen}` } }],
    });
    expect(await rowCount(f.db.id)).toBe(before + 1);
  });
});

describe('database description and self relation pairs (P7-R78)', () => {
  const text = (t: string) => ({ type: 'text', text: t, styles: {} });
  const mention = (id: string, label: string) => ({ type: 'mention', props: { kind: 'page', id, date: '', label } });
  const stored = async (db: string) => JSON.parse((await env.DB.prepare('SELECT description FROM databases WHERE page_id = ?').bind(db).first<string>('description')) ?? 'null');
  const plain = (rt: { plain_text: string }[]) => rt.map((t) => t.plain_text).join('');

  /** A database the member edits whose description mentions a page they see and one only the owner sees. */
  async function described() {
    const secret = await insertPage({ title: 'Sahibin notu', createdBy: owner.id, privateOf: owner.id });
    const open = await pageFor([[member, 'view'], [owner, 'full']], 'Kurallar');
    const db = await newDb(owner, 'Açıklamalı', [], [[member, 'edit']]);
    const desc = [text('Kurallar: '), mention(open, 'Kurallar'), text(' ve '), mention(secret, 'Sahibin notu')];
    expect((await send('PATCH', `/api/databases/${db.id}/description`, owner, { description: desc })).status).toBe(200);
    return { db: db.id, secret, open, desc };
  }

  it('GET database and data source give the description as rich text; a page the reader cannot see is the inaccessible placeholder', async () => {
    const { db, secret, open } = await described();
    for (const path of [`/v1/databases/${db}`, `/v1/data_sources/${db}`]) {
      const res = await v1(`GET`, path, memberRead);
      const body = await res.text();
      expect(res.status, body).toBe(200);
      expect(body).not.toContain(secret);
      expect(body).not.toContain('Sahibin notu');
      const d = (JSON.parse(body) as { description: { type: string; plain_text: string; mention?: unknown; $hidden?: number }[] }).description;
      expect(plain(d)).toBe('Kurallar: Kurallar ve Erişilemeyen sayfa');
      expect(d[1]).toMatchObject({ type: 'mention', mention: { type: 'page', page: { id: open } } });
      expect(d[3]).toMatchObject({ type: 'text', $hidden: 0 });
    }
    // The owner sees both mentions; none is an empty array.
    const full = await v1ok('GET', `/v1/data_sources/${db}`, ownerToken);
    expect(full.description[3]).toMatchObject({ type: 'mention', mention: { type: 'page', page: { id: secret } } });
    expect((await v1ok('GET', `/v1/databases/${gorevler.id}`, memberRead)).description).toEqual([]);
  });

  it('POST and PATCH /v1/databases and PATCH /v1/data_sources write it; a placeholder written back keeps the hidden mention; a forged one or a new hidden mention → 409 hidden_reference_changed', async () => {
    const parent = await pageFor([[member, 'full']], 'Açıklama evi');
    const made = await v1ok('POST', '/v1/databases', memberToken, {
      parent: { type: 'page_id', page_id: parent }, title: [{ type: 'text', text: { content: 'Hatalar' } }],
      description: [{ type: 'text', text: { content: 'Açık ' } }, { type: 'text', text: { content: 'hatalar' }, annotations: { bold: true } }],
      initial_data_source: { properties: {} },
    });
    expect(plain(made.description)).toBe('Açık hatalar');
    expect(await stored(made.id)).toEqual([text('Açık '), { type: 'text', text: 'hatalar', styles: { bold: true } }]);
    const patched = await v1ok('PATCH', `/v1/databases/${made.id}`, memberToken, { description: [{ type: 'text', text: { content: 'Kapalı' } }] });
    expect(plain(patched.description)).toBe('Kapalı');
    const ds = await v1ok('PATCH', `/v1/data_sources/${made.id}`, memberToken, { description: [] });
    expect(ds.description).toEqual([]);
    expect(await stored(made.id)).toBeNull();

    // Read, changed around the placeholder and written back: the stored hidden mention stays.
    const { db, secret, open, desc } = await described();
    const read = (await v1ok('GET', `/v1/databases/${db}`, memberToken)).description as Record<string, unknown>[];
    const back = [{ type: 'text', text: { content: 'Kurallar (güncel): ' } }, ...read.slice(1)];
    await v1ok('PATCH', `/v1/data_sources/${db}`, memberToken, { description: back });
    expect(await stored(db)).toEqual([text('Kurallar (güncel): '), mention(open, 'Kurallar'), text(' ve '), mention(secret, 'Sahibin notu')]);
    // Dropping, forging or adding a hidden reference is refused, and nothing is written.
    const before = await stored(db);
    await v1err(await v1('PATCH', `/v1/databases/${db}`, memberToken, { description: read.slice(0, 3) }), 409, 'conflict_error', 'hidden_reference_changed');
    await v1err(await v1('PATCH', `/v1/databases/${db}`, memberToken, { description: [...read, { type: 'text', text: { content: 'x' }, $hidden: 1 }] }), 409, 'conflict_error', 'hidden_reference_changed');
    await v1err(
      await v1('PATCH', `/v1/databases/${db}`, memberToken, { description: [{ type: 'mention', mention: { type: 'page', page: { id: secret } } }] }),
      409, 'conflict_error', 'hidden_reference_changed',
    );
    expect(await stored(db)).toEqual(before);
    expect(desc).toHaveLength(4);
    // Not rich text → 400.
    await v1err(await v1('PATCH', `/v1/databases/${db}`, memberToken, { description: 'düz' }), 400, 'validation_error', 'invalid_rich_text');
  });

  it('a GET → PATCH round trip of every property, pairs included, is a no-op; both sides of a new self pair in one PATCH make it once (F2)', async () => {
    const db = await newDb(owner, 'Gidiş dönüş', [{ name: 'Puan', type: 'number' }, { name: 'Durum', type: 'status' }, { name: 'Seç', type: 'select', config: { options: [{ name: 'A', color: 'red' }] } }, { name: 'Kod', type: 'unique_id', config: { prefix: 'GDN' } }], [[member, 'edit']]);
    await ops(owner, db.id, [
      { op: 'add', property: { name: 'Bağımlı', type: 'relation', config: { target: db.id }, two_way: true, partner_name: 'Bekleyen' } },
      { op: 'add', property: { name: 'İlgili', type: 'relation', config: { target: db.id }, two_way: true } },
      { op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler.id }, two_way: true, partner_name: 'Gidiş dönüşler' } },
      { op: 'add', property: { name: 'Tek', type: 'relation', config: { target: projeler.id } } },
    ]);
    const before = await env.DB.prepare('SELECT schema, schema_version FROM databases WHERE page_id = ?').bind(db.id).first<{ schema: string; schema_version: number }>();
    const read = await v1ok('GET', `/v1/data_sources/${db.id}`, memberToken);
    const back = await v1ok('PATCH', `/v1/data_sources/${db.id}`, memberToken, { properties: read.properties });
    expect(back.properties).toEqual(read.properties);
    const after = await env.DB.prepare('SELECT schema, schema_version FROM databases WHERE page_id = ?').bind(db.id).first<{ schema: string; schema_version: number }>();
    expect(after).toEqual(before);
    // A new pair sent from both ends in one PATCH: the second key is the partner the first one made.
    const pair = {
      'Alt Ekranlar': { relation: { data_source_id: db.id, type: 'dual_property', dual_property: { synced_property_name: 'Üst Ekran' } } },
      'Üst Ekran': { relation: { data_source_id: db.id, type: 'dual_property', dual_property: { synced_property_name: 'Alt Ekranlar' } } },
    };
    const made = (await v1ok('PATCH', `/v1/data_sources/${db.id}`, memberToken, { properties: pair })).properties;
    expect(made['Alt Ekranlar'].relation.dual_property).toEqual({ synced_property_id: made['Üst Ekran'].id, synced_property_name: 'Üst Ekran' });
    expect(made['Üst Ekran'].relation.dual_property).toEqual({ synced_property_id: made['Alt Ekranlar'].id, synced_property_name: 'Alt Ekranlar' });
    // Naming another property as the partner of an existing two-way relation is still refused.
    await v1err(await v1('PATCH', `/v1/data_sources/${db.id}`, memberToken, { properties: { Bağımlı: { relation: { data_source_id: db.id, type: 'dual_property', dual_property: { synced_property_name: 'Başka' } } } } }), 400, 'validation_error', 'invalid_request');
  });

  it('a self relation pair: dual_property names the partner; PATCH data source with synced_property_name makes the pair, its own name a self-partner', async () => {
    const db = await newDb(owner, 'Mekanikler', [], [[member, 'edit']]);
    const out = await v1ok('PATCH', `/v1/data_sources/${db.id}`, memberToken, {
      properties: {
        'Bağımlı Olduğu': { relation: { data_source_id: db.id, type: 'dual_property', dual_property: { synced_property_name: 'Bunu Bekleyen' } } },
        İlgili: { relation: { data_source_id: db.id, type: 'dual_property', dual_property: { synced_property_name: 'İlgili' } } },
      },
    });
    const p = out.properties;
    expect(Object.keys(p).sort()).toEqual(['Ad', 'Bağımlı Olduğu', 'Bunu Bekleyen', 'İlgili'].sort());
    expect(p['Bağımlı Olduğu'].relation).toEqual({ data_source_id: db.id, database_id: db.id, type: 'dual_property', dual_property: { synced_property_id: p['Bunu Bekleyen'].id, synced_property_name: 'Bunu Bekleyen' } });
    expect(p['Bunu Bekleyen'].relation).toMatchObject({ type: 'dual_property', dual_property: { synced_property_id: p['Bağımlı Olduğu'].id, synced_property_name: 'Bağımlı Olduğu' } });
    expect(p.İlgili.relation).toMatchObject({ dual_property: { synced_property_id: p.İlgili.id, synced_property_name: 'İlgili' } });
  });
});
