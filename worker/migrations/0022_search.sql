-- Plan 6 Task 1: search over row values (search_props), visibility inside the index, and a backfill.
-- pages_fts gets the folded text values of database rows (search_props, written by the Workspace DO
-- through shared searchPropsText) and search_acl: the page's ACL as one token ('t:<uuid>' becomes
-- 't<32 hex>'), NULL while the page is in the trash. A search matches only the ACLs the reader holds
-- inside FTS5, so pages they cannot see are never read, counted or ranked (P6-R61). The update
-- trigger writes the index only when one of its four values changes: a value write that changes
-- only a select writes no FTS rows; a share, move or trash that changes the ACL re-indexes the page.
-- search_body is cleared for every page with a body: until the backfill (Workspace DO, started by the
-- cron; P6-R63) rewrites it without page-reference labels (F1), only its title and values are searched.
-- meta.backfill holds the last rid the backfill did, or 'done'.
ALTER TABLE pages ADD COLUMN search_props TEXT;
ALTER TABLE pages ADD COLUMN search_acl TEXT GENERATED ALWAYS AS (CASE WHEN trashed_at IS NULL THEN replace(replace(acl_id, ':', ''), '-', '') END) VIRTUAL;
DROP TRIGGER pages_fts_ai; DROP TRIGGER pages_fts_ad; DROP TRIGGER pages_fts_au;
DROP TABLE pages_fts;
UPDATE pages SET search_body = NULL WHERE content_json IS NOT NULL;
CREATE VIRTUAL TABLE pages_fts USING fts5 (search_title, search_body, search_props, search_acl,
  content = 'pages', content_rowid = 'rid', tokenize = 'unicode61 remove_diacritics 2');
CREATE TRIGGER pages_fts_ai AFTER INSERT ON pages BEGIN
  INSERT INTO pages_fts (rowid, search_title, search_body, search_props, search_acl) VALUES (new.rid, new.search_title, new.search_body, new.search_props, new.search_acl);
END;
CREATE TRIGGER pages_fts_ad AFTER DELETE ON pages BEGIN
  INSERT INTO pages_fts (pages_fts, rowid, search_title, search_body, search_props, search_acl) VALUES ('delete', old.rid, old.search_title, old.search_body, old.search_props, old.search_acl);
END;
CREATE TRIGGER pages_fts_au AFTER UPDATE OF search_title, search_body, search_props, acl_id, trashed_at ON pages
WHEN old.search_title IS NOT new.search_title OR old.search_body IS NOT new.search_body OR old.search_props IS NOT new.search_props
  OR old.search_acl IS NOT new.search_acl BEGIN
  INSERT INTO pages_fts (pages_fts, rowid, search_title, search_body, search_props, search_acl) VALUES ('delete', old.rid, old.search_title, old.search_body, old.search_props, old.search_acl);
  INSERT INTO pages_fts (rowid, search_title, search_body, search_props, search_acl) VALUES (new.rid, new.search_title, new.search_body, new.search_props, new.search_acl);
END;
INSERT INTO pages_fts (pages_fts) VALUES ('rebuild');
-- idx_pages_acl gains the parent, the trash state and the id: the search `in` walk seeks a page's live
-- children under one ACL, so hidden and trashed children are never read (P6-R61, P6-R62), from the index
-- alone. It replaces the old index (an acl_id prefix serves every lookup that used it), so page inserts
-- write no more index rows; a trash or restore moves the entry.
DROP INDEX idx_pages_acl;
CREATE INDEX idx_pages_acl ON pages (acl_id, parent_id, trashed_at, id);
INSERT INTO meta (key, value) VALUES ('backfill', '0'); -- the last rid done, or 'done'
