-- Plan 7 Task 9c: two Notion response fields /v1 lacked.
-- `databases.parent_block`: the block that holds the database in its parent page's body (a column,
-- a toggle), Notion's `database_parent: { type: 'block_id' }`; NULL at the top of the body or not yet
-- known. Written by the page room with its D1 copy (rooms/db-parent.ts) when it changes. Safe on live
-- data: a new nullable column and the backfill's watermark.
ALTER TABLE databases ADD COLUMN parent_block TEXT;
-- Pages written before this (and D1-side copies) get it from the block_index pass of the Workspace
-- DO's backfill, run again from the start (P7-R111): the same cursor and daily budget; container rows
-- already there cost no write. The DO's first wake after this deploy starts it (BACKFILL_KICK '0038').
UPDATE meta SET value = '0' WHERE key = 'block_index_backfill';
-- The workspace's own id, Notion's `bot.workspace_id` (GET /v1/users/me). ErNation is one workspace,
-- so the id is made once here (a lowercase UUID v4) and never changes; a restore keeps it. One meta
-- row. This migration must stay numbered above 0036 (Plan 5b's) and 0037 (Task 9b's).
INSERT OR IGNORE INTO meta (key, value)
SELECT 'workspace_id', lower(hex(substr(b, 1, 4))) || '-' || lower(hex(substr(b, 5, 2))) || '-4' || substr(lower(hex(substr(b, 7, 2))), 2) || '-'
  || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(substr(b, 9, 2))), 2) || '-' || lower(hex(substr(b, 11, 6)))
FROM (SELECT randomblob(16) AS b);
