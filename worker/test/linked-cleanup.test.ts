import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { cleanupLinkedViews, isCleanupDay, LINKED_CLEANUP_GRACE_MS } from '../src/databases/linked-cleanup';
import { dbHelpers, json, refusal } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, newUser, send, type Who } from './helpers';

// The weekly cleanup of linked views (Plan 5 Task 10, F15): on Mondays the daily cron deletes the
// `linked_views` rows whose host body no longer holds their block, in one D1 call.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@temizlik.test');
  ali = await newUser(owner, 'ali@temizlik.test', 'member');
  ts = await createTeamspace(owner, 'Temizlik alanı', 'closed');
});

const { pageFor, newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

/** A link of `db` on a new host page, its block in the host's body (D1 copied at once by the content write) when `keep`. */
async function linkOn(db: string, keep: boolean): Promise<{ id: string; host: string }> {
  const host = await pageFor([[ali, 'full']], 'Ev sahibi');
  const block = crypto.randomUUID();
  const made = await json(await send('POST', '/api/linked-views', ali, { host, block, database: db }));
  const blocks = keep
    ? [{ id: block, type: 'database', props: { databaseId: db, linkId: made.link.id }, children: [] }]
    : [{ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: 'Blok gitti.', styles: {} }], children: [] }];
  expect((await send('PUT', `/api/pages/${host}/content`, ali, { mode: 'replace', blocks })).status).toBe(200);
  return { id: made.link.id as string, host };
}
const exists = async (id: string) => (await e.DB.prepare('SELECT 1 AS x FROM linked_views WHERE id = ?').bind(id).first('x')) === 1;
const later = () => Date.now() + LINKED_CLEANUP_GRACE_MS + 60_000;

describe('cleanupLinkedViews', () => {
  it('a link whose host body no longer holds its block is deleted', async () => {
    const { id: db } = await newDb(ali, 'Kaynak');
    const gone = await linkOn(db, false);
    expect(await cleanupLinkedViews(e, later())).toBeGreaterThanOrEqual(1);
    expect(await exists(gone.id)).toBe(false);
  });

  it('a link whose block is still there stays; a link younger than a day stays', async () => {
    const { id: db } = await newDb(ali, 'Kaynak 2');
    const kept = await linkOn(db, true);
    const young = await linkOn(db, false);
    await cleanupLinkedViews(e, later());
    expect(await exists(kept.id)).toBe(true);
    // `now` is today: the young link's block may not have reached D1 yet.
    const fresh = await linkOn(db, false);
    await cleanupLinkedViews(e, Date.now());
    expect(await exists(fresh.id)).toBe(true);
    expect(await exists(young.id)).toBe(false);
  });

  it('a link soft-deleted over a day ago is purged; one deleted today stays (its block may still come back)', async () => {
    const { id: db } = await newDb(ali, 'Kaynak 3');
    const old = await linkOn(db, true);
    const recent = await linkOn(db, true);
    await e.DB.batch([
      e.DB.prepare('UPDATE linked_views SET deleted_at = ? WHERE id = ?').bind(Date.now() - LINKED_CLEANUP_GRACE_MS - 60_000, old.id),
      e.DB.prepare('UPDATE linked_views SET deleted_at = ? WHERE id = ?').bind(Date.now(), recent.id),
    ]);
    await cleanupLinkedViews(e, Date.now());
    expect(await exists(old.id)).toBe(false);
    expect(await exists(recent.id)).toBe(true);
  });

  it('one run deletes at most its limit (review M8)', async () => {
    // Whatever earlier tests left is purged first: these three are what the runs find.
    await cleanupLinkedViews(e, later(), 10_000);
    const { id: db } = await newDb(ali, 'Kaynak 4');
    const gone = [await linkOn(db, false), await linkOn(db, false), await linkOn(db, false)];
    expect(await cleanupLinkedViews(e, later(), 2)).toBe(2);
    expect((await Promise.all(gone.map((g) => exists(g.id)))).filter(Boolean)).toHaveLength(1);
    expect(await cleanupLinkedViews(e, later(), 2)).toBe(1);
  });

  it("a host whose D1 copy is older than the link keeps it: the copy cannot tell (final review M5)", async () => {
    const { id: db } = await newDb(ali, 'Kaynak 5');
    const stale = await linkOn(db, false);
    const created = await e.DB.prepare('SELECT created_at FROM linked_views WHERE id = ?').bind(stale.id).first<number>('created_at');
    await e.DB.prepare('UPDATE pages SET content_edited_at = ? WHERE id = ?').bind(created! - 1, stale.host).run();
    const none = await linkOn(db, false);
    await e.DB.prepare('UPDATE pages SET content_json = NULL, content_edited_at = NULL WHERE id = ?').bind(none.host).run();
    await cleanupLinkedViews(e, later());
    expect(await exists(stale.id)).toBe(true);
    expect(await exists(none.id)).toBe(true);
  });

  it('a block id the cleanup could not find in JSON is refused at POST (final review M5)', async () => {
    const { id: db } = await newDb(ali, 'Kaynak 6');
    const host = await pageFor([[ali, 'full']], 'Ev sahibi');
    for (const block of ['a"b', 'a\\b', 'satır\n', 'boşluk var', 'x'.repeat(101), '']) {
      expect(await refusal(await send('POST', '/api/linked-views', ali, { host, block, database: db }))).toEqual({ status: 400, code: 'invalid_request' });
    }
    expect((await send('POST', '/api/linked-views', ali, { host, block: 'blok_1-A', database: db })).status).toBe(201);
  });

  it('the job makes one D1 call', async () => {
    const counted = countingDb(e.DB);
    await cleanupLinkedViews({ DB: counted.db }, later());
    expect(counted.calls()).toBe(1);
  });

  it('runs on Mondays only (UTC)', () => {
    expect(isCleanupDay(Date.UTC(2026, 11, 7, 3, 17))).toBe(true);
    expect(isCleanupDay(Date.UTC(2026, 11, 8, 3, 17))).toBe(false);
  });
});
