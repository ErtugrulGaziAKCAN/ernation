-- Plan 7 Task 6 (P7-R19/F12): agent comments name the connection they came through, as changes.via
-- does (0007). The plan's draft number 0029 is Task 3's (ruling P7-R53).
ALTER TABLE comments ADD COLUMN via TEXT; -- 't:<token id>' | 'o:<grant id>' for agent comments; NULL for the web session
-- GET /v1/comments?block_id= finds a block's threads by their block (leaf blocks included, P7-R38/F31)
-- through this index instead of reading every thread. Only threads anchored to a block or text have one.
CREATE INDEX comment_threads_block ON comment_threads (block_id) WHERE block_id IS NOT NULL;
