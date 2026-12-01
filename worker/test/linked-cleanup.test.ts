import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { cleanupLinkedViews, isCleanupDay, LINKED_CLEANUP_GRACE_MS } from '../src/databases/linked-cleanup';
import { dbHelpers, json } from './db-helpers';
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
