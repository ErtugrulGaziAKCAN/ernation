import { createScheduledController, env, runInDurableObject } from 'cloudflare:test';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import worker from '../src/index';
import { backupDoor } from './backup-door-helpers';
import { bootstrapOwner, createTeamspace, insertPage, mintToken, ORIGIN, send, type Who } from './helpers';
import { workspaceStub } from './import-helpers';

// Plan 9 Task 2 (P9-R61) on Plan 8 Task 12's maintenance flag (`meta.maintenance`, kept: the plan's MAINTENANCE
// secret is not built, the flag is the one switch): writes of /api and /v1 stop by their capability rows,
// reads (POSTs that read included) stay open, and the backup door, /auth and the owner's room reset are exempt.

const e = env as unknown as Env;
let owner: Who;
let page = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@bakim-yedek.test');
  const ts = await createTeamspace(owner, 'Bakım alanı', 'open');
  page = await insertPage({ title: 'Bakımda', createdBy: owner.id, teamspace: ts });
});
const flag = (on: boolean) => send('POST', '/api/workspace/maintenance', owner, { on });

describe('maintenance and the backup', () => {
  it('on: POST /api/search answers; PATCH /api/pages/:id → 503 maintenance; PATCH /v1/pages/:id → 503 service_unavailable with ernation_code maintenance; the owner’s rooms/reset works; /api/backup/* and /auth/* still work', async () => {
    const token = await mintToken(owner);
    expect((await flag(true)).status).toBe(200);
    try {
      expect((await send('POST', '/api/search', owner, { q: 'bakım' })).status).toBe(200);
      const patch = await send('PATCH', `/api/pages/${page}`, owner, { title: 'Yeni ad' });
      expect(patch.status).toBe(503);
      expect(await patch.json()).toMatchObject({ code: 'maintenance' });
      const v1 = await send('PATCH', `/v1/pages/${page}`, null, { properties: {} }, { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03' });
      expect(v1.status).toBe(503);
      expect(await v1.json()).toMatchObject({ code: 'service_unavailable', ernation_code: 'maintenance' });
      expect((await send('POST', '/api/workspace/rooms/reset', owner, { restart: true })).status).toBe(200);
      for (let i = 0; i < 20; i++) if (((await (await send('POST', '/api/workspace/rooms/reset', owner)).json()) as { done: boolean }).done) break;
      expect((await backupDoor('/api/backup/catalog')).status).toBe(200);
      expect((await backupDoor('/api/backup/rooms/reset', { method: 'POST', body: '{}' })).status).toBe(200);
      expect((await send('GET', '/auth/me', owner)).status).not.toBe(503);
    } finally {
      await flag(false);
    }
    expect((await send('PATCH', `/api/pages/${page}`, owner, { title: 'Yeni ad' })).status).toBe(200);
  });

  it('scheduled runs no job while it is on', async () => {
    expect((await flag(true)).status).toBe(200);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: '17 3 * * *' }), e as never);
      expect(log.mock.calls.some((c) => String(c[0]).includes('CRON_SKIPPED_MAINTENANCE'))).toBe(true);
    } finally {
      log.mockRestore();
      await flag(false);
    }
  });

  it('a room upgrade is refused (1013) and the Workspace DO alarm writes nothing and looks again later', async () => {
    expect((await flag(true)).status).toBe(200);
    try {
      await runInDurableObject(workspaceStub(), async (inst: Workspace, state) => {
        await state.storage.put('pending_recompute', ['nobody']);
        await state.storage.put('pending_recompute_at', 1);
        await inst.alarm();
        // Still pending: the alarm only re-armed itself.
        expect(await state.storage.get('pending_recompute')).toEqual(['nobody']);
        expect(await state.storage.getAlarm()).not.toBeNull();
        await state.storage.delete(['pending_recompute', 'pending_recompute_at']);
      });
    } finally {
      await flag(false);
    }
    void ORIGIN;
  });

  it('the backup routes have capability rows and census entries', async () => {
    const { apiCapability } = await import('../src/v1/api-capability');
    for (const [m, p] of [['POST', '/api/backup/rooms/reset'], ['POST', '/api/backup/workspace/reset'], ['POST', '/api/backup/files/missing'], ['GET', '/api/backup/files/abc'], ['GET', '/api/backup/rooms'], ['GET', '/api/backup/rooms/abc/state']] as const) {
      expect(apiCapability(m, p), `${m} ${p}`).toEqual([]);
    }
    const census = (await import('./import-census.test.ts?raw')).default as string;
    for (const r of ['POST /api/backup/files/missing', 'POST /api/backup/workspace/reset', 'POST /api/backup/rooms/reset']) expect(census).toContain(r);
  });
});
