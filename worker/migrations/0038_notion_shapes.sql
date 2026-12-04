-- Plan 7 Task 9c: two Notion response fields /v1 lacked.
-- `databases.parent_block`: the block that holds the database in its parent page's body (a column,
-- a toggle), Notion's `database_parent: { type: 'block_id' }`; NULL while not known, '' when known
-- to sit at the top of the body (or in no page's body). Written by the page room with its D1 copy
-- (rooms/db-parent.ts) when it changes. Safe on live data: a new nullable column, a partial index
-- over its NULL rows (every database at first: about one index row each), two meta rows.
ALTER TABLE databases ADD COLUMN parent_block TEXT;
-- NULL means not known yet: the Workspace DO's parent_block pass (databases/backfill.ts) gives each
-- such database its place from its parent's D1 body, '' for none (at the top, or no page parent). It
-- finds them through this partial index; the DO's first wake after this deploy starts it
-- (BACKFILL_KICK '0038'), the daily cron while any is left. Rooms, duplicates and template applies
-- write it as they go; a move clears it.
CREATE INDEX databases_unplaced ON databases (page_id) WHERE parent_block IS NULL;
-- The workspace's own id, Notion's `bot.workspace_id` (GET /v1/users/me). ErNation is one workspace,
-- so the id is made once here (a lowercase UUID v4) and never changes; a restore keeps it. One meta
-- row. This migration must stay numbered above 0036 (reserved for Plan 5b) and 0037 (Task 9b's).
INSERT OR IGNORE INTO meta (key, value)
SELECT 'workspace_id', lower(hex(substr(b, 1, 4))) || '-' || lower(hex(substr(b, 5, 2))) || '-4' || substr(lower(hex(substr(b, 7, 2))), 2) || '-'
  || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(substr(b, 9, 2))), 2) || '-' || lower(hex(substr(b, 11, 6)))
FROM (SELECT randomblob(16) AS b);
