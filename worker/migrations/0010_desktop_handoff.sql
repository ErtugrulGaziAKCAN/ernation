-- Google sign-in from the desktop app (Plan 2 Task 7): the browser that
-- finished the Google flow hands the app a one-time code over ernation://.
-- Only the code's SHA-256 is stored, with the user and a 60 s expiry; the app
-- redeems it once for its own desktop session. The daily cron drops expired rows;
-- the table stays a handful of rows, so it has no index besides the key.
CREATE TABLE desktop_handoffs (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
