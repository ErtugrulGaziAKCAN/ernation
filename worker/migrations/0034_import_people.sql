-- Notion import, people (Plan 8 Task 2): every Notion person is a mapped account or a placeholder.
-- A placeholder is a named person without an account: `placeholder = 1`, a fake
-- `notion-<notion id>@placeholder.invalid` email, disabled, never listable, never signed in.
-- `source` keeps Notion's user id (`notion:<id>`, F50) on mapped and placeholder rows alike; ids stay ErNation's.
-- `claim_email` is the real email a placeholder waits for: the account-creating paths claim the row in place.
ALTER TABLE users ADD COLUMN placeholder INTEGER NOT NULL DEFAULT 0 CHECK (placeholder IN (0, 1));
ALTER TABLE users ADD COLUMN source TEXT;
ALTER TABLE users ADD COLUMN claim_email TEXT COLLATE NOCASE;
CREATE UNIQUE INDEX users_source ON users (source) WHERE source IS NOT NULL;
CREATE UNIQUE INDEX users_claim_email ON users (claim_email) WHERE placeholder = 1;
