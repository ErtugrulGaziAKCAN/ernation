import { describe, expect, it } from 'vitest';
import { dueWork, newClock, nextAlarm, type RoomClock } from '../src/rooms/schedule';
import { roomTiming, type RoomTiming } from '../src/rooms/timing';

// The page room's D1 copy and version snapshots (spec §4, §9): a flush at most every
// 30 s while there are changes, a snapshot 2 min after the last edit and at the latest
// 10 min after the first edit that is not in a snapshot yet.

const T: RoomTiming = { flushMs: 30_000, snapshotIdleMs: 120_000, snapshotMaxMs: 600_000, recheckMs: 60_000 };
const clock = (c: Partial<RoomClock> = {}): RoomClock => ({ ...newClock(), ...c });
const T0 = 1_800_000_000_000;

describe('room schedule', () => {
  it('flush is due 30 s after the previous flush, not before', () => {
    const c = clock({ d1Dirty: true, flushedAt: T0, lastEditAt: T0 + 5_000 });
    expect(dueWork(c, T0 + 29_999, T).flush).toBe(false);
    expect(dueWork(c, T0 + 30_000, T).flush).toBe(true);
    expect(nextAlarm(c, T0 + 10_000, T)).toBe(T0 + 30_000);
    // Nothing changed since the last flush: never due.
    expect(dueWork({ ...c, d1Dirty: false }, T0 + 90_000, T).flush).toBe(false);
  });

  it('snapshot is due 2 min after the last edit', () => {
    const c = clock({ lastEditAt: T0 + 40_000, snapFirstAt: T0 });
    expect(dueWork(c, T0 + 40_000 + 119_999, T).snapshot).toBe(false);
    expect(dueWork(c, T0 + 40_000 + 120_000, T).snapshot).toBe(true);
    expect(nextAlarm(c, T0 + 50_000, T)).toBe(T0 + 160_000);
  });

  it('snapshot is due 10 min after the first unsnapshotted edit while edits keep coming', () => {
    // Someone types every few seconds: the 2 min idle point keeps moving, the 10 min cap does not.
    const c = clock({ lastEditAt: T0 + 599_000, snapFirstAt: T0, d1Dirty: true, flushedAt: T0 + 590_000 });
    expect(dueWork(c, T0 + 599_999, T).snapshot).toBe(false);
    expect(dueWork(c, T0 + 600_000, T).snapshot).toBe(true);
    expect(nextAlarm(c, T0 + 599_500, T)).toBe(T0 + 600_000);
    // An overdue time is never in the past.
    expect(nextAlarm(c, T0 + 700_000, T)).toBe(T0 + 700_000);
  });

  it('nothing pending gives no alarm', () => {
    expect(nextAlarm(clock({ lastEditAt: T0, flushedAt: T0 }), T0 + 1_000, T)).toBeNull();
    expect(dueWork(clock(), T0, T)).toEqual({ flush: false, snapshot: false });
  });

  it('after a failed D1 batch nothing is due before retryAt', () => {
    const c = clock({ d1Dirty: true, lastEditAt: T0, snapFirstAt: T0, retryAt: T0 + 60_000 });
    expect(dueWork(c, T0 + 59_999, T)).toEqual({ flush: false, snapshot: false });
    expect(dueWork(c, T0 + 60_000, T).flush).toBe(true);
    expect(nextAlarm(c, T0 + 1_000, T)).toBe(T0 + 60_000);
  });

  it('uses the production timing unless a var overrides it', () => {
    expect(roomTiming({} as never)).toEqual(T);
    expect(roomTiming({ ROOM_FLUSH_MS: '1000', ROOM_SNAPSHOT_IDLE_MS: '2000', ROOM_SNAPSHOT_MAX_MS: '5000', ROOM_RECHECK_MS: '0' } as never))
      .toEqual({ flushMs: 1000, snapshotIdleMs: 2000, snapshotMaxMs: 5000, recheckMs: 0 });
    expect(roomTiming({ ROOM_FLUSH_MS: 'soon', ROOM_SNAPSHOT_IDLE_MS: '-5' } as never)).toEqual(T);
  });
});
