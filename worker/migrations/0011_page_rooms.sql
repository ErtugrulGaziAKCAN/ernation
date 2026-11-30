-- Plan 3 Task 2: page rooms (PageRoom Durable Object).
-- Version history holds gzip Yjs snapshots written by the page's room (spec §4, parity §2.17):
-- every 10 minutes while someone edits and 2 minutes after the last edit; 'restore' rows
-- name the version they restored. The 0001 table (text snapshot, one actor) was never
-- written, so it is replaced rather than migrated.
DROP TABLE history;
CREATE TABLE history (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  actors TEXT NOT NULL, -- JSON array of user ids
  kind TEXT NOT NULL CHECK (kind IN ('auto', 'restore')),
  restored_from TEXT,
  snapshot BLOB NOT NULL, -- gzip(Y.encodeStateAsUpdate)
  bytes INTEGER NOT NULL
);
CREATE INDEX history_page_at ON history(page_id, at DESC);

-- Pages deleted for good (trash purge) whose room storage still has to be emptied.
-- The daily cron drains it, at most 40 rooms a run (free-plan subrequest limit).
CREATE TABLE room_purge_queue (
  page_id TEXT PRIMARY KEY,
  queued_at INTEGER NOT NULL
);
