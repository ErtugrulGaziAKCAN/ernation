import type { RoomTiming } from './timing';

/**
 * What a page room remembers between wakes (DO SQLite table `clock`):
 * - `lastEditAt` / `lastEditBy`: the newest edit, copied to D1 as `edited_at` / `edited_by`;
 * - `flushedAt` / `d1Dirty`: the last D1 copy and whether the document changed since;
 * - `snapFirstAt` / `snapActors`: the first edit not in a version snapshot yet, and who edited since the last one;
 * - `flushActors`: who edited since the last D1 copy that landed, in first-edit order (F19);
 * - `mentionBy`: since that copy, who added each user mention, by its `<block>:<user>` key (P6-R78): a
 *   mention the copy finds new is notified by its author (the last update that added it); a key
 *   missing here (a clock stored before this field) falls back to the first of `flushActors` other
 *   than the person mentioned;
 * - `oversize`: D1 can never hold the copy (too large, unreadable, or refused by D1 as too big); the editor shows the "too large" banner;
 * - `retryAt`: after a failed snapshot batch the snapshot is not tried before this time (one flush interval later);
 * - `copyFailures` / `copyRetryAt`: failed D1 copies in a row and when the next one is tried. A failing copy is its
 *   own state (D1 unreachable, not the page's fault): it stays dirty and the alarm retries it with a backoff that
 *   doubles from one flush interval up to COPY_BACKOFF_MAX_MS, until it lands (no banner);
 * - `snapFailures`: failed snapshot batches in a row; the third gives the snapshot up;
 * - `seedRejected`: the page's D1 content could not be read; the room started empty, is read-only and never copies to D1;
 * - `roomsEpoch`: the `meta.rooms_epoch` the stored state belongs to (Plan 9 Task 2): seed() records it, a room stored
 *   before this field adopts the value its first hello reads (null until then: its batches carry no guard); a
 *   batch whose guard finds another value resets the room (rooms/epoch.ts);
 * - `lag`: the reason of this page's `room_d1_lag` row while it has one (written once per state, deleted by the next landed copy);
 * - `snapLost`: a snapshot was given up (too large, or the third failure in a row): the current state may be in no version,
 *   so a restore saves it first (cleared when a snapshot is written).
 */
export type RoomClock = {
  lastEditAt: number;
  lastEditBy: string | null;
  flushedAt: number;
  d1Dirty: boolean;
  snapFirstAt: number | null;
  snapActors: string[];
  flushActors: string[];
  mentionBy: Record<string, string>;
  oversize: boolean;
  retryAt: number | null;
  copyFailures: number;
  copyRetryAt: number | null;
  snapFailures: number;
  seedRejected: boolean;
  snapLost: boolean;
  roomsEpoch: string | null;
  lag: LagReason | null;
};

/** Why a page's D1 copy lags its room (migration 0039 `room_d1_lag.reason`). */
export type LagReason = 'too_large' | 'unreadable' | 'retrying';

export function newClock(): RoomClock {
  return { lastEditAt: 0, lastEditBy: null, flushedAt: 0, d1Dirty: false, snapFirstAt: null, snapActors: [], flushActors: [], mentionBy: {}, oversize: false,
    retryAt: null, copyFailures: 0, copyRetryAt: null, snapFailures: 0, seedRejected: false, snapLost: false, roomsEpoch: null, lag: null };
}

/** The longest wait between two tries of a failing D1 copy. */
export const COPY_BACKOFF_MAX_MS = 15 * 60_000;

/** The wait after the `failures`-th failed copy in a row: one flush interval, doubling, at most COPY_BACKOFF_MAX_MS. */
export function copyBackoff(failures: number, t: RoomTiming): number {
  return Math.min(t.flushMs * 2 ** Math.min(Math.max(failures - 1, 0), 20), COPY_BACKOFF_MAX_MS);
}

function flushAt(c: RoomClock, t: RoomTiming): number | null {
  return c.d1Dirty ? Math.max(c.flushedAt + t.flushMs, c.copyRetryAt ?? 0) : null;
}

/** 2 min after the last edit, at the latest 10 min after the first edit not in a snapshot. */
function snapshotAt(c: RoomClock, t: RoomTiming): number | null {
  return c.snapFirstAt === null ? null : Math.min(c.snapFirstAt + t.snapshotMaxMs, c.lastEditAt + t.snapshotIdleMs);
}

export function dueWork(clock: RoomClock, now: number, t: RoomTiming): { flush: boolean; snapshot: boolean } {
  const f = flushAt(clock, t);
  const s = snapshotRetryAt(clock, t);
  return { flush: f !== null && now >= f, snapshot: s !== null && now >= s };
}

/** The snapshot's due time, not before `retryAt` (a failed snapshot batch waits one flush interval). */
function snapshotRetryAt(c: RoomClock, t: RoomTiming): number | null {
  const s = snapshotAt(c, t);
  return s === null ? null : Math.max(s, c.retryAt ?? 0);
}

/** When the room's alarm should next fire: the earliest pending due time (a failing copy's after its backoff, a failed snapshot's after `retryAt`), never in the past; null when nothing is pending. */
export function nextAlarm(clock: RoomClock, now: number, t: RoomTiming): number | null {
  const times = [flushAt(clock, t), snapshotRetryAt(clock, t)].filter((x): x is number => x !== null);
  return times.length === 0 ? null : Math.max(now, Math.min(...times));
}
