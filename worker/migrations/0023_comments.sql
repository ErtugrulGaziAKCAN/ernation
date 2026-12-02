-- Plan 6 Task 3: comment threads and notifications (P6-R4 as amended by F5). 0001's `comments`
-- and `notifications` were never written, so they are rebuilt. Threads live in the page room's
-- Yjs document (`threads` map); these tables are the D1 copy the room writes first (it is the
-- source of truth, F23), plus what the Inbox reads.
DROP INDEX idx_comments_page; DROP TABLE comments;
DROP INDEX idx_notifications_user_read; DROP TABLE notifications;
CREATE TABLE comment_threads (
  id TEXT PRIMARY KEY, page_id TEXT NOT NULL,
  anchor TEXT NOT NULL CHECK (anchor IN ('page', 'text', 'block', 'property')),
  block_id TEXT, property_id TEXT, quote TEXT, reaction_only INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  resolved_at INTEGER, resolved_by TEXT, deleted_at INTEGER
);
CREATE INDEX comment_threads_page ON comment_threads (page_id, updated_at);
CREATE TABLE comments (
  id TEXT PRIMARY KEY, page_id TEXT NOT NULL, thread_id TEXT NOT NULL, block_id TEXT,
  author_id TEXT NOT NULL, body TEXT NOT NULL /* BlockNote JSON */, body_text TEXT NOT NULL DEFAULT '',
  reactions TEXT NOT NULL DEFAULT '[]' /* [{emoji, users}] */,
  created_at INTEGER NOT NULL, edited_at INTEGER, deleted_at INTEGER
);
CREATE INDEX comments_thread ON comments (thread_id, created_at);
CREATE INDEX comments_page ON comments (page_id);
CREATE TABLE notifications (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('mention', 'comment', 'reply', 'assigned', 'share')),
  page_id TEXT NOT NULL, thread_id TEXT, comment_id TEXT, block_id TEXT, property_id TEXT,
  actor_id TEXT NOT NULL, snippet TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, read_at INTEGER, archived_at INTEGER
);
CREATE INDEX notifications_user ON notifications (user_id, archived_at, created_at);
CREATE INDEX notifications_page ON notifications (page_id);
ALTER TABLE users ADD COLUMN inbox_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pages ADD COLUMN comments_top TEXT NOT NULL DEFAULT 'show' CHECK (comments_top IN ('show', 'off'));
ALTER TABLE pages ADD COLUMN comments_inline TEXT NOT NULL DEFAULT 'margin' CHECK (comments_inline IN ('margin', 'minimal'));
