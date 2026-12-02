import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { ALL_CAPABILITIES, fileUploadAddress, type Block, type Level, type Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AuthUser } from '../src/auth/session';
import type { Env } from '../src/env';
import { filesStub, type Files } from '../src/files/files-do';
import { resolveBlockUploads } from '../src/v1/file-uploads';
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
