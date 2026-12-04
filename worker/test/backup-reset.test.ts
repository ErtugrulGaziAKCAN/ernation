import { env, runInDurableObject } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import type { PageRoom } from '../src/rooms/page-room';
import { ROOM_RESET_BATCH } from '../src/workspace';
import { backupDoor } from './backup-door-helpers';
import { bootstrapOwner, createTeamspace, insertPage, send, type Who } from './helpers';
import { workspaceStub } from './import-helpers';

// Plan 9 Task 2 (P9-R59): one room reset step, mounted at Plan 8's owner route and at the backup key's
// `POST /api/backup/rooms/reset { cursor? }` → `{ done, cursor, reset }`.

const e = env as unknown as Env;
let owner: Who;
const pages: string[] = [];
const room = (id: string) => e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(id));
const stored = (id: string) => runInDurableObject(room(id), async (_i: PageRoom, state) => [...(await state.storage.list()).keys()]);
// A restore is open (RESTORE_MODE): the route refuses otherwise unless maintenance is on (P9-R88, backup-gates.test.ts).
const backupReset = (body: Record<string, unknown> = {}) => backupDoor('/api/backup/rooms/reset', { method: 'POST', body: JSON.stringify(body), extraEnv: { RESTORE_MODE: 'on' } });
const dirtyWorkspace = () =>
  runInDurableObject(workspaceStub(), (_i: Workspace, state) => {
    state.storage.sql.exec(`INSERT INTO form_log (actor, at, rows) VALUES ('a', ${Date.now()}, 1)`);
  });
const formLog = () => runInDurableObject(workspaceStub(), (_i: Workspace, state) => state.storage.sql.exec('SELECT COUNT(*) AS n FROM form_log').one().n as number);

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@oda-sifirla.test');
  const ts = await createTeamspace(owner, 'Oda sıfırla', 'open');
  for (let i = 0; i < ROOM_RESET_BATCH + 7; i++) pages.push(await insertPage({ title: `Sayfa ${i}`, createdBy: owner.id, teamspace: ts }));
  for (const id of pages) await runInDurableObject(room(id), async (_i: PageRoom, state) => state.storage.put('eski-kopya', 1));
});

describe('the backup rooms/reset', () => {
  it('walks every page once with a cursor', async () => {
    const all = (await e.DB.prepare('SELECT id FROM pages ORDER BY id').all<{ id: string }>()).results.map((r) => r.id);
    let cursor: string | null = null;
    let total = 0;
    const seen: (string | null)[] = [];
    for (let calls = 0; calls < 20; calls++) {
      const res = await backupReset(cursor === null ? {} : { cursor });
      expect(res.status).toBe(200);
      const out = (await res.json()) as { done: boolean; cursor: string | null; reset: number };
      total += out.reset;
      seen.push(out.cursor);
      if (out.done) break;
      expect(out.reset).toBe(ROOM_RESET_BATCH);
      cursor = out.cursor;
    }
    expect(total).toBe(all.length);
    expect(new Set(seen.slice(0, -1)).size).toBe(seen.length - 1);
    for (const id of pages) expect(await stored(id), id).toEqual([]);
  });

  it('the first call of either route runs resetAfterRewind; dropCache is gone', async () => {
    expect(await runInDurableObject(workspaceStub(), (inst: Workspace) => typeof (inst as unknown as { dropCache?: unknown }).dropCache)).toBe('undefined');
    await dirtyWorkspace();
    expect((await backupReset({ cursor: pages[0]! })).status).toBe(200);
    // With a cursor it is not the first call: the Workspace DO is left alone.
    expect(await formLog()).toBeGreaterThan(0);
    expect((await backupReset()).status).toBe(200);
    expect(await formLog()).toBe(0);
    // The owner's route does the same on its first call (maintenance on, as it requires).
    await dirtyWorkspace();
    expect((await send('POST', '/api/workspace/maintenance', owner, { on: true })).status).toBe(200);
    expect((await send('POST', '/api/workspace/rooms/reset', owner, { restart: true })).status).toBe(200);
    expect(await formLog()).toBe(0);
    for (let i = 0; i < 20; i++) if (((await (await send('POST', '/api/workspace/rooms/reset', owner)).json()) as { done: boolean }).done) break;
    expect((await send('POST', '/api/workspace/maintenance', owner, { on: false })).status).toBe(200);
  });

  it('the owner route and the backup route share one step: same batches, same cursors', async () => {
    expect((await send('POST', '/api/workspace/maintenance', owner, { on: true })).status).toBe(200);
    const walk = async (call: (cursor: string | null) => Promise<Response>) => {
      const out: { done: boolean; cursor: string | null; reset: number }[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 20; i++) {
        const step = (await (await call(cursor)).json()) as { done: boolean; cursor: string | null; reset: number };
        out.push(step);
        if (step.done) break;
        cursor = step.cursor;
      }
      return out;
    };
    const viaOwner = await walk((c) => send('POST', '/api/workspace/rooms/reset', owner, c === null ? { restart: true } : {}));
    const viaBackup = await walk((c) => backupReset(c === null ? {} : { cursor: c }));
    expect(viaBackup).toEqual(viaOwner);
    expect((await send('POST', '/api/workspace/maintenance', owner, { on: false })).status).toBe(200);
  });

  it('no key → 401; a bad cursor → 400', async () => {
    expect((await backupDoor('/api/backup/rooms/reset', { key: null, method: 'POST', body: '{}' })).status).toBe(401);
    expect((await backupReset({ cursor: 12 })).status).toBe(400);
  });

  it('a failed first step answers cursor "" (never null: that would rerun resetAfterRewind) and a retry with it resumes', async () => {
    const broken = {
      idFromName: (n: string) => e.PAGE_ROOM.idFromName(n),
      get: () => ({ purge: () => Promise.reject(new Error('room unreachable')) }),
    };
    const failed = (await (await backupDoor('/api/backup/rooms/reset', { method: 'POST', body: '{}', extraEnv: { PAGE_ROOM: broken, RESTORE_MODE: 'on' } })).json()) as { done: boolean; cursor: string | null; reset: number };
    expect(failed).toMatchObject({ done: false, cursor: '', reset: 0 });
    const retry = (await (await backupReset({ cursor: failed.cursor })).json()) as { done: boolean };
    expect(typeof retry.done).toBe('boolean');
  });
});
