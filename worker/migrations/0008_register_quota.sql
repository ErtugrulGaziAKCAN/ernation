-- Daily caps on OAuth dynamic client registration (Task 17 fix round 1, spec §12).
-- POST /register is unauthenticated and every registration is one KV write
-- (free plan: 1,000 a day). Without a cap anyone could spend the whole KV write
-- quota and break consent, code exchange and refresh for every connection.
-- One row per UTC day and key: 'all' (everyone) or 'ip:<address>'. The daily
-- cron drops past days.
CREATE TABLE register_quota (
  day TEXT NOT NULL,
  key TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (day, key)
);
