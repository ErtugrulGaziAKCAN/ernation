import { createScheduledController, env, runInDurableObject } from 'cloudflare:test';
import { writeBlocks } from '@ernation/shared';
import { beforeAll, expect, it } from 'vitest';
import worker from '../src/index';
import { purgeTrash } from '../src/pages/write';
import { room, type PageRoom } from '../src/rooms/page-room';
import { filesStub, type Files } from '../src/files/files-do';
import { bootstrapOwner, countingEnv, type Who } from './helpers';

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
  const { CRON_D1_CALLS, CRON_SUBREQUESTS, cronD1Calls } = await import('../src/cron-budget');
  // The archived-notification cleanup (Plan 6 Task 7, F48) is one DELETE, counted in the budget.
  expect(CRON_D1_CALLS.notifications).toBe(1);
  // The backup watch (Plan 9 Task 3, F23): one read, one write batch.
  expect(CRON_D1_CALLS.backup).toBe(2);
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

/** A staged upload of `owner` whose hour has passed: an upload row, its `files` row with no page in `shard`, and (optionally) its chunk. */
async function expiredUpload(now: number, shard: number, size = 100, withChunk = true): Promise<{ upload: string; file: string }> {
  const upload = crypto.randomUUID();
  const file = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO files (id, page_id, name, mime, size, chunks, created_by, created_at, shard) VALUES (?1, NULL, 'eski.txt', 'text/plain', ?2, 1, ?3, ?4, ?5)`)
      .bind(file, size, owner.id, now - 2 * 3_600_000, shard),
    env.DB.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) + ?1 WHERE key = 'files_bytes'`).bind(size),
    env.DB.prepare(`INSERT INTO file_shards (shard, bytes) VALUES (?1, ?2) ON CONFLICT(shard) DO UPDATE SET bytes = bytes + excluded.bytes`).bind(shard, size),
    env.DB.prepare(`INSERT INTO file_uploads (id, user_id, filename, content_type, size, file_id, status, created_at, expires_at) VALUES (?1, ?2, 'eski.txt', 'text/plain', ?3, ?4, 'uploaded', ?5, ?6)`)
      .bind(upload, owner.id, size, file, now - 2 * 3_600_000, now - 3_600_000),
  ]);
  if (withChunk) {
    const put = await filesStub(env as never, shard).put(file, upload, new Blob([new Uint8Array(size)]).stream(), size);
    expect(put.ok).toBe(true);
  }
  return { upload, file };
}

it('an upload older than 1 h is expired by the cron, its chunks dropped from the Files shards and its reservation freed', async () => {
  const now = Date.now();
  const bytes = async () => Number((await env.DB.prepare(`SELECT value FROM meta WHERE key = 'files_bytes'`).first<{ value: string }>())!.value);
  const shardBytes = async (n: number) => (await env.DB.prepare('SELECT bytes FROM file_shards WHERE shard = ?').bind(n).first<{ bytes: number }>())?.bytes ?? 0;
  const before = await bytes();
  const before1 = await shardBytes(1);
  const old = await expiredUpload(now, 1, 300);
  // A pending upload past its hour (never sent) and a live one in its hour.
  const pending = crypto.randomUUID();
  const live = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO file_uploads (id, user_id, filename, content_type, status, created_at, expires_at) VALUES (?1, ?2, 'a', 'text/plain', 'pending', ?3, ?4)`).bind(pending, owner.id, now - 7_200_000, now - 3_600_000),
    env.DB.prepare(`INSERT INTO file_uploads (id, user_id, filename, content_type, status, created_at, expires_at) VALUES (?1, ?2, 'b', 'text/plain', 'pending', ?3, ?4)`).bind(live, owner.id, now, now + 3_600_000),
  ]);
  expect(await bytes()).toBe(before + 300);

  await worker.scheduled(createScheduledController({ scheduledTime: now, cron: '17 3 * * *' }), env as never);

  const status = async (id: string) => env.DB.prepare('SELECT status FROM file_uploads WHERE id = ?').bind(id).first<string>('status');
  expect(await status(old.upload)).toBe('expired');
  expect(await status(pending)).toBe('expired');
  expect(await status(live)).toBe('pending');
  expect(await env.DB.prepare('SELECT 1 FROM files WHERE id = ?').bind(old.file).first()).toBeNull();
  expect(await bytes()).toBe(before);
  expect(await shardBytes(1)).toBe(before1);
  await runInDurableObject(filesStub(env as never, 1) as unknown as DurableObjectStub<Files>, async (_i, state) => {
    expect(state.storage.sql.exec('SELECT COUNT(*) AS n FROM chunks WHERE file_id = ?', old.file).one().n).toBe(0);
  });
});

it('a whole cron run stays within cronD1Calls() and CRON_SUBREQUESTS with CRON_D1_CALLS.uploads counted', async () => {
  const { CRON_D1_CALLS, CRON_SUBREQUESTS, cronD1Calls } = await import('../src/cron-budget');
  const { UPLOAD_PURGE_D1_CALLS } = await import('../src/v1/file-uploads');
  expect(CRON_D1_CALLS.uploads).toBe(UPLOAD_PURGE_D1_CALLS);
  expect(CRON_D1_CALLS.backup).toBe(2);
  const now = Date.now();
  // A configured backup with a stale nightly and a due drill: the watch makes both of its calls.
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO backup_runs (kind, ok, started_at, finished_at) VALUES ('nightly', 1, ?1, ?1)`).bind(now - 40 * DAY),
  ]);
  // A large purge day: 60 rooms queued, all 8 Files shards in use, and an expired upload in each shard.
  await env.DB.batch([
    ...Array.from({ length: 60 }, (_, i) => env.DB.prepare('INSERT INTO room_purge_queue (page_id, queued_at) VALUES (?, ?)').bind(crypto.randomUUID(), now - 1000 + i)),
    ...Array.from({ length: 8 }, (_, i) => env.DB.prepare('INSERT OR IGNORE INTO file_shards (shard, bytes) VALUES (?, 0)').bind(i)),
  ]);
  const uploads = [];
  for (let i = 0; i < 8; i++) uploads.push(await expiredUpload(now, i, 10, false));
  const { counted, n } = countingEnv(env as never);
  await worker.scheduled(createScheduledController({ scheduledTime: now, cron: '17 3 * * *' }), counted as never);
  expect(CRON_SUBREQUESTS).toBe(50);
  expect(n.d1).toBeLessThanOrEqual(cronD1Calls());
  // 8 Files calls drop the uploads' chunks, 8 the purged pages': the rooms take the rest.
  expect(n.files).toBe(16);
  expect(n.d1 + n.rooms + n.files).toBeLessThanOrEqual(50);
  expect(n.rooms).toBe(50 - cronD1Calls() - 8 - 8);
  for (const u of uploads) expect(await env.DB.prepare('SELECT status FROM file_uploads WHERE id = ?').bind(u.upload).first('status')).toBe('expired');
  expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE kind = 'system' AND created_at = ?`).bind(now).first('n')).toBeGreaterThan(0);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM room_purge_queue'),
    env.DB.prepare('DELETE FROM file_shards WHERE shard > 0'),
    env.DB.prepare('DELETE FROM backup_runs'),
    env.DB.prepare(`DELETE FROM notifications WHERE kind = 'system'`),
    env.DB.prepare(`DELETE FROM meta WHERE key = 'backup_drill_due_at'`),
  ]);
});

it('the Worker entry exports only its handler and its Durable Object classes (workerd refuses any other export)', async () => {
  const mod = await import('../src/index');
  expect(Object.keys(mod).sort()).toEqual(['Files', 'PageRoom', 'Workspace', 'default']);
});
