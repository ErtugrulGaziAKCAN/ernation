-- Plan 8 Task 1: the Notion import (spec §11). One import run, resumable over days and closed for
-- good at cutover (P8-R3); import keys are the owner's credential for the `tools/migrate` CLI,
-- stored as their SHA-256 only (as access tokens); `import_items` maps each Notion object to what
-- it became here (the import key reaches only these, F7); `import_files` deduplicates file uploads.
-- `pages.import_run` marks pages, databases and rows the open run created: they are read-only
-- until the run closes (P8-R2, F6); everything else stays writable. A run is 'closing' from the
-- close's first step until its last: a retry finishes what is left, then it is 'closed' (P8-R73).
-- An open run the owner throws away is 'discarding' while its items are deleted for good, then
-- 'discarded' (Plan 8 Task 12, P8-R97: never reopened; a new run may then start). 0033 is not live
-- yet (Plan 8 goes live in Task 13): this CHECK is edited in place, as P8-R73 did.
-- Plan 7 holds 0028–0032 (P7-R53); this file is 0033. The people columns (placeholder, source,
-- claim_email) are Plan 8 Task 2's own migration (P8-R67).
CREATE TABLE import_runs (
  id TEXT PRIMARY KEY, source TEXT NOT NULL DEFAULT 'notion',
  state TEXT NOT NULL CHECK (state IN ('open', 'closing', 'closed', 'discarding', 'discarded')),
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, closed_at INTEGER
);
CREATE TABLE import_keys (
  key_hash TEXT PRIMARY KEY, run_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, revoked_at INTEGER, last_used_at INTEGER
);
CREATE TABLE import_items (
  source_id TEXT PRIMARY KEY, kind TEXT NOT NULL, target_id TEXT NOT NULL,
  hash TEXT NOT NULL, run_id TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE INDEX import_items_target ON import_items (target_id);
CREATE INDEX import_items_run_kind ON import_items (run_id, kind);
CREATE TABLE import_files (
  source_key TEXT PRIMARY KEY, file_id TEXT NOT NULL, page_id TEXT NOT NULL, size INTEGER NOT NULL
);
ALTER TABLE pages ADD COLUMN import_run TEXT; -- set on pages, databases and rows created by an open import run; NULL otherwise
CREATE INDEX pages_import_run ON pages (import_run) WHERE import_run IS NOT NULL;
INSERT OR IGNORE INTO meta (key, value) VALUES ('rooms_epoch', '0');
