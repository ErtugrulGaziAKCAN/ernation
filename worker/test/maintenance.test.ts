import { env, runInDurableObject, SELF } from 'cloudflare:test';
import type { PageRoom } from '../src/rooms/page-room';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { maintenanceApplies } from '../src/maintenance';
import { runTool } from '../src/mcp/tools';
import { flushStatements } from '../src/rooms/flush';
import type { RoomClock } from '../src/rooms/schedule';
import { ALL_CAPABILITIES } from '@ernation/shared';
import type { AuthUser } from '../src/auth/session';
import { json } from './db-helpers';
import { bootstrapOwner, createTeamspace, insertPage, mintToken, newUser, ORIGIN, send, type Who } from './helpers';
import { codeOf } from './import-helpers';
import { connectRoom, until } from './room-client';

// The owner's maintenance flag (Plan 8 Task 12, P8-R101): the first and last step of a rollback.
// While it is on, every /api, /v1 and MCP write answers 503 `maintenance`, reads stay open, rooms
// refuse connections and a room's D1 copy is refused; the owner's maintenance, room-reset and
// file-reconcile routes and /auth stay open.

const e = env as unknown as Env;
let owner: Who;
let member: Who;
let page = '';
/** A page whose room nothing opened before the refusal test (so no recheck can close it in its place). */
let fresh = '';
/** A database (its data source id is its id): /v1's POST query is a read. */
let table = '';
let token = '';
let importKey = '';

const setFlag = (who: Who, on: boolean) => send('POST', '/api/workspace/maintenance', who, { on });
const v1 = (method: string, path: string, body?: unknown) =>
  SELF.fetch(`${ORIGIN}/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@bakim.test');
  member = await newUser(owner, 'uye@bakim.test', 'member');
  const ts = await createTeamspace(owner, 'Bakım', 'open');
  page = await insertPage({ title: 'Bakım sayfası', createdBy: owner.id, teamspace: ts });
  fresh = await insertPage({ title: 'Hiç açılmamış', createdBy: owner.id, teamspace: ts });
  table = (await json(await send('POST', '/api/databases', owner, { parent: { kind: 'teamspace', id: ts }, title: 'Bakım tablosu', properties: [] }))).page.id;
  token = await mintToken(owner);
  importKey = (await json(await send('POST', '/api/import/runs', owner, {}))).key;
});

describe('maintenanceApplies (the write rows of the capability table)', () => {
  it('writes of /api and /v1 apply, reads and POST reads do not, the owner’s routes stay open', () => {
    expect(maintenanceApplies('PATCH', `/api/pages/${page}`)).toBe(true);
    expect(maintenanceApplies('POST', '/api/import/batch')).toBe(true);
    expect(maintenanceApplies('POST', '/v1/pages')).toBe(true);
    // /v1's POST reads have read rows (P8-R105).
    expect(maintenanceApplies('POST', `/v1/data_sources/${page}/query`)).toBe(false);
    expect(maintenanceApplies('POST', '/v1/search')).toBe(false);
    expect(maintenanceApplies('GET', `/api/pages/${page}`)).toBe(false);
    expect(maintenanceApplies('POST', '/api/search')).toBe(false);
    expect(maintenanceApplies('POST', `/api/databases/${page}/query`)).toBe(false);
    expect(maintenanceApplies('POST', '/auth/login')).toBe(false);
    for (const p of ['/api/workspace/maintenance', '/api/workspace/rooms/reset', '/api/workspace/files/reconcile']) expect(maintenanceApplies('POST', p)).toBe(false);
  });
});

describe('rooms during maintenance', () => {
  it('an open connection closes at its next access recheck once maintenance is on (1013)', async () => {
    const c = await connectRoom(page, { cookie: owner.cookie, query: '?epoch=new' });
    await c.synced;
    await runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(page)), (inst: PageRoom) => {
      inst.recheckMs = 0;
    });
    expect((await setFlag(owner, true)).status).toBe(200);
    c.sendAwareness({ user: { name: 'Sahip' } });
    await until(() => c.closed !== null, 3000, 'the close');
    expect(c.closed).toMatchObject({ code: 1013, reason: 'maintenance' });
    expect((await setFlag(owner, false)).status).toBe(200);
  });
});

describe('POST /api/workspace/maintenance', () => {
  it('only the owner’s web session sets it', async () => {
    expect(await codeOf(await setFlag(member, true))).toEqual({ status: 403, code: 'forbidden' });
    expect(await codeOf(await send('POST', '/api/workspace/maintenance', null, { on: true }, { authorization: `Bearer ${token}` }))).toEqual({ status: 403, code: 'workspace_session_required' });
    expect((await json(await send('GET', '/api/workspace/maintenance', owner))).on).toBe(false);
  });

  it('while on: writes answer 503 maintenance (session, token, /v1, MCP, import key), reads stay open, rooms refuse, a room copy is refused; off again, writes work', async () => {
    expect((await json(await setFlag(owner, true))).on).toBe(true);
    expect((await json(await send('GET', '/api/workspace/maintenance', owner))).on).toBe(true);
    // Writes.
    expect(await codeOf(await send('PATCH', `/api/pages/${page}`, owner, { title: 'Yeni' }))).toEqual({ status: 503, code: 'maintenance' });
    expect(await codeOf(await send('PATCH', `/api/pages/${page}`, null, { title: 'Yeni' }, { authorization: `Bearer ${token}` }))).toEqual({ status: 503, code: 'maintenance' });
    expect((await v1('PATCH', `/pages/${page}`, { properties: {} })).status).toBe(503);
    const me: AuthUser = { id: owner.id, email: 'sahip@bakim.test', name: 'Sahip', role: 'owner', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'token', connection: { id: 't:bakim', label: 'Bakım' } };
    const ctx = { db: e.DB, me, origin: ORIGIN, env: e, waitUntil: () => {} };
    const write = await runTool(ctx, 'update-page', { id: page, title: 'Yeni' });
    expect(write.isError).toBe(true);
    expect(JSON.parse(write.content[0]!.text).error.code).toBe('maintenance');
    // Reads.
    expect((await send('GET', `/api/pages/${page}`, owner)).status).toBe(200);
    expect((await send('POST', '/api/search', owner, { q: 'bakım' })).status).toBe(200);
    expect((await v1('GET', `/pages/${page}`)).status).toBe(200);
    expect((await v1('POST', `/data_sources/${table}/query`, {})).status).toBe(200);
    expect((await v1('POST', '/search', { query: 'bakım' })).status).toBe(200);
    expect((await runTool(ctx, 'fetch', { id: page })).isError).toBe(false);
    expect((await send('GET', '/auth/me', owner)).status).toBe(200);
    // The import key's writes wait too (its reads go on).
    // (Opening a run is a write: refused too.)
    expect(await codeOf(await send('POST', '/api/import/runs', owner, {}))).toEqual({ status: 503, code: 'maintenance' });
    expect(await codeOf(await SELF.fetch(`${ORIGIN}/api/import/users`, { method: 'POST', headers: { authorization: `Bearer ${importKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ users: [] }) }))).toEqual({ status: 503, code: 'maintenance' });
    expect((await SELF.fetch(`${ORIGIN}/api/import/status`, { headers: { authorization: `Bearer ${importKey}` } })).status).toBe(200);
    // Rooms refuse a connection at connect (1013, try again later): a room nothing opened before, so
    // its access recheck (60 s) cannot be what closes it.
    const c = await connectRoom(fresh, { cookie: owner.cookie, query: '?epoch=new' });
    await until(() => c.closed !== null, 3000, 'the close');
    expect(c.closed).toMatchObject({ code: 1013, reason: 'maintenance' });
    // A room's D1 copy is refused: the batch aborts and the body stays.
    const blocks = [{ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: 'bayat gövde', styles: {} }], children: [] }];
    await expect(e.DB.batch(flushStatements(e.DB, page, blocks as never, { lastEditAt: Date.now(), lastEditBy: owner.id } as RoomClock))).rejects.toThrow();
    expect(await e.DB.prepare('SELECT content_text FROM pages WHERE id = ?').bind(page).first('content_text')).not.toContain('bayat');
    // The owner's own routes stay open.
    expect((await send('POST', '/api/workspace/rooms/reset', owner, { restart: true })).status).toBe(200);
    // Off: writes work again.
    expect((await json(await setFlag(owner, false))).on).toBe(false);
    expect((await send('PATCH', `/api/pages/${page}`, owner, { title: 'Yeni' })).status).toBe(200);
    await e.DB.batch(flushStatements(e.DB, page, blocks as never, { lastEditAt: Date.now(), lastEditBy: owner.id } as RoomClock));
    expect(await e.DB.prepare('SELECT content_text FROM pages WHERE id = ?').bind(page).first('content_text')).toContain('bayat');
  });
});
