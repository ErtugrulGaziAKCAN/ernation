-- AI connections (Plan 1 Task 17, spec §8).
-- changes.via names the connection a write came through: 't:<api_tokens.id>'
-- for an access token, 'o:<oauth_grants.id>' for an OAuth connection, NULL for
-- the web app. The label is read from those tables (they keep revoked rows).
ALTER TABLE changes ADD COLUMN via TEXT;

-- One row per OAuth grant the person allowed on ErNation's consent page. The
-- grant itself (tokens, encrypted props) lives in the OAUTH_KV namespace of
-- @cloudflare/workers-oauth-provider; this row is what Settings › Connections
-- lists and what every /mcp call checks, so revoking takes effect at once
-- (KV is eventually consistent, D1 is not). id is the provider's grant id.
CREATE TABLE oauth_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX idx_oauth_grants_user ON oauth_grants (user_id, client_id);
