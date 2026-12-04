-- Plan 7 Task 1: integration token capabilities (Notion's names; spec §7 "Erişim anahtarı").
-- The column holds the token's capabilities as a JSON array in the order of shared/src/capabilities.ts.
-- The default is every capability, so a token minted before this migration keeps every right it had.
-- (0022–0027 are Plan 6's; Plan 7 starts at 0028, ruling P7-R50.)
ALTER TABLE api_tokens ADD COLUMN capabilities TEXT NOT NULL
  DEFAULT '["read_content","update_content","insert_content","read_comments","insert_comments","read_user_info","read_user_email"]';
