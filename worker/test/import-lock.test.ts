import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { readBlocks, writeBlocks, type Block } from '@ernation/shared';
import { Hono } from 'hono';
import { beforeAll, describe, expect, it } from 'vitest';
import { fail } from '../src/auth/http';
import type { Env } from '../src/env';
import { checkRoomAccess } from '../src/rooms/access';
import type { PageRoom } from '../src/rooms/page-room';
import { toNotionError, v1OnError } from '../src/v1/errors';
import { sha256Hex } from '../src/auth/crypto';
import { json } from './db-helpers';
import { bootstrapOwner, mintToken, ORIGIN, send, type Who } from './helpers';
import { codeOf, importFixture, LOCKED, stampImported, uploadText, type ImportFixture } from './import-helpers';
import { initialize, ok as mcpOk, refused as mcpRefused } from './mcp-helpers';
import { connectRoom } from './room-client';

// The scoped import lock (Plan 8 Task 1, P8-R2, F6): while the import run is open only what it made
// (P, D, R) is read-only; Q, E and S stay writable, and nothing ordinary may write into imported
// content (no sub-page under it, no move into or out of it, no two-way partner, no relation mirror).

const e = env as unknown as Env;
let owner: Who;
let fx: ImportFixture;
/** A linked view of D hosted on P (made before the run stamped P). */
let linkOnP: string;
/** An imported page in the trash (stamped after it was trashed). */
let trashedImported: string;

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@kilit.test');
  fx = await importFixture(owner, 'Takım', { stamp: false });
  const link = await send('POST', '/api/linked-views', owner, { host: fx.P, block: 'blok-p', database: fx.D });
  expect(link.status, await link.clone().text()).toBe(201);
  linkOnP = (await json(link)).link.id;
  const t = await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: fx.teamspace }, title: 'Çöpe gidecek' });
  trashedImported = (await json(t)).page.id;
  expect((await send('DELETE', `/api/pages/${trashedImported}`, owner)).status).toBe(200);
  await stampImported(fx);
  await e.DB.prepare('UPDATE pages SET import_run = ?1 WHERE id = ?2').bind(fx.run, trashedImported).run();
});

const titleOf = async (id: string) => (await e.DB.prepare('SELECT title FROM pages WHERE id = ?').bind(id).first<{ title: string }>())!.title;
const propsOf = async (id: string) => (await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(id).first<{ props: string | null }>())!.props;
const schemaOf = async (id: string) => (await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(id).first<{ schema: string }>())!.schema;

describe('ordinary content stays writable', () => {
  it('opening a run locks nothing that is not imported', async () => {
    expect((await send('PATCH', `/api/pages/${fx.Q}`, owner, { title: 'Sıradan, yeni adıyla' })).status).toBe(200);
    expect((await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: fx.teamspace }, title: 'Yeni' })).status).toBe(201);
    expect((await send('POST', `/api/databases/${fx.E}/rows`, owner, { rows: [{ title: 'Yeni satır' }] })).status).toBe(201);
    const thread = await send('POST', `/api/pages/${fx.Q}/threads`, owner, {
      initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Yorum', styles: {} }] }] },
      metadata: { anchor: 'page' },
    });
    expect(thread.status, await thread.clone().text()).toBe(200);
    await uploadText(owner, fx.Q, 'ikinci.txt', 'yine');
  });

  it('favoriting an imported page is allowed (a person’s own sidebar, not the item)', async () => {
    expect((await send('PUT', `/api/favorites/${fx.P}`, owner, {})).status).toBe(200);
  });

  it('an imported page reads as before, capped at view', async () => {
    const page = await send('GET', `/api/pages/${fx.P}`, owner);
    expect(page.status).toBe(200);
    expect((await json(page)).page).toMatchObject({ level: 'view', imported: true });
    expect((await send('GET', `/api/pages/${fx.P}/content`, owner)).status).toBe(200);
    const tree = await json(await send('GET', '/api/tree', owner));
    const byId = new Map((tree.pages as { id: string; level: string; imported?: boolean }[]).map((p) => [p.id, p]));
    expect(byId.get(fx.P)).toMatchObject({ level: 'view', imported: true });
    expect(byId.get(fx.Q)).toMatchObject({ level: 'full' });
    expect(byId.get(fx.Q)?.imported).toBeUndefined();
    const database = await json(await send('GET', `/api/databases/${fx.D}`, owner));
    expect(database.database).toMatchObject({ level: 'view', imported: true });
  });

  it('the lock caps writes only: the trash lists imported pages and their history stays readable (P8-R74)', async () => {
    const trash = await json(await send('GET', '/api/trash', owner));
    expect(trash.pages.map((p: { id: string }) => p.id)).toContain(trashedImported);
    expect((await send('GET', `/api/pages/${fx.P}/history`, owner)).status).toBe(200);
    expect((await send('GET', `/api/pages/${fx.D}/history`, owner)).status).toBe(200);
  });

  it('MCP fetch reports an imported page at view, marked imported (P8-R74)', async () => {
    const token = await mintToken(owner);
    await initialize(token);
    const page = await mcpOk(token, 'fetch', { id: fx.P });
    expect(page).toMatchObject({ level: 'view', imported: true });
    const ordinary = await mcpOk(token, 'fetch', { id: fx.Q });
    expect(ordinary.level).toBe('full');
    expect(ordinary.imported).toBeUndefined();
  });
});

describe('an imported page is read-only on every REST path', () => {
  it('title, icon, cover, lock, body, move, trash, restore, duplicate, share, comments, uploads and files copy → 409', async () => {
    const before = await titleOf(fx.P);
    const answers = [
      await send('PATCH', `/api/pages/${fx.P}`, owner, { title: 'Değişti' }),
      await send('PATCH', `/api/pages/${fx.P}`, owner, { icon: '🙂' }),
      await send('PATCH', `/api/pages/${fx.P}`, owner, { cover: 'color:red' }),
      await send('PATCH', `/api/pages/${fx.P}`, owner, { locked: true }),
      await send('PUT', `/api/pages/${fx.P}/content`, owner, { mode: 'append', markdown: 'ek' }),
      await send('POST', `/api/pages/${fx.P}/move`, owner, { parent: { kind: 'teamspace', id: fx.teamspace } }),
      await send('DELETE', `/api/pages/${fx.P}`, owner),
      await send('POST', `/api/pages/${trashedImported}/restore`, owner, {}),
      await send('POST', `/api/pages/${fx.P}/duplicate`, owner, {}),
      await send('PUT', `/api/pages/${fx.P}/share`, owner, { principal: 'w', level: 'edit' }),
      await send('POST', `/api/pages/${fx.P}/share/reset`, owner, {}),
      await send('POST', `/api/pages/${fx.P}/threads`, owner, {
        initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Yorum', styles: {} }] }] },
        metadata: { anchor: 'page' },
      }),
      await SELF.fetch(`${ORIGIN}/api/files?page=${fx.P}&name=a.txt`, { method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'text/plain' }, body: 'abc' }),
      await send('POST', '/api/files/copy', owner, { url: `/api/files/${fx.Q}/${fx.file}`, page: fx.P }),
      await send('DELETE', `/api/trash/${trashedImported}`, owner),
    ];
    for (const res of answers) expect(await codeOf(res), res.url).toEqual(LOCKED);
    expect(await titleOf(fx.P)).toBe(before);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE id = ?').bind(trashedImported).first('n')).toBe(1);
    expect(await e.DB.prepare('SELECT trashed_at FROM pages WHERE id = ?').bind(fx.P).first('trashed_at')).toBeNull();
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM acl_grants WHERE acl_id = 'c:' || ?`).bind(fx.P).first('n')).toBe(0);
  });

  it('a new page cannot go under an imported page and nothing moves into or out of one', async () => {
    expect(await codeOf(await send('POST', '/api/pages', owner, { parent: { kind: 'page', id: fx.P }, title: 'Alt' }))).toEqual(LOCKED);
    expect(await codeOf(await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: fx.P }, title: 'Alt tablo' }))).toEqual(LOCKED);
    // The inserts ride in the batch before the check: the capped SQL guard kept them out.
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE parent_id = ?').bind(fx.P).first('n')).toBe(0);
    expect(await codeOf(await send('POST', `/api/pages/${fx.Q}/move`, owner, { parent: { kind: 'page', id: fx.P } }))).toEqual(LOCKED);
    expect(await codeOf(await send('POST', `/api/pages/${fx.P}/move`, owner, { parent: { kind: 'teamspace', id: fx.teamspace } }))).toEqual(LOCKED);
    expect(await e.DB.prepare('SELECT parent_id FROM pages WHERE id = ?').bind(fx.Q).first('parent_id')).toBe(fx.teamspace);
  });
});

describe('an imported database and its rows are read-only in the Workspace DO', () => {
  it('schema, views, rows, values, duplicate, move, trash, imports, forms, layout, lock and linked views → 409', async () => {
    const schema = await schemaOf(fx.D);
    const answers = [
      await send('PATCH', `/api/databases/${fx.D}/schema`, owner, { ops: [{ op: 'add', property: { name: 'Yeni', type: 'rich_text' } }] }),
      await send('PATCH', `/api/databases/${fx.D}/views`, owner, { ops: [{ op: 'add', view: { type: 'board', name: 'Pano' } }] }),
      await send('POST', `/api/databases/${fx.D}/rows`, owner, { rows: [{ title: 'Yeni' }] }),
      await send('PATCH', `/api/pages/${fx.R}/properties`, owner, { values: { [fx.puan]: 3 } }),
      await send('POST', `/api/databases/${fx.D}/rows/${fx.R}/duplicate`, owner, {}),
      await send('POST', `/api/databases/${fx.D}/rows/move`, owner, { moves: [{ id: fx.R, after: null }] }),
      await send('DELETE', `/api/pages/${fx.R}`, owner),
      await send('POST', `/api/databases/${fx.D}/rows/import`, owner, { rows: [{ title: 'Aktarılan' }] }),
      await send('POST', `/api/databases/${fx.D}/forms/${fx.view}/responses`, owner, { answers: {} }),
      await send('PATCH', `/api/databases/${fx.D}/layout`, owner, { layout: {} }),
      await send('PATCH', `/api/pages/${fx.D}`, owner, { locked: true }),
      await send('POST', `/api/databases/${fx.D}/duplicate`, owner, {}),
      await send('PATCH', `/api/linked-views/${linkOnP}`, owner, { ops: [{ op: 'add', view: { type: 'list', name: 'Liste' } }] }),
    ];
    for (const res of answers) expect(await codeOf(res), res.url).toEqual(LOCKED);
    expect(await schemaOf(fx.D)).toBe(schema);
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ? AND kind = 'row'`).bind(fx.D).first('n')).toBe(1);
    expect(await propsOf(fx.R)).not.toContain('3');
    // A linked view of D on an ordinary page is that page's: allowed.
    expect((await send('POST', '/api/linked-views', owner, { host: fx.Q, block: 'blok-q', database: fx.D })).status).toBe(201);
  });

  it('turning on two-way for a relation in E that targets D is refused (the partner would land in D’s schema)', async () => {
    const before = await schemaOf(fx.E);
    const res = await send('PATCH', `/api/databases/${fx.E}/schema`, owner, { ops: [{ op: 'update', id: fx.tek, two_way: true, partner_name: 'Tekler' }] });
    expect(await codeOf(res)).toEqual(LOCKED);
    expect(await schemaOf(fx.E)).toBe(before);
  });

  it('a relation from an ordinary row to an imported row is refused (it would mirror into the imported row)', async () => {
    const [s, r] = [await propsOf(fx.S), await propsOf(fx.R)];
    const res = await send('PATCH', `/api/pages/${fx.S}/properties`, owner, { values: { [fx.bag]: [fx.R] } });
    expect(await codeOf(res)).toEqual(LOCKED);
    expect(await propsOf(fx.S)).toBe(s);
    expect(await propsOf(fx.R)).toBe(r);
  });
});

describe('the other doors refuse the same writes', () => {
  it('the Notion-compatible API maps the import lock to restricted_resource (P7-R45)', async () => {
    for (const status of [423, 409]) {
      expect(toNotionError(status, 'import_locked')).toMatchObject({ object: 'error', status: 403, code: 'restricted_resource', ernation_code: 'import_locked' });
    }
    expect(toNotionError(409, 'page_locked')).toMatchObject({ status: 409, code: 'conflict_error', ernation_code: 'page_locked' });
    // A /v1 route that reaches the shared checks answers HTTP 403 with Notion's error object.
    const probe = new Hono();
    probe.onError(v1OnError);
    probe.patch('/v1/pages/:id', () => fail(409, 'import_locked'));
    const res = await probe.request('/v1/pages/x', { method: 'PATCH' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ object: 'error', status: 403, code: 'restricted_resource', ernation_code: 'import_locked' });
  });

  it('MCP: update-page on an imported page is a tool error import_locked; create-pages under an ordinary page works', async () => {
    const token = await mintToken(owner);
    await initialize(token);
    expect(await mcpRefused(token, 'update-page', { id: fx.P, title: 'Ajan' })).toBe('import_locked');
    expect(await mcpRefused(token, 'create-pages', { parent: { type: 'page', id: fx.P }, pages: [{ title: 'Ajan alt' }] })).toBe('import_locked');
    await mcpOk(token, 'create-pages', { parent: { type: 'page', id: fx.Q }, pages: [{ title: 'Ajan sayfası' }] });
  });
});

describe('rooms', () => {
  it('a room on an imported page is view-only for the owner', async () => {
    const hash = await sha256Hex(/^ern_session=(.*)$/.exec(owner.cookie)![1]!);
    expect((await checkRoomAccess(e.DB, fx.P, { kind: 'session', hash }))?.level).toBe('view');
    expect((await checkRoomAccess(e.DB, fx.Q, { kind: 'session', hash }))?.level).toBe('full');
    const c = await connectRoom(fx.P, { cookie: owner.cookie });
    await c.synced;
    const p: Block = { id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: 'Okuyucunun yazısı', styles: {} }], children: [] };
    writeBlocks(c.doc, [p], 'append');
    await c.roundTrip();
    const text = await runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(fx.P)), (inst: PageRoom) => JSON.stringify(readBlocks(inst.document)));
    expect(text).not.toContain('Okuyucunun yazısı');
    c.close();
  });
});
