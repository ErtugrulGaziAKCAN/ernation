import { env, runInDurableObject } from 'cloudflare:test';
import { readBlocks, writeBlocks, type Block } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { IMPORT_KEY_DAYS } from '../src/import/door';
import type { PageRoom } from '../src/rooms/page-room';
import { json } from './db-helpers';
import { bootstrapOwner, mintToken, newUser, send, sha256Hex, type Who } from './helpers';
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
    // The import writes no version history while it runs (F9).
    await e.DB.prepare(`DELETE FROM history WHERE format = 'database'`).run();
    await runInDurableObject(workspaceStub(), (inst: Workspace) => {
      const sql = (inst as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      sql.exec('DELETE FROM snapshot_due');
      sql.exec('DELETE FROM snapshot_last');
    });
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
});

describe('close (F8)', () => {
  let room: RoomClient;

  it('close unlocks D1, a warm DO and an open room; writes one baseline version per imported database and none before; bumps the epoch', async () => {
    // Before: the DO is warm with D (a read), a room is open on P, the lock holds everywhere.
    expect((await send('POST', `/api/databases/${fx.D}/query`, owner, {})).status).toBe(200);
    expect(await codeOf(await send('PATCH', `/api/pages/${fx.R}/properties`, owner, { values: { [fx.puan]: 1 } }))).toEqual(LOCKED);
    room = await connectRoom(fx.P, { cookie: owner.cookie });
    await room.synced;
    const versionsOf = async () => (await e.DB.prepare(`SELECT COUNT(*) AS n FROM history WHERE format = 'database' AND page_id = ?`).bind(fx.D).first<number>('n')) ?? 0;
    expect(await versionsOf()).toBe(0);
    const epochBefore = (await json(await send('GET', '/api/changes?since=0', owner))).epoch;
    const seqBefore = (await e.DB.prepare(`SELECT MAX(seq) AS s FROM changes`).first<number>('s')) ?? 0;

    const res = await send('POST', `/api/import/runs/${run}/close`, owner, {});
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await json(res)).toMatchObject({ run: { id: run, state: 'closed' }, pages: 3, databases: 1, versions: 1 });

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
