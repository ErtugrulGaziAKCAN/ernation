-- Plan 3 Task 4: when the page body last changed, and who changed it.
-- pages.edited_at / edited_by move with every write of the row (title, icon, move, lock, and the
-- room's D1 copy), so they cannot tell whether the content is stale. The page room writes these
-- two with its D1 copy (its clock's lastEditAt / lastEditBy); REST and MCP read them and an AI
-- passes the time back as `if_unchanged_since`. NULL: the body was never edited (created_at /
-- created_by stand in).
ALTER TABLE pages ADD COLUMN content_edited_at INTEGER;
ALTER TABLE pages ADD COLUMN content_edited_by TEXT;
