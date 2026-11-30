-- Databases (Plan 4 Task 5). The Workspace DO keeps an in-memory cache of each database it
-- touched; `databases.version` and `pages.dbv` are its freshness signal: every row change moves
-- the version, and the row carries the version it was last changed at, so a warm cache reads the
-- version row plus the rows with `dbv` above what it holds.
ALTER TABLE databases ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE databases ADD COLUMN synced TEXT NOT NULL DEFAULT '{}'; -- {"self": v, "targets": {"<db>": v}}: what computed values reflect
ALTER TABLE databases ADD COLUMN uid_prefix TEXT;
CREATE UNIQUE INDEX databases_uid_prefix ON databases (uid_prefix) WHERE uid_prefix IS NOT NULL;
ALTER TABLE pages ADD COLUMN dbv INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pages ADD COLUMN unique_num INTEGER;
ALTER TABLE pages ADD COLUMN props_edited_at INTEGER;
CREATE INDEX pages_rows_dbv ON pages (parent_id, dbv) WHERE kind = 'row';
CREATE INDEX pages_unique_num ON pages (parent_id, unique_num) WHERE unique_num IS NOT NULL;
ALTER TABLE history ADD COLUMN format TEXT NOT NULL DEFAULT 'yjs' CHECK (format IN ('yjs', 'database'));
-- `computed` is not in the update list: only the DO writes it and keeps its cache in step. The DO
-- bumps `databases.version` once per database in its batch and sets `dbv` in the same statement as
-- its row update, so `new.dbv IS old.dbv` keeps the trigger off the DO's own writes (P4-R19): only
-- writes that bypass the DO fire it (title PATCH, the room's D1 copy of a row body, trash/restore,
-- moves, ACL moves). COALESCE keeps a row under a page without a `databases` row insertable.
CREATE TRIGGER rows_version_ai AFTER INSERT ON pages WHEN new.kind = 'row' BEGIN
  UPDATE databases SET version = version + 1 WHERE page_id = new.parent_id;
  UPDATE pages SET dbv = COALESCE((SELECT version FROM databases WHERE page_id = new.parent_id), 0) WHERE rid = new.rid;
END;
CREATE TRIGGER rows_version_au AFTER UPDATE OF title, icon, props, trashed_at, acl_id, parent_id, position, edited_at, edited_by, unique_num ON pages
WHEN new.kind = 'row' AND new.dbv IS old.dbv BEGIN
  UPDATE databases SET version = version + 1 WHERE page_id IN (new.parent_id, old.parent_id);
  UPDATE pages SET dbv = COALESCE((SELECT version FROM databases WHERE page_id = new.parent_id), 0) WHERE rid = new.rid;
END;
