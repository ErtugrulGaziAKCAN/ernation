-- Desktop Google sign-in attempts the app gave up on (Vazgeç, Tekrar dene, or
-- its wait ran out): POST /auth/desktop/cancel stores the SHA-256 of the app's
-- state (dstate) for 10 minutes, the life of the browser's flow cookie. The
-- Google callback and /auth/desktop/handoff refuse such a flow with a page that
-- says the app cancelled it, so no session is handed over. The daily cron drops
-- expired rows. (0019 is left to plan 5's views migration.)
CREATE TABLE desktop_cancels (
  state_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
