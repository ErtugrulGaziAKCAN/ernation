import type { RoomTiming } from './timing';

/**
 * What a page room remembers between wakes (DO SQLite table `clock`):
 * - `lastEditAt` / `lastEditBy`: the newest edit, copied to D1 as `edited_at` / `edited_by`;
 * - `flushedAt` / `d1Dirty`: the last D1 copy and whether the document changed since;
 * - `snapFirstAt` / `snapActors`: the first edit not in a version snapshot yet, and who edited since the last one;
 * - `oversize`: the last D1 copy was skipped (too large, unreadable, or refused by D1); the editor shows the "too large" banner;
 * - `retryAt`: after a failed D1 batch nothing runs before this time (one flush interval later);
 * - `copyFailures` / `snapFailures`: failed D1 batches in a row; the third gives the copy or the snapshot up;
 * - `seedRejected`: the page's D1 content could not be read; the room started empty, is read-only and never copies to D1;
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
  oversize: boolean;
  retryAt: number | null;
  copyFailures: number;
  snapFailures: number;
  seedRejected: boolean;
  snapLost: boolean;
};

export function newClock(): RoomClock {
  return { lastEditAt: 0, lastEditBy: null, flushedAt: 0, d1Dirty: false, snapFirstAt: null, snapActors: [], oversize: false,
    retryAt: null, copyFailures: 0, snapFailures: 0, seedRejected: false, snapLost: false };
}

function flushAt(c: RoomClock, t: RoomTiming): number | null {
  return c.d1Dirty ? c.flushedAt + t.flushMs : null;
}

/** 2 min after the last edit, at the latest 10 min after the first edit not in a snapshot. */
function snapshotAt(c: RoomClock, t: RoomTiming): number | null {
  return c.snapFirstAt === null ? null : Math.min(c.snapFirstAt + t.snapshotMaxMs, c.lastEditAt + t.snapshotIdleMs);
}

export function dueWork(clock: RoomClock, now: number, t: RoomTiming): { flush: boolean; snapshot: boolean } {
  if (clock.retryAt !== null && now < clock.retryAt) return { flush: false, snapshot: false };
  const f = flushAt(clock, t);
  const s = snapshotAt(clock, t);
  return { flush: f !== null && now >= f, snapshot: s !== null && now >= s };
}

/** When the room's alarm should next fire: the earliest pending due time, never in the past nor before `retryAt`; null when nothing is pending. */
export function nextAlarm(clock: RoomClock, now: number, t: RoomTiming): number | null {
  const times = [flushAt(clock, t), snapshotAt(clock, t)].filter((x): x is number => x !== null);
  return times.length === 0 ? null : Math.max(now, clock.retryAt ?? 0, Math.min(...times));
}
