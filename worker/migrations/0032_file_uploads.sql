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
