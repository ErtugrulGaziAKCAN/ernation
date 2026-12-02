-- Plan 6 Task 1: search over row values (search_props), and a backfill (Workspace DO, F17).
-- pages_fts gets a third column: the folded text values of database rows, written by the
-- Workspace DO (shared searchPropsText). The update trigger now skips writes that change no
-- search text, so a value write that changes only a select writes no FTS rows. The backfill
-- rewrites every page's content_text / search_body without page-reference labels (F1) and fills
-- rows' search_props; meta.backfill holds the last rid it did, or 'done'.
ALTER TABLE pages ADD COLUMN search_props TEXT;
DROP TRIGGER pages_fts_ai; DROP TRIGGER pages_fts_ad; DROP TRIGGER pages_fts_au;
DROP TABLE pages_fts;
CREATE VIRTUAL TABLE pages_fts USING fts5 (search_title, search_body, search_props,
  content = 'pages', content_rowid = 'rid', tokenize = 'unicode61 remove_diacritics 2');
CREATE TRIGGER pages_fts_ai AFTER INSERT ON pages BEGIN
  INSERT INTO pages_fts (rowid, search_title, search_body, search_props) VALUES (new.rid, new.search_title, new.search_body, new.search_props);
END;
CREATE TRIGGER pages_fts_ad AFTER DELETE ON pages BEGIN
  INSERT INTO pages_fts (pages_fts, rowid, search_title, search_body, search_props) VALUES ('delete', old.rid, old.search_title, old.search_body, old.search_props);
END;
CREATE TRIGGER pages_fts_au AFTER UPDATE OF search_title, search_body, search_props ON pages
WHEN old.search_title IS NOT new.search_title OR old.search_body IS NOT new.search_body OR old.search_props IS NOT new.search_props BEGIN
  INSERT INTO pages_fts (pages_fts, rowid, search_title, search_body, search_props) VALUES ('delete', old.rid, old.search_title, old.search_body, old.search_props);
  INSERT INTO pages_fts (rowid, search_title, search_body, search_props) VALUES (new.rid, new.search_title, new.search_body, new.search_props);
END;
INSERT INTO pages_fts (pages_fts) VALUES ('rebuild');
INSERT INTO meta (key, value) VALUES ('backfill', '0'); -- the last rid done, or 'done'
