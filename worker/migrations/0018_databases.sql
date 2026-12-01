-- Databases (Plan 4 Task 5). The Workspace DO keeps an in-memory cache of each database it
-- touched; `databases.version` and `pages.dbv` are its freshness signal: every change of a row's own
-- columns moves the version, and the row carries the version it was last changed at, so a warm
-- cache reads the version row plus the rows with `dbv` above what it holds. Computed-only writes
-- (the DO's alone) move the version but not `dbv` (Plan 4 Task 6): never sync rows by `dbv` to
-- learn computed changes.
ALTER TABLE databases ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
-- `schema_version` moves only when the schema itself changes (P4-R82): the precondition of a schema
-- edit (`if_schema_version`), so a row write (which moves `version`) never refuses one. The trigger
-- below moves it on every write of a different schema: schema ops, a restore, a row write that adds
-- an option. `views` is not counted.
ALTER TABLE databases ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE databases ADD COLUMN synced TEXT NOT NULL DEFAULT '{}'; -- {"self": v, "targets": {"<db>": v}}: what computed values reflect
ALTER TABLE databases ADD COLUMN uid_prefix TEXT;
CREATE UNIQUE INDEX databases_uid_prefix ON databases (uid_prefix) WHERE uid_prefix IS NOT NULL;
ALTER TABLE pages ADD COLUMN dbv INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pages ADD COLUMN unique_num INTEGER;
ALTER TABLE pages ADD COLUMN props_edited_at INTEGER;
-- 1 for a page below a database row (spec §17, P4-R35): /api/tree leaves it out without a lookup
-- per page. Set where pages are created and moved (pages/write.ts); rows themselves never move.
ALTER TABLE pages ADD COLUMN under_row INTEGER NOT NULL DEFAULT 0;
CREATE INDEX pages_rows_dbv ON pages (parent_id, dbv) WHERE kind = 'row';
CREATE INDEX pages_unique_num ON pages (parent_id, unique_num) WHERE unique_num IS NOT NULL;
ALTER TABLE history ADD COLUMN format TEXT NOT NULL DEFAULT 'yjs' CHECK (format IN ('yjs', 'database'));
-- `computed` is not in the update list: only the DO writes it and keeps its cache in step. The DO
-- bumps `databases.version` once per database in its batch and sets `dbv` in the same statement as
-- its row insert or update (never 0 then), so `new.dbv = 0` and `new.dbv IS old.dbv` keep the
-- triggers off the DO's own writes (P4-R19): only writes that bypass the DO fire them (title PATCH,
-- the room's D1 copy of a row body, trash/restore, moves, ACL moves, rows created outside the DO).
-- COALESCE keeps a row under a page without a `databases` row insertable.
CREATE TRIGGER rows_version_ai AFTER INSERT ON pages WHEN new.kind = 'row' AND new.dbv = 0 BEGIN
  UPDATE databases SET version = version + 1 WHERE page_id = new.parent_id;
  UPDATE pages SET dbv = COALESCE((SELECT version FROM databases WHERE page_id = new.parent_id), 0) WHERE rid = new.rid;
END;
CREATE TRIGGER rows_version_au AFTER UPDATE OF title, icon, props, trashed_at, acl_id, parent_id, position, edited_at, edited_by, unique_num ON pages
WHEN new.kind = 'row' AND new.dbv IS old.dbv BEGIN
  UPDATE databases SET version = version + 1 WHERE page_id IN (new.parent_id, old.parent_id);
  UPDATE pages SET dbv = COALESCE((SELECT version FROM databases WHERE page_id = new.parent_id), 0) WHERE rid = new.rid;
END;
-- `WHEN` keeps a write that sets the schema it already has (rows.ts `COALESCE(?, schema)`) from
-- moving it; recursive triggers are off, and this one updates another column.
CREATE TRIGGER databases_schema_version AFTER UPDATE OF schema ON databases WHEN new.schema IS NOT old.schema BEGIN
  UPDATE databases SET schema_version = schema_version + 1 WHERE page_id = new.page_id;
END;
