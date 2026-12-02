-- Plan 6 Task 6: backlinks. `page_links` holds one row per page a body links to (page mentions,
-- `pageLink` blocks, inline links to /p/<id>), written by the page room's D1 copy and, for pages
-- written before this migration, by the Workspace DO's backfill (F17). A backlink list reads it by
-- `to_id` and keeps only linking pages the reader can see (read-time masking); `from_id` serves the
-- room's rewrite and the purge. `pages.backlinks`: how the page shows its backlinks (F39).
-- (0022 search, 0023 comments, 0025 templates and 0026 search templates are Tasks 1, 3, 8 and 1.)
CREATE TABLE page_links (from_id TEXT NOT NULL, to_id TEXT NOT NULL, PRIMARY KEY (to_id, from_id)) WITHOUT ROWID;
CREATE INDEX page_links_from ON page_links (from_id);
ALTER TABLE pages ADD COLUMN backlinks TEXT NOT NULL DEFAULT 'popover' CHECK (backlinks IN ('expanded', 'popover', 'off'));
-- The body mentions, assignments and shares an actor made in the last hour (Task 6's per-actor
-- budget, NOTICES_PER_HOUR). Partial: comment notifications (thread_id set) cost no index write.
CREATE INDEX notifications_actor ON notifications (actor_id, created_at) WHERE thread_id IS NULL;
-- The backfill writes every page's baseline links: started again where 0022 already finished it
-- (it rewrites only columns that change, so the search text it wrote before costs no writes).
UPDATE meta SET value = '0' WHERE key = 'backfill';
