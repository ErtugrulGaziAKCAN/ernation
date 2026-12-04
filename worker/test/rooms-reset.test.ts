import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import type { PageRoom } from '../src/rooms/page-room';
import { ROOM_RESET_BATCH } from '../src/workspace';
import { json } from './db-helpers';
import { bootstrapOwner, createTeamspace, insertPage, mintToken, newUser, ORIGIN, send, type Who } from './helpers';
import { codeOf, workspaceStub } from './import-helpers';

// The room reset after a D1 Time Travel restore (Plan 8 Task 12, P8-R97; docs/TASIMA.md §7): a room
// seeds from D1 only while its own Yjs copy is empty and the Workspace DO's cache trusts versions to
// only grow, so after a restore the owner empties every room's stored state (in resumable calls) and
// has the Workspace DO forget its cache. The owner's web session only.

const e = env as unknown as Env;
let owner: Who;
let member: Who;
const pages: string[] = [];
let db = '';

const reset = (who: Who | null, cursor: string | null, headers: Record<string, string> = {}) => send('POST', '/api/workspace/rooms/reset', who, { cursor }, headers);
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
    expect(await codeOf(await reset(member, null))).toEqual({ status: 403, code: 'forbidden' });
    const token = await mintToken(owner);
    expect(await codeOf(await reset(null, null, { authorization: `Bearer ${token}` }))).toEqual({ status: 403, code: 'workspace_session_required' });
    const run = await json(await send('POST', '/api/import/runs', owner, {}));
    expect((await reset(null, null, { authorization: `Bearer ${run.key}` })).status).toBe(401);
    expect(await codeOf(await reset(owner, 'kimlik-değil'))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await stored(pages[0]!)).toEqual(['eski-kopya']);
  });

  it('empties every room in id order over resumable calls and has the Workspace DO forget its cache', async () => {
    expect(await runInDurableObject(workspaceStub(), (inst: Workspace) => inst.cache.get(db) !== undefined)).toBe(true);
    let cursor: string | null = null;
    let total = 0;
    let calls = 0;
    for (;;) {
      const res = await reset(owner, cursor);
      expect(res.status, await res.clone().text()).toBe(200);
      const out = (await res.json()) as { done: boolean; cursor: string | null; reset: number };
      calls++;
      total += out.reset;
      if (calls === 1) expect(await runInDurableObject(workspaceStub(), (inst: Workspace) => inst.cache.get(db) === undefined)).toBe(true);
      if (out.done) break;
      expect(out.reset).toBe(ROOM_RESET_BATCH);
      cursor = out.cursor;
    }
    expect(calls).toBeGreaterThan(1);
    const all = (await e.DB.prepare('SELECT COUNT(*) AS n FROM pages').first<number>('n'))!;
    expect(total).toBe(all);
    for (const id of pages.slice(0, 3)) expect(await stored(id)).toEqual([]);
    // A room used after the reset seeds afresh from D1 and works.
    const content = await SELF.fetch(`${ORIGIN}/api/pages/${pages[0]}/content?format=markdown`, { headers: { cookie: owner.cookie } });
    expect(content.status).toBe(200);
  });
});
