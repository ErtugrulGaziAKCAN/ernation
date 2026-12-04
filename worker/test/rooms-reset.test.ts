import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import type { PageRoom } from '../src/rooms/page-room';
import { ROOM_RESET_BATCH } from '../src/workspace';
import { json } from './db-helpers';
import { bootstrapOwner, createTeamspace, insertPage, mintToken, newUser, ORIGIN, send, type Who } from './helpers';
import { codeOf, workspaceStub } from './import-helpers';
import { connectRoom, until } from './room-client';

// The room reset after a D1 Time Travel restore (Plan 8 Task 12, P8-R97; docs/TASIMA.md §7): a room
// seeds from D1 only while its own Yjs copy is empty and the Workspace DO's cache trusts versions to
// only grow, so after a restore the owner empties every room's stored state (in resumable calls) and
// has the Workspace DO forget its cache. The owner's web session only.

const e = env as unknown as Env;
let owner: Who;
let member: Who;
const pages: string[] = [];
let db = '';

const reset = (who: Who | null, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) => send('POST', '/api/workspace/rooms/reset', who, body, headers);
const room = (id: string) => e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(id));
const stored = (id: string) => runInDurableObject(room(id), async (_i: PageRoom, state) => [...(await state.storage.list()).keys()]);

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@sifirla.test');
  member = await newUser(owner, 'uye@sifirla.test', 'member');
  const ts = await createTeamspace(owner, 'Sıfırlama', 'open');
  for (let i = 0; i < ROOM_RESET_BATCH + 5; i++) pages.push(await insertPage({ title: `Sayfa ${i}`, createdBy: owner.id, teamspace: ts }));
  for (const id of pages.slice(0, 3)) await runInDurableObject(room(id), async (_i: PageRoom, state) => state.storage.put('eski-kopya', 1));
  const res = await send('POST', '/api/databases', owner, { parent: { kind: 'teamspace', id: ts }, title: 'Tablo', properties: [] });
  db = (await json(res)).page.id;
  // The Workspace DO holds the database.
  expect((await send('POST', `/api/databases/${db}/query`, owner, { page_size: 1, tz: 'Europe/Istanbul', locale: 'tr', week_start: 'monday' })).status).toBe(200);
});

describe('POST /api/workspace/rooms/reset', () => {
  it('needs the owner’s web session: a member, an access token and an import key are refused, nothing is emptied', async () => {
    expect(await codeOf(await reset(member))).toEqual({ status: 403, code: 'forbidden' });
    const token = await mintToken(owner);
    expect(await codeOf(await reset(null, {}, { authorization: `Bearer ${token}` }))).toEqual({ status: 403, code: 'workspace_session_required' });
    const run = await json(await send('POST', '/api/import/runs', owner, {}));
    expect((await reset(null, {}, { authorization: `Bearer ${run.key}` })).status).toBe(401);
    expect(await codeOf(await reset(owner, { restart: 'evet' }))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await stored(pages[0]!)).toEqual(['eski-kopya']);
  });

  it('needs maintenance on (P8-R105): without it a device copy carrying the restored epoch could reach a room already reset', async () => {
    expect(await codeOf(await reset(owner))).toEqual({ status: 409, code: 'maintenance_required' });
    expect(await stored(pages[0]!)).toEqual(['eski-kopya']);
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM meta WHERE key = 'room_reset_cursor'`).first('n')).toBe(0);
  });

  it('empties every room in id order over calls that keep their place, closes sockets as stale (4410), forgets the cache, and bumps the rooms epoch at the end', async () => {
    expect(await runInDurableObject(workspaceStub(), (inst: Workspace) => inst.cache.get(db) !== undefined)).toBe(true);
    const epochBefore = await e.DB.prepare(`SELECT value FROM meta WHERE key = 'rooms_epoch'`).first<string>('value');
    // An open page: its socket is closed as stale (the device drops its copy and reloads), never as deleted.
    const open = await connectRoom(pages[2]!, { cookie: owner.cookie, query: '?epoch=new' });
    await open.synced;
    // Maintenance on (the reset requires it); the socket stays until its next recheck or the reset.
    expect((await send('POST', '/api/workspace/maintenance', owner, { on: true })).status).toBe(200);
    let total = 0;
    let calls = 0;
    const cursors: (string | null)[] = [];
    for (;;) {
      // No cursor is sent: the route keeps its place (a retry after an error resumes there).
      const res = await reset(owner);
      expect(res.status, await res.clone().text()).toBe(200);
      const out = (await res.json()) as { done: boolean; cursor: string | null; reset: number };
      calls++;
      total += out.reset;
      cursors.push(out.cursor);
      if (calls === 1) expect(await runInDurableObject(workspaceStub(), (inst: Workspace) => inst.cache.get(db) === undefined)).toBe(true);
      if (out.done) break;
      expect(out.reset).toBe(ROOM_RESET_BATCH);
      expect(await e.DB.prepare(`SELECT value FROM meta WHERE key = 'room_reset_cursor'`).first('value')).toBe(out.cursor);
    }
    expect(calls).toBeGreaterThan(1);
    const all = (await e.DB.prepare('SELECT COUNT(*) AS n FROM pages').first<number>('n'))!;
    expect(total).toBe(all);
    expect(new Set(cursors.slice(0, -1)).size).toBe(calls - 1);
    for (const id of pages.slice(0, 3)) expect(await stored(id)).toEqual([]);
    await until(() => open.closed !== null, 3000, 'the stale close');
    expect(open.closed).toMatchObject({ code: 4410, reason: 'stale' });
    // Done: the place is forgotten and the rooms epoch is a fresh random value.
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM meta WHERE key = 'room_reset_cursor'`).first('n')).toBe(0);
    const epochAfter = await e.DB.prepare(`SELECT value FROM meta WHERE key = 'rooms_epoch'`).first<string>('value');
    expect(epochAfter).toMatch(/^[0-9a-f]{16}$/);
    expect(epochAfter).not.toBe(epochBefore);
    // A room used after the reset seeds afresh from D1 and works.
    const content = await SELF.fetch(`${ORIGIN}/api/pages/${pages[0]}/content?format=markdown`, { headers: { cookie: owner.cookie } });
    expect(content.status).toBe(200);
  });

  it('a retry resumes where the last call stopped; `restart` begins again', async () => {
    const first = (await (await reset(owner)).json()) as { done: boolean; cursor: string };
    expect(first.done).toBe(false);
    expect(await e.DB.prepare(`SELECT value FROM meta WHERE key = 'room_reset_cursor'`).first('value')).toBe(first.cursor);
    // `restart` begins again from the first page: the same place after one call.
    const again = (await (await reset(owner, { restart: true })).json()) as { cursor: string };
    expect(again.cursor).toBe(first.cursor);
    // A plain retry goes on from there, never from the start.
    const next = (await (await reset(owner)).json()) as { done: boolean; cursor: string | null; reset: number };
    const pagesLeft = (await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE id > ?1').bind(first.cursor).first<number>('n'))!;
    expect(next.reset).toBe(Math.min(pagesLeft, ROOM_RESET_BATCH));
    // Finish it.
    for (let i = 0; i < 10; i++) if (((await (await reset(owner)).json()) as { done: boolean }).done) break;
  });
});
