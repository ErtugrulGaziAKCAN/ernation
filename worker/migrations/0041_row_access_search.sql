-- Plan 5b Task 6 (spec §7, P5b-R33; 0039 and 0040 are Plan 9's): a row a person is granted through a
-- people property (0036's `row_access`) is a search result for that person. `pages.search_acl` (the
-- page's ACL as FTS5 tokens, 0022, 0026) gains the row's own token `r<row id>` while the row has a
-- grant (`pages.row_granted = 1`, set by 0036's triggers): the reader's clause (`ACL_CLAUSE`) lists
-- `r<id>` for each row grant they hold, as it lists `c<id>` for each ACL. Same as 0026: NULL while
-- trashed or template content, and with no `'rebuild'` (P5b-R5, R16/F11): only the rows the new
-- expression changes are re-indexed, and those are the granted rows.
--
-- In production no row has a grant when this runs (Plan 5b ships 0036 and this migration together), so
-- steps 1 and 5 touch nothing and no stored `search_acl` value changes. A dev or e2e D1 that granted
-- rows after 0036 re-indexes them in steps 1 and 5. Task 9 Step 0 measures this on a production copy.
--
-- `pages_fts_au`'s column list gains `kind` and `row_granted` (R17/F12), the columns the expression
-- now reads: a row that gains its first grant, loses its last, or stops being a row is re-indexed.

-- 1. Take the granted rows out of the index with the value they were indexed with.
INSERT INTO pages_fts (pages_fts, rowid, search_title, search_body, search_props, search_acl)
SELECT 'delete', rid, search_title, search_body, search_props, search_acl FROM pages WHERE kind = 'row' AND row_granted = 1;
-- 2. The triggers read the column.
DROP TRIGGER pages_fts_ai; DROP TRIGGER pages_fts_ad; DROP TRIGGER pages_fts_au;
-- 3. The column again, with the row's token.
ALTER TABLE pages DROP COLUMN search_acl;
ALTER TABLE pages ADD COLUMN search_acl TEXT GENERATED ALWAYS AS (CASE WHEN trashed_at IS NULL AND template = 0 AND under_template = 0 THEN replace(replace(acl_id, ':', ''), '-', '') || CASE WHEN kind = 'row' AND row_granted = 1 THEN ' r' || replace(id, '-', '') ELSE '' END END) VIRTUAL;
-- 4. The triggers as 0026 has them; the UPDATE list gains `kind` and `row_granted`.
CREATE TRIGGER pages_fts_ai AFTER INSERT ON pages BEGIN
  INSERT INTO pages_fts (rowid, search_title, search_body, search_props, search_acl) VALUES (new.rid, new.search_title, new.search_body, new.search_props, new.search_acl);
END;
CREATE TRIGGER pages_fts_ad AFTER DELETE ON pages BEGIN
  INSERT INTO pages_fts (pages_fts, rowid, search_title, search_body, search_props, search_acl) VALUES ('delete', old.rid, old.search_title, old.search_body, old.search_props, old.search_acl);
END;
CREATE TRIGGER pages_fts_au AFTER UPDATE OF search_title, search_body, search_props, acl_id, trashed_at, template, under_template, kind, row_granted ON pages
WHEN old.search_title IS NOT new.search_title OR old.search_body IS NOT new.search_body OR old.search_props IS NOT new.search_props
  OR old.search_acl IS NOT new.search_acl BEGIN
  INSERT INTO pages_fts (pages_fts, rowid, search_title, search_body, search_props, search_acl) VALUES ('delete', old.rid, old.search_title, old.search_body, old.search_props, old.search_acl);
  INSERT INTO pages_fts (rowid, search_title, search_body, search_props, search_acl) VALUES (new.rid, new.search_title, new.search_body, new.search_props, new.search_acl);
END;
-- 5. The granted rows back in, with the new value.
INSERT INTO pages_fts (rowid, search_title, search_body, search_props, search_acl)
SELECT rid, search_title, search_body, search_props, search_acl FROM pages WHERE kind = 'row' AND row_granted = 1;
