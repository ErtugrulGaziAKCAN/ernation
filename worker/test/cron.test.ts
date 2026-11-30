import { createScheduledController, env, runInDurableObject } from 'cloudflare:test';
import { writeBlocks } from '@ernation/shared';
import { beforeAll, expect, it } from 'vitest';
import worker from '../src/index';
import { purgeTrash } from '../src/pages/write';
import { room, type PageRoom } from '../src/rooms/page-room';
import { bootstrapOwner, type Who } from './helpers';

// The daily cron also drops auth leftovers: expired sessions and login backoff
// rows quiet for over a day (no lockout running), so neither table only grows.

const DAY = 86_400_000;
let owner: Who;

beforeAll(async () => {
  owner = await bootstrapOwner('owner@cron.test');
});

it('deletes expired sessions and login_attempts rows older than a day; keeps live ones', async () => {
  const now = Date.now();
  const session = (hash: string, expiresAt: number) =>
    env.DB.prepare(`INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at) VALUES (?1, ?2, ?3, ?4, ?3)`)
      .bind(hash, owner.id, now - 40 * DAY, expiresAt);
  const attempt = (email: string, last: number, lockedUntil: number) =>
    env.DB.prepare('INSERT INTO login_attempts (email, failures, last_failure_at, locked_until) VALUES (?, 3, ?, ?)').bind(email, last, lockedUntil);
  await env.DB.batch([
    session('expired', now - 1000),
    session('live', now + DAY),
    attempt('old@cron.test', now - 2 * DAY, 0),
    attempt('recent@cron.test', now - 3_600_000, 0),
    attempt('locked@cron.test', now - 2 * DAY, now + 600_000),
  ]);

  await worker.scheduled(createScheduledController({ scheduledTime: now, cron: '17 3 * * *' }), env as never);

  const hashes = (await env.DB.prepare('SELECT token_hash FROM sessions WHERE user_id = ?').bind(owner.id).all<{ token_hash: string }>()).results.map((r) => r.token_hash);
  expect(hashes).toContain('live');
  expect(hashes).not.toContain('expired');
  expect(hashes.length).toBeGreaterThanOrEqual(2); // the owner's real session stays
  const emails = (await env.DB.prepare('SELECT email FROM login_attempts ORDER BY email').all<{ email: string }>()).results.map((r) => r.email);
  expect(emails).toEqual(['locked@cron.test', 'recent@cron.test']);
});

it('drops registration counters of past days and keeps today’s', async () => {
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const yesterday = new Date(now - DAY).toISOString().slice(0, 10);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO register_quota (day, key, n) VALUES (?, 'all', 5)`).bind(yesterday),
    env.DB.prepare(`INSERT INTO register_quota (day, key, n) VALUES (?, 'all', 3)`).bind(today),
  ]);
  await worker.scheduled(createScheduledController({ scheduledTime: now, cron: '17 3 * * *' }), env as never);
  const days = (await env.DB.prepare('SELECT day FROM register_quota').all<{ day: string }>()).results.map((r) => r.day);
  expect(days).toEqual([today]);
});

it('drops OAuth connection rows revoked over 30 days ago or idle for 60; keeps the rest', async () => {
  const now = Date.now();
  const grant = (id: string, created: number, used: number | null, revoked: number | null) =>
    env.DB.prepare('INSERT INTO oauth_grants (id, user_id, client_id, client_name, created_at, last_used_at, revoked_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)')
      .bind(id, owner.id, `client-${id}`, 'Claude', created, used, revoked);
  await env.DB.batch([
    grant('revoked-long-ago', now - 90 * DAY, now - 80 * DAY, now - 31 * DAY),
    grant('revoked-recently', now - 90 * DAY, now - 80 * DAY, now - 2 * DAY),
    grant('idle-dead', now - 90 * DAY, now - 61 * DAY, null),
    grant('live', now - 90 * DAY, now - DAY, null),
    grant('new-unused', now - DAY, null, null),
  ]);
  await worker.scheduled(createScheduledController({ scheduledTime: now, cron: '17 3 * * *' }), env as never);
  const ids = (await env.DB.prepare('SELECT id FROM oauth_grants WHERE user_id = ? ORDER BY id').bind(owner.id).all<{ id: string }>()).results.map((r) => r.id);
  expect(ids).toEqual(['live', 'new-unused', 'revoked-recently']);
});

it('runs each purge on its own: one failing is logged, the others still run, the run fails', async () => {
  const now = Date.now();
  const yesterday = new Date(now - DAY).toISOString().slice(0, 10);
  await env.DB.prepare(`INSERT INTO register_quota (day, key, n) VALUES (?, 'all', 5)`).bind(yesterday).run();
  await env.DB.prepare(`INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at) VALUES ('gone', ?1, ?2, ?2, ?2)`).bind(owner.id, now - DAY).run();
  // The trash purge fails (its statements cannot even be prepared); every other statement reaches D1.
  const real = env.DB;
  const db = new Proxy(real, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => {
        if (sql.includes('trashed_at')) throw new Error('D1_ERROR: simulated trash failure');
        return target.prepare(sql);
      };
      const v = Reflect.get(target, key);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  await expect(worker.scheduled(createScheduledController({ scheduledTime: now, cron: '17 3 * * *' }), { ...env, DB: db } as never)).rejects.toThrow(/trash/);
  expect((await real.prepare('SELECT COUNT(*) AS n FROM register_quota WHERE day = ?').bind(yesterday).first('n'))).toBe(0);
  expect((await real.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE token_hash = 'gone'`).first('n'))).toBe(0);
});

it('purges pending sign-up requests older than 30 days; keeps younger ones and active accounts', async () => {
  const now = Date.now();
  const add = (id: string, status: string, age: number) =>
    env.DB.prepare(
      `INSERT INTO users (id, email, name, role, created_at, status, signup_via) VALUES (?1, ?2, 'X', 'guest', ?3, ?4, ?5)`,
    ).bind(id, `${id}@cron.test`, now - age, status, status === 'pending' ? 'password' : null);
  await env.DB.batch([
    add('p-old', 'pending', 31 * DAY),
    add('p-new', 'pending', 29 * DAY),
    add('a-old', 'active', 90 * DAY),
    env.DB.prepare(`INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at) VALUES ('p-old-s', 'p-old', ?1, ?2, ?1)`).bind(now, now + DAY),
  ]);

  await worker.scheduled(createScheduledController({ scheduledTime: now, cron: '17 3 * * *' }), env as never);

  const ids = (await env.DB.prepare(`SELECT id FROM users WHERE id IN ('p-old', 'p-new', 'a-old') ORDER BY id`).all<{ id: string }>()).results.map((r) => r.id);
  expect(ids).toEqual(['a-old', 'p-new']);
  expect(await env.DB.prepare(`SELECT 1 FROM sessions WHERE token_hash = 'p-old-s'`).first()).toBeNull();
});

it('a page purged from the trash is queued and its room emptied by the next cron run', async () => {
  const now = Date.now();
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO pages (id, parent_kind, kind, space_kind, space_id, acl_id, title, content_json, created_by, created_at, edited_by, edited_at, trashed_at)
     VALUES (?1, 'private', 'page', 'private', ?2, ?3, 'Eski', NULL, ?2, ?4, ?2, ?4, ?4)`,
  ).bind(id, owner.id, `p:${owner.id}`, now - 40 * DAY).run();
  // The room has stored state (a seed and a pending alarm), as an opened page's room does.
  const stub = await room(env as never, id);
  await runInDurableObject(stub, async (inst: PageRoom, state) => {
    writeBlocks(inst.document, [], 'replace', { uid: owner.id });
    await inst.onSave();
    expect(state.storage.sql.exec('SELECT COUNT(*) AS n FROM ydoc').one().n).toBe(1);
  });

  // The trash purge deletes the page and queues its room in the same batch.
  await purgeTrash(env.DB, now);
  expect(await env.DB.prepare('SELECT 1 FROM pages WHERE id = ?').bind(id).first()).toBeNull();
  expect(await env.DB.prepare('SELECT page_id FROM room_purge_queue WHERE page_id = ?').bind(id).first('page_id')).toBe(id);

  await worker.scheduled(createScheduledController({ scheduledTime: now, cron: '17 3 * * *' }), env as never);

  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM room_purge_queue').first('n')).toBe(0);
  await runInDurableObject(stub, async (_inst, state) => {
    expect(await state.storage.getAlarm()).toBeNull();
    const t = state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('ydoc', 'clock')`).toArray();
    expect(t).toEqual([]);
  });
});

it('counts every subrequest of a run against the free plan’s 50: the room purges take what the other jobs and the Files shards leave', async () => {
  const { CRON_SUBREQUESTS, cronD1Calls } = await import('../src/cron-budget');
  const now = Date.now();
  // A large purge day: 60 rooms queued, all 8 Files shards in use.
  await env.DB.batch([
    ...Array.from({ length: 60 }, (_, i) => env.DB.prepare('INSERT INTO room_purge_queue (page_id, queued_at) VALUES (?, ?)').bind(crypto.randomUUID(), now - 1000 + i)),
    ...Array.from({ length: 8 }, (_, i) => env.DB.prepare('INSERT OR IGNORE INTO file_shards (shard, bytes) VALUES (?, 0)').bind(i)),
  ]);
  const { counted, n } = countingEnv(env as never);
  await worker.scheduled(createScheduledController({ scheduledTime: now, cron: '17 3 * * *' }), counted as never);
  expect(CRON_SUBREQUESTS).toBe(50);
  expect(n.d1).toBeLessThanOrEqual(cronD1Calls());
  expect(n.d1 + n.rooms + n.files).toBeLessThanOrEqual(50);
  expect(n.files).toBe(8);
  expect(n.rooms).toBe(50 - cronD1Calls() - 8);
  const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM room_purge_queue').first<number>('n');
  expect(left).toBe(60 - n.rooms);
  await env.DB.batch([env.DB.prepare('DELETE FROM room_purge_queue'), env.DB.prepare('DELETE FROM file_shards WHERE shard > 0')]);
});

/** The cron's bindings with every subrequest counted: D1 calls, room RPCs and Files RPCs. */
function countingEnv(real: Record<string, unknown> & { DB: D1Database; PAGE_ROOM: DurableObjectNamespace; FILES: DurableObjectNamespace }) {
  const n = { d1: 0, rooms: 0, files: 0 };
  const stmt = (s: D1PreparedStatement): D1PreparedStatement => {
    const bind = s.bind.bind(s);
    for (const k of ['run', 'all', 'first', 'raw'] as const) {
      const f = (s[k] as (...a: unknown[]) => unknown).bind(s);
      Object.assign(s, { [k]: (...a: unknown[]) => (n.d1++, f(...a)) });
    }
    return Object.assign(s, { bind: (...v: unknown[]) => stmt(bind(...v)) });
  };
  const DB = new Proxy(real.DB, {
    get(t, k) {
      if (k === 'prepare') return (sql: string) => stmt(t.prepare(sql));
      if (k === 'batch' || k === 'exec') return (...a: unknown[]) => (n.d1++, (t[k] as (...x: unknown[]) => unknown).apply(t, a));
      const v = Reflect.get(t, k);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  const ns = (target: DurableObjectNamespace, key: 'rooms' | 'files') =>
    new Proxy(target, {
      get(t, k) {
        if (k === 'get') {
          return (id: DurableObjectId) => {
            const stub = t.get(id) as unknown as Record<string, (...a: unknown[]) => unknown>;
            return new Proxy(stub, { get: (s, m) => (...a: unknown[]) => (n[key]++, s[m as string]!(...a)) });
          };
        }
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
  return { counted: { ...real, DB, PAGE_ROOM: ns(real.PAGE_ROOM, 'rooms'), FILES: ns(real.FILES, 'files') }, n };
}

it('the Worker entry exports only its handler and its Durable Object classes (workerd refuses any other export)', async () => {
  const mod = await import('../src/index');
  expect(Object.keys(mod).sort()).toEqual(['Files', 'PageRoom', 'Workspace', 'default']);
});
