import { createExecutionContext, env, runInDurableObject, SELF, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import type { PageRoom } from '../src/rooms/page-room';
import { json } from './db-helpers';
import { bootstrapOwner, mintToken, newUser, ORIGIN, send, type Who } from './helpers';
import { codeOf, importFixture, stampImported, uploadText, workspaceStub, type ImportFixture } from './import-helpers';
import { countingEnv } from './helpers';
import type { Workspace } from '../src/databases/workspace-do';
import { connectRoom, until } from './room-client';

// Throwing an open import run away before close (Plan 8 Task 12, P8-R97): the owner's web session
// only; every page, database and row the run made goes for good through the trash purge's own
// statements (rooms and file chunks drained), in calls the owner repeats until `done`; then the run's
// items go, both epochs move and the run is 'discarded': never reopened, a new run may start.

const e = env as unknown as Env;
let owner: Who;
let member: Who;
let fx: ImportFixture;
let key = '';
/** A database of the run that nothing relates to: no cleanup reads it, so only `forget` evicts it. */
let lone = '';
/** Pages one call deletes here (IMPORT_DISCARD_BATCH below), and rows the run made besides R: several calls delete. */
const BATCH = 60;
const EXTRA = 100;

const meta = async (k: string) => e.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(k).first<string>('value');
const count = async (sql: string, ...binds: unknown[]) => (await e.DB.prepare(sql).bind(...binds).first<number>('n'))!;
/** Subrequests (D1 calls, room, Files and Workspace DO calls) each discard call made. */
const subrequests: number[] = [];

/** The discard through the real Worker with a small batch (IMPORT_DISCARD_BATCH), its subrequests counted. */
async function discard(who: Who | null, run: string, headers: Record<string, string> = {}): Promise<Response> {
  const { counted, n } = countingEnv(e as never);
  let doCalls = 0;
  const WORKSPACE = new Proxy(e.WORKSPACE, {
    get(t, k) {
      if (k === 'get') {
        return (id: DurableObjectId) => {
          const stub = t.get(id) as unknown as Record<string, (...a: unknown[]) => unknown>;
          return new Proxy(stub, { get: (st, m) => (...a: unknown[]) => (doCalls++, st[m as string]!(...a)) });
        };
      }
      const v = Reflect.get(t, k);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${ORIGIN}/api/import/runs/${run}/discard`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, ...(who ? { cookie: who.cookie } : {}), ...headers },
      body: '{}',
    }),
    { ...counted, WORKSPACE, IMPORT_DISCARD_BATCH: String(BATCH) } as never,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  subrequests.push(n.d1 + n.rooms + n.files + doCalls);
  return res;
}

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@atma.test');
  member = await newUser(owner, 'uye@atma.test', 'member');
  const opened = await json(await send('POST', '/api/import/runs', owner, {}));
  key = opened.key;
  fx = await importFixture(owner, 'Atılacak', { run: opened.run.id, stamp: false });
  // A file on the imported page (uploaded before the run stamped it), and stored state in its room.
  await uploadText(owner, fx.P, 'notion.txt', 'notion dosyası');
  // An ordinary row's one-way relation into the run's row (made before the run locked it).
  expect((await send('PATCH', `/api/pages/${fx.S}/properties`, owner, { values: { [fx.tek]: [fx.R] } })).status).toBe(200);
  await stampImported(fx);
  lone = (await json(await send('POST', '/api/databases', owner, { parent: { kind: 'teamspace', id: fx.teamspace }, title: 'Yalnız', properties: [] }))).page.id;
  await e.DB.batch([
    e.DB.prepare('UPDATE pages SET import_run = ?2 WHERE id = ?1').bind(lone, fx.run),
    e.DB.prepare(`INSERT INTO import_items (source_id, kind, target_id, hash, run_id, at) VALUES (?1, 'database', ?2, 'h', ?3, 1)`).bind(`notion-${lone}`, lone, fx.run),
  ]);
  await e.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
     INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at, import_run)
     SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
            d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, 'Satır ' || i, 'satir ' || i, '', 'a0', ?3, 1, ?3, 2, ?4
     FROM n, pages d WHERE d.id = ?2`,
  ).bind(EXTRA, fx.D, owner.id, fx.run).run();
  await runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(fx.P)), async (_i: PageRoom, state) => {
    await state.storage.put('discard-probe', 1);
  });
});

describe('POST /api/import/runs/:id/discard', () => {
  it('needs the owner’s web session: a member, an access token and the import key are refused, nothing is deleted', async () => {
    expect(await codeOf(await discard(member, fx.run))).toEqual({ status: 403, code: 'forbidden' });
    const token = await mintToken(owner);
    expect(await codeOf(await discard(null, fx.run, { authorization: `Bearer ${token}` }))).toEqual({ status: 403, code: 'import_session_required' });
    expect((await discard(null, fx.run, { authorization: `Bearer ${key}` })).status).toBe(401);
    expect(await count('SELECT COUNT(*) AS n FROM pages WHERE import_run = ?1', fx.run)).toBe(EXTRA + 4);
    expect(await meta('rooms_epoch')).toBe('0');
  });

  it('deletes every page of the run in resumable calls, drains their rooms, keeps ordinary content, then moves both epochs and marks the run discarded', async () => {
    const epoch = await meta('epoch');
    // The Workspace DO holds the run's databases (a read loads them), so their eviction below means something.
    for (const d of [fx.D, lone]) {
      expect((await send('POST', `/api/databases/${d}/query`, owner, { page_size: 1, tz: 'Europe/Istanbul', locale: 'tr', week_start: 'monday' })).status).toBe(200);
      expect(await runInDurableObject(workspaceStub(), (inst: Workspace) => inst.cache.get(d) !== undefined)).toBe(true);
    }
    // The imported page's room is in memory with a socket: the drain's reset must end that instance.
    const open = await connectRoom(fx.P, { cookie: owner.cookie, query: '?epoch=new' });
    await open.synced;
    // The day's D1 budget for discards is spent (P8-R105): the call deletes nothing and says when it
    // may go on (00:00 UTC); nothing is restarted.
    const today = new Date().toISOString().slice(0, 10);
    await e.DB.prepare(`INSERT INTO meta (key, value) VALUES ('discard_day', ?1)`).bind(JSON.stringify({ day: today, read: 0, written: 60_000 })).run();
    const paused = (await (await discard(owner, fx.run)).json()) as { done: boolean; paused?: boolean; resume_at?: number; deleted: number; drained: number; pages_left: number };
    const midnight = new Date(`${today}T00:00:00Z`).getTime() + 86_400_000;
    expect(paused).toMatchObject({ done: false, paused: true, resume_at: midnight, deleted: 0, drained: 0, pages_left: EXTRA + 4 });
    expect(await count('SELECT COUNT(*) AS n FROM pages WHERE import_run = ?1', fx.run)).toBe(EXTRA + 4);
    // The next UTC day: it goes on, and every call adds its rows to that day's tally.
    await e.DB.prepare(`UPDATE meta SET value = ?1 WHERE key = 'discard_day'`).bind(JSON.stringify({ day: '2000-01-01', read: 0, written: 99_999 })).run();
    const calls: { done: boolean; pages_left: number; rooms_left: number }[] = [];
    for (let i = 0; i < 30; i++) {
      const res = await discard(owner, fx.run);
      expect(res.status, await res.clone().text()).toBe(200);
      const out = (await res.json()) as { done: boolean; pages_left: number; rooms_left: number; run?: { state: string } };
      calls.push(out);
      if (out.done) {
        expect(out.run).toEqual({ id: fx.run, state: 'discarded' });
        break;
      }
    }
    expect(calls.length).toBeGreaterThan(1);
    const tally = JSON.parse((await meta('discard_day'))!) as { day: string; read: number; written: number };
    expect(tally.day).toBe(today);
    expect(tally.written).toBeGreaterThan(EXTRA);
    expect(tally.read).toBeGreaterThan(0);
    expect(calls[0]!.pages_left).toBeGreaterThan(0);
    expect(calls.at(-1)).toMatchObject({ done: true, pages_left: 0, rooms_left: 0 });
    // The run's pages, files, items and queue entries are gone; the ordinary ones stay.
    for (const id of [fx.P, fx.D, fx.R]) expect(await count('SELECT COUNT(*) AS n FROM pages WHERE id = ?1', id)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM pages WHERE import_run = ?1', fx.run)).toBe(0);
    for (const id of [fx.Q, fx.E, fx.S]) expect(await count('SELECT COUNT(*) AS n FROM pages WHERE id = ?1 AND trashed_at IS NULL', id)).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM files WHERE page_id = ?1', fx.P)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM files WHERE page_id = ?1', fx.Q)).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM import_items WHERE run_id = ?1', fx.run)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM room_purge_queue')).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM databases WHERE page_id = ?1', fx.D)).toBe(0);
    await until(() => open.closed !== null, 3000, 'the page_deleted close');
    // Reset, not a plain purge (P8-R101): the instance that held the page ended itself, so a re-import
    // of the same id reaches a fresh one; a plain purge would leave it `purged` until evicted.
    const left = await runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(fx.P)), async (inst: PageRoom, state) => ({
      keys: [...(await state.storage.list()).keys()],
      purged: (inst as unknown as { purged: boolean }).purged,
    }));
    expect(left).toEqual({ keys: [], purged: false });
    // Every client reads its tree again; device copies of the run's pages are refused.
    expect(await meta('epoch')).not.toBe(epoch);
    // A fresh random value, never `+1` (Plan 9 pre-flight F2, P9-R57).
    expect(await meta('rooms_epoch')).toMatch(/^[0-9a-f]{16}$/);
    expect((await json(await send('GET', '/api/import/status', owner))).run).toMatchObject({ id: fx.run, state: 'discarded' });
    // An ordinary row's relation into the run's rows is cleaned (the Workspace DO's purge cleanup).
    const sProps = JSON.parse((await e.DB.prepare('SELECT props FROM pages WHERE id = ?1').bind(fx.S).first<string>('props')) ?? '{}') as Record<string, unknown>;
    expect(sProps[fx.tek] ?? []).not.toContain(fx.R);
    expect((await send('GET', `/api/pages/${fx.S}/properties`, owner)).status).toBe(200);
    // The Workspace DO forgot the run's database (P8-R101).
    // `lone` too: no relation cleanup reads it, so only `forget` takes it out.
    for (const d of [fx.D, lone]) expect(await runInDurableObject(workspaceStub(), (inst: Workspace) => inst.cache.get(d) === undefined)).toBe(true);
    // Every call stayed within the free plan's 50 subrequests.
    expect(Math.max(...subrequests)).toBeLessThanOrEqual(50);
    // The drain used its share: the calls ran near the limit, so the bound means something.
    expect(Math.max(...subrequests)).toBeGreaterThan(40);
  }, 120_000);

  it('a discarded run never reopens: its key is dead, close and discard answer import_discarded; a new run may start', async () => {
    expect((await SELF.fetch(`${ORIGIN}/api/import/status`, { headers: { authorization: `Bearer ${key}` } })).status).toBe(401);
    expect(await codeOf(await discard(owner, fx.run))).toEqual({ status: 409, code: 'import_discarded' });
    expect(await codeOf(await send('POST', `/api/import/runs/${fx.run}/close`, owner, {}))).toEqual({ status: 409, code: 'import_discarded' });
    expect(await codeOf(await send('POST', `/api/import/runs/${fx.run}/keys`, owner, {}))).toEqual({ status: 409, code: 'import_discarded' });
    const next = await send('POST', '/api/import/runs', owner, {});
    expect(next.status).toBe(201);
    const run = (await json(next)).run.id as string;
    // The new run is the one run: a second one is refused while it is open.
    expect((await send('POST', '/api/import/runs', owner, {})).status).toBe(409);
    // A closed run cannot be discarded.
    expect((await send('POST', `/api/import/runs/${run}/close`, owner, {})).status).toBe(200);
    expect(await codeOf(await discard(owner, run))).toEqual({ status: 409, code: 'import_closed' });
  });
});
