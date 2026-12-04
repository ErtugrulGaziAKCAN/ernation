-- Plan 7 Task 5 (P7-R25/F18): which page holds a block, for /v1/blocks/:id. Only blocks that have
-- children are indexed (Notion clients ask a block id only for its children), so a page edit writes
-- rows only when a container appears or disappears: the page room appends the difference to its D1
-- copy. Safe on live data: a new empty table, its index and one meta row; the Workspace DO's backfill
-- fills it for pages no room copied since (200 pages a step, ~3 rows written a container).
CREATE TABLE block_index (block_id TEXT PRIMARY KEY, page_id TEXT NOT NULL);
CREATE INDEX block_index_page ON block_index (page_id);
INSERT INTO meta (key, value) VALUES ('block_index_backfill', '0'); -- the last rid done, or 'done'
