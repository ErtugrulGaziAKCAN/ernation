-- Login backoff state per email (spec §7 "giriş denemelerinde artan bekleme").
-- Unknown emails get rows too, so a wrong login costs the same for every email.
-- failures: counted attempts since the last quiet period (an attempt is counted
-- before its key is checked; a right key deletes the row).
-- last_failure_at / locked_until: ms since the Unix epoch (UTC); 0 = never / not locked.
CREATE TABLE login_attempts (
  email TEXT PRIMARY KEY COLLATE NOCASE,
  failures INTEGER NOT NULL DEFAULT 0,
  last_failure_at INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0
);
