-- Plan 9 Task 2 (P9-R56, P9-R64): the room-side half of the rewind protection.
--
-- room_d1_lag: a page whose room holds a state its D1 copy lags behind (too large for D1, unreadable at
--   seed, or a copy that keeps failing), written once per state and deleted by the next copy that lands.
--   The nightly backup (Plan 9 Task 4/5) reads it and takes those pages' room state from the room itself.
-- epoch_guard: every D1 batch a room sends starts with `INSERT INTO epoch_guard SELECT 0 WHERE
--   meta.rooms_epoch IS NOT <the epoch the room's state belongs to>`: the CHECK fails the whole batch
--   (one transaction) when the rooms epoch moved, so a room that still holds a pre-rewind document
--   writes nothing into a rewound D1. The table stays empty (the only insert is the failing one).
-- `rooms_epoch` itself is 0033's (Plan 8 Task 5); no INSERT here.
CREATE TABLE room_d1_lag (
  page_id TEXT PRIMARY KEY, since INTEGER NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('too_large', 'unreadable', 'retrying'))
);
-- The CHECK is named: its name is what worker/src/rooms/epoch.ts (EPOCH_GUARD_TOKEN) recognises in the error.
CREATE TABLE epoch_guard (ok INTEGER NOT NULL CONSTRAINT rooms_epoch_stale_guard CHECK (ok = 1));
