-- No api_tokens rows existed before this migration (fresh project), so no backfill.
-- Access tokens get a public id (random UUID v4) so they can be listed and
-- revoked without ever exposing the hash. SQLite cannot add a NOT NULL column
-- without a default; the application always sets it.
ALTER TABLE api_tokens ADD COLUMN id TEXT;
CREATE UNIQUE INDEX api_tokens_id ON api_tokens (id);
CREATE INDEX api_tokens_user ON api_tokens (user_id);
