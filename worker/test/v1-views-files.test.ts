import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { ALL_CAPABILITIES, fileUploadAddress, type Block, type Level, type Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AuthUser } from '../src/auth/session';
import type { Env } from '../src/env';
import { filesStub, type Files } from '../src/files/files-do';
import { attachBatch, attachUploads, purgeExpiredUploads, resolveBlockUploads, UPLOAD_QUOTA_BYTES } from '../src/v1/file-uploads';
import { signFileUrl, fileSigningKey } from '../src/files/signed';
import { call } from './mcp-helpers';
import { dbHelpers, json, ops, pid, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, newUser, ORIGIN, send, type Who } from './helpers';

// Plan 7 Task 7: the view API (/v1/databases/:id/views, /v1/views) and staged file uploads
// (/v1/file_uploads) with their attach to a files value and a media block.

const e = env as unknown as Env;
const V = '2025-09-03';
let owner: Who;
let member: Who;
let other: Who;
let ts = '';
let ownerToken = '';
let memberToken = '';
let otherToken = '';
let readToken = '';

async function mint(who: Who, label: string, capabilities?: string[]): Promise<string> {
  const res = await send('POST', '/api/tokens', who, { label, ...(capabilities ? { capabilities } : {}) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

/** A /v1 call with the token and Notion-Version; a JSON body when given (FormData as it is). */
function v1(method: string, path: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
  const isForm = body instanceof FormData;
  return SELF.fetch(ORIGIN + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`, 'notion-version': V,
      ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}), ...headers,
    },
    ...(body !== undefined ? { body: isForm ? body : JSON.stringify(body) } : {}),
  });
}

/** An /api call with an access token. */
function api(method: string, path: string, token: string, body?: unknown) {
  return SELF.fetch(ORIGIN + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function ok<T = any>(res: Response, status = 200): Promise<T> {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text) as T;
}
async function notionError(res: Response, status: number, ernation: string) {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  const body = JSON.parse(text) as { object: string; ernation_code: string };
  expect(body.object).toBe('error');
  expect(body.ernation_code).toBe(ernation);
  return body;
}

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@v1-gorunum.test');
  member = await newUser(owner, 'uye@v1-gorunum.test', 'member');
  other = await newUser(owner, 'baska@v1-gorunum.test', 'member');
  ts = await createTeamspace(owner, 'Görünüm API', 'closed');
  ownerToken = await mint(owner, 'Sahip ajanı');
  memberToken = await mint(member, 'Üye ajanı');
  otherToken = await mint(other, 'Başka ajan');
  readToken = await mint(owner, 'Okur', ['read_content']);
});

const { pageFor, newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

/** Gives page `id` its own ACL with exactly these grants. */
async function ownAcl(id: string, grants: [Who, Level][]): Promise<void> {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    e.DB.prepare(`DELETE FROM acl_grants WHERE acl_id = 'c:' || ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}

describe('views', () => {
  it('list views of a database; create a board grouped by status; patch its filter (Notion filter in, Notion filter out); delete it; deleting the last view → 400 (last_view)', async () => {
    const { id: db, schema } = await newDb(owner, 'Görevler', [{ name: 'Durum', type: 'status' }, { name: 'Puan', type: 'number' }]);
    const durum = pid(schema, 'Durum');
    const option = (schema.properties.find((p) => p.id === durum)!.config as { options: { id: string; name: string }[] }).options[0]!;

    const listed = await ok(await v1('GET', `/v1/databases/${db}/views`, ownerToken));
    expect(listed).toMatchObject({ object: 'list', has_more: false, next_cursor: null, type: 'view' });
    expect(listed.results).toHaveLength(1);
    const [table] = listed.results;
    expect(table).toMatchObject({ object: 'view', type: 'table', parent: { type: 'database_id', database_id: db }, data_source_id: db, filter: null, sorts: [] });
    expect(table.configuration).toMatchObject({ hidden_properties: [], property_order: expect.any(Array), group_by: null, open_in: expect.any(String) });
    expect(table.configuration.table).toBeDefined();
    expect(table.configuration.board).toBeUndefined();
    // Templates are invisible to tokens (P7-R83, P7-R68): no template id in a view object.
    expect(table.configuration).not.toHaveProperty('default_template');

    // A board grouped by status, its filter and sorts in Notion's shape, properties by name.
    const board = await ok(await v1('POST', '/v1/views', ownerToken, {
      database_id: db, type: 'board', name: 'Pano',
      filter: { property: 'Puan', number: { greater_than: 3 } },
      sorts: [{ property: 'Puan', direction: 'descending' }],
      configuration: { group_by: { property: 'Durum' } },
    }));
    expect(board).toMatchObject({ object: 'view', type: 'board', name: 'Pano', data_source_id: db });
    expect(board.filter).toEqual({ property: pid(schema, 'Puan'), number: { greater_than: 3 } });
    expect(board.sorts).toEqual([{ property: pid(schema, 'Puan'), direction: 'descending' }]);
    expect(board.configuration.group_by).toMatchObject({ property: durum });
    expect(board.configuration.board).toBeDefined();
    // The data source id names the same database.
    expect((await ok(await v1('GET', `/v1/views/${board.id}`, ownerToken))).id).toBe(board.id);

    const patched = await ok(await v1('PATCH', `/v1/views/${board.id}`, ownerToken, { filter: { and: [{ property: 'Durum', status: { equals: option.name } }] } }));
    expect(patched.filter).toEqual({ and: [{ property: durum, status: { equals: option.name } }] });
    expect(patched.name).toBe('Pano');
    expect(await ok(await v1('GET', `/v1/views/${board.id}`, ownerToken))).toEqual(patched);
    // Stored as the app's view model: the option by id.
    const stored = JSON.parse((await e.DB.prepare('SELECT views FROM databases WHERE page_id = ?').bind(db).first<{ views: string }>())!.views) as any[];
    expect(stored[1].filter).toEqual({ and: [{ property: durum, condition: 'equals', value: option.id }] });

    const gone = await ok(await v1('DELETE', `/v1/views/${board.id}`, ownerToken));
    expect(gone).toMatchObject({ id: board.id, in_trash: true });
    await notionError(await v1('GET', `/v1/views/${board.id}`, ownerToken), 404, 'view_not_found');
    await notionError(await v1('DELETE', `/v1/views/${table.id}`, ownerToken), 400, 'last_view');
  });

  it('a data source id names the database on every view route; view objects carry COALESCE(data_source_id, page_id) (Task 3 merge)', async () => {
    const { id: db } = await newDb(owner, 'Kaynaklı görevler', [{ name: 'Puan', type: 'number' }]);
    const ds = crypto.randomUUID();
    await e.DB.prepare('UPDATE databases SET data_source_id = ? WHERE page_id = ?').bind(ds, db).run();
    const listed = await ok(await v1('GET', `/v1/databases/${ds}/views`, ownerToken));
    expect(listed.results).toHaveLength(1);
    expect(listed.results[0]).toMatchObject({ parent: { type: 'database_id', database_id: db }, data_source_id: ds });
    expect(await ok(await v1('GET', `/v1/databases/${db}/views`, ownerToken))).toEqual(listed);
    const made = await ok(await v1('POST', '/v1/views', ownerToken, { data_source_id: ds, type: 'list', name: 'Liste' }));
    expect(made).toMatchObject({ parent: { database_id: db }, data_source_id: ds });
    expect(await ok(await v1('GET', `/v1/views/${made.id}`, ownerToken))).toMatchObject({ data_source_id: ds });
    // Both ids, naming the same database: accepted; naming two: refused.
    expect(await ok(await v1('POST', '/v1/views', ownerToken, { data_source_id: ds, database_id: db, type: 'list', name: 'İkisi' }))).toMatchObject({ data_source_id: ds });
    await notionError(await v1('POST', '/v1/views', ownerToken, { data_source_id: ds, database_id: crypto.randomUUID(), type: 'list', name: 'Yanlış' }), 400, 'invalid_request');
    expect(await ok(await v1('PATCH', `/v1/views/${made.id}`, ownerToken, { name: 'Liste 2' }))).toMatchObject({ name: 'Liste 2', data_source_id: ds });
    // MCP create-view takes the data source id too.
    const viaMcp = await call(ownerToken, 'create-view', { database: ds, type: 'table', name: 'MCP' });
    expect(viaMcp.isError, viaMcp.text).toBe(false);
    expect(viaMcp.data.view.database).toBe(db);
  });

  it('a read_content token cannot create views', async () => {
    const { id: db } = await newDb(owner, 'Salt okunur');
    expect((await ok(await v1('GET', `/v1/databases/${db}/views`, readToken))).results).toHaveLength(1);
    const res = await v1('POST', '/v1/views', readToken, { database_id: db, type: 'list', name: 'Liste' });
    const body = await notionError(res, 403, 'capability_missing');
    expect(body).toMatchObject({ code: 'restricted_resource' });
  });

  it('a database the caller cannot see, and its views, answer as missing', async () => {
    const parent = await pageFor([[owner, 'full']]);
    const { id: db } = await newDb(owner, 'Gizli tablo', [], [], { parent });
    const [view] = (await ok(await v1('GET', `/v1/databases/${db}/views`, ownerToken))).results;
    await notionError(await v1('GET', `/v1/databases/${db}/views`, memberToken), 404, 'page_not_found');
    await notionError(await v1('GET', `/v1/views/${view.id}`, memberToken), 404, 'view_not_found');
    await notionError(await v1('PATCH', `/v1/views/${view.id}`, memberToken, { name: 'x' }), 404, 'view_not_found');
    await notionError(await v1('GET', `/v1/views/${crypto.randomUUID()}`, memberToken), 404, 'view_not_found');
  });

  it('a member PATCHes a view whose relation filter holds a hidden id → the stored id survives; no response carries it', async () => {
    const parent = await pageFor([[owner, 'full'], [member, 'edit']]);
    const { id: target } = await newDb(owner, 'Projeler', [], [], { parent });
    const [open, secret] = await rows(owner, target, [{ title: 'Açık proje' }, { title: 'Gizli proje' }]);
    await ownAcl(secret!.id, [[owner, 'full']]);
    const { id: db } = await newDb(owner, 'Görevler', [], [], { parent });
    const s: Schema = await ops(owner, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target } } }]);
    const proje = pid(s, 'Proje');
    const filter = { or: [{ property: proje, condition: 'contains', value: secret!.id }, { property: proje, condition: 'contains', value: open!.id }] };
    const res = await send('PATCH', `/api/databases/${db}/views`, owner, { ops: [{ op: 'add', view: { type: 'table', name: 'Projeye göre', filter } }] });
    expect(res.status).toBe(200);
    const viewId = ((await json(res)).views as { id: string }[])[1]!.id;

    // The member reads the hidden id as a numbered placeholder.
    const readRes = await v1('GET', `/v1/views/${viewId}`, memberToken);
    const readText = await readRes.text();
    expect(readRes.status, readText).toBe(200);
    expect(readText).not.toContain(secret!.id);
    const read = JSON.parse(readText);
    expect(read.filter).toEqual({ or: [{ property: proje, relation: { contains: { $hidden: 0 } } }, { property: proje, relation: { contains: open!.id } }] });
    expect(await (await v1('GET', `/v1/databases/${db}/views`, memberToken)).text()).not.toContain(secret!.id);

    // Sent back unchanged with a new name: the stored id stays, the answer is masked.
    const patchRes = await v1('PATCH', `/v1/views/${viewId}`, memberToken, { name: 'Yeni ad', filter: read.filter });
    const patchText = await patchRes.text();
    expect(patchRes.status, patchText).toBe(200);
    expect(patchText).not.toContain(secret!.id);
    expect(JSON.parse(patchText)).toMatchObject({ name: 'Yeni ad', filter: read.filter });
    const stored = JSON.parse((await e.DB.prepare('SELECT views FROM databases WHERE page_id = ?').bind(db).first<{ views: string }>())!.views) as any[];
    expect(stored[1].filter).toEqual(filter);
    expect(stored[1].name).toBe('Yeni ad');
    // The owner still reads the id.
    expect((await ok(await v1('GET', `/v1/views/${viewId}`, ownerToken))).filter.or[0].relation.contains).toBe(secret!.id);
  });

  it('a $hidden placeholder with no stored match → 400 invalid_view', async () => {
    const parent = await pageFor([[owner, 'full'], [member, 'edit']]);
    const { id: target } = await newDb(owner, 'Hedefler', [], [], { parent });
    const { id: db } = await newDb(owner, 'Bağlı', [], [], { parent });
    await ops(owner, db, [{ op: 'add', property: { name: 'Hedef', type: 'relation', config: { target } } }]);
    const forged = { property: 'Hedef', relation: { contains: { $hidden: 0 } } };
    await notionError(await v1('POST', '/v1/views', memberToken, { database_id: db, type: 'table', name: 'Sahte', filter: forged }), 400, 'invalid_view');
    const [view] = (await ok(await v1('GET', `/v1/databases/${db}/views`, memberToken))).results;
    await notionError(await v1('PATCH', `/v1/views/${view.id}`, memberToken, { filter: forged }), 400, 'invalid_view');
  });

  it('GET /v1/views/:id reads one row per database to find the view, in two D1 calls', async () => {
    const { id: db } = await newDb(owner, 'Ölçülen');
    const [view] = (await ok(await v1('GET', `/v1/databases/${db}/views`, ownerToken))).results;
    const counted = countingDb(e.DB);
    const { viewDatabase } = await import('../src/v1/views');
    expect(await viewDatabase(counted.db as D1Database, view.id)).toBe(db);
    const databases = (await e.DB.prepare('SELECT COUNT(*) AS n FROM databases').first<{ n: number }>())!.n;
    expect(counted.calls()).toBe(1);
    expect(counted.rowsRead()).toBeLessThanOrEqual(databases + 2);
  });
});

// --- uploads -------------------------------------------------------------------------------------------

const filesBytes = async () => Number((await e.DB.prepare(`SELECT value FROM meta WHERE key = 'files_bytes'`).first<{ value: string }>())!.value);

/** Creates an upload as `token` and sends `bytes` to it; the upload object. */
async function staged(token: string, bytes: Uint8Array, filename = 'notlar.txt', contentType = 'text/plain') {
  const made = await ok(await v1('POST', '/v1/file_uploads', token, { filename, content_type: contentType }));
  expect(made).toMatchObject({ object: 'file_upload', status: 'pending', filename, content_type: contentType, upload_url: `${ORIGIN}/v1/file_uploads/${made.id}/send` });
  expect(Date.parse(made.expiry_time) - Date.now()).toBeGreaterThan(59 * 60_000);
  const form = new FormData();
  form.set('file', new File([bytes], filename, { type: contentType }));
  const sent = await ok(await v1('POST', `/v1/file_uploads/${made.id}/send`, token, form));
  expect(sent).toMatchObject({ id: made.id, status: 'uploaded', content_length: bytes.byteLength, upload_url: null });
  return sent as { id: string };
}

const fileRow = (uploadId: string) =>
  e.DB.prepare('SELECT f.id, f.page_id, f.size, f.shard, u.status FROM file_uploads u JOIN files f ON f.id = u.file_id WHERE u.id = ?').bind(uploadId)
    .first<{ id: string; page_id: string | null; size: number; shard: number; status: string }>();

const bytesOf = (n: number, seed = 7) => Uint8Array.from({ length: n }, (_, i) => (i * seed) % 251);

describe('file uploads', () => {
  let db = '';
  let ek = '';
  beforeAll(async () => {
    const parent = await pageFor([[owner, 'full'], [member, 'edit']]);
    const made = await newDb(owner, 'Belgeler', [{ name: 'Ek', type: 'files' }], [], { parent });
    db = made.id;
    ek = pid(made.schema, 'Ek');
  });

  it('upload: create → send 1 KB → the bytes are reserved under the upload → attach to a files property → the page\'s files value has a file URL that downloads the bytes, and the staging reservation is freed', async () => {
    const [row] = await rows(owner, db, [{ title: 'Belge 1' }]);
    const bytes = bytesOf(1024);
    const before = await filesBytes();
    const up = await staged(ownerToken, bytes);
    // Reserved under the upload: a files row with no page, counted in files_bytes.
    const stagedRow = (await fileRow(up.id))!;
    expect(stagedRow).toMatchObject({ page_id: null, size: 1024, status: 'uploaded' });
    expect(await filesBytes()).toBe(before + 1024);
    await runInDurableObject(filesStub(e, stagedRow.shard) as unknown as DurableObjectStub<Files>, async (_i, state) => {
      expect(state.storage.sql.exec('SELECT COUNT(*) AS n, MIN(page_id) AS p FROM chunks WHERE file_id = ?', stagedRow.id).one()).toEqual({ n: 1, p: up.id });
    });
    expect((await ok(await v1('GET', `/v1/file_uploads/${up.id}`, ownerToken))).status).toBe('uploaded');

    // Attached through a files value (`{ name, file_upload }`, as fromNotionValue writes Notion's item).
    const res = await api('PATCH', `/api/pages/${row!.id}/properties`, ownerToken, { values: { [ek]: [{ name: 'Notlar', file_upload: up.id }] } });
    expect(res.status, await res.clone().text()).toBe(200);
    const value = ((await json(res)).row.values as Record<string, { name: string; url: string }[]>)[ek]!;
    expect(value).toEqual([{ name: 'Notlar', url: `/api/files/${row!.id}/${stagedRow.id}` }]);
    const download = await api('GET', value[0]!.url, ownerToken);
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);
    // The staging reservation became the page's: no staged row, the bytes counted once.
    expect(await fileRow(up.id)).toMatchObject({ page_id: row!.id, status: 'attached' });
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM files WHERE page_id IS NULL AND id = ?').bind(stagedRow.id).first('n')).toBe(0);
    expect(await filesBytes()).toBe(before + 1024);
    await runInDurableObject(filesStub(e, stagedRow.shard) as unknown as DurableObjectStub<Files>, async (_i, state) => {
      expect(state.storage.sql.exec('SELECT page_id AS p FROM chunks WHERE file_id = ?', stagedRow.id).one().p).toBe(row!.id);
    });
    expect((await ok(await v1('GET', `/v1/file_uploads/${up.id}`, ownerToken))).status).toBe('attached');
  });

  it('a media block with a file_upload attaches it', async () => {
    const [row] = await rows(owner, db, [{ title: 'Belge 2' }]);
    const bytes = bytesOf(2048, 13);
    const up = await staged(ownerToken, bytes, 'resim.png', 'image/png');
    const me = { id: owner.id, email: 'sahip@v1-gorunum.test', name: 'Sahip', role: 'owner', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'token', connection: { id: 't:x', label: 'Blok' } } as AuthUser;
    const block = { id: crypto.randomUUID(), type: 'image', props: { url: fileUploadAddress(up.id), name: '', caption: '' }, children: [] } as unknown as Block;
    const out = await resolveBlockUploads(e, me, row!.id, [block]);
    const file = (await fileRow(up.id))!;
    expect(out.blocks[0]!.props).toMatchObject({ url: `/api/files/${row!.id}/${file.id}`, name: 'resim.png' });
    expect(file).toMatchObject({ page_id: row!.id, status: 'attached' });
    const download = await api('GET', `/api/files/${row!.id}/${file.id}`, ownerToken);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);
    // Blocks naming no upload pass through without a D1 call.
    const plain = [{ ...block, props: { url: '/api/files/x/y' } }] as unknown as Block[];
    expect((await resolveBlockUploads(e, me, row!.id, plain)).blocks).toBe(plain);
  });

  it('attaching to a page trashed after send → refused; the staging reservation stays until expiry', async () => {
    const [row] = await rows(owner, db, [{ title: 'Belge 3' }]);
    const up = await staged(ownerToken, bytesOf(512));
    expect((await send('DELETE', `/api/pages/${row!.id}`, owner)).status).toBe(200);
    const before = await filesBytes();
    const res = await api('PATCH', `/api/pages/${row!.id}/properties`, ownerToken, { values: { [ek]: [{ name: 'x', file_upload: up.id }] } });
    expect(res.status).toBe(404);
    expect((await json(res)).code).toBe('page_not_found');
    expect(await fileRow(up.id)).toMatchObject({ page_id: null, status: 'uploaded' });
    expect(await filesBytes()).toBe(before);
  });

  it('a write refused after the attach puts the upload back as staged', async () => {
    const [row] = await rows(owner, db, [{ title: 'Belge 5' }]);
    const up = await staged(ownerToken, bytesOf(64));
    await e.DB.prepare('UPDATE pages SET locked = 1 WHERE id = ?').bind(row!.id).run();
    const res = await api('PATCH', `/api/pages/${row!.id}/properties`, ownerToken, { values: { [ek]: [{ name: 'x', file_upload: up.id }] } });
    expect(res.status).toBe(409);
    expect(await fileRow(up.id)).toMatchObject({ page_id: null, status: 'uploaded' });
    await e.DB.prepare('UPDATE pages SET locked = 0 WHERE id = ?').bind(row!.id).run();
    expect((await api('PATCH', `/api/pages/${row!.id}/properties`, ownerToken, { values: { [ek]: [{ name: 'x', file_upload: up.id }] } })).status).toBe(200);
    expect(await fileRow(up.id)).toMatchObject({ page_id: row!.id, status: 'attached' });
  });

  it('send over 20 MB → 400; attaching before send → 409 upload_not_ready; attaching an already attached upload → 404 upload_not_found; another person\'s upload id → 404 upload_not_found', async () => {
    const [row] = await rows(owner, db, [{ title: 'Belge 4' }]);
    const big = await ok(await v1('POST', '/v1/file_uploads', ownerToken, { filename: 'buyuk.bin' }));
    const form = new FormData();
    form.set('file', new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'buyuk.bin'));
    const tooBig = await notionError(await v1('POST', `/v1/file_uploads/${big.id}/send`, ownerToken, form), 400, 'file_too_large');
    expect(tooBig).toMatchObject({ code: 'validation_error' });
    expect((await ok(await v1('GET', `/v1/file_uploads/${big.id}`, ownerToken))).status).toBe('pending');

    // Not sent yet.
    const write = (uploadId: string, token = ownerToken) => api('PATCH', `/api/pages/${row!.id}/properties`, token, { values: { [ek]: [{ name: 'x', file_upload: uploadId }] } });
    let res = await write(big.id);
    expect(res.status).toBe(409);
    expect((await json(res)).code).toBe('upload_not_ready');

    // Attached once only.
    const up = await staged(ownerToken, bytesOf(100));
    expect((await write(up.id)).status).toBe(200);
    res = await write(up.id);
    expect(res.status).toBe(404);
    expect((await json(res)).code).toBe('upload_not_found');

    // Someone else's upload: read, send or attach, as an unknown one.
    const theirs = await staged(otherToken, bytesOf(100));
    await notionError(await v1('GET', `/v1/file_uploads/${theirs.id}`, ownerToken), 404, 'upload_not_found');
    const form2 = new FormData();
    form2.set('file', new File([new Uint8Array(3)], 'a.txt'));
    await notionError(await v1('POST', `/v1/file_uploads/${big.id}/send`, otherToken, form2), 404, 'upload_not_found');
    res = await write(theirs.id);
    expect(res.status).toBe(404);
    expect((await json(res)).code).toBe('upload_not_found');
    await notionError(await v1('GET', `/v1/file_uploads/${crypto.randomUUID()}`, ownerToken), 404, 'upload_not_found');
  });

  it('the attach batch refuses a page trashed after the access read: the upload stays staged (PR8-R1 d)', async () => {
    const [row] = await rows(owner, db, [{ title: 'Belge 6' }]);
    const up = await staged(ownerToken, bytesOf(32));
    const file = (await fileRow(up.id))!;
    // The access read happened (the page was live); the trash lands before the batch.
    expect((await send('DELETE', `/api/pages/${row!.id}`, owner)).status).toBe(200);
    const r = await attachBatch(e.DB, owner.id, row!.id, [{ id: up.id, file_id: file.id }], Date.now());
    expect(r).toEqual({ ok: false, code: 'page_not_found' });
    expect(await fileRow(up.id)).toMatchObject({ page_id: null, status: 'uploaded' });
    // On a live page the same batch attaches.
    const [live] = await rows(owner, db, [{ title: 'Belge 7' }]);
    expect(await attachBatch(e.DB, owner.id, live!.id, [{ id: up.id, file_id: file.id }], Date.now())).toEqual({ ok: true });
    expect(await fileRow(up.id)).toMatchObject({ page_id: live!.id, status: 'attached' });
  });

  it('a template row answers 404 to a token\'s attach, as a page that does not exist (P7-R83)', async () => {
    const [row] = await rows(owner, db, [{ title: 'Şablon gibi' }]);
    await e.DB.prepare('UPDATE pages SET template = 1 WHERE id = ?').bind(row!.id).run();
    const up = await staged(ownerToken, bytesOf(16));
    const res = await api('PATCH', `/api/pages/${row!.id}/properties`, ownerToken, { values: { [ek]: [{ name: 'x', file_upload: up.id }] } });
    expect(res.status).toBe(404);
    expect((await json(res)).code).toBe('page_not_found');
    expect(await fileRow(up.id)).toMatchObject({ page_id: null, status: 'uploaded' });
  });

  it('a failed chunk retag leaves the upload marked, and the cron retags it (P7-R82)', async () => {
    const [row] = await rows(owner, db, [{ title: 'Belge 8' }]);
    const up = await staged(ownerToken, bytesOf(48));
    const file = (await fileRow(up.id))!;
    const failing = {
      ...e,
      FILES: new Proxy(e.FILES, {
        get(t, k) {
          if (k === 'get') return (id: DurableObjectId) => new Proxy(t.get(id), { get: (s, m) => (m === 'retag' ? async () => { throw new Error('shard down'); } : Reflect.get(s, m)) });
          const v = Reflect.get(t, k);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      }),
    } as Env;
    const me = { id: owner.id, email: 'sahip@v1-gorunum.test', name: 'Sahip', role: 'owner', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'token', connection: { id: 't:x', label: 'Hata' } } as AuthUser;
    await attachUploads(failing, me, row!.id, [up.id]);
    expect(await fileRow(up.id)).toMatchObject({ page_id: row!.id, status: 'attached' });
    expect(await e.DB.prepare('SELECT retag_pending FROM file_uploads WHERE id = ?').bind(up.id).first('retag_pending')).toBe(1);
    const tag = () => runInDurableObject(filesStub(e, file.shard) as unknown as DurableObjectStub<Files>, async (_i, state) => state.storage.sql.exec('SELECT page_id AS p FROM chunks WHERE file_id = ?', file.id).one().p);
    expect(await tag()).toBe(up.id);
    await purgeExpiredUploads(e, Date.now());
    expect(await tag()).toBe(row!.id);
    expect(await e.DB.prepare('SELECT retag_pending FROM file_uploads WHERE id = ?').bind(up.id).first('retag_pending')).toBe(0);
  });

  it('at most 200 MB staged per person: past it a send is 413 upload_quota (P7-R82)', async () => {
    expect(UPLOAD_QUOTA_BYTES).toBe(200 * 1024 * 1024);
    // Someone else's staged bytes do not count; the caller's do.
    const fake = crypto.randomUUID();
    await e.DB.prepare(`INSERT INTO files (id, page_id, name, mime, size, chunks, created_by, created_at, shard) VALUES (?1, NULL, 'dolu', 'text/plain', ?2, 1, ?3, ?4, 0)`)
      .bind(fake, UPLOAD_QUOTA_BYTES - 100, member.id, Date.now()).run();
    try {
      const mine = await ok(await v1('POST', '/v1/file_uploads', memberToken, { filename: 'a.txt' }));
      const form = new FormData();
      form.set('file', new File([new Uint8Array(200)], 'a.txt'));
      const body = await notionError(await v1('POST', `/v1/file_uploads/${mine.id}/send`, memberToken, form), 413, 'upload_quota');
      expect(body).toMatchObject({ code: 'validation_error' });
      // Within the quota: fine.
      const small = new FormData();
      small.set('file', new File([new Uint8Array(50)], 'a.txt'));
      expect((await ok(await v1('POST', `/v1/file_uploads/${mine.id}/send`, memberToken, small))).status).toBe('uploaded');
      await staged(otherToken, bytesOf(200));
    } finally {
      await e.DB.prepare('DELETE FROM files WHERE id = ?').bind(fake).run();
    }
  });

  it('the type comes from the create call, else the part, else the file name, else octet-stream (F10)', async () => {
    const send1 = async (create: Record<string, unknown>, part: File) => {
      const made = await ok(await v1('POST', '/v1/file_uploads', ownerToken, create));
      const form = new FormData();
      form.set('file', part);
      return ok(await v1('POST', `/v1/file_uploads/${made.id}/send`, ownerToken, form));
    };
    expect((await ok(await v1('POST', '/v1/file_uploads', ownerToken, { filename: 'grafik.png' }))).content_type).toBe('image/png');
    expect((await send1({ filename: 'veri.bin' }, new File([new Uint8Array(4)], 'x', { type: 'image/webp' }))).content_type).toBe('image/webp');
    expect((await send1({ filename: 'grafik.png' }, new File([new Uint8Array(4)], 'x'))).content_type).toBe('image/png');
    expect((await send1({ filename: 'notlar.zzz' }, new File([new Uint8Array(4)], 'x'))).content_type).toBe('application/octet-stream');
    expect((await send1({ filename: 'grafik.png', content_type: 'text/plain' }, new File([new Uint8Array(4)], 'x', { type: 'image/png' }))).content_type).toBe('text/plain');
  });

  it('a send streams its part: a form with a field before the file works; a cut body and a file that is not the last part are refused', async () => {
    const made = await ok(await v1('POST', '/v1/file_uploads', ownerToken, { filename: 'akis.txt', content_type: 'text/plain' }));
    const boundary = '----ernationTestBoundary';
    const bytes = bytesOf(5000, 3);
    const enc = new TextEncoder();
    const head = enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nmerhaba\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="akis.txt"\r\nContent-Type: text/plain\r\n\r\n`);
    const tail = enc.encode(`\r\n--${boundary}--\r\n`);
    const whole = new Uint8Array([...head, ...bytes, ...tail]);
    const post = (id: string, body: Uint8Array) =>
      SELF.fetch(`${ORIGIN}/v1/file_uploads/${id}/send`, {
        method: 'POST', body,
        headers: { authorization: `Bearer ${ownerToken}`, 'notion-version': V, 'content-type': `multipart/form-data; boundary=${boundary}` },
      });
    const sent = await ok(await post(made.id, whole));
    expect(sent).toMatchObject({ status: 'uploaded', content_length: 5000 });
    const file = (await fileRow(made.id))!;
    await runInDurableObject(filesStub(e, file.shard) as unknown as DurableObjectStub<Files>, async (_i, state) => {
      const got = state.storage.sql.exec<{ data: ArrayBuffer }>('SELECT data FROM chunks WHERE file_id = ? ORDER BY i', file.id).toArray();
      expect(new Uint8Array(got[0]!.data)).toEqual(bytes);
    });
    // The closing boundary missing: refused, nothing kept.
    const cut = await ok(await v1('POST', '/v1/file_uploads', ownerToken, { filename: 'kesik.txt' }));
    await notionError(await post(cut.id, whole.slice(0, whole.length - tail.length + 4)), 400, 'invalid_file');
    expect((await ok(await v1('GET', `/v1/file_uploads/${cut.id}`, ownerToken))).status).toBe('pending');
    // A part after the file: refused.
    const after = await ok(await v1('POST', '/v1/file_uploads', ownerToken, { filename: 'sonra.txt' }));
    const extra = enc.encode(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="x"\r\n\r\ny`);
    await notionError(await post(after.id, new Uint8Array([...head, ...bytes, ...extra, ...tail])), 400, 'invalid_file');
    // No form at all.
    await notionError(await post(after.id, enc.encode('just bytes')), 400, 'invalid_file');
  });

  it('only single-part uploads; a send needs insert_content; a second send is refused', async () => {
    await notionError(await v1('POST', '/v1/file_uploads', ownerToken, { mode: 'multi_part', filename: 'a.bin', number_of_parts: 2 }), 400, 'invalid_request');
    await notionError(await v1('POST', '/v1/file_uploads', ownerToken, { mode: 'external_url', filename: 'a.bin', external_url: 'https://example.com/a.bin' }), 400, 'invalid_request');
    await notionError(await v1('POST', '/v1/file_uploads', readToken, { filename: 'a.bin' }), 403, 'capability_missing');
    const up = await staged(ownerToken, bytesOf(10));
    const form = new FormData();
    form.set('file', new File([new Uint8Array(3)], 'a.txt'));
    await notionError(await v1('POST', `/v1/file_uploads/${up.id}/send`, ownerToken, form), 400, 'invalid_request');
  });

  it('a send larger than the workspace\'s max_file_mb is refused with that limit', async () => {
    await e.DB.prepare(`UPDATE meta SET value = '1' WHERE key = 'max_file_mb'`).run();
    try {
      const up = await ok(await v1('POST', '/v1/file_uploads', ownerToken, { filename: 'iki.bin' }));
      const form = new FormData();
      form.set('file', new File([new Uint8Array(2 * 1024 * 1024)], 'iki.bin'));
      const body = await notionError(await v1('POST', `/v1/file_uploads/${up.id}/send`, ownerToken, form), 400, 'file_too_large');
      expect(body).toMatchObject({ message: expect.stringContaining('1 MB') });
      expect((await ok(await v1('GET', `/v1/file_uploads/${up.id}`, ownerToken))).status).toBe('pending');
    } finally {
      await e.DB.prepare(`UPDATE meta SET value = '20' WHERE key = 'max_file_mb'`).run();
    }
  });
});

// The member token is used by the view tests above.
void memberToken;

describe('signed file addresses (P7-R76)', () => {
  it('a signed address downloads without any credential for an hour; a changed signature, a past expiry or a file moved to another page are refused', async () => {
    const parent = await pageFor([[owner, 'full']]);
    const res = await SELF.fetch(`${ORIGIN}/api/files?page=${parent}&name=imza.txt`, { method: 'POST', body: new Uint8Array([1, 2, 3, 4]), headers: { cookie: owner.cookie, 'content-type': 'text/plain', origin: ORIGIN } });
    expect(res.status, await res.clone().text()).toBe(201);
    const file = ((await res.json()) as { file: { id: string; url: string } }).file;
    const now = Date.now();
    const signed = await signFileUrl(e, ORIGIN, file.url, now);
    expect(signed.url).toMatch(new RegExp(`^${ORIGIN}/api/files/${parent}/${file.id}\\?exp=\\d+&sig=[A-Za-z0-9_-]+$`));
    expect(Date.parse(signed.expiry_time)).toBe(now + 3_600_000);
    const got = await SELF.fetch(signed.url);
    expect(got.status).toBe(200);
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(got.headers.get('cache-control')).toMatch(/^private, max-age=\d+$/);
    // A changed signature, or another expiry with this signature.
    const u = new URL(signed.url);
    const bad = new URL(u);
    bad.searchParams.set('sig', u.searchParams.get('sig')!.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')));
    expect((await SELF.fetch(bad)).status).toBe(404);
    const later = new URL(u);
    later.searchParams.set('exp', String(Number(u.searchParams.get('exp')) + 1000));
    expect((await SELF.fetch(later)).status).toBe(404);
    // Signed for a time already past.
    const old = await signFileUrl(e, ORIGIN, file.url, now - 2 * 3_600_000);
    expect((await SELF.fetch(old.url)).status).toBe(404);
    // The file moved to another page: its old address no longer opens.
    const other = await pageFor([[owner, 'full']]);
    await e.DB.prepare('UPDATE files SET page_id = ? WHERE id = ?').bind(other, file.id).run();
    expect((await SELF.fetch(signed.url)).status).toBe(404);
    await e.DB.prepare('UPDATE files SET page_id = ? WHERE id = ?').bind(parent, file.id).run();
    expect((await SELF.fetch(signed.url)).status).toBe(200);
    // Its page in the trash: refused until it comes back (N1).
    await e.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id = ?').bind(Date.now(), parent).run();
    expect((await SELF.fetch(signed.url)).status).toBe(404);
    await e.DB.prepare('UPDATE pages SET trashed_at = NULL WHERE id = ?').bind(parent).run();
    expect((await SELF.fetch(signed.url)).status).toBe(200);
    // Gone for good: refused.
    await e.DB.prepare('UPDATE files SET page_id = NULL WHERE id = ?').bind(file.id).run();
    expect((await SELF.fetch(signed.url)).status).toBe(404);
  });

  it('without the secret, only a development host signs (the dev fallback); production signs nothing', () => {
    expect(fileSigningKey({} as Env, 'https://ernation.test')).not.toBeNull();
    expect(fileSigningKey({} as Env, 'http://localhost:8787')).not.toBeNull();
    expect(fileSigningKey({} as Env, 'https://ernation.chairman-atlas.workers.dev')).toBeNull();
    expect(fileSigningKey({ FILE_URL_SECRET: 'x'.repeat(32) } as unknown as Env, 'https://ernation.chairman-atlas.workers.dev')).not.toBeNull();
  });
});

// The Task 4 merge with Task 7: page writes take staged uploads (Notion's `file_upload` items, icons
// and covers). Each upload is attached to the page before its value is written, and put back as a
// staged upload when the write is refused (resolveFileUploads / resolveImageUpload, `undo`).
describe('page writes with staged uploads (Task 4 + Task 7)', () => {
  let db = '';
  let ek = '';
  beforeAll(async () => {
    const parent = await pageFor([[owner, 'full'], [member, 'edit']]);
    const made = await newDb(owner, 'Yüklemeli', [{ name: 'Ek', type: 'files' }], [], { parent });
    db = made.id;
    ek = pid(made.schema, 'Ek');
    await ops(owner, db, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: db } } }]);
  });
  const uploadItem = (id: string, name = 'Yüklenen') => ({ name, type: 'file_upload', file_upload: { id } });
  const live = async (title: string) => e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE parent_id = ? AND title = ? AND trashed_at IS NULL').bind(db, title).first<number>('n');

  it('PATCH /v1/pages/:id attaches a files value\'s upload and a file_upload icon and cover; the answer signs them', async () => {
    const [row] = await rows(owner, db, [{ title: 'Yamalı' }]);
    const bytes = bytesOf(300, 3);
    const file = await staged(ownerToken, bytes);
    const icon = await staged(ownerToken, bytesOf(10), 'simge.png', 'image/png');
    const cover = await staged(ownerToken, bytesOf(20), 'kapak.png', 'image/png');
    const page = await ok(await v1('PATCH', `/v1/pages/${row!.id}`, ownerToken, {
      properties: { Ek: { files: [uploadItem(file.id)] } },
      icon: { type: 'file_upload', file_upload: { id: icon.id } },
      cover: { type: 'file_upload', file_upload: { id: cover.id } },
    }));
    const value = page.properties.Ek.files[0];
    expect(value).toMatchObject({ name: 'Yüklenen', type: 'file' });
    expect(new Uint8Array(await (await SELF.fetch(value.file.url)).arrayBuffer())).toEqual(bytes);
    expect(page.icon.file.url).toMatch(/\?exp=\d+&sig=/);
    expect(page.cover.file.url).toMatch(/\?exp=\d+&sig=/);
    for (const u of [file, icon, cover]) expect(await fileRow(u.id)).toMatchObject({ page_id: row!.id, status: 'attached' });
    const stored = await e.DB.prepare('SELECT icon, cover FROM pages WHERE id = ?').bind(row!.id).first<{ icon: string; cover: string }>();
    expect(stored).toEqual({ icon: `file:${row!.id}/${(await fileRow(icon.id))!.id}`, cover: `file:${row!.id}/${(await fileRow(cover.id))!.id}` });
  });

  it('a PATCH the Workspace DO refuses after the attach puts the uploads back as staged', async () => {
    const [row] = await rows(owner, db, [{ title: 'Reddedilen' }]);
    const file = await staged(ownerToken, bytesOf(40));
    // A relation to a row that does not exist: the DO refuses the values after the Worker attached the upload.
    const res = await v1('PATCH', `/v1/pages/${row!.id}`, ownerToken, { properties: { Ek: { files: [uploadItem(file.id)] }, Bağ: { relation: [{ id: crypto.randomUUID() }] } } });
    expect(res.status, await res.clone().text()).toBeGreaterThanOrEqual(400);
    expect(await fileRow(file.id)).toMatchObject({ page_id: null, status: 'uploaded' });
    expect((await ok(await v1('GET', `/v1/pages/${row!.id}`, ownerToken))).properties.Ek.files).toEqual([]);
  });

  it('POST /v1/pages makes a row with an uploaded files value, icon and cover; someone else\'s upload refuses the call and leaves no live row', async () => {
    const file = await staged(ownerToken, bytesOf(50));
    const icon = await staged(ownerToken, bytesOf(5), 'i.png', 'image/png');
    const made = await ok(await v1('POST', '/v1/pages', ownerToken, {
      parent: { data_source_id: db }, properties: { Ad: { title: [{ text: { content: 'Yüklemeli satır' } }] }, Ek: { files: [uploadItem(file.id, 'Ek dosya')] } },
      icon: { type: 'file_upload', file_upload: { id: icon.id } },
    }));
    expect(made.properties.Ek.files[0]).toMatchObject({ name: 'Ek dosya', type: 'file' });
    expect(made.icon.file.url).toMatch(/\?exp=\d+&sig=/);
    expect(await fileRow(file.id)).toMatchObject({ page_id: made.id, status: 'attached' });
    expect(await fileRow(icon.id)).toMatchObject({ page_id: made.id, status: 'attached' });
    // A plain page under a page takes a cover upload too.
    const under = await pageFor([[owner, 'full']]);
    const cover = await staged(ownerToken, bytesOf(6), 'k.png', 'image/png');
    const plain = await ok(await v1('POST', '/v1/pages', ownerToken, { parent: { page_id: under }, properties: { title: { title: [{ text: { content: 'Kapaklı' } }] } }, cover: { type: 'file_upload', file_upload: { id: cover.id } } }));
    expect(plain.cover.file.url).toMatch(/\?exp=\d+&sig=/);
    expect(await fileRow(cover.id)).toMatchObject({ page_id: plain.id, status: 'attached' });

    const theirs = await staged(memberToken, bytesOf(7));
    await notionError(await v1('POST', '/v1/pages', ownerToken, { parent: { data_source_id: db }, properties: { Ad: { title: [{ text: { content: 'Başkasınınki' } }] }, Ek: { files: [uploadItem(theirs.id)] } } }), 404, 'upload_not_found');
    expect(await live('Başkasınınki')).toBe(0);
    expect(await fileRow(theirs.id)).toMatchObject({ page_id: null, status: 'uploaded' });
  });

  it('MCP update-page and create-pages attach a files value\'s staged upload ({ name, file_upload })', async () => {
    const [row] = await rows(owner, db, [{ title: 'MCP yaması' }]);
    const a = await staged(ownerToken, bytesOf(30));
    const updated = await call(ownerToken, 'update-page', { id: row!.id, properties: { Ek: [{ name: 'MCP eki', file_upload: a.id }] } });
    expect(updated.isError, updated.text).toBe(false);
    expect(await fileRow(a.id)).toMatchObject({ page_id: row!.id, status: 'attached' });
    expect(updated.data.properties?.Ek ?? updated.data.row?.properties?.Ek).toBeDefined();
    const b = await staged(ownerToken, bytesOf(31));
    const made = await call(ownerToken, 'create-pages', { parent: { type: 'database', id: db }, pages: [{ title: 'MCP satırı', properties: { Ek: [{ name: 'Yeni ek', file_upload: b.id }] } }] });
    expect(made.isError, made.text).toBe(false);
    const id = made.data.pages[0].id as string;
    expect(await fileRow(b.id)).toMatchObject({ page_id: id, status: 'attached' });
    const fetched = await call(ownerToken, 'fetch', { id });
    expect(JSON.stringify(fetched.data.properties.Ek)).toContain(`/api/files/${id}/`);
    // A refused update puts the upload back.
    const c = await staged(ownerToken, bytesOf(32));
    const refused = await call(ownerToken, 'update-page', { id: row!.id, properties: { Ek: [{ name: 'x', file_upload: c.id }], Bağ: [crypto.randomUUID()] } });
    expect(refused.isError).toBe(true);
    expect(await fileRow(c.id)).toMatchObject({ page_id: null, status: 'uploaded' });
  });
});

// The Task 5 merge with Task 7: media blocks naming a staged upload (`file_upload`) attach it to the
// page before the room writes them (resolveBlockUploads), and are put back as staged when the write
// is refused; every file object a block answer gives is a signed address (P7-R76).
describe('blocks with staged uploads and signed files (Task 5 + Task 7)', () => {
  const imageUpload = (id: string) => ({ type: 'image', image: { type: 'file_upload', file_upload: { id } } });
  const SIGNED = /\?exp=\d+&sig=[A-Za-z0-9_-]+$/;

  it('PATCH /v1/blocks/:page/children attaches an image upload; the answer and later reads sign it; it downloads with no credential', async () => {
    const page = await pageFor([[owner, 'full']]);
    const bytes = bytesOf(120, 5);
    const up = await staged(ownerToken, bytes, 'resim.png', 'image/png');
    const made = await ok(await v1('PATCH', `/v1/blocks/${page}/children`, ownerToken, { children: [imageUpload(up.id)] }));
    const block = made.results[0];
    expect(block.type).toBe('image');
    expect(block.image.type).toBe('file');
    expect(block.image.file.url).toMatch(SIGNED);
    expect(new Uint8Array(await (await SELF.fetch(block.image.file.url)).arrayBuffer())).toEqual(bytes);
    expect(await fileRow(up.id)).toMatchObject({ page_id: page, status: 'attached' });
    const listed = await ok(await v1('GET', `/v1/blocks/${page}/children`, ownerToken));
    expect(listed.results.find((b: { type: string }) => b.type === 'image').image.file.url).toMatch(SIGNED);
    // A production host without FILE_URL_SECRET gives no file address (P7-R89): the file object is
    // null with a per-field marker, the rest of the answer comes (P7-R113).
    const prod = await SELF.fetch(`https://ernation.example.com/v1/blocks/${page}/children`, { headers: { authorization: `Bearer ${ownerToken}`, 'notion-version': '2025-09-03' } });
    expect(prod.status, await prod.clone().text()).toBe(200);
    const prodBlock = ((await prod.json()) as { results: { id: string; image: unknown }[] }).results.find((b) => b.id === block.id)!;
    expect(prodBlock.image).toEqual({ caption: [], type: 'file', file: null, ernation_error: 'file_urls_unavailable' });
  });

  it('a block write the room refuses after the attach puts the upload back as staged', async () => {
    const page = await pageFor([[owner, 'full']]);
    const up = await staged(ownerToken, bytesOf(30), 'r.png', 'image/png');
    // `after` names no child of the page: the room refuses the write after the Worker attached the upload.
    const res = await v1('PATCH', `/v1/blocks/${page}/children`, ownerToken, { children: [imageUpload(up.id)], after: crypto.randomUUID() });
    expect(res.status, await res.clone().text()).toBeGreaterThanOrEqual(400);
    expect(await fileRow(up.id)).toMatchObject({ page_id: null, status: 'uploaded' });
  });

  it('POST /v1/pages with children attaches their uploads to the new page', async () => {
    const parent = await pageFor([[owner, 'full']]);
    const up = await staged(ownerToken, bytesOf(40), 'p.png', 'image/png');
    const made = await ok(await v1('POST', '/v1/pages', ownerToken, { parent: { page_id: parent }, properties: {}, children: [imageUpload(up.id)] }));
    expect(await fileRow(up.id)).toMatchObject({ page_id: made.id, status: 'attached' });
    const listed = await ok(await v1('GET', `/v1/blocks/${made.id}/children`, ownerToken));
    expect(listed.results[0].image.file.url).toMatch(new RegExp(`/api/files/${made.id}/[0-9a-f-]{36}\\?exp=`));
  });
});

// The Task 3/4 merge with Task 7: every Notion file object a /v1 answer gives is a signed address
// (NotionCtx.signedFile from signFileUrls, P7-R76) that downloads without any credential; a
// production host without FILE_URL_SECRET gives no file address at all (P7-R89): each file object is
// null with `ernation_error: 'file_urls_unavailable'` and the rest of the answer still comes (P7-R113).
describe('signed file objects in /v1 answers (Task 3/4 + Task 7)', () => {
  const SIGNED = /\?exp=\d+&sig=[A-Za-z0-9_-]+$/;
  /** Uploads `bytes` to page `page` as the owner's session; the stored file. */
  async function fileOn(page: string, bytes: Uint8Array, name = 'ek.txt'): Promise<{ id: string; url: string }> {
    const res = await SELF.fetch(`${ORIGIN}/api/files?page=${page}&name=${name}`, { method: 'POST', body: bytes, headers: { cookie: owner.cookie, 'content-type': 'text/plain', origin: ORIGIN } });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { file: { id: string; url: string } }).file;
  }
  const download = async (url: string) => {
    const res = await SELF.fetch(url);
    return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
  };

  it('a row\'s files value, icon and cover, a plain page\'s cover, a query result and property items are signed addresses that download with no credential', async () => {
    const parent = await pageFor([[owner, 'full']]);
    const made = await newDb(owner, 'İmzalı ekler', [{ name: 'Ek', type: 'files' }], [], { parent });
    const ek = pid(made.schema, 'Ek');
    const [row] = await rows(owner, made.id, [{ title: 'Ekli satır' }]);
    const a = await fileOn(row!.id, new Uint8Array([1, 2, 3]));
    const b = await fileOn(row!.id, new Uint8Array([4, 5]), 'kapak.txt');
    expect((await send('PATCH', `/api/pages/${row!.id}/properties`, owner, { values: { [ek]: [{ name: 'Ek A', url: a.url }] } })).status).toBe(200);
    expect((await send('PATCH', `/api/pages/${row!.id}`, owner, { cover: `file:${row!.id}/${b.id}`, icon: `file:${row!.id}/${a.id}` })).status).toBe(200);

    const page = await ok(await v1('GET', `/v1/pages/${row!.id}`, ownerToken));
    const value = page.properties.Ek.files[0];
    expect(value).toMatchObject({ name: 'Ek A', type: 'file' });
    expect(value.file.url).toMatch(SIGNED);
    expect(await download(value.file.url)).toEqual({ status: 200, bytes: new Uint8Array([1, 2, 3]) });
    expect(page.cover.file.url).toMatch(SIGNED);
    expect((await download(page.cover.file.url)).bytes).toEqual(new Uint8Array([4, 5]));
    expect(page.icon.file.url).toMatch(SIGNED);
    // The data source query and the property items sign the same files.
    const listed = await ok(await v1('POST', `/v1/data_sources/${made.id}/query`, ownerToken, {}));
    expect(listed.results[0].properties.Ek.files[0].file.url).toMatch(SIGNED);
    expect((await download(listed.results[0].properties.Ek.files[0].file.url)).status).toBe(200);
    const items = await ok(await v1('GET', `/v1/pages/${row!.id}/properties/${ek}`, ownerToken));
    const item = items.files?.[0] ?? items.results?.[0]?.files?.[0];
    expect(item.file.url).toMatch(SIGNED);
    // A plain page's file cover.
    const plain = await pageFor([[owner, 'full']]);
    const c = await fileOn(plain, new Uint8Array([9]), 'duz.txt');
    expect((await send('PATCH', `/api/pages/${plain}`, owner, { cover: `file:${plain}/${c.id}` })).status).toBe(200);
    const plainPage = await ok(await v1('GET', `/v1/pages/${plain}`, ownerToken));
    expect(plainPage.cover.file.url).toMatch(SIGNED);
    expect((await download(plainPage.cover.file.url)).bytes).toEqual(new Uint8Array([9]));
  });

  it('a production host without FILE_URL_SECRET answers each file object as null with a per-field error; the rest of the answer still comes (P7-R113)', async () => {
    const parent = await pageFor([[owner, 'full']]);
    const made = await newDb(owner, 'Üretim ekleri', [{ name: 'Ek', type: 'files' }], [], { parent });
    const ek = pid(made.schema, 'Ek');
    const [withFile, without] = await rows(owner, made.id, [{ title: 'Dosyalı' }, { title: 'Dosyasız' }]);
    const a = await fileOn(withFile!.id, new Uint8Array([1]));
    expect((await send('PATCH', `/api/pages/${withFile!.id}/properties`, owner, { values: { [ek]: [{ name: 'Ek', url: a.url }] } })).status).toBe(200);
    const prod = (path: string, method = 'GET', body?: unknown) =>
      SELF.fetch(`https://ernation.example.com${path}`, {
        method,
        headers: { authorization: `Bearer ${ownerToken}`, 'notion-version': '2025-09-03', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    expect((await send('PATCH', `/api/pages/${withFile!.id}`, owner, { icon: `file:${withFile!.id}/${a.id}` })).status).toBe(200);
    const unavailable = { name: 'Ek', type: 'file', file: null, ernation_error: 'file_urls_unavailable' };
    const page = await ok(await prod(`/v1/pages/${withFile!.id}`));
    expect(page.properties.Ek.files).toEqual([unavailable]);
    expect(page.icon).toEqual({ type: 'file', file: null, ernation_error: 'file_urls_unavailable' });
    expect(Object.keys(page.properties).length).toBeGreaterThan(1);
    const listed = await ok(await prod(`/v1/data_sources/${made.id}/query`, 'POST', {}));
    expect(listed.results).toHaveLength(2);
    expect(listed.results.find((r: { id: string }) => r.id === withFile!.id).properties.Ek.files).toEqual([unavailable]);
    const items = await ok(await prod(`/v1/pages/${withFile!.id}/properties/${ek}`));
    expect(items.files ?? items.results?.[0]?.files).toEqual([unavailable]);
    expect((await prod(`/v1/pages/${without!.id}`)).status).toBe(200);
    // The MCP download tool still refuses (503): it exists only to give addresses (mcp.test.ts).
  });
});

describe('expired uploads', () => {
  it('the cron claims expired uploads first: a claimed one cannot be attached, and a shard that fails keeps its claim for the next run', async () => {
    const parent = await pageFor([[owner, 'full']]);
    const up = await staged(ownerToken, bytesOf(20));
    const file = (await fileRow(up.id))!;
    await e.DB.prepare('UPDATE file_uploads SET expires_at = ? WHERE id = ?').bind(Date.now() - 1000, up.id).run();
    const down = {
      ...e,
      FILES: new Proxy(e.FILES, {
        get(t, k) {
          if (k === 'get') return (id: DurableObjectId) => new Proxy(t.get(id), { get: (s, m) => (m === 'deleteFiles' ? async () => { throw new Error('shard down'); } : Reflect.get(s, m)) });
          const v = Reflect.get(t, k);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      }),
    } as Env;
    await purgeExpiredUploads(down, Date.now());
    // Claimed: expired, its staged row and bytes still there for the next run.
    expect(await e.DB.prepare('SELECT status, file_id FROM file_uploads WHERE id = ?').bind(up.id).first()).toEqual({ status: 'expired', file_id: file.id });
    expect(await e.DB.prepare('SELECT 1 AS here FROM files WHERE id = ?').bind(file.id).first('here')).toBe(1);
    expect(await attachBatch(e.DB, owner.id, parent, [{ id: up.id, file_id: file.id }], Date.now() - 5000)).toEqual({ ok: false, code: 'upload_not_found' });
    await purgeExpiredUploads(e, Date.now());
    expect(await e.DB.prepare('SELECT status, file_id FROM file_uploads WHERE id = ?').bind(up.id).first()).toEqual({ status: 'expired', file_id: null });
    expect(await e.DB.prepare('SELECT 1 AS here FROM files WHERE id = ?').bind(file.id).first('here')).toBeNull();
  });

  it('an attached upload whose file was purged before its retag is no longer marked, so the 30-day cleanup takes it (N2)', async () => {
    const now = Date.now();
    const marked = async (ageDays: number) => {
      const id = crypto.randomUUID();
      const at = now - ageDays * 86_400_000;
      await e.DB.prepare(`INSERT INTO file_uploads (id, user_id, filename, content_type, size, file_id, status, created_at, expires_at, retag_pending) VALUES (?1, ?2, 'a', 'text/plain', 3, ?3, 'attached', ?4, ?5, 1)`)
        .bind(id, owner.id, crypto.randomUUID(), at, at + 3_600_000).run();
      return id;
    };
    const young = await marked(2);
    const old = await marked(31);
    await purgeExpiredUploads(e, now);
    // Unmarked; the young row stays for GET, the old one is cleaned in the same run.
    expect(await e.DB.prepare('SELECT retag_pending FROM file_uploads WHERE id = ?').bind(young).first('retag_pending')).toBe(0);
    expect(await e.DB.prepare('SELECT 1 AS here FROM file_uploads WHERE id = ?').bind(old).first('here')).toBeNull();
  });

  it('a run purges more than one batch, within its D1 calls', async () => {
    const { UPLOAD_PURGE_BATCH, UPLOAD_PURGE_D1_CALLS } = await import('../src/v1/file-uploads');
    const now = Date.now();
    const n = UPLOAD_PURGE_BATCH + 50;
    const ids = Array.from({ length: n }, () => crypto.randomUUID());
    for (let i = 0; i < n; i += 50) {
      await e.DB.batch(ids.slice(i, i + 50).map((id) =>
        e.DB.prepare(`INSERT INTO file_uploads (id, user_id, filename, content_type, status, created_at, expires_at) VALUES (?1, ?2, 'a', 'text/plain', 'pending', ?3, ?4)`).bind(id, owner.id, now - 7_200_000, now - 3_600_000)));
    }
    const counted = countingDb(e.DB);
    await purgeExpiredUploads({ ...e, DB: counted.db as D1Database }, now);
    expect(counted.calls()).toBeLessThanOrEqual(UPLOAD_PURGE_D1_CALLS);
    const left = await e.DB.prepare(`SELECT COUNT(*) AS n FROM file_uploads WHERE id IN (SELECT value FROM json_each(?)) AND status = 'pending'`).bind(JSON.stringify(ids)).first('n');
    expect(left).toBe(0);
  });
});
