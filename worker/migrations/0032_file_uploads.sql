-- Plan 7 Task 7: staged file uploads of the Notion-shaped API (POST /v1/file_uploads, P7-R21/F14).
-- An upload is created `pending`, its bytes sent once (`uploaded`), then attached to a page (a files
-- value, a media block, an icon or a cover: `attached`), or dropped by the daily cron an hour after
-- it was created (`expired`). While staged its bytes are an ordinary `files` row with no page
-- (`file_id`; `page_id` NULL), so `files_bytes`, the shard counters and the daily recount see them;
-- attaching gives that row its page. (Plan 7's migration numbers, ruling P7-R53: this task takes 0032.)
CREATE TABLE file_uploads (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL,
  size INTEGER, file_id TEXT, status TEXT NOT NULL CHECK (status IN ('pending', 'uploaded', 'attached', 'expired')),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX file_uploads_expiry ON file_uploads (expires_at) WHERE status IN ('pending', 'uploaded');
-- Review round 1 (P7-R82): an attach whose chunk retag failed is marked, and the cron retags it;
-- the 30-day cleanup of attached and expired rows reads by time; a person's staged bytes (at most
-- 200 MB) are summed from their page-less `files` rows.
ALTER TABLE file_uploads ADD COLUMN retag_pending INTEGER NOT NULL DEFAULT 0;
CREATE INDEX file_uploads_retag ON file_uploads (created_at) WHERE retag_pending = 1;
CREATE INDEX file_uploads_done ON file_uploads (created_at) WHERE status IN ('attached', 'expired');
CREATE INDEX files_staged ON files (created_by) WHERE page_id IS NULL;
