import { env, runInDurableObject } from 'cloudflare:test';
import { readBlocks, removeSubpageBlocks, type Level, type PropertyDef, type Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import type { PageRoom } from '../src/rooms/page-room';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, newUser, send, type Who } from './helpers';
import { until } from './room-client';

// Databases (Plan 4 Task 5): the Workspace DO, migration 0018 and the schema API. A database is a
// page (kind 'database') with a `databases` row; every schema write goes through the one Workspace
// object, which serialises them, bumps `databases.version` once and logs one 'schema' change.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@veritabani.test');
  ali = await newUser(owner, 'ali@veritabani.test', 'member');
  bea = await newUser(owner, 'bea@veritabani.test', 'member');
  can = await newUser(owner, 'can@veritabani.test', 'member');
  ts = await createTeamspace(owner, 'Veri alanı', 'closed');
});

/** A teamspace page with its own ACL: exactly the given people at the given levels. */
async function pageFor(grants: [Who, Level][], title = 'Üst sayfa'): Promise<string> {
  const id = await insertPage({ title, createdBy: owner.id, teamspace: ts });
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
  return id;
}

type DbOut = { page: { id: string; kind: string; title: string }; database: { schema: Schema; views: { id: string; name: string; type: string }[] } };
type SchemaOut = { schema: Schema; views: unknown[]; version: number };

async function createDb(who: Who, parent: string, body: Record<string, unknown> = {}): Promise<DbOut> {
  const res = await send('POST', '/api/databases', who, { parent: { kind: 'page', id: parent }, title: 'Görevler', ...body });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
  return (await res.json()) as DbOut;
}
const patch = (who: Who, db: string, ops: unknown[]) => send('PATCH', `/api/databases/${db}/schema`, who, { ops });
async function ops(who: Who, db: string, list: unknown[]): Promise<SchemaOut> {
  const res = await patch(who, db, list);
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
  return (await res.json()) as SchemaOut;
}
async function refusal(res: Response) {
  const body = (await res.json()) as { code: string; params?: Record<string, unknown> };
  return { status: res.status, code: body.code, ...(body.params ? { params: body.params } : {}) };
}
const prop = (s: Schema, name: string) => s.properties.find((p) => p.name === name)!;
async function newRow(who: Who, db: string, title: string): Promise<string> {
  const res = await send('POST', '/api/pages', who, { parent: { kind: 'page', id: db }, title });
  expect(res.status).toBe(201);
  return ((await res.json()) as { page: { id: string } }).page.id;
}
const dbRow = (id: string) =>
  e.DB.prepare('SELECT schema, views, version, next_unique_id, uid_prefix FROM databases WHERE page_id = ?').bind(id)
    .first<{ schema: string; views: string; version: number; next_unique_id: number; uid_prefix: string | null }>();
const schemaOf = async (id: string) => JSON.parse((await dbRow(id))!.schema) as Schema;
const propsOf = async (row: string) => JSON.parse((await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(row).first<string>('props')) ?? '{}') as Record<string, unknown>;
const setProps = (row: string, props: Record<string, unknown>) => e.DB.prepare('UPDATE pages SET props = ? WHERE id = ?').bind(JSON.stringify(props), row).run();
const workspaceStub = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
const text = (t: string) => [{ type: 'text', text: t, styles: {} }];

describe('POST /api/databases', () => {
  it('creates a database page with a title property "Ad" and one table view', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    const out = await createDb(ali, parent);
    expect(out.page).toMatchObject({ kind: 'database', title: 'Görevler' });
    expect(out.database.schema.properties[0]).toMatchObject({ id: 'title', type: 'title', name: 'Ad' });
    expect(out.database.schema.sub_items).toBeNull();
    expect(out.database.views).toHaveLength(1);
    expect(out.database.views[0]).toMatchObject({ name: '', type: 'table', filter: null, sorts: [] });
    // GET answers the same database, with the caller's level and the version.
    const res = await send('GET', `/api/databases/${out.page.id}`, ali);
    expect(res.status).toBe(200);
    const { database } = (await res.json()) as { database: Record<string, unknown> };
    expect(database).toMatchObject({ id: out.page.id, title: 'Görevler', icon: null, level: 'edit', locked: false, version: 0 });
    expect(database.schema).toEqual(out.database.schema);
    expect(database.views).toEqual(out.database.views);
  });

  it('takes the title property name and starting properties (no relation, rollup or formula)', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    const out = await createDb(ali, parent, { title_name: 'Görev', properties: [{ name: 'Durum', type: 'status' }, { name: 'Kod', type: 'unique_id', config: { prefix: 'GRV' } }] });
    expect(out.database.schema.properties.map((p) => [p.name, p.type])).toEqual([['Görev', 'title'], ['Durum', 'status'], ['Kod', 'unique_id']]);
    expect((await dbRow(out.page.id))!.uid_prefix).toBe('GRV');
    const bad = await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: parent }, properties: [{ name: 'F', type: 'formula' }] });
    expect(await refusal(bad)).toEqual({ status: 400, code: 'invalid_schema' });
    // The prefix is taken now: workspace-wide.
    const taken = await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: parent }, properties: [{ name: 'Kod', type: 'unique_id', config: { prefix: 'GRV' } }] });
    expect(await refusal(taken)).toEqual({ status: 409, code: 'unique_id_prefix_taken' });
  });

  it('a member with edit on the parent page creates one; a viewer gets 403; an invisible parent 404', async () => {
    const parent = await pageFor([[ali, 'edit'], [bea, 'view']]);
    await createDb(ali, parent);
    expect(await refusal(await send('POST', '/api/databases', bea, { parent: { kind: 'page', id: parent } }))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await send('POST', '/api/databases', can, { parent: { kind: 'page', id: parent } }))).toEqual({ status: 404, code: 'page_not_found' });
  });

  it('GET of a page that is not a database is 400 not_a_database; an invisible one 404', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    expect(await refusal(await send('GET', `/api/databases/${parent}`, ali))).toEqual({ status: 400, code: 'not_a_database' });
    expect(await refusal(await send('GET', `/api/databases/${parent}`, can))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await patch(ali, parent, [{ op: 'sub_items', on: true }]))).toEqual({ status: 400, code: 'not_a_database' });
  });

  it('the database is in /api/tree and its rows are not', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    const db = (await createDb(ali, parent)).page.id;
    const row = await newRow(ali, db, 'Satır');
    const tree = (await (await send('GET', '/api/tree', ali)).json()) as { pages: { id: string }[] };
    const ids = tree.pages.map((p) => p.id);
    expect(ids).toContain(db);
    expect(ids).not.toContain(row);
  });

  it('a page under a row is not in /api/tree (nor its child); the row’s database is', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    const db = (await createDb(ali, parent)).page.id;
    const row = await newRow(ali, db, 'Satır');
    const under = await send('POST', '/api/pages', ali, { parent: { kind: 'page', id: row }, title: 'Satırın alt sayfası' });
    expect(under.status).toBe(201);
    const underId = ((await under.json()) as { page: { id: string } }).page.id;
    const deeper = await send('POST', '/api/pages', ali, { parent: { kind: 'page', id: underId }, title: 'Daha alt' });
    const deeperId = ((await deeper.json()) as { page: { id: string } }).page.id;
    const tree = (await (await send('GET', '/api/tree', ali)).json()) as { pages: { id: string }[]; shared: string[] };
    const ids = tree.pages.map((p) => p.id);
    expect(ids).toContain(db);
    expect(ids).not.toContain(underId);
    expect(tree.shared).not.toContain(underId);
    // The server drops only pages whose parent is a row (one lookup by id, P4-R35); a page deeper
    // down comes with a parent that is not in the tree, and the client drops it as an orphan
    // (web/test/tree-model.test.ts).
    const deeperPage = (tree.pages as { id: string; parent_id: string | null }[]).find((p) => p.id === deeperId);
    expect(deeperPage?.parent_id).toBe(underId);
  });
});

describe('PATCH /api/databases/:id/schema', () => {
  let target = '';
  beforeAll(async () => {
    target = (await createDb(ali, await pageFor([[ali, 'edit']]), { title: 'Hedef' })).page.id;
  });

  it('add a property of every type; rename; move; delete', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const types = [
      'rich_text', 'number', 'select', 'multi_select', 'status', 'date', 'people', 'files', 'checkbox', 'url', 'email', 'phone',
      'relation', 'formula', 'unique_id', 'created_time', 'created_by', 'last_edited_time', 'last_edited_by', 'place',
    ];
    const config: Record<string, object> = { relation: { target }, formula: { expression: 'prop("Ad") + "!"' }, select: { options: [{ name: 'Kırmızı', color: 'red' }] } };
    let out = await ops(ali, db, types.map((type) => ({ op: 'add', property: { name: `A ${type}`, type, ...(config[type] ? { config: config[type] } : {}) } })));
    expect(out.schema.properties.map((p) => p.type)).toEqual(['title', ...types]);
    expect(prop(out.schema, 'A select').config).toMatchObject({ options: [{ name: 'Kırmızı', color: 'red' }] });
    expect(prop(out.schema, 'A relation').config).toEqual({ target, partner: null, limit: null });
    const rel = prop(out.schema, 'A relation').id;
    out = await ops(ali, db, [{ op: 'add', property: { name: 'A rollup', type: 'rollup', config: { relation: rel, target: 'title', function: 'count' } }, after: 'title' }]);
    expect(out.schema.properties[1]).toMatchObject({ name: 'A rollup', type: 'rollup', config: { relation: rel, target: 'title', function: 'count' } });
    // Rename, move first, delete.
    const phone = prop(out.schema, 'A phone').id;
    const num = prop(out.schema, 'A number').id;
    out = await ops(ali, db, [
      { op: 'update', id: num, name: 'Puan', description: 'Kaç puan' },
      { op: 'move', id: num, after: null },
      { op: 'delete', id: phone },
    ]);
    expect(out.schema.properties[0]).toMatchObject({ id: num, name: 'Puan', description: 'Kaç puan' });
    expect(out.schema.properties.some((p) => p.id === phone)).toBe(false);
    expect(await schemaOf(db)).toEqual(out.schema);
    expect(await refusal(await patch(ali, db, [{ op: 'delete', id: 'yok' }]))).toMatchObject({ status: 404, code: 'property_not_found' });
  });

  it('the title property cannot be deleted or retyped; limits and names are checked', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    expect(await refusal(await patch(ali, db, [{ op: 'delete', id: 'title' }]))).toEqual({ status: 400, code: 'title_property_fixed' });
    expect(await refusal(await patch(ali, db, [{ op: 'change_type', id: 'title', type: 'rich_text' }]))).toEqual({ status: 400, code: 'title_property_fixed' });
    expect(await refusal(await patch(ali, db, [{ op: 'add', property: { name: 'Ad', type: 'number' } }]))).toMatchObject({ status: 409, code: 'property_name_taken' });
    expect(await refusal(await patch(ali, db, [{ op: 'add', property: { name: 'Renk', type: 'select', config: { options: [{ name: 'a,b' }] } } }])))
      .toMatchObject({ status: 400, code: 'option_name_comma' });
    // The 501st property.
    const many: PropertyDef[] = [{ id: 'title', name: 'Ad', type: 'title', config: {} }];
    for (let i = 1; i < 500; i++) many.push({ id: `p${i}`, name: `Alan ${i}`, type: 'checkbox', config: {} });
    await e.DB.prepare('UPDATE databases SET schema = ? WHERE page_id = ?').bind(JSON.stringify({ properties: many, sub_items: null }), db).run();
    expect(await refusal(await patch(ali, db, [{ op: 'add', property: { name: 'Fazla', type: 'number' } }])))
      .toEqual({ status: 400, code: 'property_limit', params: { max: 500 } });
    // More than 20 operations in one call.
    expect((await patch(ali, db, Array.from({ length: 21 }, () => ({ op: 'sub_items', on: false })))).status).toBe(400);
  });

  it('an edit_content user cannot change the schema (403); a locked database refuses schema ops with page_locked', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'full'], [bea, 'edit_content']]))).page.id;
    expect(await refusal(await patch(bea, db, [{ op: 'add', property: { name: 'X', type: 'number' } }]))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await patch(can, db, [{ op: 'add', property: { name: 'X', type: 'number' } }]))).toEqual({ status: 404, code: 'page_not_found' });
    expect((await send('PATCH', `/api/pages/${db}`, ali, { locked: true })).status).toBe(200);
    expect(await refusal(await patch(ali, db, [{ op: 'add', property: { name: 'X', type: 'number' } }]))).toEqual({ status: 409, code: 'page_locked' });
  });

  it('adding a two-way relation creates the partner in the target database', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    const a = (await createDb(ali, parent, { title: 'Projeler' })).page.id;
    const b = (await createDb(ali, parent, { title: 'Kişiler' })).page.id;
    const before = (await dbRow(b))!.version;
    const out = await ops(ali, a, [{ op: 'add', property: { name: 'Ekip', type: 'relation', config: { target: b }, two_way: true } }]);
    const side = prop(out.schema, 'Ekip');
    const bSchema = await schemaOf(b);
    const partner = bSchema.properties.find((p) => p.type === 'relation')!;
    // Named after the source database by default.
    expect(partner).toMatchObject({ name: 'Projeler', config: { target: a, partner: side.id } });
    expect(side.config).toMatchObject({ target: b, partner: partner.id });
    expect((await dbRow(b))!.version).toBe(before + 1);
    // partner_name names it.
    const out2 = await ops(ali, a, [{ op: 'add', property: { name: 'Sorumlu', type: 'relation', config: { target: b, limit: 1 }, two_way: true, partner_name: 'Sorumlu olduğu' } }]);
    expect(prop(await schemaOf(b), 'Sorumlu olduğu').config).toEqual({ target: a, partner: prop(out2.schema, 'Sorumlu').id, limit: null });
  });

  it('a relation target must be a live database the caller sees; a two-way partner needs edit on the target', async () => {
    const a = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const viewOnly = (await createDb(owner, await pageFor([[owner, 'full'], [ali, 'view']]), { title: 'Salt okunur' })).page.id;
    const hidden = (await createDb(owner, await pageFor([[owner, 'full']]), { title: 'Gizli' })).page.id;
    expect(await refusal(await patch(ali, a, [{ op: 'add', property: { name: 'R', type: 'relation', config: { target: viewOnly }, two_way: true } }])))
      .toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await patch(ali, a, [{ op: 'add', property: { name: 'R', type: 'relation', config: { target: hidden } } }])))
      .toEqual({ status: 404, code: 'page_not_found' });
    // One-way to a database the caller only views is fine.
    await ops(ali, a, [{ op: 'add', property: { name: 'R', type: 'relation', config: { target: viewOnly } } }]);
    expect((await schemaOf(viewOnly)).properties).toHaveLength(1);
  });

  it('a self relation with two_way uses one property as its own partner', async () => {
    const a = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const out = await ops(ali, a, [{ op: 'add', property: { name: 'Bağlantılı', type: 'relation', config: { target: a }, two_way: true } }]);
    const rel = out.schema.properties.filter((p) => p.type === 'relation');
    expect(rel).toHaveLength(1);
    expect(rel[0]!.config).toMatchObject({ target: a, partner: rel[0]!.id });
  });

  it('deleting one side of a two-way relation leaves the partner one-way with its values', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    const a = (await createDb(ali, parent, { title: 'A' })).page.id;
    const b = (await createDb(ali, parent, { title: 'B' })).page.id;
    const out = await ops(ali, a, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: b }, two_way: true } }]);
    const side = prop(out.schema, 'Bağ').id;
    const partner = (await schemaOf(b)).properties.find((p) => p.type === 'relation')!.id;
    const rowA = await newRow(ali, a, 'a1');
    const rowB = await newRow(ali, b, 'b1');
    await setProps(rowA, { [side]: [rowB] });
    await setProps(rowB, { [partner]: [rowA] });
    await ops(ali, a, [{ op: 'delete', id: side }]);
    const bSchema = await schemaOf(b);
    expect(bSchema.properties.find((p) => p.id === partner)!.config).toMatchObject({ target: a, partner: null });
    expect(await propsOf(rowB)).toEqual({ [partner]: [rowA] });
  });

  it('changing a two-way relation to another type deletes its partner', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    const a = (await createDb(ali, parent, { title: 'A' })).page.id;
    const b = (await createDb(ali, parent, { title: 'B' })).page.id;
    const out = await ops(ali, a, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: b }, two_way: true } }]);
    expect((await schemaOf(b)).properties).toHaveLength(2);
    await ops(ali, a, [{ op: 'change_type', id: prop(out.schema, 'Bağ').id, type: 'rich_text' }]);
    expect((await schemaOf(b)).properties.map((p) => p.type)).toEqual(['title']);
  });

  it('a rollup of a rollup → rollup_of_rollup', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    const b = (await createDb(ali, parent, { title: 'B' })).page.id;
    const a = (await createDb(ali, parent, { title: 'A' })).page.id;
    const bOut = await ops(ali, b, [{ op: 'add', property: { name: 'Geri', type: 'relation', config: { target: a } } }]);
    const bRoll = await ops(ali, b, [{ op: 'add', property: { name: 'Sayı', type: 'rollup', config: { relation: prop(bOut.schema, 'Geri').id, target: 'title', function: 'count' } } }]);
    const aOut = await ops(ali, a, [{ op: 'add', property: { name: 'İleri', type: 'relation', config: { target: b } } }]);
    const res = await patch(ali, a, [{ op: 'add', property: { name: 'R', type: 'rollup', config: { relation: prop(aOut.schema, 'İleri').id, target: prop(bRoll.schema, 'Sayı').id, function: 'sum' } } }]);
    expect(await refusal(res)).toEqual({ status: 400, code: 'rollup_of_rollup' });
  });

  it('a view filter on a formula whose result type changed is dropped', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const out = await ops(ali, db, [{ op: 'add', property: { name: 'Puan', type: 'number' } }]);
    const out2 = await ops(ali, db, [{ op: 'add', property: { name: 'Kopya', type: 'formula', config: { expression: 'prop("Puan")' } } }]);
    const f = prop(out2.schema, 'Kopya').id;
    const view = JSON.parse((await dbRow(db))!.views)[0];
    const seeded = [{ ...view, filter: { or: [{ property: f, condition: 'greater_than', value: 3 }, { property: f, condition: 'is_empty' }] } }];
    await e.DB.prepare('UPDATE databases SET views = ? WHERE page_id = ?').bind(JSON.stringify(seeded), db).run();
    const res = await ops(ali, db, [{ op: 'change_type', id: prop(out.schema, 'Puan').id, type: 'rich_text' }]);
    // The formula is text now: `greater_than` no longer applies to it, `is_empty` still does.
    expect((res.views as { filter: unknown }[])[0]!.filter).toEqual({ or: [{ property: f, condition: 'is_empty' }] });
  });

  it('rollups follow the properties they read: a deleted target shows titles, a deleted relation takes its rollups along', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    const a = (await createDb(ali, parent, { title: 'A' })).page.id;
    const b = (await createDb(ali, parent, { title: 'B' })).page.id;
    const bOut = await ops(ali, b, [{ op: 'add', property: { name: 'Tutar', type: 'number' } }]);
    const aRel = await ops(ali, a, [{ op: 'add', property: { name: 'Bler', type: 'relation', config: { target: b } } }]);
    const rel = prop(aRel.schema, 'Bler').id;
    await ops(ali, a, [{ op: 'add', property: { name: 'Toplam', type: 'rollup', config: { relation: rel, target: prop(bOut.schema, 'Tutar').id, function: 'sum' } } }]);
    // Deleting the number in B: A's rollup (a database B's editor may not even see) is repaired, not refused.
    await ops(ali, b, [{ op: 'delete', id: prop(bOut.schema, 'Tutar').id }]);
    expect(prop(await schemaOf(a), 'Toplam').config).toEqual({ relation: rel, target: 'title', function: 'show_original' });
    // Deleting the relation takes the rollup with it.
    const out = await ops(ali, a, [{ op: 'delete', id: rel }]);
    expect(out.schema.properties.map((p) => p.name)).toEqual(['Ad']);
  });

  it('adding unique_id numbers 3 existing rows 1..3 by creation; a taken prefix → unique_id_prefix_taken', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const rows = [await newRow(ali, db, 'bir'), await newRow(ali, db, 'iki'), await newRow(ali, db, 'üç')];
    await e.DB.batch(rows.map((r, i) => e.DB.prepare('UPDATE pages SET created_at = ? WHERE id = ?').bind(1000 + i, r)));
    await ops(ali, db, [{ op: 'add', property: { name: 'No', type: 'unique_id', config: { prefix: 'NUM' } } }]);
    const nums = await e.DB.prepare('SELECT id, unique_num FROM pages WHERE parent_id = ? ORDER BY unique_num').bind(db).all<{ id: string; unique_num: number }>();
    expect(nums.results).toEqual(rows.map((id, i) => ({ id, unique_num: i + 1 })));
    expect(await dbRow(db)).toMatchObject({ next_unique_id: 4, uid_prefix: 'NUM' });
    const other = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    expect(await refusal(await patch(ali, other, [{ op: 'add', property: { name: 'No', type: 'unique_id', config: { prefix: 'NUM' } } }])))
      .toEqual({ status: 409, code: 'unique_id_prefix_taken' });
    expect(await refusal(await patch(ali, db, [{ op: 'add', property: { name: 'No2', type: 'unique_id' } }]))).toMatchObject({ status: 409, code: 'unique_id_exists' });
  });

  it('a type change converts values and drops view filters and sorts that no longer fit', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const out = await ops(ali, db, [{ op: 'add', property: { name: 'Etiket', type: 'rich_text' } }]);
    const tag = prop(out.schema, 'Etiket').id;
    const rows = [await newRow(ali, db, '1'), await newRow(ali, db, '2'), await newRow(ali, db, '3')];
    await setProps(rows[0]!, { [tag]: text('Mavi') });
    await setProps(rows[1]!, { [tag]: text('Sarı') });
    await setProps(rows[2]!, { [tag]: text('Mavi') });
    // Views are seeded straight into D1 (no view API before Plan 5).
    const view = JSON.parse((await dbRow(db))!.views)[0];
    const seeded = [{ ...view, filter: { and: [{ property: tag, condition: 'contains', value: 'Ma' }, { property: 'title', condition: 'is_not_empty' }] }, sorts: [{ property: tag, direction: 'ascending' }] }];
    await e.DB.prepare('UPDATE databases SET views = ? WHERE page_id = ?').bind(JSON.stringify(seeded), db).run();
    const res = await ops(ali, db, [{ op: 'change_type', id: tag, type: 'select' }]);
    const sel = prop(res.schema, 'Etiket');
    expect(sel.type).toBe('select');
    const options = (sel.config as { options: { id: string; name: string }[] }).options;
    expect(options.map((o) => o.name)).toEqual(['Mavi', 'Sarı']);
    const idOf = (name: string) => options.find((o) => o.name === name)!.id;
    expect(await propsOf(rows[0]!)).toEqual({ [tag]: idOf('Mavi') });
    expect(await propsOf(rows[1]!)).toEqual({ [tag]: idOf('Sarı') });
    expect(await propsOf(rows[2]!)).toEqual({ [tag]: idOf('Mavi') });
    const views = res.views as { filter: unknown; sorts: unknown[] }[];
    // `contains` does not apply to a select: dropped; the title condition stays; a select sorts fine.
    expect(views[0]!.filter).toEqual({ and: [{ property: 'title', condition: 'is_not_empty' }] });
    expect(views[0]!.sorts).toEqual([{ property: tag, direction: 'ascending' }]);
    expect(JSON.parse((await dbRow(db))!.views)).toEqual(res.views);
  });

  it('renaming a property rewrites formulas in this and in a related database (the cached one updated in the DO)', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    const a = (await createDb(ali, parent, { title: 'A' })).page.id;
    const b = (await createDb(ali, parent, { title: 'B' })).page.id;
    const aOut = await ops(ali, a, [{ op: 'add', property: { name: 'Puan', type: 'number' } }]);
    const aOut2 = await ops(ali, a, [{ op: 'add', property: { name: 'Çift', type: 'formula', config: { expression: 'prop("Puan") * 2' } } }]);
    const bOut = await ops(ali, b, [{ op: 'add', property: { name: 'İlişki', type: 'relation', config: { target: a } } }]);
    await ops(ali, b, [{ op: 'add', property: { name: 'Puanlar', type: 'formula', config: { expression: 'prop("İlişki").map(current.prop("Puan"))' } } }]);
    expect(bOut.schema).toBeTruthy();
    await runInDurableObject(workspaceStub(), (inst: Workspace) => inst.ensure([a, b]));
    await ops(ali, a, [{ op: 'update', id: prop(aOut.schema, 'Puan').id, name: 'Skor' }]);
    const expr = (s: Schema, name: string) => (prop(s, name).config as { expression: string }).expression;
    expect(expr(await schemaOf(a), 'Çift')).toBe('prop("Skor") * 2');
    expect(expr(await schemaOf(b), 'Puanlar')).toBe('prop("İlişki").map(current.prop("Skor"))');
    expect(aOut2.schema).toBeTruthy();
    const cached = await runInDurableObject(workspaceStub(), (inst: Workspace) => inst.cache.get(b)?.schema);
    expect(expr(cached!, 'Puanlar')).toBe('prop("İlişki").map(current.prop("Skor"))');
  });

  it('renaming a property rewrites formulas in a related database the DO has not cached', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    const a = (await createDb(ali, parent, { title: 'A' })).page.id;
    const b = (await createDb(ali, parent, { title: 'B' })).page.id;
    const c = (await createDb(ali, parent, { title: 'C' })).page.id;
    const aOut = await ops(ali, a, [{ op: 'add', property: { name: 'Puan', type: 'number' } }]);
    await ops(ali, b, [{ op: 'add', property: { name: 'İlişki', type: 'relation', config: { target: a } } }]);
    await ops(ali, b, [{ op: 'add', property: { name: 'Puanlar', type: 'formula', config: { expression: 'prop("İlişki").map(current.prop("Puan"))' } } }]);
    // Two hops: C → B → A.
    await ops(ali, c, [{ op: 'add', property: { name: 'Bler', type: 'relation', config: { target: b } } }]);
    await ops(ali, c, [{ op: 'add', property: { name: 'Uzak', type: 'formula', config: { expression: 'prop("Bler").map(current.prop("İlişki").map(current.prop("Puan")))' } } }]);
    await runInDurableObject(workspaceStub(), async (inst: Workspace) => {
      await inst.ensure([a, b, c]);
      inst.cache.evict(b);
      inst.cache.evict(c);
    });
    await ops(ali, a, [{ op: 'update', id: prop(aOut.schema, 'Puan').id, name: 'Skor' }]);
    const expr = (s: Schema, name: string) => (prop(s, name).config as { expression: string }).expression;
    expect(expr(await schemaOf(b), 'Puanlar')).toBe('prop("İlişki").map(current.prop("Skor"))');
    expect(expr(await schemaOf(c), 'Uzak')).toBe('prop("Bler").map(current.prop("İlişki").map(current.prop("Skor")))');
  });

  it('sub_items: true adds the self-relation pair and sets schema.sub_items', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const out = await ops(ali, db, [{ op: 'sub_items', on: true }]);
    const parentProp = prop(out.schema, 'Üst öğe');
    const childProp = prop(out.schema, 'Alt öğeler');
    expect(parentProp.config).toEqual({ target: db, partner: childProp.id, limit: 1 });
    expect(childProp.config).toEqual({ target: db, partner: parentProp.id, limit: null });
    expect(out.schema.sub_items).toEqual({ parent: parentProp.id, children: childProp.id });
    const off = await ops(ali, db, [{ op: 'sub_items', on: false }]);
    expect(off.schema.sub_items).toBeNull();
  });

  it('a schema change logs one "schema" change and moves databases.version', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const before = (await dbRow(db))!.version;
    const top = await e.DB.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM changes`).first<number>('s');
    const out = await ops(ali, db, [{ op: 'add', property: { name: 'X', type: 'number' } }, { op: 'add', property: { name: 'Y', type: 'date' } }]);
    expect(out.version).toBe(before + 1);
    expect((await dbRow(db))!.version).toBe(before + 1);
    const logged = await e.DB.prepare('SELECT page_id, kind, actor_id FROM changes WHERE seq > ?').bind(top).all();
    expect(logged.results).toEqual([{ page_id: db, kind: 'schema', actor_id: ali.id }]);
    expect(await e.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first<string>('value')).toBe(String((top ?? 0) + 1));
  });
});

describe('row freshness (0018 triggers)', () => {
  it('a row title PATCH moves databases.version and the row’s dbv; rows under a page without a databases row still insert', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const row = await newRow(ali, db, 'Satır');
    const v1 = (await dbRow(db))!.version;
    expect(await e.DB.prepare('SELECT dbv FROM pages WHERE id = ?').bind(row).first('dbv')).toBe(v1);
    expect((await send('PATCH', `/api/pages/${row}`, ali, { title: 'Yeni ad' })).status).toBe(200);
    const v2 = (await dbRow(db))!.version;
    expect(v2).toBe(v1 + 1);
    expect(await e.DB.prepare('SELECT dbv FROM pages WHERE id = ?').bind(row).first('dbv')).toBe(v2);
    // A row whose parent has no databases row (as quota.test.ts builds them) still inserts, at dbv 0.
    const bare = await insertPage({ title: 'Çıplak', createdBy: owner.id, teamspace: ts });
    await e.DB.prepare(`UPDATE pages SET kind = 'database' WHERE id = ?`).bind(bare).run();
    const id = crypto.randomUUID();
    await e.DB.prepare(
      `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
       VALUES (?1, ?2, 'database', 'row', 'teamspace', ?3, ?4, 'r', 'r', '', ?5, 1, ?5, 1)`,
    ).bind(id, bare, ts, `t:${ts}`, owner.id).run();
    expect(await e.DB.prepare('SELECT dbv FROM pages WHERE id = ?').bind(id).first('dbv')).toBe(0);
  });

  it('a change_type over 500 rows moves databases.version once (the trigger does not fire for the DO’s bulk write)', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const out = await ops(ali, db, [{ op: 'add', property: { name: 'Sayı', type: 'rich_text' } }]);
    const num = prop(out.schema, 'Sayı').id;
    const page = (await e.DB.prepare('SELECT space_id, acl_id FROM pages WHERE id = ?').bind(db).first<{ space_id: string; acl_id: string }>())!;
    // 500 rows with a text value each, in one statement (the insert trigger moves the version per row).
    await e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
       INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, position, props)
       SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-8' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
              ?1, 'database', 'row', 'teamspace', ?2, ?3, 'r' || i, 'r' || i, '', ?4, i, ?4, i, printf('a%04d', i),
              json_object(?5, json_array(json_object('type', 'text', 'text', CAST(i AS TEXT), 'styles', json_object())))
       FROM n`,
    ).bind(db, page.space_id, page.acl_id, ali.id, num).run();
    const before = (await dbRow(db))!.version;
    const measured = await runInDurableObject(workspaceStub(), async (inst: Workspace) => {
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const counted = countingDb(real.DB);
      holder.env = { ...real, DB: counted.db };
      try {
        const r = await inst.updateSchema({ id: ali.id, role: ali.role }, db, [{ op: 'change_type', id: num, type: 'number' }]);
        return { ok: r.ok, written: counted.rowsWritten(), read: counted.rowsRead(), calls: counted.calls() };
      } finally {
        holder.env = real;
      }
    });
    expect(measured.ok).toBe(true);
    const after = (await dbRow(db))!.version;
    expect(after - before).toBe(1);
    const dbvs = await e.DB.prepare('SELECT DISTINCT dbv FROM pages WHERE parent_id = ?').bind(db).all<{ dbv: number }>();
    expect(dbvs.results).toEqual([{ dbv: after }]);
    const sample = await e.DB.prepare(`SELECT props FROM pages WHERE parent_id = ? AND title = 'r7'`).bind(db).first<string>('props');
    expect(JSON.parse(sample!)).toEqual({ [num]: 7 });
    // Recorded in spec §12 (measured: 1,005 rows written, 3,201 read, 2 D1 calls): each row update
    // also rewrites the row's entry in the pages_rows_dbv index.
    expect(measured.written).toBeLessThanOrEqual(2 * 500 + 10);
    expect(measured.calls).toBeLessThanOrEqual(3);
    // The bulk update looks each row up by id (a join the other way read 250,000 rows).
    expect(measured.read).toBeLessThanOrEqual(10 * 500);
  });
});

describe('database pages in their parent’s body (P4-R13)', () => {
  const subpages = (id: string) =>
    runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(id)), (inst: PageRoom) =>
      readBlocks(inst.document).filter((b) => b.type === 'subpage').map((b) => b.props.pageId));

  it('creating a database under a page appends its subpage block; moving a database moves its block', async () => {
    const from = await pageFor([[ali, 'full']]);
    const to = await pageFor([[ali, 'full']]);
    const db = (await createDb(ali, from)).page.id;
    await until(async () => (await subpages(from)).includes(db), 3000, 'the subpage block');
    expect((await send('POST', `/api/pages/${db}/move`, ali, { parent: { kind: 'page', id: to } })).status).toBe(200);
    await until(async () => (await subpages(to)).includes(db) && !(await subpages(from)).includes(db), 3000, 'the block moving along');
  });

  it('restoring a database brings its block back', async () => {
    const parent = await pageFor([[ali, 'full']]);
    const db = (await createDb(ali, parent)).page.id;
    await until(async () => (await subpages(parent)).includes(db), 3000, 'the subpage block');
    await runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(parent)), (inst: PageRoom) => {
      removeSubpageBlocks(inst.document, db, { uid: ali.id });
    });
    expect((await send('DELETE', `/api/pages/${db}`, ali)).status).toBe(200);
    expect((await send('POST', `/api/pages/${db}/restore`, ali, {})).status).toBe(200);
    await until(async () => (await subpages(parent)).includes(db), 3000, 'the block back');
  });
});
