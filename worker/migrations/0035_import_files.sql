-- Plan 8 Task 4 (P8-R90): an imported file is stored once per owner page, so a Notion file two pages
-- share (a synced block's image, a reused icon) is each page's own and follows that page's access and
-- purge. 0033 keyed `import_files` by the source key alone; it is keyed by (page, source key) now.
-- Nothing was imported before this migration (Task 4 adds the file route), so the table is rebuilt.
DROP TABLE import_files;
CREATE TABLE import_files (
  page_id TEXT NOT NULL, source_key TEXT NOT NULL, file_id TEXT NOT NULL, size INTEGER NOT NULL,
  PRIMARY KEY (page_id, source_key)
) WITHOUT ROWID;
