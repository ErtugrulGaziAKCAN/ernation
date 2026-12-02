-- Database views (Plan 5 Task 1, spec §4). A linked view block shows a database on another page
-- through its own view set: one `linked_views` row per block, keyed by the host page and the
-- block's id (creating it twice for the same block is idempotent, F15), written only by the
-- Workspace DO. View writes move their own counters (F7): `databases.views_version` for a
-- database's views, `linked_views.version` for a link's; never `databases.version` (rows) or
-- `schema_version` (schema). `inline` marks a database shown inside a page's body, `layout` holds
-- its row page layout (Task 9). A link deleted with its block is soft-deleted (`deleted_at`, Task 10
-- P5-R77): bringing the block back (undo, cut and paste) revives it with its settings; the weekly
-- cleanup purges it a day later.
CREATE TABLE linked_views (
  id TEXT PRIMARY KEY,            -- UUID v4; the database block's linkId
  host_id TEXT NOT NULL,          -- the page whose body holds the block
  block_id TEXT NOT NULL,         -- the block's id in the host body (F15)
  database_id TEXT NOT NULL,
  views TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  edited_at INTEGER NOT NULL,
  deleted_at INTEGER              -- set when its block was deleted; null while live
);
CREATE UNIQUE INDEX linked_views_host_block ON linked_views (host_id, block_id);
CREATE INDEX linked_views_database ON linked_views (database_id);
ALTER TABLE databases ADD COLUMN inline INTEGER NOT NULL DEFAULT 0;
ALTER TABLE databases ADD COLUMN layout TEXT NOT NULL DEFAULT '{}';
ALTER TABLE databases ADD COLUMN views_version INTEGER NOT NULL DEFAULT 0;
-- F12: a cover change must reach the DO cache, so the row-version trigger fires on `cover` too.
DROP TRIGGER rows_version_au;
CREATE TRIGGER rows_version_au AFTER UPDATE OF title, icon, cover, props, trashed_at, acl_id, parent_id, position, edited_at, edited_by, unique_num ON pages
WHEN new.kind = 'row' AND new.dbv IS old.dbv BEGIN
  UPDATE databases SET version = version + 1 WHERE page_id IN (new.parent_id, old.parent_id);
  UPDATE pages SET dbv = COALESCE((SELECT version FROM databases WHERE page_id = new.parent_id), 0) WHERE rid = new.rid;
END;
