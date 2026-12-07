import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { backupDoor } from './backup-door-helpers';
import { dbHelpers, ops, pid, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, send, type Who } from './helpers';
import { workspaceStub } from './import-helpers';

// Plan 9 Task 2 (P9-R63): after a D1 rewind the Workspace DO forgets what it learned from the moment
// that was rewound away: `POST /api/backup/workspace/reset` (and the first call of the rooms reset).

const e = env as unknown as Env;
let owner: Who;
let ts = '';
const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));
// A restore is open (RESTORE_MODE): the route refuses otherwise unless maintenance is on (P9-R88, backup-gates.test.ts).
const reset = () => backupDoor('/api/backup/workspace/reset', { method: 'POST', body: '{}', extraEnv: { RESTORE_MODE: 'on' } });
// The reset queues its jobs due now, and the test runtime fires the DO's real alarm, which would run them
// before the test reads them. The alarm waits while the owner's maintenance flag is on (Workspace.alarm),
// so each reset here runs with the flag on; afterEach turns it off again.
const setMaintenance = async (on: boolean) => expect((await send('POST', '/api/workspace/maintenance', owner, { on })).status).toBe(200);
const heldReset = async () => {
  await setMaintenance(true);
  return reset();
};
const TABLES = ['snapshot_due', 'snapshot_last', 'duplicate_log', 'import_log', 'form_log', 'move_cleanup'] as const;
const KEYS = ['pending_recompute', 'pending_recompute_tries', 'pending_recompute_at', 'purge_cleanup_tries', 'purge_cleanup_at'] as const;

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@yeniden-sar.test');
  ts = await createTeamspace(owner, 'Yeniden sar', 'open');
});

/** Fills every transient table and key of the Workspace DO with something from "the future of the rewind". */
async function dirty(dbId: string): Promise<void> {
  expect((await send('POST', `/api/databases/${dbId}/query`, owner, { page_size: 1, tz: 'Europe/Istanbul', locale: 'tr', week_start: 'monday' })).status).toBe(200);
  await runInDurableObject(workspaceStub(), async (inst: Workspace, state) => {
    const sql = state.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS snapshot_due (db_id TEXT PRIMARY KEY, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, actors TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS snapshot_last (db_id TEXT PRIMARY KEY, version INTEGER NOT NULL)');
    sql.exec(`INSERT OR REPLACE INTO snapshot_due VALUES ('d', 1, 2, '[]')`);
    sql.exec(`INSERT OR REPLACE INTO snapshot_last VALUES ('d', 9)`);
    sql.exec(`INSERT INTO duplicate_log (actor, at, rows) VALUES ('a', ${Date.now()}, 3)`);
    sql.exec(`INSERT INTO import_log (actor, at, rows) VALUES ('a', ${Date.now()}, 3)`);
    sql.exec(`INSERT INTO form_log (actor, at, rows) VALUES ('a', ${Date.now()}, 3)`);
    sql.exec(`INSERT OR REPLACE INTO move_cleanup (row_id, db, holders) VALUES ('m1', 'x', '[]')`);
    sql.exec(`INSERT OR REPLACE INTO purge_cleanup (row_id, db) VALUES ('stale-row', 'stale-db')`);
    for (const k of KEYS) await state.storage.put(k, k.endsWith('tries') || k.endsWith('_at') ? 3 : ['stale-db']);
    await state.storage.put('backfill_kick', 'kept');
    inst.sqlSent.remember(['t:1:1']);
  });
}
const snapshotOf = () =>
  runInDurableObject(workspaceStub(), async (inst: Workspace, state) => {
    const sql = state.storage.sql;
    const counts = Object.fromEntries(TABLES.map((t) => [t, sql.exec(`SELECT COUNT(*) AS n FROM ${t}`).one().n as number]));
    const keys = Object.fromEntries(await Promise.all([...KEYS, 'backfill_kick', 'backfill_at'].map(async (k) => [k, (await state.storage.get(k)) ?? null])));
    return {
      counts, keys, cached: [...inst.cache.all()].length, sent: inst.sqlSent.has('t:1:1'),
      cleanup: sql.exec<{ row_id: string; db: string }>('SELECT row_id, db FROM purge_cleanup ORDER BY row_id').toArray(),
    };
  });

describe('Workspace.resetAfterRewind', () => {
  afterEach(() => setMaintenance(false));

  it('clears snapshot_due, snapshot_last, duplicate_log, import_log, form_log, move_cleanup and the five storage keys, evicts the cache, forgets SentKeys, keeps backfill_kick and restarts the backfill', async () => {
    const { id } = await newDb(owner, 'Yeniden sar tablosu');
    await dirty(id);
    // A backfill pass that is not done (as after a rewind to before it finished).
    await e.DB.prepare(`INSERT INTO meta (key, value) VALUES ('backfill', '0') ON CONFLICT (key) DO UPDATE SET value = '0'`).run();
    const before = await snapshotOf();
    expect(before.cached).toBeGreaterThan(0);
    expect(before.sent).toBe(true);
    const res = await heldReset();
    expect(res.status).toBe(200);
    const after = await snapshotOf();
    for (const t of TABLES) expect(after.counts[t], t).toBe(0);
    // The two purge keys are gone; the three recompute keys now hold the reconcile the reset queued (every database, tries 0).
    for (const k of ['purge_cleanup_tries', 'purge_cleanup_at']) expect(after.keys[k], k).toBeNull();
    expect(after.keys.pending_recompute).not.toContain('stale-db');
    expect(after.keys.pending_recompute).toContain(id);
    expect(after.keys.pending_recompute_tries).toBe(0);
    expect(after.keys.backfill_kick).toBe('kept');
    expect(after.keys.backfill_at).not.toBeNull();
    expect(after.cached).toBe(0);
    expect(after.sent).toBe(false);
    // Stop the backfill this test started: it would step over the file's pages in later tests.
    await runInDurableObject(workspaceStub(), (_i: Workspace, state) => state.storage.delete(['backfill_at', 'backfill_tries']));
    await e.DB.prepare(`UPDATE meta SET value = 'done' WHERE key = 'backfill'`).run();
  });

  it('it answers cleanup, moves_dropped and databases', async () => {
    const { id } = await newDb(owner, 'Yanıt tablosu');
    await dirty(id);
    const out = (await (await heldReset()).json()) as { cleanup: number; moves_dropped: number; databases: number };
    expect(out).toMatchObject({ cleanup: 0, moves_dropped: 1 });
    expect(out.databases).toBe(await e.DB.prepare('SELECT COUNT(*) AS n FROM databases').first<number>('n'));
  });

  it('reset rebuilds purge_cleanup only for purged rows still referenced by a relation', async () => {
    const { id: db } = await newDb(owner, 'İlişkili');
    const schema = await ops(owner, db, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: db } } }]);
    const [holder, kept, free] = await rows<{ id: string }>(owner, db, [{ title: 'tutan' }, { title: 'bağlı' }, { title: 'serbest' }]);
    expect((await send('PATCH', `/api/pages/${holder!.id}/properties`, owner, { values: { [pid(schema, 'Bağ')]: [kept!.id] } })).status).toBe(200);
    // Both were deleted for good before the rewound moment (tombstones), but only one is still named by a relation.
    await e.DB.batch([
      e.DB.prepare('DELETE FROM pages WHERE id IN (?1, ?2)').bind(kept!.id, free!.id),
      e.DB.prepare('INSERT INTO purged_rows (row_id, database_id, purged_at) VALUES (?1, ?3, 1), (?2, ?3, 1)').bind(kept!.id, free!.id, db),
    ]);
    await dirty(db);
    const out = (await (await heldReset()).json()) as { cleanup: number };
    expect(out.cleanup).toBe(1);
    expect((await snapshotOf()).cleanup).toEqual([{ row_id: kept!.id, db }]);
  });

  it('reset queues a reconcile that writes only changed computed values', async () => {
    const { id } = await newDb(owner, 'Hesaplı tablo');
    await rows(owner, id, [{ title: 'bir' }, { title: 'iki' }]);
    await dirty(id);
    const versions = async () => (await e.DB.prepare('SELECT page_id, version FROM databases ORDER BY page_id').all()).results;
    const before = await versions();
    const out = (await (await heldReset()).json()) as { databases: number };
    const pending = await runInDurableObject(workspaceStub(), async (_i: Workspace, state) => ((await state.storage.get<string[]>('pending_recompute')) ?? []));
    expect(pending.length).toBe(out.databases);
    expect(pending).toContain(id);
    // The alarm (maintenance off) runs the full reconcile: nothing drifted, so no database version moves.
    await setMaintenance(false);
    await runInDurableObject(workspaceStub(), async (inst: Workspace, state) => {
      await state.storage.put('pending_recompute_at', 1);
      await inst.alarm();
      expect(await state.storage.get('pending_recompute')).toBeUndefined();
    });
    expect(await versions()).toEqual(before);
  });

  it('no key → 401', async () => {
    expect((await backupDoor('/api/backup/workspace/reset', { key: null, method: 'POST', body: '{}' })).status).toBe(401);
  });
});
