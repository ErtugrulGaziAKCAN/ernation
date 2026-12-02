-- Plan 7 Task 6 (P7-R19/F12): agent comments name the connection they came through, as changes.via
-- does (0007). The plan's draft number 0029 is Task 3's (ruling P7-R53).
ALTER TABLE comments ADD COLUMN via TEXT; -- 't:<token id>' | 'o:<grant id>' for agent comments; NULL for the web session
-- The connection's label when the comment was written (a token's name, '<client> — OAuth'): the Inbox
-- names the connection from the comment itself, also after the token or grant row is purged (review F6).
ALTER TABLE comments ADD COLUMN via_label TEXT;
-- GET /v1/comments?block_id= finds a block's threads by their block (leaf blocks included, P7-R38/F31)
-- through this index instead of reading every thread. Only threads anchored to a block or text have one.
CREATE INDEX comment_threads_block ON comment_threads (block_id) WHERE block_id IS NOT NULL;
-- Agent comment notifications carry their connection (review I1): they count in the writer's hourly
-- budget (NOTICES_PER_HOUR) next to body mentions, assignments and shares (notifications_actor, 0024),
-- counted through this index; comments typed in the browser stay out of it (NULL, no index write).
ALTER TABLE notifications ADD COLUMN via TEXT;
CREATE INDEX notifications_agent ON notifications (actor_id, created_at) WHERE via IS NOT NULL;
-- /v1/search's empty query (P7-R80): the reader's pages and databases by edit time, one keyset page
-- per call. Per ACL and kind the newest after the cursor are a seek in this covering index (the
-- template and trash columns ride along so the seek reads no page row). Database rows stay out: they
-- are the bulk of page writes (imports, forms, the Workspace DO, moves of large databases), and each
-- would pay one more index write; they are read through their data source's query.
CREATE INDEX pages_recent ON pages (acl_id, kind, edited_at, id, trashed_at, template, under_template)
  WHERE trashed_at IS NULL AND template = 0 AND under_template = 0 AND kind <> 'row';
