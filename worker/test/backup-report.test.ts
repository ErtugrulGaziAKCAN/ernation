import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { app } from '../src/app';
import type { Env } from '../src/env';
import { backupWatch, BACKUP_WATCH_D1_CALLS } from '../src/backup/report';
import { INBOX_KINDS } from '../src/inbox/inbox';
import { apiCapabilityRow } from '../src/v1/api-capability';
import { dbHelpers, refusal } from './db-helpers';
import { b64url, bootstrapOwner, countingDb, createTeamspace, mintToken, newUser, ORIGIN, send, sha256Hex, type Who } from './helpers';
import census from './import-census.test.ts?raw';

// Plan 9 Task 3: the backup tool's run reports (POST /api/backup/report, backup key only), the
// owners' page-less `system` Inbox items (a failed nightly at once; the daily cron's watch for a
// stale nightly or a due restore drill) and the owner's status (GET /api/backup/status, web session).
// Migration 0040 adds `backup_runs` and rebuilds `notifications` with the `system` kind.

const e = env as unknown as Env;
const KEY = `erb_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
let HASH = '';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let owner: Who;
let owner2: Who;
let goneOwner: Who;
let admin: Who;
let bea: Who;
let ts = '';

beforeAll(async () => {
  HASH = await sha256Hex(KEY);
  owner = await bootstrapOwner('sahip@yedek.test');
  owner2 = await newUser(owner, 'ikinci@yedek.test', 'owner');
  goneOwner = await newUser(owner, 'eski@yedek.test', 'owner');
  admin = await newUser(owner, 'yonetici@yedek.test', 'membership_admin');
  bea = await newUser(owner, 'bea@yedek.test', 'member');
  expect((await send('PATCH', `/api/users/${goneOwner.id}`, owner, { disabled: true })).status).toBe(200);
  ts = await createTeamspace(owner, 'Yedek alanı', 'closed');
});

const { pageFor } = dbHelpers(() => ({ owner, teamspace: ts }));

/** A request to the Worker with the backup key (or none), the door configured. */
async function door(path: string, opts: { key?: string | null; method?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) {
  const key = opts.key === undefined ? KEY : opts.key;
  const headers: Record<string, string> = { ...(key ? { authorization: `Bearer ${key}` } : {}), ...opts.headers };
  const body = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
  if (body !== undefined) headers['content-type'] = 'application/json';
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(ORIGIN + path, { method: opts.method ?? 'GET', headers, body }), { ...env, BACKUP_KEY_SHA256: HASH } as never, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const report = (body: unknown) => door('/api/backup/report', { method: 'POST', body });

type Notice = { id: string; user_id: string; kind: string; page_id: string; actor_id: string; snippet: string; thread_id: string | null; via: string | null; created_at: number };
const systemNotices = async () =>
  (await e.DB.prepare(`SELECT * FROM notifications WHERE kind = 'system' ORDER BY user_id, created_at`).all<Notice>()).results;
const seqOf = async (who: Who) => (await e.DB.prepare('SELECT inbox_seq FROM users WHERE id = ?').bind(who.id).first<number>('inbox_seq'))!;
const runRows = async () => (await e.DB.prepare('SELECT kind, ok, started_at, finished_at, manifest, bytes, files, code FROM backup_runs ORDER BY id').all()).results;
const run = (kind: 'nightly' | 'drill', ok: 0 | 1, finishedAt: number, extra: { manifest?: string; bytes?: number; files?: number; code?: string } = {}) =>
  e.DB.prepare('INSERT INTO backup_runs (kind, ok, started_at, finished_at, manifest, bytes, files, code) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)')
    .bind(kind, ok, finishedAt - 600_000, finishedAt, extra.manifest ?? null, extra.bytes ?? null, extra.files ?? null, extra.code ?? null).run();

beforeEach(async () => {
  await e.DB.batch([
    e.DB.prepare('DELETE FROM backup_runs'),
    e.DB.prepare(`DELETE FROM notifications WHERE kind = 'system'`),
    e.DB.prepare(`DELETE FROM meta WHERE key = 'backup_drill_due_at'`),
  ]);
});

describe('migration 0040', () => {
  it('the rebuilt notifications keeps via and its six indexes (the two 0027 and the two 0031 ones partial, verbatim), every column and the share kind, and accepts system', async () => {
    const columns = (await e.DB.prepare(`SELECT name, type, "notnull" AS nn, dflt_value AS d, pk FROM pragma_table_info('notifications') ORDER BY cid`).all()).results;
    expect(columns).toEqual([
      { name: 'id', type: 'TEXT', nn: 0, d: null, pk: 1 },
      { name: 'user_id', type: 'TEXT', nn: 1, d: null, pk: 0 },
      { name: 'kind', type: 'TEXT', nn: 1, d: null, pk: 0 },
      { name: 'page_id', type: 'TEXT', nn: 1, d: null, pk: 0 },
      { name: 'thread_id', type: 'TEXT', nn: 0, d: null, pk: 0 },
      { name: 'comment_id', type: 'TEXT', nn: 0, d: null, pk: 0 },
      { name: 'block_id', type: 'TEXT', nn: 0, d: null, pk: 0 },
      { name: 'property_id', type: 'TEXT', nn: 0, d: null, pk: 0 },
      { name: 'actor_id', type: 'TEXT', nn: 1, d: null, pk: 0 },
      { name: 'snippet', type: 'TEXT', nn: 1, d: "''", pk: 0 },
      { name: 'created_at', type: 'INTEGER', nn: 1, d: null, pk: 0 },
      { name: 'read_at', type: 'INTEGER', nn: 0, d: null, pk: 0 },
      { name: 'archived_at', type: 'INTEGER', nn: 0, d: null, pk: 0 },
      { name: 'via', type: 'TEXT', nn: 0, d: null, pk: 0 },
    ]);
    const indexes = (await e.DB.prepare(`SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'notifications' AND sql IS NOT NULL ORDER BY name`).all<{ name: string; sql: string }>()).results;
    expect(indexes).toEqual([
      { name: 'notifications_actor', sql: 'CREATE INDEX notifications_actor ON notifications (actor_id, created_at) WHERE thread_id IS NULL AND via IS NULL' },
      { name: 'notifications_agent', sql: 'CREATE INDEX notifications_agent ON notifications (via, created_at) WHERE via IS NOT NULL' },
      { name: 'notifications_archived', sql: 'CREATE INDEX notifications_archived ON notifications (archived_at) WHERE archived_at IS NOT NULL' },
      { name: 'notifications_page', sql: 'CREATE INDEX notifications_page ON notifications (page_id)' },
      { name: 'notifications_unread', sql: 'CREATE INDEX notifications_unread ON notifications (user_id, created_at) WHERE read_at IS NULL AND archived_at IS NULL' },
      { name: 'notifications_user', sql: 'CREATE INDEX notifications_user ON notifications (user_id, archived_at, created_at)' },
    ]);
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'notifications'`).first('n')).toBe(0);
    const table = (await e.DB.prepare(`SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'notifications'`).first<string>('sql'))!;
    expect(table).toContain(`CHECK (kind IN ('mention', 'comment', 'reply', 'assigned', 'share', 'system'))`);
    expect(table).toContain('REFERENCES users (id) ON DELETE CASCADE');
    // Stored unquoted (review round 1, finding 4): the next rebuild copies this text as it is.
    expect(table.startsWith('CREATE TABLE notifications (')).toBe(true);
    // Every kind of 0023 and `system` are accepted; anything else is still refused.
    for (const kind of [...INBOX_KINDS, 'system']) {
      const id = crypto.randomUUID();
      await e.DB.prepare(`INSERT INTO notifications (id, user_id, kind, page_id, actor_id, created_at, via) VALUES (?1, ?2, ?3, '', 'system', 1, 't:x')`).bind(id, bea.id, kind).run();
      expect(await e.DB.prepare('SELECT via FROM notifications WHERE id = ?').bind(id).first('via')).toBe('t:x');
      await e.DB.prepare('DELETE FROM notifications WHERE id = ?').bind(id).run();
    }
    await expect(
      e.DB.prepare(`INSERT INTO notifications (id, user_id, kind, page_id, actor_id, created_at) VALUES (?1, ?2, 'bogus', '', 'system', 1)`).bind(crypto.randomUUID(), bea.id).run(),
    ).rejects.toThrow(/CHECK/);
    const backupIndex = await e.DB.prepare(`SELECT sql FROM sqlite_schema WHERE name = 'backup_runs_kind'`).first<string>('sql');
    expect(backupIndex).toBe('CREATE INDEX backup_runs_kind ON backup_runs (kind, ok, finished_at)');
    // A run's id is its kind and the tool's start time: a retried report is the same run (finding 6).
    expect(await e.DB.prepare(`SELECT sql FROM sqlite_schema WHERE name = 'backup_runs_run'`).first('sql')).toBe('CREATE UNIQUE INDEX backup_runs_run ON backup_runs (kind, started_at)');
  });
});

describe('POST /api/backup/report', () => {
  it('a report writes one row; a bad manifest name → 400 invalid_request', async () => {
    const now = Date.now();
    const ok = { kind: 'nightly', ok: true, started_at: now - 900_000, finished_at: now, manifest: 'gece-2026-12-04', bytes: 123_456_789, files: 42 };
    const res = await report(ok);
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await res.json()).toEqual({ ok: true });
    expect(await runRows()).toEqual([{ kind: 'nightly', ok: 1, started_at: now - 900_000, finished_at: now, manifest: 'gece-2026-12-04', bytes: 123_456_789, files: 42, code: null }]);
    // A second set the same night and a drill are fine too.
    expect((await report({ ...ok, started_at: now - 800_000, manifest: 'gece-2026-12-04-2' })).status).toBe(201);
    expect((await report({ kind: 'drill', ok: true, started_at: now - 1000, finished_at: now })).status).toBe(201);
    expect(await runRows()).toHaveLength(3);

    const bad: unknown[] = [
      { ...ok, manifest: 'gece-04-12-2026' },
      { ...ok, manifest: '../gece-2026-12-04' },
      { ...ok, manifest: 'Gece-2026-12-04' },
      { ...ok, kind: 'weekly' },
      { ...ok, ok: 1 },
      { ...ok, started_at: '1' },
      { ...ok, finished_at: -1 },
      { ...ok, bytes: 1.5 },
      { ...ok, files: -2 },
      { ...ok, code: 'Bad-Code' },
      { ...ok, code: 'a'.repeat(41) },
      { ...ok, title: 'a page title' },
      // Times that would silence the watch (finding 7): a finish before the start, or in the future.
      { ...ok, finished_at: ok.started_at - 1 },
      { ...ok, started_at: now + 3_600_000, finished_at: now + 3_600_000 },
      { ...ok, finished_at: now * 1000 },
      { kind: 'nightly', ok: true, started_at: now },
      [ok],
    ];
    for (const body of bad) expect(await refusal(await report(body)), JSON.stringify(body)).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await door('/api/backup/report', { method: 'POST', raw: '{nope' }))).toEqual({ status: 400, code: 'invalid_request' });
    // The door's lock: a session or a token is not a backup key.
    expect(await refusal(await door('/api/backup/report', { method: 'POST', key: null, body: ok, headers: { cookie: owner.cookie } }))).toEqual({ status: 401, code: 'backup_key_invalid' });
    expect(await runRows()).toHaveLength(3);
    expect(await systemNotices()).toEqual([]);
  });

  it('a failed nightly notifies every active owner once with actor_id system and page_id \'\' and bumps inbox_seq', async () => {
    const before = { owner: await seqOf(owner), owner2: await seqOf(owner2), gone: await seqOf(goneOwner), admin: await seqOf(admin), bea: await seqOf(bea) };
    const now = Date.now();
    // A failed drill and an ok nightly notify nobody.
    expect((await report({ kind: 'drill', ok: false, started_at: now - 1000, finished_at: now, code: 'restore_schema_mismatch' })).status).toBe(201);
    expect((await report({ kind: 'nightly', ok: true, started_at: now - 3000, finished_at: now, manifest: 'gece-2026-12-03' })).status).toBe(201);
    expect(await systemNotices()).toEqual([]);

    const failed = { kind: 'nightly', ok: false, started_at: now - 2000, finished_at: now, code: 'store_upload_failed' };
    expect((await report(failed)).status).toBe(201);
    const notices = await systemNotices();
    expect(notices.map((n) => n.user_id).sort()).toEqual([owner.id, owner2.id].sort());
    for (const n of notices) {
      expect(n).toMatchObject({ kind: 'system', actor_id: 'system', page_id: '', snippet: 'backup_failed:store_upload_failed', thread_id: null, via: null });
    }
    expect(await seqOf(owner)).toBe(before.owner + 1);
    expect(await seqOf(owner2)).toBe(before.owner2 + 1);
    expect(await seqOf(goneOwner)).toBe(before.gone);
    expect(await seqOf(admin)).toBe(before.admin);
    expect(await seqOf(bea)).toBe(before.bea);
    // The tool retries a report whose answer it lost (finding 6): the same run (kind + start time) is
    // recorded once and told once; the answer is still a success.
    const again = await report(failed);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, duplicate: true });
    expect(await report({ ...failed, code: 'other_code' }).then((r) => r.status)).toBe(200);
    expect(await systemNotices()).toHaveLength(2);
    expect(await seqOf(owner)).toBe(before.owner + 1);
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM backup_runs WHERE kind = 'nightly' AND ok = 0`).first('n')).toBe(1);
    // A failure without a code is still told.
    expect((await report({ kind: 'nightly', ok: false, started_at: now - 1000, finished_at: now })).status).toBe(201);
    expect((await systemNotices()).filter((n) => n.snippet === 'backup_failed:backup_failed')).toHaveLength(2);
  });
});

describe('the backup watch', () => {
  it('no backup_runs rows → the watch notifies nobody', async () => {
    expect(await backupWatch(e, Date.now() + 400 * DAY)).toEqual({ notified: [] });
    expect(await systemNotices()).toEqual([]);
  });

  it('an ok nightly 37 h old → one backup_stale with snippet backup_stale:37; a second watch the same day adds none', async () => {
    const now = Date.now();
    await run('drill', 1, now - DAY);
    await run('nightly', 1, now - 50 * HOUR);
    await run('nightly', 1, now - 37 * HOUR - 5 * 60_000);
    // A later failure is not a success: the last ok nightly is what counts.
    await run('nightly', 0, now - 2 * HOUR, { code: 'store_upload_failed' });
    const seq = await seqOf(owner);
    const first = await backupWatch(e, now);
    expect(first.notified.sort()).toEqual([owner.id, owner2.id].sort());
    const notices = await systemNotices();
    expect(notices).toHaveLength(2);
    for (const n of notices) expect(n).toMatchObject({ kind: 'system', actor_id: 'system', page_id: '', snippet: 'backup_stale:37', created_at: now });
    expect(await seqOf(owner)).toBe(seq + 1);
    // The same day (even hours later): nothing new while the unread one is under 24 h old.
    expect(await backupWatch(e, now + 5 * HOUR)).toEqual({ notified: [] });
    expect(await systemNotices()).toHaveLength(2);
    expect(await seqOf(owner)).toBe(seq + 1);
    // The next day's cron tells again.
    expect((await backupWatch(e, now + DAY)).notified).toHaveLength(2);
    expect((await systemNotices()).filter((n) => n.snippet === 'backup_stale:61')).toHaveLength(2);
  });

  it('an ok nightly 35 h old → nothing', async () => {
    const now = Date.now();
    await run('drill', 1, now - DAY);
    await run('nightly', 1, now - 35 * HOUR);
    expect(await backupWatch(e, now)).toEqual({ notified: [] });
  });

  it('a drill 36 days old → one drill_due', async () => {
    const now = Date.now();
    await run('drill', 1, now - 36 * DAY - HOUR);
    await run('drill', 0, now - 2 * DAY, { code: 'restore_schema_mismatch' });
    await run('nightly', 1, now - HOUR);
    const first = await backupWatch(e, now);
    expect(first.notified.sort()).toEqual([owner.id, owner2.id].sort());
    const notices = await systemNotices();
    expect(notices.map((n) => n.snippet)).toEqual(['drill_due:36', 'drill_due:36']);
    // At most one a week, whether the item was read, archived or deleted (review round 1, finding 1;
    // the nightlies stay fresh meanwhile).
    await e.DB.prepare(`UPDATE notifications SET read_at = ?1 WHERE kind = 'system'`).bind(now).run();
    await run('nightly', 1, now + DAY - HOUR);
    expect(await backupWatch(e, now + DAY)).toEqual({ notified: [] });
    await e.DB.prepare(`UPDATE notifications SET archived_at = ?1 WHERE kind = 'system'`).bind(now + DAY).run();
    await run('nightly', 1, now + 2 * DAY - HOUR);
    expect(await backupWatch(e, now + 2 * DAY)).toEqual({ notified: [] });
    await e.DB.prepare(`DELETE FROM notifications WHERE kind = 'system'`).run();
    await run('nightly', 1, now + 6 * DAY - HOUR);
    expect(await backupWatch(e, now + 6 * DAY)).toEqual({ notified: [] });
    await run('nightly', 1, now + 7 * DAY - HOUR);
    expect((await backupWatch(e, now + 7 * DAY)).notified).toHaveLength(2);
    expect((await systemNotices()).map((n) => n.snippet)).toEqual(['drill_due:43', 'drill_due:43']);
  });

  it('no drill yet: drill_due only once the first nightly is older than 35 days', async () => {
    const now = Date.now();
    await run('nightly', 1, now - 34 * DAY);
    await run('nightly', 1, now - HOUR);
    expect(await backupWatch(e, now)).toEqual({ notified: [] });
    await run('nightly', 1, now + 2 * DAY - HOUR);
    expect((await backupWatch(e, now + 2 * DAY)).notified).toHaveLength(2);
    expect((await systemNotices()).map((n) => n.snippet)).toEqual(['drill_due:36', 'drill_due:36']);
  });

  it('the watch makes at most 2 D1 calls; rows older than 400 days are deleted', async () => {
    const now = Date.now();
    await run('nightly', 1, now - 401 * DAY);
    await run('drill', 1, now - 401 * DAY);
    await run('nightly', 1, now - 399 * DAY);
    await run('nightly', 1, now - 40 * HOUR);
    const counted = countingDb(e.DB);
    const r = await backupWatch({ ...e, DB: counted.db }, now);
    expect(BACKUP_WATCH_D1_CALLS).toBe(2);
    expect(counted.calls()).toBeLessThanOrEqual(BACKUP_WATCH_D1_CALLS);
    // Stale (40 h) and due (no drill within 35 days): both, for both owners, in the one write batch.
    expect(r.notified.sort()).toEqual([owner.id, owner.id, owner2.id, owner2.id].sort());
    expect((await systemNotices()).map((n) => n.snippet).sort()).toEqual(['backup_stale:40', 'backup_stale:40', 'drill_due:401', 'drill_due:401']);
    expect((await runRows()).map((x) => x.finished_at)).toEqual([now - 399 * DAY, now - 40 * HOUR]);
    // Not configured: one read and no write.
    await e.DB.prepare('DELETE FROM backup_runs').run();
    const idle = countingDb(e.DB);
    expect(await backupWatch({ ...e, DB: idle.db }, now)).toEqual({ notified: [] });
    expect(idle.calls()).toBe(1);
  });
});

describe('the Inbox and system items', () => {
  type Item = { id: string; kind: string; page: unknown; actor: unknown; thread_id: unknown; comment_id: unknown; block_id: unknown; property_id: unknown; snippet: string; read: boolean; archived: boolean };
  const list = async (who: Who, q = '') => {
    const res = await send('GET', `/api/inbox${q}`, who);
    expect(res.status).toBe(200);
    return (await res.json()) as { items: Item[]; unread: number };
  };
  const count = async (who: Who) => ((await (await send('GET', '/api/inbox/count', who)).json()) as { unread: number }).unread;

  it('a system item is listed and counted only for its recipient; a page item still needs the page', async () => {
    await e.DB.prepare('DELETE FROM notifications WHERE user_id IN (?1, ?2)').bind(owner.id, bea.id).run();
    const now = Date.now();
    expect((await report({ kind: 'nightly', ok: false, started_at: now - 1000, finished_at: now, code: 'door_unreachable' })).status).toBe(201);
    const [mine] = (await list(owner)).items;
    expect(mine).toEqual({
      id: expect.any(String), kind: 'system', page: null, actor: null, thread_id: null, comment_id: null, block_id: null, property_id: null,
      property_name: null, snippet: 'backup_failed:door_unreachable', created_at: expect.any(Number), read: false, archived: false, resolved: false, can_reply: false,
    });
    expect(await count(owner)).toBe(1);
    expect((await list(owner, '?unread=1')).items.map((i) => i.id)).toEqual([mine!.id]);
    expect((await list(owner, '?view=inbox&unread=1&peek=1')).items.map((i) => i.id)).toEqual([mine!.id]);
    // Bea (a member) and the membership admin see nothing of it.
    expect((await list(bea)).items).toEqual([]);
    expect(await count(bea)).toBe(0);
    expect((await list(admin)).items.filter((i) => i.kind === 'system')).toEqual([]);
    // Bea's page item on a page she lost is still hidden: the page check stays for every other kind.
    const page = await pageFor([[bea, 'view']]);
    const pageItem = crypto.randomUUID();
    await e.DB.prepare(`INSERT INTO notifications (id, user_id, kind, page_id, actor_id, snippet, created_at) VALUES (?1, ?2, 'share', ?3, ?4, '', ?5)`).bind(pageItem, bea.id, page, owner.id, now).run();
    expect((await list(bea)).items.map((i) => i.id)).toEqual([pageItem]);
    await e.DB.prepare(`DELETE FROM acl_grants WHERE acl_id = 'c:' || ?1`).bind(page).run();
    expect((await list(bea)).items).toEqual([]);
    expect(await count(bea)).toBe(0);
    // A page row whose page is gone stays hidden too (no row joined).
    await e.DB.prepare(`INSERT INTO notifications (id, user_id, kind, page_id, actor_id, snippet, created_at) VALUES (?1, ?2, 'mention', ?3, ?4, '', ?5)`).bind(crypto.randomUUID(), owner.id, crypto.randomUUID(), owner.id, now).run();
    expect((await list(owner)).items.map((i) => i.id)).toEqual([mine!.id]);

    // The unread and archive filters apply to it as to any item: read all, archive read.
    expect((await send('POST', '/api/inbox/read', owner, { all: true, read: true })).status).toBe(200);
    expect(await count(owner)).toBe(0);
    expect((await list(owner, '?unread=1')).items).toEqual([]);
    expect((await send('POST', '/api/inbox/archive', owner, { scope: 'read', archived: true })).status).toBe(200);
    expect((await list(owner)).items).toEqual([]);
    expect((await list(owner, '?view=archive')).items.map((i) => i.id)).toEqual([mine!.id]);
    expect((await send('POST', '/api/inbox/archive', owner, { ids: [mine!.id], archived: false })).status).toBe(200);
    expect((await list(owner)).items.map((i) => i.id)).toEqual([mine!.id]);
    // Bea cannot touch it by id.
    expect((await send('POST', '/api/inbox/read', bea, { ids: [mine!.id], read: false })).status).toBe(200);
    expect((await list(owner)).items[0]!.read).toBe(true);
  });

  it('an owner who is demoted no longer sees system items; promoted again, they are back (review round 1, finding 5)', async () => {
    const now = Date.now();
    expect((await report({ kind: 'nightly', ok: false, started_at: now - 5000, finished_at: now, code: 'door_unreachable' })).status).toBe(201);
    const mine = async () => (await list(owner2)).items.filter((i) => i.kind === 'system');
    expect(await mine()).toHaveLength(1);
    expect(await count(owner2)).toBeGreaterThanOrEqual(1);
    const unreadBefore = await count(owner2);
    expect((await send('PATCH', `/api/users/${owner2.id}`, owner, { role: 'member' })).status).toBe(200);
    expect(await mine()).toEqual([]);
    expect((await list(owner2, '?unread=1')).items.filter((i) => i.kind === 'system')).toEqual([]);
    expect((await list(owner2, '?view=inbox&unread=1&peek=1')).items.filter((i) => i.kind === 'system')).toEqual([]);
    expect(await count(owner2)).toBe(unreadBefore - 1);
    // "Tümünü okundu say" leaves a hidden item as it was.
    expect((await send('POST', '/api/inbox/read', owner2, { all: true, read: true })).status).toBe(200);
    expect((await send('PATCH', `/api/users/${owner2.id}`, owner, { role: 'owner' })).status).toBe(200);
    const back = await mine();
    expect(back).toHaveLength(1);
    expect(back[0]!.read).toBe(false);
  });

  it('the kinds pref "system" → invalid_prefs; INBOX_KINDS has no system', async () => {
    expect(INBOX_KINDS as readonly string[]).not.toContain('system');
    for (const value of ['system', 'mention,system']) {
      expect(await refusal(await send('PATCH', `/api/users/${bea.id}`, bea, { prefs: { inbox_hidden: value } }))).toEqual({ status: 400, code: 'invalid_prefs' });
    }
  });
});

describe('GET /api/backup/status', () => {
  it("status answers the owner's session without a backup key; a backup key alone → 401; a membership_admin → 403 forbidden; an agent token → 403 workspace_session_required", async () => {
    const empty = await send('GET', '/api/backup/status', owner);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ configured: false, last_ok: null, last_failure: null, last_drill: null, time_travel_days: 7, restoring: false });

    const now = Date.now();
    await run('nightly', 1, now - 3 * DAY, { manifest: 'gece-2026-12-01', bytes: 10, files: 1 });
    await run('nightly', 1, now - DAY, { manifest: 'gece-2026-12-03', bytes: 2_500_000_000, files: 1234 });
    await run('nightly', 0, now - 2 * DAY, { code: 'store_upload_failed' });
    await run('nightly', 0, now - 4 * DAY, { code: 'door_unreachable' });
    await run('drill', 1, now - 20 * DAY);
    await run('drill', 0, now - 10 * DAY, { code: 'restore_schema_mismatch' });
    const res = await send('GET', '/api/backup/status', owner);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      configured: true,
      last_ok: { at: now - DAY, manifest: 'gece-2026-12-03', bytes: 2_500_000_000, files: 1234 },
      last_failure: { at: now - 2 * DAY, code: 'store_upload_failed' },
      last_drill: { at: now - 10 * DAY, ok: false },
      time_travel_days: 7,
      restoring: false,
    });
    // The second owner too, through their own session; the backup key is not needed and not enough.
    expect((await send('GET', '/api/backup/status', owner2)).status).toBe(200);
    expect(await refusal(await door('/api/backup/status'))).toEqual({ status: 401, code: 'session_required' });
    expect(await refusal(await send('GET', '/api/backup/status', admin))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await send('GET', '/api/backup/status', bea))).toEqual({ status: 403, code: 'forbidden' });
    const token = await mintToken(owner);
    expect(await refusal(await send('GET', '/api/backup/status', null, undefined, { authorization: `Bearer ${token}` }))).toEqual({ status: 403, code: 'workspace_session_required' });
  });

  it('the backup routes have capability rows and census entries', () => {
    const routes = new Set(app.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`));
    expect(routes.has('GET /api/backup/status')).toBe(true);
    expect(routes.has('POST /api/backup/report')).toBe(true);
    expect(apiCapabilityRow('GET', '/api/backup/status')).toEqual({ route: '/api/backup/status', caps: ['read_content'] });
    expect(apiCapabilityRow('POST', '/api/backup/report')).toEqual({ route: '/api/backup/*', caps: [] });
    // Every backup write route is listed in the import census with its reason.
    for (const route of [...routes].filter((r) => r.includes(' /api/backup/') && !r.startsWith('GET '))) expect(census, route).toContain(`'${route}':`);
  });
});
