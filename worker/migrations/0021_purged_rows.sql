-- "Kalıcı olarak sil" is final (PR8-R1 c): the ids of database rows deleted for good from the
-- trash, per database. A database version restore never re-creates them and its preview leaves
-- them out. The cron's 30-day purge writes none (it keeps Plan 4 F9: a restore re-creates such a
-- row with an empty body). The rows go when their database is deleted for good.
-- (0019 is plan 5's views migration; 0020 is desktop_cancels.)
CREATE TABLE purged_rows (
  row_id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL,
  purged_at INTEGER NOT NULL
);
CREATE INDEX purged_rows_database ON purged_rows (database_id);

-- "Kalıcı olarak sil" names its pages by their queue time (room_purge_queue.queued_at): the batch
-- walks the subtree once, queues it, and every later statement reads the queue instead of walking
-- again. The cron's drain orders by the same column.
CREATE INDEX room_purge_queue_at ON room_purge_queue (queued_at);
