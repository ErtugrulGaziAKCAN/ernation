-- Plan 6 Task 1 after Task 8 (0025 templates): templates and the pages under them are no search
-- results and take no place in a search's caps, as trashed pages (P6-R61). Their `search_acl` (the
-- page's ACL as one FTS5 token, 0022) becomes NULL, so no reader's ACL clause matches them, and
-- idx_pages_acl gains `template`, so the search `in` walk never steps into a template. The FTS
-- triggers are re-created with the new column and the index is rebuilt.
-- (0023 comments and 0024 links are Plan 6 Tasks 3 and 6; 0025 is Task 8's.)
DROP TRIGGER pages_fts_ai; DROP TRIGGER pages_fts_ad; DROP TRIGGER pages_fts_au;
ALTER TABLE pages DROP COLUMN search_acl;
ALTER TABLE pages ADD COLUMN search_acl TEXT GENERATED ALWAYS AS (CASE WHEN trashed_at IS NULL AND template = 0 AND under_template = 0 THEN replace(replace(acl_id, ':', ''), '-', '') END) VIRTUAL;
CREATE TRIGGER pages_fts_ai AFTER INSERT ON pages BEGIN
  INSERT INTO pages_fts (rowid, search_title, search_body, search_props, search_acl) VALUES (new.rid, new.search_title, new.search_body, new.search_props, new.search_acl);
END;
CREATE TRIGGER pages_fts_ad AFTER DELETE ON pages BEGIN
  INSERT INTO pages_fts (pages_fts, rowid, search_title, search_body, search_props, search_acl) VALUES ('delete', old.rid, old.search_title, old.search_body, old.search_props, old.search_acl);
END;
CREATE TRIGGER pages_fts_au AFTER UPDATE OF search_title, search_body, search_props, acl_id, trashed_at, template, under_template ON pages
WHEN old.search_title IS NOT new.search_title OR old.search_body IS NOT new.search_body OR old.search_props IS NOT new.search_props
  OR old.search_acl IS NOT new.search_acl BEGIN
  INSERT INTO pages_fts (pages_fts, rowid, search_title, search_body, search_props, search_acl) VALUES ('delete', old.rid, old.search_title, old.search_body, old.search_props, old.search_acl);
  INSERT INTO pages_fts (rowid, search_title, search_body, search_props, search_acl) VALUES (new.rid, new.search_title, new.search_body, new.search_props, new.search_acl);
END;
INSERT INTO pages_fts (pages_fts) VALUES ('rebuild');
DROP INDEX idx_pages_acl;
CREATE INDEX idx_pages_acl ON pages (acl_id, parent_id, trashed_at, template, id);
