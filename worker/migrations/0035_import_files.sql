-- Plan 8 Task 4 (P8-R90): an imported file is stored once per owner page, so a Notion file two pages
-- share (a synced block's image, a reused icon) is each page's own and follows that page's access and
-- purge. 0033 keyed `import_files` by the source key alone; it is keyed by (page, source key) now.
-- `done` (P8-R92): 0 from the reservation until the bytes are stored (`at`: when it was reserved), so
-- an upload in flight or one that died is never answered as stored; 1 once stored. Rows are written
-- and read by their key only (no index on file_id). Nothing was imported before this migration (Task
-- 4 adds the file route), so the table is rebuilt.
DROP TABLE import_files;
CREATE TABLE import_files (
  page_id TEXT NOT NULL, source_key TEXT NOT NULL, file_id TEXT NOT NULL, size INTEGER NOT NULL,
  done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)), at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (page_id, source_key)
) WITHOUT ROWID;
