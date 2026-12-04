import { env, runInDurableObject } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import type { PageRoom } from '../src/rooms/page-room';
import { backupDoor } from './backup-door-helpers';
import { bootstrapOwner, createTeamspace, insertPage, send, type Who } from './helpers';

// Plan 9 final review fixes: the destructive backup-key routes need maintenance or an open restore (P9-R88), an
// empty room state is no restore (P9-R89), and the catalog names each foreign key column by column and an open
// restore (P9-R85, P9-R86).

const e = env as unknown as Env;
const ON = { RESTORE_MODE: 'on' };
let owner: Who;
let page: string;
const json = async <T = Record<string, unknown>>(res: Response) => (await res.json()) as T;
const room = (id: string) => e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(id));

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@kapilar.test');
  const ts = await createTeamspace(owner, 'Kapılar', 'open');
  page = await insertPage({ title: 'Kapı', createdBy: owner.id, teamspace: ts });
});

describe('destructive backup-key routes (P9-R88)', () => {
  const routes = ['/api/backup/rooms/reset', '/api/backup/workspace/reset'];

  it('with maintenance off and no restore open → 409 maintenance_required, and no room is touched', async () => {
    await runInDurableObject(room(page), async (_i: PageRoom, state) => state.storage.put('kalsin', 1));
    for (const path of routes) {
      const res = await backupDoor(path, { method: 'POST', body: '{}' });
      expect(res.status, path).toBe(409);
      expect((await json<{ code: string }>(res)).code, path).toBe('maintenance_required');
    }
    expect(await runInDurableObject(room(page), async (_i: PageRoom, state) => state.storage.get('kalsin'))).toBe(1);
  });

  it('with the owner’s maintenance flag on, or RESTORE_MODE on, they work', async () => {
    expect((await send('POST', '/api/workspace/maintenance', owner, { on: true })).status).toBe(200);
    try {
      for (const path of routes) expect((await backupDoor(path, { method: 'POST', body: '{}' })).status, path).toBe(200);
    } finally {
      expect((await send('POST', '/api/workspace/maintenance', owner, { on: false })).status).toBe(200);
    }
    for (const path of routes) expect((await backupDoor(path, { method: 'POST', body: '{}', extraEnv: ON })).status, path).toBe(200);
  });
});

describe('an empty room state (P9-R89)', () => {
  it('PUT /restore/rooms/:id/state with 0 bytes is skipped: 200, the room stays empty and can still take a state', async () => {
    const res = await backupDoor(`/api/backup/restore/rooms/${page}/state?size=0`, { method: 'PUT', body: new Uint8Array(), extraEnv: ON });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ ok: true, skipped: true });
    const after = await backupDoor(`/api/backup/restore/rooms/${page}/state?size=2`, { method: 'PUT', body: new Uint8Array([0, 0]), extraEnv: ON });
    expect(after.status).toBe(200);
  });
});

describe('the catalog (P9-R85, P9-R86)', () => {
  type Ref = { table: string; columns: string[]; parent: string; parent_columns: string[] };
  type Catalog = { tables: { name: string; references: Ref[] }[]; restoring: { manifest: string | null } | null };
  const catalog = async (extraEnv?: Record<string, unknown>) => json<Catalog>(await backupDoor('/api/backup/catalog', extraEnv ? { extraEnv } : {}));

  it('lists each foreign key column by column', async () => {
    const c = await catalog();
    const favorites = c.tables.find((t) => t.name === 'favorites')!.references;
    expect([...favorites].sort((a, b) => (a.parent < b.parent ? -1 : 1))).toEqual([
      { table: 'favorites', columns: ['page_id'], parent: 'pages', parent_columns: ['id'] },
      { table: 'favorites', columns: ['user_id'], parent: 'users', parent_columns: ['id'] },
    ]);
    expect(c.tables.find((t) => t.name === 'pages')!.references).toEqual([]);
  });

  it('restoring: null normally, set under RESTORE_MODE, and names the night of an open restore', async () => {
    expect((await catalog()).restoring).toBeNull();
    expect((await catalog(ON)).restoring).toEqual({ manifest: null });
    await e.DB.batch([e.DB.prepare('CREATE TABLE _restore_state (k TEXT PRIMARY KEY, v TEXT)'), e.DB.prepare(`INSERT INTO _restore_state (k, v) VALUES ('manifest', 'gece-2026-12-07')`)]);
    try {
      expect((await catalog()).restoring).toEqual({ manifest: 'gece-2026-12-07' });
    } finally {
      await e.DB.prepare('DROP TABLE _restore_state').run();
    }
  });
});
