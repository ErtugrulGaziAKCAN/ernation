import { env } from 'cloudflare:test';
import { beforeAll, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { bootstrapOwner, newUser, type Who } from './helpers';
import migration from '../migrations/0040_backup_runs.sql?raw';

// Plan 9 Task 3, review round 1 (findings 2–4): migration 0040's `notifications` rebuild run over a
// table that holds rows. The vitest pool applies every migration to an empty D1, so here the table
// is put back in its pre-0040 shape (0023's CREATE TABLE, 0031's `via`, the six live indexes), filled,
// and the rebuild statements of the migration file itself are run on it: no row lost or changed,
// rowids kept, `via` kept, unread counts unchanged, the six indexes verbatim, the table name stored
// unquoted, and the D1 write cost per notification measured.

const e = env as unknown as Env;
let owner: Who;
let bea: Who;

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@yeniden.test');
  bea = await newUser(owner, 'bea@yeniden.test', 'member');
});

/** The live table before 0040 (0023's text; `ALTER TABLE … ADD COLUMN via` appends `, via TEXT`). */
const BEFORE_0040 = [
  `CREATE TABLE notifications (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('mention', 'comment', 'reply', 'assigned', 'share')),
  page_id TEXT NOT NULL, thread_id TEXT, comment_id TEXT, block_id TEXT, property_id TEXT,
  actor_id TEXT NOT NULL, snippet TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, read_at INTEGER, archived_at INTEGER
)`,
  'ALTER TABLE notifications ADD COLUMN via TEXT',
];

const INDEXES = [
  'CREATE INDEX notifications_actor ON notifications (actor_id, created_at) WHERE thread_id IS NULL AND via IS NULL',
  'CREATE INDEX notifications_agent ON notifications (via, created_at) WHERE via IS NOT NULL',
  'CREATE INDEX notifications_archived ON notifications (archived_at) WHERE archived_at IS NOT NULL',
  'CREATE INDEX notifications_page ON notifications (page_id)',
  'CREATE INDEX notifications_unread ON notifications (user_id, created_at) WHERE read_at IS NULL AND archived_at IS NULL',
  'CREATE INDEX notifications_user ON notifications (user_id, archived_at, created_at)',
];

/** The rebuild's statements, read from the migration file (comments dropped; from the first one that names `notifications`). */
function rebuildStatements(): string[] {
  const statements = migration
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  const first = statements.findIndex((s) => /notifications/.test(s) || /^PRAGMA/i.test(s));
  return statements.slice(first);
}

const N = 1200;

it('the rebuild keeps every row, its rowid and via, the unread counts and the six indexes, and stores the name unquoted; its write cost per notification', async () => {
  const db = e.DB;
  // Back to the pre-0040 table, filled.
  await db.batch([db.prepare('DROP TABLE notifications'), ...BEFORE_0040.map((s) => db.prepare(s)), ...INDEXES.map((s) => db.prepare(s))]);
  expect(await db.prepare(`SELECT sql FROM sqlite_schema WHERE name = 'notifications'`).first('sql')).toContain(", 'share')),");
  await db
    .prepare(
      `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?1)
       INSERT INTO notifications (id, user_id, kind, page_id, thread_id, comment_id, block_id, property_id, actor_id, snippet, created_at, read_at, archived_at, via)
       SELECT lower(hex(randomblob(16))), CASE WHEN i % 2 = 0 THEN ?2 ELSE ?3 END,
              CASE i % 5 WHEN 0 THEN 'mention' WHEN 1 THEN 'comment' WHEN 2 THEN 'reply' WHEN 3 THEN 'assigned' ELSE 'share' END,
              'page-' || (i % 17), CASE WHEN i % 3 = 0 THEN 'thread-' || i END, CASE WHEN i % 3 = 0 THEN 'comment-' || i END,
              CASE WHEN i % 4 = 0 THEN 'block-' || i END, CASE WHEN i % 5 = 3 THEN 'prop' END, ?2, 'Not ' || i, 1000000 + i,
              CASE WHEN i % 7 < 3 THEN 2000000 + i END, CASE WHEN i % 11 = 0 THEN 3000000 + i END,
              CASE WHEN i % 9 = 0 THEN 't:token-' || (i % 4) END
       FROM k`,
    )
    .bind(N, owner.id, bea.id)
    .run();
  // Gaps in the rowids (deleted rows), so a renumbering would show.
  await db.prepare('DELETE FROM notifications WHERE rowid % 13 = 0').run();

  const snapshot = async () => ({
    rows: (await db.prepare('SELECT rowid AS r, * FROM notifications ORDER BY rowid').all()).results,
    unread: (await db.prepare('SELECT user_id, COUNT(*) AS n FROM notifications INDEXED BY notifications_unread WHERE read_at IS NULL AND archived_at IS NULL GROUP BY user_id ORDER BY user_id').all()).results,
    via: await db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE via IS NOT NULL').first('n'),
    indexes: (await db.prepare(`SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'notifications' AND sql IS NOT NULL ORDER BY name`).all()).results,
  });
  const before = await snapshot();
  expect(before.rows.length).toBeGreaterThan(1000);
  expect(before.via).toBeGreaterThan(100);
  expect(before.indexes.map((i) => (i as { sql: string }).sql)).toEqual(INDEXES);

  // The migration's own rebuild, one D1 batch (wrangler applies a migration file as one transaction).
  const statements = rebuildStatements();
  expect(statements.some((s) => /^INSERT INTO notifications/i.test(s))).toBe(true);
  const results = await db.batch(statements.map((s) => db.prepare(s)));
  const written = results.reduce((a, r) => a + (r.meta.rows_written ?? 0), 0);
  const read = results.reduce((a, r) => a + (r.meta.rows_read ?? 0), 0);
  const perStatement = results.map((r, i) => `${statements[i]!.split('\n')[0]!.slice(0, 60)} → ${r.meta.rows_written ?? 0} written`);
  const n = before.rows.length;
  console.log(`0040 rebuild over ${n} notifications: ${written} rows written (${(written / n).toFixed(2)} per notification), ${read} rows read\n  ${perStatement.join('\n  ')}`);

  const after = await snapshot();
  expect(after.rows).toEqual(before.rows);
  expect(after.unread).toEqual(before.unread);
  expect(after.via).toBe(before.via);
  expect(after.indexes).toEqual(before.indexes);
  const table = (await db.prepare(`SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'notifications'`).first<string>('sql'))!;
  expect(table).toBe(
    `CREATE TABLE notifications (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('mention', 'comment', 'reply', 'assigned', 'share', 'system')),
  page_id TEXT NOT NULL, thread_id TEXT, comment_id TEXT, block_id TEXT, property_id TEXT,
  actor_id TEXT NOT NULL, snippet TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, read_at INTEGER, archived_at INTEGER
, via TEXT)`,
  );
  expect(await db.prepare(`SELECT COUNT(*) AS n FROM sqlite_schema WHERE name LIKE 'notifications_old%' OR name LIKE 'notifications_new%'`).first('n')).toBe(0);
  // Measured bound (see the log line): the copy, its primary-key and secondary index entries.
  expect(written / n).toBeLessThanOrEqual(10);
});
