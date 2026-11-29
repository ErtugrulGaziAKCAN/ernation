-- Read quota (D1 free plan: 5M rows read a day; spec §12, R23).
-- The caller's own shared private pages (myAclsSql) are found through this
-- partial index instead of a scan of every page.
CREATE INDEX idx_pages_private_custom ON pages (space_id) WHERE space_kind = 'private' AND perm_custom = 1;
-- The sidebar tree reads live non-row pages per ACL (database rows live in
-- database views, not in the tree), so trashed pages and rows are never read.
CREATE INDEX idx_pages_tree ON pages (acl_id) WHERE trashed_at IS NULL AND kind <> 'row';
-- changes.seq is the INTEGER PRIMARY KEY: this index duplicated the table's own order.
DROP INDEX idx_changes_seq;
