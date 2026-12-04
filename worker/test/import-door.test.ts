import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { readBlocks, writeBlocks, type Block } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import worker from '../src/index';
import type { Env } from '../src/env';
import { IMPORT_KEY_DAYS } from '../src/import/door';
import type { PageRoom } from '../src/rooms/page-room';
import { json } from './db-helpers';
import { bootstrapOwner, mintToken, newUser, ORIGIN, send, sha256Hex, type Who } from './helpers';
import { codeOf, importFixture, LOCKED, workspaceStub, type ImportFixture } from './import-helpers';
import { connectRoom, until, type RoomClient } from './room-client';

// The import door (Plan 8 Task 1, spec §11, P8-R3, F7, F8): one run, opened by the owner's web
// session with a key shown once; the key reaches only /api/import and only the run's items; close
// unlocks D1, the Workspace DO cache and open rooms, and moves the change-log epoch.

const e = env as unknown as Env;
let owner: Who;
let member: Who;
let run: string;
let key: string;
let fx: ImportFixture;

const withKey = (method: string, path: string, k = key, body?: unknown) => send(method, path, null, body, { authorization: `Bearer ${k}` });

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@tasima.test');
  member = await newUser(owner, 'uye@tasima.test', 'member');
});

describe('runs and keys (in order: one run, then closed for good)', () => {
  it('the owner’s web session opens a run and gets an eri_ key once', async () => {
    const res = await send('POST', '/api/import/runs', owner, {});
    expect(res.status, await res.clone().text()).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const out = await json(res);
    expect(out.run).toMatchObject({ state: 'open' });
    expect(out.key).toMatch(/^eri_[A-Za-z0-9_-]{43}$/);
    expect(out.key_expires_at - Date.now()).toBeGreaterThan((IMPORT_KEY_DAYS - 1) * 86_400_000);
    run = out.run.id;
    key = out.key;
    const stored = await e.DB.prepare('SELECT * FROM import_keys WHERE run_id = ?').bind(run).all<Record<string, unknown>>();
    expect(stored.results).toHaveLength(1);
    expect(stored.results[0]!.key_hash).toBe(await sha256Hex(key));
    expect(JSON.stringify(stored.results)).not.toContain(key.slice(4));
    // The status never shows a key.
    const status = await send('GET', '/api/import/status', owner);
    expect(await status.text()).not.toContain(key.slice(4));
  });

  it('an agent token, a member and a second open → 403 import_session_required, 403 forbidden, 409 import_open', async () => {
    const token = await mintToken(owner);
    expect(await codeOf(await send('POST', '/api/import/runs', null, {}, { authorization: `Bearer ${token}` }))).toEqual({ status: 403, code: 'import_session_required' });
    expect(await codeOf(await send('POST', '/api/import/runs', member, {}))).toEqual({ status: 403, code: 'forbidden' });
    const again = await send('POST', '/api/import/runs', owner, {});
    expect(again.status).toBe(409);
    const body = await json(again);
    expect(body).toMatchObject({ code: 'import_open', run: { id: run, state: 'open' } });
    expect(await codeOf(await send('POST', `/api/import/runs/${run}/keys`, member, {}))).toEqual({ status: 403, code: 'forbidden' });
    expect(await codeOf(await send('POST', `/api/import/runs/${run}/close`, member, {}))).toEqual({ status: 403, code: 'forbidden' });
  });

  it('the import key works only on /api/import', async () => {
    expect((await withKey('GET', '/api/tree')).status).toBe(401);
    expect((await withKey('GET', `/api/import/status`)).status).toBe(200);
    // …and the data routes take nothing else: a session, an ern_ token or an OAuth bearer.
    const token = await mintToken(owner);
    for (const res of [
      await send('GET', '/api/import/manifest', owner),
      await send('GET', '/api/import/manifest', null, undefined, { authorization: `Bearer ${token}` }),
      await send('GET', '/api/import/manifest', null, undefined, { authorization: `Bearer ${owner.id}:grant:secret` }),
    ]) expect(await codeOf(res)).toEqual({ status: 401, code: 'import_key_invalid' });
  });

  it('builds the fixture: what the run made (P, D, R) next to ordinary content (Q, E, S)', async () => {
    fx = await importFixture(owner, 'Takım', { run });
    const status = await json(await withKey('GET', '/api/import/status'));
    expect(status).toMatchObject({ run: { id: run, state: 'open' }, counts: { pages: 1, databases: 1, rows: 1, users: 0 }, locked_pages: 3 });
  });

  it('values of an ordinary database → 404; manifest never lists it', async () => {
    expect(await codeOf(await withKey('GET', `/api/import/values/${fx.E}`))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await codeOf(await withKey('POST', `/api/import/settle/${fx.E}`, key, {}))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await codeOf(await withKey('GET', `/api/import/values/${fx.Q}`))).toEqual({ status: 404, code: 'page_not_found' });
    const values = await withKey('GET', `/api/import/values/${fx.D}`);
    expect(values.status).toBe(200);
    expect((await json(values)).rows.map((r: { id: string }) => r.id)).toEqual([fx.R]);
    const manifest = await json(await withKey('GET', '/api/import/manifest'));
    const ids = manifest.items.map((i: { target_id: string }) => i.target_id);
    expect(ids.sort()).toEqual([fx.P, fx.D, fx.R].sort());
    expect(JSON.stringify(manifest)).not.toContain(fx.E);
  });

  it('a revoked, an expired and a closed-run key → 401 import_key_invalid', async () => {
    const res = await send('POST', `/api/import/runs/${run}/keys`, owner, {});
    expect(res.status).toBe(201);
    const fresh = (await json(res)).key as string;
    expect(await codeOf(await withKey('GET', '/api/import/status', key))).toEqual({ status: 401, code: 'import_key_invalid' });
    expect((await withKey('GET', '/api/import/status', fresh)).status).toBe(200);
    key = fresh;
    // Expired: the clock 15 days on (the key lives IMPORT_KEY_DAYS = 14).
    const hash = await sha256Hex(key);
    const { expires_at: expiresAt } = (await e.DB.prepare('SELECT expires_at FROM import_keys WHERE key_hash = ?').bind(hash).first<{ expires_at: number }>())!;
    await e.DB.prepare('UPDATE import_keys SET expires_at = ?1 WHERE key_hash = ?2').bind(expiresAt - 15 * 86_400_000, hash).run();
    expect(await codeOf(await withKey('GET', '/api/import/status'))).toEqual({ status: 401, code: 'import_key_invalid' });
    await e.DB.prepare('UPDATE import_keys SET expires_at = ?1 WHERE key_hash = ?2').bind(expiresAt, hash).run();
    expect((await withKey('GET', '/api/import/status')).status).toBe(200);
    // A disabled owner's key stops working too.
    await e.DB.prepare('UPDATE users SET disabled_at = 1 WHERE id = ?').bind(owner.id).run();
    expect(await codeOf(await withKey('GET', '/api/import/status'))).toEqual({ status: 401, code: 'import_key_invalid' });
    await e.DB.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').bind(owner.id).run();
    // A malformed or unknown key.
    expect(await codeOf(await withKey('GET', '/api/import/status', `eri_${'x'.repeat(43)}`))).toEqual({ status: 401, code: 'import_key_invalid' });
  });

  it('a key belongs to the run: it works while any owner is enabled, and another owner may mint one after the opener stepped down (P8-R75)', async () => {
    const second = await newUser(owner, 'ikinci@tasima.test', 'owner');
    await e.DB.prepare(`UPDATE users SET role = 'member' WHERE id = ?`).bind(owner.id).run();
    // The opener is no owner now: the run's key still works for the run, and the other owner mints a new one.
    expect((await withKey('GET', '/api/import/status')).status).toBe(200);
    const res = await send('POST', `/api/import/runs/${run}/keys`, second, {});
    expect(res.status).toBe(201);
    key = (await json(res)).key as string;
    expect((await withKey('GET', '/api/import/manifest')).status).toBe(200);
    // No enabled owner at all: every key stops.
    await e.DB.prepare(`UPDATE users SET disabled_at = 1 WHERE id = ?`).bind(second.id).run();
    expect(await codeOf(await withKey('GET', '/api/import/status'))).toEqual({ status: 401, code: 'import_key_invalid' });
    await e.DB.batch([
      e.DB.prepare(`UPDATE users SET disabled_at = NULL WHERE id = ?`).bind(second.id),
      e.DB.prepare(`UPDATE users SET role = 'owner' WHERE id = ?`).bind(owner.id),
    ]);
    expect((await withKey('GET', '/api/import/status')).status).toBe(200);
  });

  it('a key’s last use is written at most once a minute', async () => {
    const hash = await sha256Hex(key);
    const lastUsed = async () => (await e.DB.prepare('SELECT last_used_at FROM import_keys WHERE key_hash = ?').bind(hash).first<number | null>('last_used_at'));
    await e.DB.prepare('UPDATE import_keys SET last_used_at = NULL WHERE key_hash = ?').bind(hash).run();
    expect((await withKey('GET', '/api/import/manifest')).status).toBe(200);
    const first = await lastUsed();
    expect(first).toBeGreaterThan(0);
    expect((await withKey('GET', '/api/import/manifest')).status).toBe(200);
    expect(await lastUsed()).toBe(first);
    await e.DB.prepare('UPDATE import_keys SET last_used_at = ?1 WHERE key_hash = ?2').bind(first! - 61_000, hash).run();
    expect((await withKey('GET', '/api/import/manifest')).status).toBe(200);
    expect(await lastUsed()).toBeGreaterThan(first! - 61_000);
  });
});

/** POST /api/import/runs/:id/close through the Worker with a D1 whose batches fail when they move the change-log epoch. */
async function closeWithEpochFailure(id: string): Promise<Response> {
  const epoch = new WeakSet<object>();
  const failing = new Proxy(e.DB, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!/UPDATE meta SET value = \?1 WHERE key = 'epoch'/.test(sql)) return stmt;
          const bind = stmt.bind.bind(stmt);
          return Object.assign(stmt, { bind: (...v: unknown[]) => { const b = bind(...v); epoch.add(b); return b; } });
        };
      }
      if (prop === 'batch') {
        return (stmts: D1PreparedStatement[]) => (stmts.some((x) => epoch.has(x)) ? Promise.reject(new Error('D1 unavailable (test)')) : target.batch(stmts));
      }
      const v = Reflect.get(target, prop);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${ORIGIN}/api/import/runs/${id}/close`, { method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/json' }, body: '{}' }),
    { ...env, DB: failing } as never,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

describe('close (F8)', () => {
  let room: RoomClient;

  it('close unlocks D1, a warm DO and an open room; writes one baseline version per imported database and none before; bumps the epoch', async () => {
    // Before: the DO is warm with D (a read), a room is open on P, the lock holds everywhere.
    expect((await send('POST', `/api/databases/${fx.D}/query`, owner, {})).status).toBe(200);
    expect(await codeOf(await send('PATCH', `/api/pages/${fx.R}/properties`, owner, { values: { [fx.puan]: 1 } }))).toEqual(LOCKED);
    room = await connectRoom(fx.P, { cookie: owner.cookie });
    await room.synced;
    const versionsOf = async () => (await e.DB.prepare(`SELECT COUNT(*) AS n FROM history WHERE format = 'database' AND page_id = ?`).bind(fx.D).first<number>('n')) ?? 0;
    // None before: observed, nothing deleted (the import writes no version history while it runs, F9).
    expect(await versionsOf()).toBe(0);
    const epochBefore = (await json(await send('GET', '/api/changes?since=0', owner))).epoch;
    const seqBefore = (await e.DB.prepare(`SELECT MAX(seq) AS s FROM changes`).first<number>('s')) ?? 0;
    const roomsEpoch = async () => (await e.DB.prepare(`SELECT value FROM meta WHERE key = 'rooms_epoch'`).first<string>('value'))!;
    const roomsBefore = await roomsEpoch();
    const stateOf = async () => e.DB.prepare('SELECT state FROM import_runs WHERE id = ?').bind(run).first<string>('state');

    // 1. The Workspace DO step fails: 500; the run is 'closing' (D1 unlocked, keys revoked), nothing else done.
    await runInDurableObject(workspaceStub(), (inst: Workspace) => {
      inst.importCloseFailures = 1;
    });
    const failed = await send('POST', `/api/import/runs/${run}/close`, owner, {});
    expect(failed.status).toBe(500);
    expect(await stateOf()).toBe('closing');
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE import_run IS NOT NULL').first('n')).toBe(0);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM import_keys WHERE run_id = ? AND revoked_at IS NULL').bind(run).first('n')).toBe(0);
    expect(await versionsOf()).toBe(0);
    expect((await json(await send('GET', '/api/changes?since=0', owner))).epoch).toBe(epochBefore);
    expect(await roomsEpoch()).toBe(roomsBefore);
    expect(await json(await send('GET', '/api/import/status', owner))).toMatchObject({ run: { id: run, state: 'closing' } });
    // A closing run is neither re-opened nor re-keyed.
    expect(await codeOf(await send('POST', `/api/import/runs/${run}/keys`, owner, {}))).toEqual({ status: 409, code: 'import_closed' });

    // 2. The retry gets past the DO (its baseline written once) and fails on the epoch: still 'closing'.
    const epochFailed = await closeWithEpochFailure(run);
    expect(epochFailed.status).toBe(500);
    expect(await stateOf()).toBe('closing');
    expect(await versionsOf()).toBe(1);
    expect((await json(await send('GET', '/api/changes?since=0', owner))).epoch).toBe(epochBefore);
    // The rooms epoch moves in the same batch as the change-log epoch: a failed batch bumped neither.
    expect(await roomsEpoch()).toBe(roomsBefore);

    // 3. The last retry finishes: the epoch moves and the run is closed, still one baseline version.
    const res = await send('POST', `/api/import/runs/${run}/close`, owner, {});
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await json(res)).toMatchObject({ run: { id: run, state: 'closed' }, databases: 1 });
    expect(await stateOf()).toBe('closed');
    // Close bumps the rooms epoch (P8-R86), once, whatever the retries before it did; a closed run answers 409 and bumps nothing.
    // A fresh random value, never `+1` (Plan 9 pre-flight F2, P9-R57).
    const roomsAfter = await roomsEpoch();
    expect(roomsAfter).toMatch(/^[0-9a-f]{16}$/);
    expect(roomsAfter).not.toBe(roomsBefore);
    expect((await send('POST', `/api/import/runs/${run}/close`, owner, {})).status).toBe(409);
    expect(await roomsEpoch()).toBe(roomsAfter);

    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE import_run IS NOT NULL').first('n')).toBe(0);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM import_keys WHERE run_id = ? AND revoked_at IS NULL').bind(run).first('n')).toBe(0);
    expect((await json(await send('GET', '/api/changes?since=0', owner))).epoch).not.toBe(epochBefore);
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM changes WHERE seq > ? AND kind = 'workspace'`).bind(seqBefore).first('n')).toBe(0);
    expect(await versionsOf()).toBe(1);

    // D1: the formerly imported page takes a title.
    expect((await send('PATCH', `/api/pages/${fx.P}`, owner, { title: 'Artık bizim' })).status).toBe(200);
    // The warm DO: a value on R at once.
    expect((await send('PATCH', `/api/pages/${fx.R}/properties`, owner, { values: { [fx.puan]: 2 } })).status).toBe(200);
    // The room: writable after its next access recheck (ROOM_RECHECK_MS; shortened here).
    await runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(fx.P)), (inst: PageRoom) => {
      inst.recheckMs = 0;
    });
    room.sendAwareness({ user: { name: 'Sahip' } });
    await room.roundTrip();
    const p: Block = { id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: 'Taşıma bitti', styles: {} }], children: [] };
    writeBlocks(room.doc, [p], 'append');
    const roomText = () =>
      runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(fx.P)), (inst: PageRoom) => JSON.stringify(readBlocks(inst.document)));
    await until(async () => (await roomText()).includes('Taşıma bitti'), 3000, 'the room edit after close');
    room.close();
  });

  it('a closed run blocks a new one → 409 import_closed; its keys and routes are closed too', async () => {
    expect(await codeOf(await send('POST', '/api/import/runs', owner, {}))).toEqual({ status: 409, code: 'import_closed' });
    expect(await codeOf(await send('POST', `/api/import/runs/${run}/keys`, owner, {}))).toEqual({ status: 409, code: 'import_closed' });
    expect(await codeOf(await send('POST', `/api/import/runs/${run}/close`, owner, {}))).toEqual({ status: 409, code: 'import_closed' });
    expect(await codeOf(await withKey('GET', '/api/import/manifest'))).toEqual({ status: 401, code: 'import_key_invalid' });
    const status = await json(await send('GET', '/api/import/status', owner));
    expect(status).toMatchObject({ run: { id: run, state: 'closed' }, locked_pages: 0 });
  });
});
