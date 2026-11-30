-- Final fix wave F1: files across several `Files` Durable Objects. A SQLite DO holds at most
-- 1 GB on the Workers Free plan (5 GB an account, shared with the page rooms), so one object
-- could never take the 4 GiB file quota. A file's chunks live in shard `files.shard`: shard 0 is
-- the original object (`idFromName('files')`), so every file stored before this migration (and
-- any row a Worker from before it inserts) stays where it is; shard n is `idFromName('files-n')`.
-- `file_shards` keeps the bytes reserved in each shard (the upload picks the first one under
-- 900 MB); the daily cron recounts it from the rows, as it does `files_bytes`. A shard has a row
-- once it was used, so a trash purge asks only those objects.
ALTER TABLE files ADD COLUMN shard INTEGER NOT NULL DEFAULT 0;
CREATE TABLE file_shards (
  shard INTEGER PRIMARY KEY,
  bytes INTEGER NOT NULL
);
INSERT INTO file_shards (shard, bytes) SELECT 0, COALESCE(SUM(size), 0) FROM files;
