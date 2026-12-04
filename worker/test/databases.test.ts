import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { readBlocks, removeSubpageBlocks, type Level, type PropertyDef, type Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import worker from '../src/index';
import { flushStatements } from '../src/rooms/flush';
import type { Env } from '../src/env';
import type { PageRoom } from '../src/rooms/page-room';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, newUser, ORIGIN, send, type Who } from './helpers';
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
type SchemaOut = { schema: Schema; views: unknown[]; version: number; schema_version: number };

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
const json = async (res: Response) => (await res.json()) as any;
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

  it('a page under a row is not in /api/tree, nor its own child; the row’s database is', async () => {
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
    // Below a row at any depth (pages.under_row, P4-R35): no lookup per page in the tree query.
    expect(ids).not.toContain(deeperId);
    const flags = await e.DB.prepare('SELECT id, under_row FROM pages WHERE id IN (?, ?, ?, ?)').bind(db, row, underId, deeperId).all<{ id: string; under_row: number }>();
    expect(Object.fromEntries(flags.results.map((f) => [f.id, f.under_row]))).toEqual({ [db]: 0, [row]: 0, [underId]: 1, [deeperId]: 1 });
  });

  it('a page moved under a row leaves /api/tree with its subtree, moved out comes back, and a restore keeps the rule', async () => {
    const parent = await pageFor([[ali, 'full']]);
    const db = (await createDb(ali, parent)).page.id;
    const row = await newRow(ali, db, 'Satır');
    const make = async (under: string, title: string) =>
      ((await (await send('POST', '/api/pages', ali, { parent: { kind: 'page', id: under }, title })).json()) as { page: { id: string } }).page.id;
    const top = await make(parent, 'Gezen');
    const child = await make(top, 'Gezenin alt sayfası');
    const inTree = async () => new Set(((await (await send('GET', '/api/tree', ali)).json()) as { pages: { id: string }[] }).pages.map((p) => p.id));
    expect([...(await inTree())]).toEqual(expect.arrayContaining([top, child]));
    expect((await send('POST', `/api/pages/${top}/move`, ali, { parent: { kind: 'page', id: row } })).status).toBe(200);
    let tree = await inTree();
    expect(tree.has(top) || tree.has(child)).toBe(false);
    // Moved under a page that is itself below a row (the value comes from the new parent at write time).
    const belowRow = await make(row, 'Satırın sayfası');
    expect((await send('POST', `/api/pages/${top}/move`, ali, { parent: { kind: 'page', id: belowRow } })).status).toBe(200);
    expect(await e.DB.prepare('SELECT under_row FROM pages WHERE id = ?').bind(child).first('under_row')).toBe(1);
    // Trashed and restored below the row: still out.
    expect((await send('DELETE', `/api/pages/${top}`, ali)).status).toBe(200);
    expect((await send('POST', `/api/pages/${top}/restore`, ali, {})).status).toBe(200);
    tree = await inTree();
    expect(tree.has(top) || tree.has(child)).toBe(false);
    // Moved back out: both return.
    expect((await send('POST', `/api/pages/${top}/move`, ali, { parent: { kind: 'page', id: parent } })).status).toBe(200);
    tree = await inTree();
    expect(tree.has(top) && tree.has(child)).toBe(true);
    // A database moved below a row takes its rows' own sub-pages along, and they stay below a row when it moves back.
    const inner = (await createDb(ali, parent, { title: 'İç' })).page.id;
    const innerRow = await newRow(ali, inner, 'İç satır');
    const innerSub = await make(innerRow, 'İç satırın sayfası');
    expect((await send('POST', `/api/pages/${inner}/move`, ali, { parent: { kind: 'page', id: row } })).status).toBe(200);
    expect((await send('POST', `/api/pages/${inner}/move`, ali, { parent: { kind: 'page', id: parent } })).status).toBe(200);
    const flags = await e.DB.prepare('SELECT id, under_row FROM pages WHERE id IN (?, ?, ?)').bind(inner, innerRow, innerSub).all<{ id: string; under_row: number }>();
    expect(Object.fromEntries(flags.results.map((f) => [f.id, f.under_row]))).toEqual({ [inner]: 0, [innerRow]: 0, [innerSub]: 1 });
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

  it('if_schema_version: a matching schema_version writes; a stale one answers 409 schema_conflict with the current schema; leaving it out writes as before (P4-R81, P4-R82)', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const sv0 = (await json(await send('GET', `/api/databases/${db}`, ali))).database.schema_version as number;
    const add = (name: string) => [{ op: 'add', property: { name, type: 'select', config: { options: [{ name: name + ' 1' }] } } }];
    // Matching: written, and the answer's schema_version is the next one to send.
    let res = await send('PATCH', `/api/databases/${db}/schema`, ali, { ops: add('Bir'), if_schema_version: sv0 });
    expect(res.status).toBe(200);
    const sv1 = ((await res.json()) as SchemaOut).schema_version;
    expect(sv1).toBe(sv0 + 1);
    // A row write moves `version`, not `schema_version`: an edit built on sv1 still goes through.
    await newRow(ali, db, 'Satır');
    // Stale (built on sv0): nothing written; the current schema and schema_version come back to rebuild on.
    res = await send('PATCH', `/api/databases/${db}/schema`, ali, { ops: add('İki'), if_schema_version: sv0 });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; error: string; params: { schema_version: number }; current_schema: Schema; schema_version: number };
    expect(body.code).toBe('schema_conflict');
    expect(body.error).toBe('Alanlar aynı anda değişti; yeniden deneyin.');
    expect(body.schema_version).toBe(sv1);
    expect(body.params.schema_version).toBe(sv1);
    expect(body.current_schema.properties.map((p) => p.name)).toEqual(['Ad', 'Bir']);
    expect((await schemaOf(db)).properties.map((p) => p.name)).toEqual(['Ad', 'Bir']);
    res = await send('PATCH', `/api/databases/${db}/schema`, ali, { ops: add('İki'), if_schema_version: sv1 });
    expect(res.status).toBe(200);
    // Left out: written as before (REST and MCP callers that never send it).
    expect((await ops(ali, db, add('Üç'))).schema.properties.map((p) => p.name)).toEqual(['Ad', 'Bir', 'İki', 'Üç']);
    // Not a whole number: refused before anything is read.
    res = await send('PATCH', `/api/databases/${db}/schema`, ali, { ops: add('Dört'), if_schema_version: 'x' });
    expect(await refusal(res)).toMatchObject({ status: 400, code: 'invalid_request' });
  });

  it('schema_version moves with every write of the schema (schema ops, a row write that creates an option), not with a plain row write or a views change (P4-R82)', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const sv = async () => (await e.DB.prepare('SELECT schema_version FROM databases WHERE page_id = ?').bind(db).first<number>('schema_version'))!;
    const s0 = await sv();
    const out = await ops(ali, db, [{ op: 'add', property: { name: 'Etiket', type: 'select', config: { options: [{ name: 'A' }] } } }]);
    expect(await sv()).toBe(s0 + 1);
    expect(out.schema_version).toBe(s0 + 1);
    const tag = prop(out.schema, 'Etiket');
    const row = await newRow(ali, db, 'Satır');
    expect(await sv()).toBe(s0 + 1);
    // A value write with an existing option: the schema stays.
    const write = (values: Record<string, unknown>) => send('PATCH', `/api/pages/${row}/properties`, ali, { values });
    expect((await write({ [tag.id]: (tag.config as { options: { id: string }[] }).options[0]!.id })).status).toBe(200);
    expect(await sv()).toBe(s0 + 1);
    // A value naming a new option adds it to the schema.
    expect((await write({ [tag.id]: { name: 'Yeni' } })).status).toBe(200);
    expect(await sv()).toBe(s0 + 2);
    // GET answers it.
    expect((await json(await send('GET', `/api/databases/${db}`, ali))).database.schema_version).toBe(s0 + 2);
    // The views column alone does not move it.
    await e.DB.prepare(`UPDATE databases SET views = '[]' WHERE page_id = ?`).bind(db).run();
    expect(await sv()).toBe(s0 + 2);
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

  describe('schema ops that alter another database need edit on it, unlocked (P4-R83 I4, spec §7)', () => {
    /**
     * Görevler (A: ali edits) ↔ Projeler (B: ali's `level`, maybe locked): a two-way relation, a
     * rollup in B over its partner, and a formula in B that reads A's "Puan" through it.
     */
    async function pair(level: Level | null, locked: boolean) {
      const a = (await createDb(owner, await pageFor([[owner, 'full'], [ali, 'edit']]), { title: 'Görevler' })).page.id;
      const b = (await createDb(owner, await pageFor(level ? [[owner, 'full'], [ali, level]] : [[owner, 'full']]), { title: 'Projeler' })).page.id;
      const puan = prop((await ops(owner, a, [{ op: 'add', property: { name: 'Puan', type: 'number' } }])).schema, 'Puan').id;
      const rel = prop((await ops(owner, a, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: b }, two_way: true, partner_name: 'Görevleri' } }])).schema, 'Proje').id;
      const partner = prop(await schemaOf(b), 'Görevleri').id;
      await ops(owner, b, [
        { op: 'add', property: { name: 'Görev sayısı', type: 'rollup', config: { relation: partner, target: 'title', function: 'count' } } },
        { op: 'add', property: { name: 'Toplam puan', type: 'formula', config: { expression: 'prop("Görevleri").map(current.prop("Puan")).sum()' } } },
      ]);
      if (locked) await e.DB.prepare('UPDATE pages SET locked = 1 WHERE id = ?').bind(b).run();
      return { a, b, puan, rel, before: (await dbRow(b))!.schema };
    }
    const attempts = (x: { rel: string; puan: string }) => [
      [{ op: 'change_type', id: x.rel, type: 'rich_text' }],
      [{ op: 'delete', id: x.rel }],
      [{ op: 'update', id: x.puan, name: 'Puanı' }],
    ];

    it('view on the other database: 403 forbidden for a type change, a delete and a rename; it keeps its partner, rollup and formula', async () => {
      const x = await pair('view', false);
      for (const list of attempts(x)) {
        expect(await refusal(await patch(ali, x.a, list))).toEqual({ status: 403, code: 'forbidden' });
        expect((await dbRow(x.b))!.schema).toBe(x.before);
      }
      expect((await schemaOf(x.b)).properties.map((p) => p.name)).toEqual(['Ad', 'Görevleri', 'Görev sayısı', 'Toplam puan']);
    });

    it('a database the caller cannot see answers exactly as one they only view, locked or not: no oracle', async () => {
      const viewed = await pair('view', false);
      const hidden = await pair(null, false);
      const hiddenLocked = await pair(null, true);
      for (let i = 0; i < 3; i++) {
        const seen = await patch(ali, viewed.a, attempts(viewed)[i]!);
        const unseen = await patch(ali, hidden.a, attempts(hidden)[i]!);
        const unseenLocked = await patch(ali, hiddenLocked.a, attempts(hiddenLocked)[i]!);
        const body = await seen.text();
        expect([unseen.status, await unseen.text()]).toEqual([seen.status, body]);
        expect([unseenLocked.status, await unseenLocked.text()]).toEqual([seen.status, body]);
      }
      expect((await dbRow(hidden.b))!.schema).toBe(hidden.before);
      expect((await dbRow(hiddenLocked.b))!.schema).toBe(hiddenLocked.before);
    });

    it('edit on a locked other database: 409 page_locked, nothing written', async () => {
      const x = await pair('edit', true);
      for (const list of attempts(x)) {
        expect(await refusal(await patch(ali, x.a, list))).toEqual({ status: 409, code: 'page_locked' });
        expect((await dbRow(x.b))!.schema).toBe(x.before);
      }
    });

    it('edit on the unlocked other database: the change goes through and alters it', async () => {
      const x = await pair('edit', false);
      await ops(ali, x.a, [{ op: 'update', id: x.puan, name: 'Puanı' }]);
      expect(prop(await schemaOf(x.b), 'Toplam puan').config).toEqual({ expression: 'prop("Görevleri").map(current.prop("Puanı")).sum()' });
      await ops(ali, x.a, [{ op: 'change_type', id: x.rel, type: 'rich_text' }]);
      expect((await schemaOf(x.b)).properties.map((p) => p.name)).toEqual(['Ad', 'Toplam puan']);
    });

    it('GET /api/databases/:id and a 409 schema_conflict name no database the reader cannot see (P4-R83 m1)', async () => {
      const x = await pair(null, false);
      const roll = prop((await ops(owner, x.a, [{ op: 'add', property: { name: 'Proje bütçesi', type: 'rollup', config: { relation: x.rel, target: 'title', function: 'count' } } }])).schema, 'Proje bütçesi').id;
      const read = async (who: Who) => ((await json(await send('GET', `/api/databases/${x.a}`, who))) as { database: { schema: Schema; schema_version: number } }).database;
      const mine = await read(ali);
      const rel = mine.schema.properties.find((p) => p.id === x.rel)!;
      expect(rel.config).toMatchObject({ target: null, partner: null });
      expect(mine.schema.properties.find((p) => p.id === roll)!.config).toMatchObject({ relation: x.rel, target: null });
      expect(JSON.stringify(mine)).not.toContain(x.b);
      // The owner sees it all.
      expect((await read(owner)).schema.properties.find((p) => p.id === x.rel)!.config).toMatchObject({ target: x.b });
      const conflict = await send('PATCH', `/api/databases/${x.a}/schema`, ali, { ops: [{ op: 'add', property: { name: 'Z', type: 'number' } }], if_schema_version: mine.schema_version - 1 });
      expect(conflict.status).toBe(409);
      const body = await conflict.text();
      expect(JSON.parse(body).code).toBe('schema_conflict');
      expect(body).not.toContain(x.b);
    });

    it('a change that leaves the other database as it is needs nothing on it', async () => {
      const x = await pair('view', true);
      // A property of A no formula, rollup or relation of B reads.
      await ops(ali, x.a, [{ op: 'add', property: { name: 'Not', type: 'rich_text' } }]);
      const not = prop(await schemaOf(x.a), 'Not').id;
      await ops(ali, x.a, [{ op: 'update', id: not, name: 'Notlar' }]);
      await ops(ali, x.a, [{ op: 'delete', id: not }]);
      expect((await dbRow(x.b))!.schema).toBe(x.before);
    });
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
    // The rows' properties clock moves (P4-R22: a later write against the old values conflicts).
    const clocks = await e.DB.prepare('SELECT props_edited_at FROM pages WHERE parent_id = ?').bind(db).all<{ props_edited_at: number | null }>();
    expect(clocks.results.every((c) => typeof c.props_edited_at === 'number' && c.props_edited_at > 0)).toBe(true);
  });

  it('a type change reads automatic and computed values where they live: created time, unique id, formula', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const out = await ops(ali, db, [
      { op: 'add', property: { name: 'Oluşturma', type: 'created_time' } },
      { op: 'add', property: { name: 'No', type: 'unique_id', config: { prefix: 'OTO' } } },
      { op: 'add', property: { name: 'Formül', type: 'formula', config: { expression: 'prop("Ad")' } } },
    ]);
    const [created, num, formula] = ['Oluşturma', 'No', 'Formül'].map((n) => prop(out.schema, n).id) as [string, string, string];
    const row = await newRow(ali, db, 'Bir');
    await e.DB.batch([
      e.DB.prepare('UPDATE pages SET created_at = ?, unique_num = 7 WHERE id = ?').bind(Date.UTC(2026, 10, 30, 9, 15), row),
      // The DO fills computed (Task 6); here it is seeded as it will be stored.
      e.DB.prepare('UPDATE pages SET computed = ? WHERE id = ?').bind(JSON.stringify({ [formula]: { t: 'text', v: 'Bir' } }), row),
    ]);
    await ops(ali, db, [
      { op: 'change_type', id: created, type: 'date' },
      { op: 'change_type', id: num, type: 'rich_text' },
      { op: 'change_type', id: formula, type: 'rich_text' },
    ]);
    expect(await propsOf(row)).toEqual({
      // An instant becomes a date in the workspace's zone, which it carries (P5-R75; WORKSPACE_TZ, Istanbul by default).
      [created]: { start: '2026-11-30T12:15', end: null, tz: 'Europe/Istanbul' },
      [num]: text('OTO-7'),
      [formula]: text('Bir'),
    });
  });

  it('change_type cannot move a relation to another database (as update cannot)', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    const a = (await createDb(ali, parent, { title: 'A' })).page.id;
    const b = (await createDb(ali, parent, { title: 'B' })).page.id;
    const c = (await createDb(ali, parent, { title: 'C' })).page.id;
    const out = await ops(ali, a, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: b } } }]);
    const rel = prop(out.schema, 'Bağ').id;
    expect(await refusal(await patch(ali, a, [{ op: 'change_type', id: rel, type: 'relation', config: { target: c } }]))).toEqual({ status: 400, code: 'invalid_schema' });
    expect(await refusal(await patch(ali, a, [{ op: 'update', id: rel, config: { target: c } }]))).toEqual({ status: 400, code: 'invalid_schema' });
    // The same database with a new limit is fine.
    await ops(ali, a, [{ op: 'change_type', id: rel, type: 'relation', config: { target: b, limit: 1 } }]);
  });

  it('options sent by name keep their ids; a removed option leaves every cell', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const out = await ops(ali, db, [
      { op: 'add', property: { name: 'Renk', type: 'select', config: { options: [{ name: 'Mavi' }, { name: 'Sarı' }] } } },
      { op: 'add', property: { name: 'Etiket', type: 'multi_select', config: { options: [{ name: 'A' }, { name: 'B' }] } } },
      { op: 'add', property: { name: 'Durum', type: 'status' } },
    ]);
    const renk = prop(out.schema, 'Renk');
    const etiket = prop(out.schema, 'Etiket');
    const durum = prop(out.schema, 'Durum');
    const opt = (p: PropertyDef, name: string) => (p.config as { options: { id: string; name: string }[] }).options.find((o) => o.name === name)!.id;
    const [r1, r2] = [await newRow(ali, db, '1'), await newRow(ali, db, '2')];
    await setProps(r1, { [renk.id]: opt(renk, 'Mavi'), [etiket.id]: [opt(etiket, 'A'), opt(etiket, 'B')], [durum.id]: opt(durum, 'Sürüyor') });
    await setProps(r2, { [renk.id]: opt(renk, 'Sarı'), [etiket.id]: [opt(etiket, 'B')] });
    // Recolour Mavi by name, drop Sarı; drop B; drop the "Sürüyor" status (groups and default follow).
    const res = await ops(ali, db, [
      { op: 'update', id: renk.id, config: { options: [{ name: 'Mavi', color: 'purple' }] } },
      { op: 'update', id: etiket.id, config: { options: [{ name: 'A' }] } },
      { op: 'update', id: durum.id, config: { options: (durum.config as { options: { id: string; name: string }[] }).options.filter((o) => o.name !== 'Sürüyor') } },
    ]);
    expect(prop(res.schema, 'Renk').config).toMatchObject({ options: [{ id: opt(renk, 'Mavi'), name: 'Mavi', color: 'purple' }] });
    expect(await propsOf(r1)).toEqual({ [renk.id]: opt(renk, 'Mavi'), [etiket.id]: [opt(etiket, 'A')] });
    expect(await propsOf(r2)).toEqual({});
    const status = prop(res.schema, 'Durum').config as { groups: { option_ids: string[] }[] };
    expect(status.groups.flatMap((g) => g.option_ids)).not.toContain(opt(durum, 'Sürüyor'));
  });

  it('text → people matches active accounts only, never pending or disabled ones', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const out = await ops(ali, db, [{ op: 'add', property: { name: 'Kişi', type: 'rich_text' } }]);
    const who = prop(out.schema, 'Kişi').id;
    await e.DB.batch([
      e.DB.prepare(`INSERT INTO users (id, email, name, role, created_at, status) VALUES (?, 'bekleyen@veritabani.test', 'Bekleyen', 'member', 1, 'pending')`).bind(crypto.randomUUID()),
      e.DB.prepare(`INSERT INTO users (id, email, name, role, created_at, disabled_at) VALUES (?, 'kapali@veritabani.test', 'Kapalı', 'member', 1, 1)`).bind(crypto.randomUUID()),
    ]);
    const row = await newRow(ali, db, 'Bir');
    await setProps(row, { [who]: text('Bekleyen, Kapalı, bea@veritabani.test') });
    await ops(ali, db, [{ op: 'change_type', id: who, type: 'people' }]);
    expect(await propsOf(row)).toEqual({ [who]: [bea.id] });
  });

  it('text → people matches only people the actor may list: a hidden member reads exactly as an unknown one (P4-R64, P4-R67)', async () => {
    // A guest with full on its own database lists itself and the people of the pages shared with it (ali), never bea.
    const misafir = await newUser(owner, 'misafir@veritabani.test', 'guest');
    const db = (await createDb(misafir, await pageFor([[misafir, 'full'], [ali, 'view']]))).page.id;
    const out = await ops(misafir, db, [{ op: 'add', property: { name: 'Kişi', type: 'rich_text' } }]);
    const who = prop(out.schema, 'Kişi').id;
    const cells = {
      hiddenEmail: 'bea@veritabani.test',
      hiddenName: 'Kişi bea@veritabani.test',
      unknown: 'kimse@veritabani.test',
      listed: 'ali@veritabani.test',
      self: 'Kişi misafir@veritabani.test',
    };
    const made: Record<string, string> = {};
    for (const [k, t] of Object.entries(cells)) {
      made[k] = await newRow(misafir, db, k);
      await setProps(made[k]!, { [who]: text(t) });
    }
    const res = await patch(misafir, db, [{ op: 'change_type', id: who, type: 'people' }]);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(bea.id);
    const after = Object.fromEntries(await Promise.all(Object.entries(made).map(async ([k, row]) => [k, await propsOf(row)] as const)));
    expect(after.hiddenEmail).toEqual(after.unknown);
    expect(after.hiddenName).toEqual(after.unknown);
    expect(after.unknown).toEqual({});
    expect(after.listed).toEqual({ [who]: [ali.id] });
    expect(after.self).toEqual({ [who]: [misafir.id] });
  });

  it('conversions keep a disabled member: people → text keeps the name, created_by → people keeps the id', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const gone = crypto.randomUUID();
    await e.DB.prepare(`INSERT INTO users (id, email, name, role, created_at, disabled_at) VALUES (?, 'ayrilan@veritabani.test', 'Ayrılan Üye', 'member', 1, 1)`).bind(gone).run();
    const out = await ops(ali, db, [
      { op: 'add', property: { name: 'Ekip', type: 'people' } },
      { op: 'add', property: { name: 'Yazan', type: 'created_by' } },
    ]);
    const [team, author] = [prop(out.schema, 'Ekip').id, prop(out.schema, 'Yazan').id];
    const row = await newRow(ali, db, 'Bir');
    await setProps(row, { [team]: [gone, bea.id] });
    await e.DB.prepare('UPDATE pages SET created_by = ? WHERE id = ?').bind(gone, row).run();
    await ops(ali, db, [{ op: 'change_type', id: team, type: 'rich_text' }, { op: 'change_type', id: author, type: 'people' }]);
    const props = await propsOf(row);
    const teamText = (props[team] as { text: string }[])[0]!.text;
    expect(teamText).toContain('Ayrılan Üye');
    expect(teamText).toContain('Kişi bea@veritabani.test');
    expect(props[author]).toEqual([gone]);
  });

  it('a placeholder of the Notion import is never matched from text, and people → text keeps its name (Plan 8 Task 2)', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const ph = crypto.randomUUID();
    const nid = crypto.randomUUID();
    await e.DB.prepare(
      `INSERT INTO users (id, email, name, role, created_at, disabled_at, placeholder, source, claim_email)
       VALUES (?1, ?2, 'Notion Kişisi', 'member', 1, 1, 1, ?3, 'notion-kisi@veritabani.test')`,
    ).bind(ph, `notion-${nid}@placeholder.invalid`, `notion:${nid}`).run();
    const out = await ops(ali, db, [
      { op: 'add', property: { name: 'Metin', type: 'rich_text' } },
      { op: 'add', property: { name: 'Ekip', type: 'people' } },
    ]);
    const [metin, ekip] = [prop(out.schema, 'Metin').id, prop(out.schema, 'Ekip').id];
    const row = await newRow(ali, db, 'Bir');
    await setProps(row, { [metin]: text(`Notion Kişisi, notion-kisi@veritabani.test, notion-${nid}@placeholder.invalid`), [ekip]: [ph] });
    await ops(ali, db, [{ op: 'change_type', id: metin, type: 'people' }, { op: 'change_type', id: ekip, type: 'rich_text' }]);
    const props = await propsOf(row);
    expect(props[metin]).toBeUndefined();
    expect((props[ekip] as { text: string }[])[0]!.text).toBe('Notion Kişisi');
  });

  it('a same-type change_type without options keeps the options and the cells; an options list replaces the old one (ids keep an option)', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const out = await ops(ali, db, [{ op: 'add', property: { name: 'Renk', type: 'select', config: { options: [{ name: 'Mavi' }, { name: 'Sarı' }] } } }]);
    const renk = prop(out.schema, 'Renk');
    const mavi = (renk.config as { options: { id: string; name: string }[] }).options.find((o) => o.name === 'Mavi')!.id;
    const row = await newRow(ali, db, 'Bir');
    await setProps(row, { [renk.id]: mavi });
    // N3a: select → select with a config that leaves out options (here only to "retype" it).
    const same = await ops(ali, db, [{ op: 'change_type', id: renk.id, type: 'select', config: {} }]);
    expect(prop(same.schema, 'Renk').config).toEqual(renk.config);
    expect(await propsOf(row)).toEqual({ [renk.id]: mavi });
    // N3b: a list replaces the options (Notion's API). A rename must carry the option's id; by a new
    // name alone it is a new option, and the old one leaves its cells.
    const renamed = await ops(ali, db, [{ op: 'update', id: renk.id, config: { options: [{ id: mavi, name: 'Lacivert' }, { name: 'Sarı' }] } }]);
    expect((prop(renamed.schema, 'Renk').config as { options: { id: string; name: string }[] }).options.map((o) => [o.id === mavi, o.name])).toEqual([[true, 'Lacivert'], [false, 'Sarı']]);
    expect(await propsOf(row)).toEqual({ [renk.id]: mavi });
    await ops(ali, db, [{ op: 'update', id: renk.id, config: { options: [{ name: 'Gök' }] } }]);
    expect(await propsOf(row)).toEqual({});
  });

  it('a rollup through a relation to a database the caller cannot see answers as not found, with nothing about it', async () => {
    const a = (await createDb(owner, await pageFor([[owner, 'full'], [ali, 'edit']]), { title: 'A' })).page.id;
    const hidden = (await createDb(owner, await pageFor([[owner, 'full']]), { title: 'Gizli' })).page.id;
    const out = await ops(owner, a, [{ op: 'add', property: { name: 'Gizliye', type: 'relation', config: { target: hidden } } }]);
    const rel = prop(out.schema, 'Gizliye').id;
    for (const target of ['title', 'yok-boyle-bir-alan']) {
      const res = await patch(ali, a, [{ op: 'add', property: { name: 'R', type: 'rollup', config: { relation: rel, target, function: 'count' } } }]);
      expect(await refusal(res)).toEqual({ status: 404, code: 'page_not_found' });
    }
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

  it('renaming a property also rewrites a trashed database that reads it (right again after a restore)', async () => {
    const parent = await pageFor([[ali, 'full']]);
    const a = (await createDb(ali, parent, { title: 'A' })).page.id;
    const b = (await createDb(ali, parent, { title: 'B' })).page.id;
    const aOut = await ops(ali, a, [{ op: 'add', property: { name: 'Puan', type: 'number' } }]);
    await ops(ali, b, [{ op: 'add', property: { name: 'İlişki', type: 'relation', config: { target: a } } }]);
    await ops(ali, b, [{ op: 'add', property: { name: 'Puanlar', type: 'formula', config: { expression: 'prop("İlişki").map(current.prop("Puan"))' } } }]);
    expect((await send('DELETE', `/api/pages/${b}`, ali)).status).toBe(200);
    await ops(ali, a, [{ op: 'update', id: prop(aOut.schema, 'Puan').id, name: 'Skor' }]);
    expect((prop(await schemaOf(b), 'Puanlar').config as { expression: string }).expression).toBe('prop("İlişki").map(current.prop("Skor"))');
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

  it('a schema change logs one "schema" change and moves databases.version, not the polled meta.seq (P4-R83 I5)', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const before = (await dbRow(db))!.version;
    const top = await e.DB.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM changes`).first<number>('s');
    const seq = await e.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first<string>('value');
    const out = await ops(ali, db, [{ op: 'add', property: { name: 'X', type: 'number' } }, { op: 'add', property: { name: 'Y', type: 'date' } }]);
    expect(out.version).toBe(before + 1);
    expect((await dbRow(db))!.version).toBe(before + 1);
    const logged = await e.DB.prepare('SELECT page_id, kind, actor_id FROM changes WHERE seq > ?').bind(top).all();
    expect(logged.results).toEqual([{ page_id: db, kind: 'schema', actor_id: ali.id }]);
    // Numbered past the log's top, but the poll's sequence stays: a schema is not in the sidebar.
    expect(await e.DB.prepare(`SELECT MAX(seq) AS s FROM changes`).first<number>('s')).toBe((top ?? 0) + 1);
    expect(await e.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first<string>('value')).toBe(seq);
  });
});

/** Rows written by one request through the real Worker (waitUntil work included). */
async function writtenBy(method: string, path: string, who: Who, body?: unknown) {
  const counting = countingDb(e.DB);
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(ORIGIN + path, { method, headers: { cookie: who.cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }),
    { ...e, DB: counting.db } as never,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: (await res.json()) as Record<string, any>, written: counting.rowsWritten() };
}

/** A database with `n` rows, inserted in one statement (the insert trigger fires per row). */
async function dbWithRows(who: Who, n: number): Promise<string> {
  const db = (await createDb(who, await pageFor([[who, 'full']]))).page.id;
  const page = (await e.DB.prepare('SELECT space_id, acl_id FROM pages WHERE id = ?').bind(db).first<{ space_id: string; acl_id: string }>())!;
  await e.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?5)
     INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, position)
     SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-8' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
            ?1, 'database', 'row', 'teamspace', ?2, ?3, 'r' || i, 'r' || i, '', ?4, i, ?4, i, printf('a%04d', i)
     FROM n`,
  ).bind(db, page.space_id, page.acl_id, who.id, n).run();
  return db;
}

describe('row freshness (0018 triggers)', () => {
  it('a row the DO inserts (dbv set) does not fire the insert trigger; one inserted elsewhere does', async () => {
    const db = (await createDb(ali, await pageFor([[ali, 'edit']]))).page.id;
    const page = (await e.DB.prepare('SELECT space_id, acl_id FROM pages WHERE id = ?').bind(db).first<{ space_id: string; acl_id: string }>())!;
    const insert = (dbv: number) =>
      e.DB.prepare(
        `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, dbv)
         VALUES (?1, ?2, 'database', 'row', 'teamspace', ?3, ?4, 'r', 'r', '', ?5, 1, ?5, 1, ?6)`,
      ).bind(crypto.randomUUID(), db, page.space_id, page.acl_id, ali.id, dbv).run();
    const v0 = (await dbRow(db))!.version;
    // The DO bumps the version itself and stamps its rows with it.
    await e.DB.prepare('UPDATE databases SET version = version + 1 WHERE page_id = ?').bind(db).run();
    await insert(v0 + 1);
    expect((await dbRow(db))!.version).toBe(v0 + 1);
    await insert(0);
    expect((await dbRow(db))!.version).toBe(v0 + 2);
  });

  it('rows written by writes that bypass the DO: a row-body copy, a database trash and restore (spec §12); a row insert no longer bypasses it', async () => {
    const db = await dbWithRows(ali, 500);
    // A row created through POST /api/pages goes through the Workspace DO (Task 6): the Worker
    // writes nothing, the DO's insert sets `dbv`, so the insert trigger does not fire and the
    // version moves once.
    const v0 = (await dbRow(db))!.version;
    const created = await writtenBy('POST', '/api/pages', ali, { parent: { kind: 'page', id: db }, title: 'Yeni satır' });
    expect(created.status).toBe(201);
    expect((await dbRow(db))!.version).toBe(v0 + 1);
    expect(await e.DB.prepare('SELECT dbv FROM pages WHERE id = ?').bind(created.body.page.id).first('dbv')).toBe(v0 + 1);
    // The room's D1 copy of a row body: the update trigger fires (edited_at moves).
    const row = created.body.page.id as string;
    const counting = countingDb(e.DB);
    await counting.db.batch(flushStatements(counting.db, row, [{ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: 'gövde', styles: {} }], children: [] }] as never, { lastEditAt: Date.now(), lastEditBy: ali.id } as never));
    const copy = counting.rowsWritten();
    const trash = await writtenBy('DELETE', `/api/pages/${db}`, ali);
    expect(trash.status).toBe(200);
    const restore = await writtenBy('POST', `/api/pages/${db}/restore`, ali, {});
    expect(restore.status).toBe(200);
    // Measured (spec §12). Each fired trigger adds 3 rows written (the databases row, the row's dbv,
    // its pages_rows_dbv entry): a row-body copy is 6 instead of a page's 3. The trash and restore of
    // a database with 501 rows keep the trigger off (P4-R83 I2: the version moves once, each row is
    // stamped in the same statement) and write ~3 rows per row (trashed_at with its index, the
    // pages_rows_dbv entry) and one `row` change row for the database; before, ~7 (3,513 and 3,514).
    // Plan 6 (P6-R61, P6-R62): the trash state is in the search index, so each row's index is rewritten
    // too (+2 a row), and in idx_pages_acl, which now holds it (+1; before Plan 6, 1,512 and 1,513).
    // Plan 7 Task 6: the restored database page enters pages_recent again (+1; rows are not in it).
    expect({ created: created.written, copy, trash: trash.written, restore: restore.written }).toEqual({ created: 0, copy: 6, trash: 3018, restore: 3020 });
  });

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
    // Recorded in spec §12 (measured: 1,005 rows written, 3,069 read, 2 D1 calls): each row update
    // also rewrites the row's entry in the pages_rows_dbv index.
    expect(measured.written).toBeLessThanOrEqual(2 * 500 + 10);
    expect(measured.calls).toBeLessThanOrEqual(3);
    // The bulk update looks each row up by id (a join the other way read 250,000 rows).
    // Migration 0042's relation_refs triggers read each rewritten row's old and new values (6,064-6,881 measured).
    // 0042's relation_refs triggers and Plan 5b's 0036 row_access triggers together (7,383 measured).
    expect(measured.read).toBeLessThanOrEqual(15 * 500);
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

describe('change_type of a computed value converts what the actor reads (P4-R68)', () => {
  const evictAll = () =>
    runInDurableObject(workspaceStub(), (inst: Workspace) => {
      for (const d of [...inst.cache.all()].map((x) => x.id)) inst.cache.evict(d);
    });
  const writeProps = async (who: Who, row: string, values: Record<string, unknown>) =>
    expect((await send('PATCH', `/api/pages/${row}/properties`, who, { values })).status).toBe(200);

  /** ali's database shared with `actor` at full: rows whose people are bea and ali, and a formula reading their emails. */
  async function emailDb(actor: Who) {
    const db = (await createDb(ali, await pageFor([[ali, 'full'], [actor, 'full']]))).page.id;
    const s1 = await ops(ali, db, [{ op: 'add', property: { name: 'Kişi', type: 'people' } }]);
    const s2 = await ops(ali, db, [{ op: 'add', property: { name: 'E', type: 'formula', config: { expression: 'prop("Kişi").map(current.email()).join(",")' } } }]);
    const [hidden, open_] = [await newRow(ali, db, 'Gizli kişi'), await newRow(ali, db, 'Açık kişi')];
    await writeProps(ali, hidden, { [prop(s1.schema, 'Kişi').id]: [bea.id] });
    await writeProps(ali, open_, { [prop(s1.schema, 'Kişi').id]: [ali.id] });
    return { db, e: prop(s2.schema, 'E').id, hidden, open_ };
  }

  it.each(['warm', 'cold'])('a guest converting an email() formula over a member it may not list gets empty cells (%s); a member gets the email', async (phase) => {
    // The guest may list itself and ali (granted on the page), never bea.
    const misafir = await newUser(owner, `misafir-${phase}@veritabani.test`, 'guest');
    const g = await emailDb(misafir);
    if (phase === 'cold') await evictAll();
    await ops(misafir, g.db, [{ op: 'change_type', id: g.e, type: 'rich_text' }]);
    expect((await propsOf(g.hidden))[g.e]).toBeUndefined();
    expect((await propsOf(g.open_))[g.e]).toEqual(text('ali@veritabani.test'));

    const m = await emailDb(can);
    if (phase === 'cold') await evictAll();
    await ops(can, m.db, [{ op: 'change_type', id: m.e, type: 'rich_text' }]);
    expect((await propsOf(m.hidden))[m.e]).toEqual(text('bea@veritabani.test'));
    expect((await propsOf(m.open_))[m.e]).toEqual(text('ali@veritabani.test'));
  });

  it.each(['warm', 'cold'])('a hidden row’s title through a show_original rollup or a formula converts to empty for an actor who cannot see it (%s)', async (phase) => {
    const build = async () => {
      const targets = (await createDb(ali, await pageFor([[ali, 'full'], [bea, 'view']]))).page.id;
      const [acik, gizli] = [await newRow(ali, targets, 'Açık'), await newRow(ali, targets, 'Gizli')];
      // Gizli: only ali.
      await e.DB.batch([
        e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(gizli),
        e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${gizli}`, `u:${ali.id}`, 'full'),
      ]);
      const db = (await createDb(ali, await pageFor([[ali, 'full'], [bea, 'full']]))).page.id;
      const s1 = await ops(ali, db, [{ op: 'add', property: { name: 'Hedef', type: 'relation', config: { target: targets } } }]);
      const rel = prop(s1.schema, 'Hedef').id;
      const s2 = await ops(ali, db, [
        { op: 'add', property: { name: 'Adlar', type: 'rollup', config: { relation: rel, target: 'title', function: 'show_original' } } },
        { op: 'add', property: { name: 'Birleşik', type: 'formula', config: { expression: 'prop("Hedef").map(current.prop("Ad")).join(",")' } } },
      ]);
      const [one, both] = [await newRow(ali, db, 'Bir'), await newRow(ali, db, 'İki')];
      await writeProps(ali, one, { [rel]: [acik] });
      await writeProps(ali, both, { [rel]: [acik, gizli] });
      return { db, adlar: prop(s2.schema, 'Adlar').id, birlesik: prop(s2.schema, 'Birleşik').id, one, both };
    };
    const convert = async (who: Who, x: Awaited<ReturnType<typeof build>>) => {
      if (phase === 'cold') await evictAll();
      await ops(who, x.db, [{ op: 'change_type', id: x.adlar, type: 'rich_text' }, { op: 'change_type', id: x.birlesik, type: 'rich_text' }]);
      const pick = async (row: string) => {
        const p = await propsOf(row);
        return { adlar: p[x.adlar], birlesik: p[x.birlesik] };
      };
      return { one: await pick(x.one), both: await pick(x.both) };
    };
    const b = await build();
    const hers = await convert(bea, b);
    expect(hers.one).toEqual({ adlar: text('Açık'), birlesik: text('Açık') });
    expect(hers.both).toEqual({ adlar: undefined, birlesik: undefined });
    const a = await build();
    const his = await convert(ali, a);
    expect(his.both).toEqual({ adlar: text('Açık, Gizli'), birlesik: text('Açık,Gizli') });
  });
});

describe('change_type into options with values the actor cannot see is refused (P4-R69)', () => {
  const writeProps = async (who: Who, row: string, values: Record<string, unknown>) =>
    expect((await send('PATCH', `/api/pages/${row}/properties`, who, { values })).status).toBe(200);

  /**
   * ali's database shared at full with `actor`: a stored text `Metin`, a formula `Kendi` = prop("Ad"),
   * a formula `E` over the emails in `Kişi`; rows "Açık" and, with `hidden`, row "SIRBAŞLIK" with its
   * own ACL (ali only).
   */
  async function build(actor: Who, opts: { hidden: boolean; person?: Who }) {
    const db = (await createDb(ali, await pageFor([[ali, 'full'], [actor, 'full']]))).page.id;
    const s1 = await ops(ali, db, [{ op: 'add', property: { name: 'Metin', type: 'rich_text' } }, { op: 'add', property: { name: 'Kişi', type: 'people' } }]);
    const s2 = await ops(ali, db, [
      { op: 'add', property: { name: 'Kendi', type: 'formula', config: { expression: 'prop("Ad")' } } },
      { op: 'add', property: { name: 'E', type: 'formula', config: { expression: 'prop("Kişi").map(current.email()).join(",")' } } },
    ]);
    const [metin, kisi] = [prop(s1.schema, 'Metin').id, prop(s1.schema, 'Kişi').id];
    const open_ = await newRow(ali, db, 'Açık');
    await writeProps(ali, open_, { [metin]: text('açık metin'), ...(opts.person ? { [kisi]: [opts.person.id] } : {}) });
    if (opts.hidden) {
      const secret = await newRow(ali, db, 'SIRBAŞLIK');
      await writeProps(ali, secret, { [metin]: text('SIRMETİN') });
      await e.DB.batch([
        e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(secret),
        e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${secret}`, `u:${ali.id}`, 'full'),
      ]);
    }
    return { db, metin, kendi: prop(s2.schema, 'Kendi').id, e: prop(s2.schema, 'E').id };
  }

  it.each(['select', 'multi_select', 'status'] as const)('a guest and a member converting a formula or a stored text into %s with a hidden row are refused; the schema is unchanged', async (type) => {
    const misafir = await newUser(owner, `misafir-sec-${type}@veritabani.test`, 'guest');
    for (const actor of [misafir, can]) {
      const x = await build(actor, { hidden: true });
      const before = await schemaOf(x.db);
      for (const id of [x.kendi, x.metin]) {
        const res = await patch(actor, x.db, [{ op: 'change_type', id, type }]);
        const body = await res.text();
        expect(res.status, body).toBe(409);
        expect(JSON.parse(body).code).toBe('conversion_restricted');
        expect(body).not.toContain('SIR');
      }
      expect(await schemaOf(x.db)).toEqual(before);
    }
  });

  it.each(['select', 'multi_select', 'status'] as const)('a value masked by what it read (an email the guest may not list) refuses a conversion into %s; the owner converts it', async (type) => {
    const misafir = await newUser(owner, `misafir-mask-${type}@veritabani.test`, 'guest');
    const x = await build(misafir, { hidden: false, person: bea });
    const res = await patch(misafir, x.db, [{ op: 'change_type', id: x.e, type }]);
    expect(res.status).toBe(409);
    expect(JSON.parse(await res.text()).code).toBe('conversion_restricted');
    const own = await ops(ali, x.db, [{ op: 'change_type', id: x.e, type }]);
    expect(JSON.stringify(prop(own.schema, 'E').config)).toContain('bea@veritabani.test');
  });

  it.each(['select', 'multi_select', 'status'] as const)('with no hidden rows a guest converts a formula and a stored text into %s', async (type) => {
    const misafir = await newUser(owner, `misafir-ok-${type}@veritabani.test`, 'guest');
    const x = await build(misafir, { hidden: false });
    const out = await ops(misafir, x.db, [{ op: 'change_type', id: x.kendi, type }, { op: 'change_type', id: x.metin, type }]);
    const names = (id: string) => (prop(out.schema, out.schema.properties.find((p) => p.id === id)!.name).config as { options: { name: string }[] }).options.map((o) => o.name);
    expect(names(x.kendi)).toContain('Açık');
    expect(names(x.metin)).toContain('açık metin');
  });
});

describe('a conversion into options is decided from ACLs and schemas, never values (P4-R70)', () => {
  const writeProps = async (who: Who, row: string, values: Record<string, unknown>) =>
    expect((await send('PATCH', `/api/pages/${row}/properties`, who, { values })).status).toBe(200);
  const hideFromAllBut = (row: string, who: Who) =>
    e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(row),
      e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${row}`, `u:${who.id}`, 'full'),
    ]);
  /** A formula added by `actor`, then its conversion into `type`: the answer's status and body. */
  async function tryConvert(actor: Who, db: string, expression: string, type: string) {
    const s = await ops(actor, db, [{ op: 'add', property: { name: `F${crypto.randomUUID().slice(0, 8)}`, type: 'formula', config: { expression } } }]);
    const id = s.schema.properties.at(-1)!.id;
    const res = await patch(actor, db, [{ op: 'change_type', id, type }]);
    const body = await res.text();
    return { status: res.status, code: (JSON.parse(body) as { code?: string }).code ?? null, property: (JSON.parse(body) as { params?: unknown }).params ?? null };
  }
  /** The same answer except for the property's own name (which the actor chose). */
  const shape = (r: Awaited<ReturnType<typeof tryConvert>>) => ({ status: r.status, code: r.code });

  /**
   * ali's database shared at full with `actor`: row "Açık" (Not 1, Kişi bea, related to Dış row
   * TOPSECRET) and, with `hidden`, row "SIRBAŞLIK" (Not 42) only ali sees. Dış is a database
   * only ali can open.
   */
  async function build(actor: Who, hidden: boolean) {
    const dis = (await createDb(ali, await pageFor([[ali, 'full']]))).page.id;
    const top = await newRow(ali, dis, 'TOPSECRET');
    const db = (await createDb(ali, await pageFor(actor === ali ? [[ali, 'full']] : [[ali, 'full'], [actor, 'full']]))).page.id;
    const s = await ops(ali, db, [
      { op: 'add', property: { name: 'Not', type: 'number' } },
      { op: 'add', property: { name: 'Kişi', type: 'people' } },
      { op: 'add', property: { name: 'Dış', type: 'relation', config: { target: dis } } },
    ]);
    const open_ = await newRow(ali, db, 'Açık');
    await writeProps(ali, open_, { [prop(s.schema, 'Not').id]: 1, [prop(s.schema, 'Kişi').id]: [bea.id], [prop(s.schema, 'Dış').id]: [top] });
    if (hidden) {
      const secret = await newRow(ali, db, 'SIRBAŞLIK');
      await writeProps(ali, secret, { [prop(s.schema, 'Not').id]: 42, [prop(s.schema, 'Kişi').id]: [bea.id] });
      await hideFromAllBut(secret, ali);
    }
    return { db, kisi: prop(s.schema, 'Kişi').id };
  }

  it.each(['select', 'multi_select', 'status'] as const)('a right and a wrong guess about a hidden row get the same answer (%s), for a guest and a member', async (type) => {
    const misafir = await newUser(owner, `misafir-guess-${type}@veritabani.test`, 'guest');
    for (const actor of [misafir, can]) {
      const x = await build(actor, true);
      for (const [right, wrong] of [
        ['if(prop("Ad") == "SIRBAŞLIK", "x", "")', 'if(prop("Ad") == "YANLIŞ", "x", "")'],
        ['if(prop("Ad").substring(0, 1) == "S", "x", "")', 'if(prop("Ad").substring(0, 1) == "Q", "x", "")'],
        ['if(prop("Not") > 40, "x", "")', 'if(prop("Not") > 50, "x", "")'],
      ]) {
        const a = await tryConvert(actor, x.db, right!, type);
        const b = await tryConvert(actor, x.db, wrong!, type);
        expect(shape(a), right).toEqual(shape(b));
        expect(shape(a)).toEqual({ status: 409, code: 'conversion_restricted' });
      }
    }
  });

  it('with no hidden rows, a formula reaching a database the actor cannot open is refused for any guess; one that does not reach it converts', async () => {
    const misafir = await newUser(owner, 'misafir-dis@veritabani.test', 'guest');
    for (const actor of [misafir, can]) {
      const x = await build(actor, false);
      const a = await tryConvert(actor, x.db, 'if(prop("Dış").map(current.prop("Ad")).join("").contains("TOPSECRET"), "x", "")', 'select');
      const b = await tryConvert(actor, x.db, 'if(prop("Dış").map(current.prop("Ad")).join("").contains("NOPE"), "x", "")', 'select');
      expect(shape(a)).toEqual(shape(b));
      expect(shape(a)).toEqual({ status: 409, code: 'conversion_restricted' });
      // Even the relation itself in a formula reaches Dış.
      expect(shape(await tryConvert(actor, x.db, 'prop("Dış").length()', 'select')).status).toBe(409);
      expect(shape(await tryConvert(actor, x.db, 'prop("Ad") + "!"', 'select'))).toEqual({ status: 200, code: null });
    }
  });

  it('a formula that calls email() goes into options only for an actor who may list every active account', async () => {
    const misafir = await newUser(owner, 'misafir-eposta-sec@veritabani.test', 'guest');
    const g = await build(misafir, false);
    const a = await tryConvert(misafir, g.db, 'if(prop("Kişi").first().email().contains("bea"), "x", "")', 'select');
    const b = await tryConvert(misafir, g.db, 'if(prop("Kişi").first().email().contains("zzzz"), "x", "")', 'select');
    expect(shape(a)).toEqual(shape(b));
    expect(shape(a)).toEqual({ status: 409, code: 'conversion_restricted' });
    // Names are shown to everyone: the same people through name() convert.
    expect(shape(await tryConvert(misafir, g.db, 'prop("Kişi").map(current.name()).join(",")', 'select')).status).toBe(200);
    // A member may list every active account.
    const m = await build(can, false);
    expect(shape(await tryConvert(can, m.db, 'prop("Kişi").map(current.email()).join(",")', 'multi_select')).status).toBe(200);
  });

  it('people sources refuse option conversions while a row is hidden from the actor (P4-R71) and convert when none is; an actor who sees everything converts any source', async () => {
    const misafir = await newUser(owner, 'misafir-kisi@veritabani.test', 'guest');
    const g = await build(misafir, true);
    const created = (await ops(ali, g.db, [{ op: 'add', property: { name: 'Oluşturan', type: 'created_by' } }])).schema.properties.at(-1)!.id;
    const edited = (await ops(ali, g.db, [{ op: 'add', property: { name: 'Düzenleyen', type: 'last_edited_by' } }])).schema.properties.at(-1)!.id;
    for (const [id, type] of [[g.kisi, 'select'], [g.kisi, 'multi_select'], [created, 'multi_select'], [edited, 'status']] as const) {
      const res = await patch(misafir, g.db, [{ op: 'change_type', id, type }]);
      const body = await res.text();
      expect(res.status, body).toBe(409);
      expect(JSON.parse(body).code).toBe('conversion_restricted');
    }
    const open_ = await build(misafir, false);
    const out = await ops(misafir, open_.db, [{ op: 'change_type', id: open_.kisi, type: 'select' }]);
    expect(prop(out.schema, 'Kişi').type).toBe('select');
    // ali sees every row and every database here: everything converts, the hidden title included.
    const a = await build(ali, true);
    expect(shape(await tryConvert(ali, a.db, 'prop("Ad")', 'status')).status).toBe(200);
    expect(shape(await tryConvert(ali, a.db, 'prop("Dış").map(current.prop("Ad")).join("")', 'select')).status).toBe(200);
    expect(shape(await tryConvert(ali, a.db, 'prop("Kişi").map(current.email()).join(",")', 'select')).status).toBe(200);
  });
});
