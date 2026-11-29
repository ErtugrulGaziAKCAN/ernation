-- ErNation initial schema (spec section 4).
-- Conventions: ids are lowercase UUID text; timestamps are INTEGER milliseconds
-- since the Unix epoch (UTC); JSON columns are TEXT; enums are CHECK constraints;
-- booleans are INTEGER 0/1.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  avatar TEXT,
  role TEXT NOT NULL CHECK (role IN ('owner', 'membership_admin', 'member', 'guest')),
  google_sub TEXT UNIQUE,
  pw_salt TEXT,
  pw_hash TEXT,
  prefs TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  disabled_at INTEGER
);

CREATE TABLE invites (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL COLLATE NOCASE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'membership_admin', 'member', 'guest')),
  page_id TEXT,
  level TEXT CHECK (level IS NULL OR level IN ('none', 'view', 'comment', 'edit_content', 'edit', 'full')),
  created_by TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  client TEXT NOT NULL DEFAULT 'web' CHECK (client IN ('web', 'desktop'))
);

CREATE TABLE api_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE teamspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  icon TEXT,
  description TEXT,
  access TEXT NOT NULL CHECK (access IN ('open', 'closed', 'private')),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  archived_at INTEGER
);

CREATE TABLE teamspace_members (
  teamspace_id TEXT NOT NULL REFERENCES teamspaces (id),
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  position REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (teamspace_id, user_id)
);

-- space_id is a teamspace id when space_kind = 'teamspace', else the owner user id.
-- acl_id is 't:<teamspace>', 'p:<user>' or 'c:<page>' (spec section 7).
-- content_json (BlockNote JSON) is the content source of truth; content_md and
-- content_text are derived copies (export / search).
-- rid is a stable rowid alias (FTS join key, survives VACUUM); id is the public key.
-- search_title / search_body are normalizeForSearch() copies written by the app.
CREATE TABLE pages (
  rid INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  parent_id TEXT,
  parent_kind TEXT NOT NULL CHECK (parent_kind IN ('teamspace', 'private', 'page', 'database')),
  kind TEXT NOT NULL DEFAULT 'page' CHECK (kind IN ('page', 'database', 'row')),
  space_kind TEXT NOT NULL CHECK (space_kind IN ('teamspace', 'private')),
  space_id TEXT NOT NULL,
  acl_id TEXT NOT NULL,
  perm_custom INTEGER NOT NULL DEFAULT 0 CHECK (perm_custom IN (0, 1)),
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  title TEXT NOT NULL DEFAULT '',
  icon TEXT,
  cover TEXT,
  position REAL NOT NULL DEFAULT 0,
  props TEXT,
  computed TEXT,
  content_json TEXT,
  content_md TEXT,
  content_text TEXT NOT NULL DEFAULT '',
  search_title TEXT,
  search_body TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  edited_by TEXT NOT NULL,
  edited_at INTEGER NOT NULL,
  trashed_at INTEGER,
  seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE acl_grants (
  acl_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('none', 'view', 'comment', 'edit_content', 'edit', 'full')),
  PRIMARY KEY (acl_id, principal)
);

CREATE TABLE favorites (
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
  position REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, page_id)
);

CREATE TABLE databases (
  page_id TEXT PRIMARY KEY,
  schema TEXT NOT NULL DEFAULT '{}',
  views TEXT NOT NULL DEFAULT '[]',
  next_unique_id INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  block_id TEXT,
  author_id TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  resolved_at INTEGER
);
CREATE INDEX idx_comments_page ON comments (page_id, thread_id);

CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('mention', 'comment', 'reply')),
  page_id TEXT NOT NULL,
  comment_id TEXT,
  actor_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER
);

-- Change log: acl_id lets a reader fetch only rows of ACLs they can see.
CREATE TABLE changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  acl_id TEXT NOT NULL
);

CREATE TABLE history (
  page_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  PRIMARY KEY (page_id, at)
);

CREATE TABLE files (
  id TEXT PRIMARY KEY,
  page_id TEXT,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  chunks INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- epoch: random v4 UUID generated here; seq: change-log high-water mark.
INSERT INTO meta (key, value) VALUES
  ('epoch',
   lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' ||
         substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))),
  ('seq', '0');

CREATE INDEX idx_pages_parent ON pages (parent_id, position);
CREATE INDEX idx_pages_acl ON pages (acl_id);
CREATE INDEX idx_pages_trashed ON pages (trashed_at);
CREATE INDEX idx_changes_seq ON changes (seq);
CREATE INDEX idx_changes_acl_seq ON changes (acl_id, seq);
CREATE INDEX idx_acl_grants_principal ON acl_grants (principal);
CREATE INDEX idx_teamspace_members_user ON teamspace_members (user_id);
CREATE INDEX idx_sessions_user ON sessions (user_id);
CREATE INDEX idx_notifications_user_read ON notifications (user_id, read_at);

-- Full-text search: external-content table over pages, joined by the stable rid.
-- It indexes the Turkish-folded copies (search_title, search_body); the app writes
-- them with normalizeForSearch() and normalizes queries the same way.
CREATE VIRTUAL TABLE pages_fts USING fts5 (
  search_title,
  search_body,
  content = 'pages',
  content_rowid = 'rid',
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER pages_fts_ai AFTER INSERT ON pages BEGIN
  INSERT INTO pages_fts (rowid, search_title, search_body) VALUES (new.rid, new.search_title, new.search_body);
END;

CREATE TRIGGER pages_fts_ad AFTER DELETE ON pages BEGIN
  INSERT INTO pages_fts (pages_fts, rowid, search_title, search_body) VALUES ('delete', old.rid, old.search_title, old.search_body);
END;

CREATE TRIGGER pages_fts_au AFTER UPDATE OF search_title, search_body ON pages BEGIN
  INSERT INTO pages_fts (pages_fts, rowid, search_title, search_body) VALUES ('delete', old.rid, old.search_title, old.search_body);
  INSERT INTO pages_fts (rowid, search_title, search_body) VALUES (new.rid, new.search_title, new.search_body);
END;
