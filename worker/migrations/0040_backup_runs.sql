-- Plan 9 Task 3: the backup tool's run reports and the owners' system Inbox items (P9-R56, P9-R75).
-- One row per nightly backup or restore drill the tool reports (POST /api/backup/report, backup key
-- only): Settings › Yedekler reads the newest ones, the daily cron's backup watch tells the owners
-- when backups or drills go stale and deletes rows older than 400 days. Never content: ids, sizes,
-- counts and error codes only (the manifest name is `gece-YYYY-MM-DD[-n]`).
CREATE TABLE backup_runs (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('nightly', 'drill')),
  ok INTEGER NOT NULL CHECK (ok IN (0, 1)), started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL,
  manifest TEXT, bytes INTEGER, files INTEGER, code TEXT
);
CREATE INDEX backup_runs_kind ON backup_runs (kind, ok, finished_at);
-- A run's id is its kind and the tool's start time: the tool retries a report whose answer it lost
-- with the same body, and the retry is recorded and told once (review round 1, finding 6).
CREATE UNIQUE INDEX backup_runs_run ON backup_runs (kind, started_at);

-- The page-less `system` notification kind (F24, P9-R75): backup alerts in the owners' Inbox
-- (`actor_id 'system'`, `page_id ''`, `snippet '<code>:<n>'`). SQLite cannot change a CHECK, so the
-- table is rebuilt: the old one is renamed away, the live `CREATE TABLE` of `notifications` (0023 with
-- 0031's `via`, as sqlite_schema holds it) is created again verbatim under its own, unquoted name
-- except that the kind CHECK gains 'system', every row is copied with its rowid (the Inbox cursors
-- carry rowids), the old table goes, and every live index is recreated verbatim from its live `sql`
-- (0023, 0027, 0031; the table has no trigger). Nothing references `notifications`, so no foreign key
-- breaks. Measured cost (worker/test/notifications-rebuild.test.ts): about 5.5 D1 rows written per
-- notification (the copy, its primary key and the index entries), which counts against the daily
-- 100,000 writes on the deploy day.
PRAGMA defer_foreign_keys = true;
ALTER TABLE notifications RENAME TO notifications_old;
CREATE TABLE notifications (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('mention', 'comment', 'reply', 'assigned', 'share', 'system')),
  page_id TEXT NOT NULL, thread_id TEXT, comment_id TEXT, block_id TEXT, property_id TEXT,
  actor_id TEXT NOT NULL, snippet TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, read_at INTEGER, archived_at INTEGER
, via TEXT);
INSERT INTO notifications (rowid, id, user_id, kind, page_id, thread_id, comment_id, block_id, property_id, actor_id, snippet, created_at, read_at, archived_at, via)
  SELECT rowid, id, user_id, kind, page_id, thread_id, comment_id, block_id, property_id, actor_id, snippet, created_at, read_at, archived_at, via FROM notifications_old;
DROP TABLE notifications_old;
CREATE INDEX notifications_user ON notifications (user_id, archived_at, created_at);
CREATE INDEX notifications_page ON notifications (page_id);
CREATE INDEX notifications_unread ON notifications (user_id, created_at) WHERE read_at IS NULL AND archived_at IS NULL;
CREATE INDEX notifications_archived ON notifications (archived_at) WHERE archived_at IS NOT NULL;
CREATE INDEX notifications_agent ON notifications (via, created_at) WHERE via IS NOT NULL;
CREATE INDEX notifications_actor ON notifications (actor_id, created_at) WHERE thread_id IS NULL AND via IS NULL;
