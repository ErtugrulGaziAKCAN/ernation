import { beforeEach, describe, expect, it, vi } from 'vitest';
import { copyEpoch, addNoticeName, backoffMs, createRetry, createStale, EPOCH_WAIT_MS, hasNotice, isStale, judgeHello, lastEpoch, loadCopy, noticeDropped, rememberEpoch, storeCopyEpoch, takeNotice, takeNoticeName } from '../src/editor/room-epoch';
import { parseRoomMessage } from '../src/editor/room';
import { memoryStorage } from './memory-storage';

// The rooms epoch (Plan 8 Task 5, F24): a device copy made under another epoch is deleted
// before it opens (and so before any sync), with a notice; the room says its epoch in its hello.

const NAME = 'ern-page-u-p';

function setup(hello: string | null, exists = true) {
  const steps: string[] = [];
  const run = () =>
    loadCopy({
      name: NAME,
      hello: Promise.resolve(hello),
      exists: async () => exists,
      drop: async () => void steps.push('drop'),
      open: async () => void steps.push('open'),
      notice: () => steps.push('notice'),
    }).then(() => steps);
  return { steps, run };
}

describe('the rooms epoch of a device copy', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
  });

  it('a stored copy with another epoch is discarded before sync and the notice shows', async () => {
    storeCopyEpoch(NAME, '1');
    const { run } = setup('2');
    // The copy goes first, the (empty) copy opens after it: nothing old can reach the room.
    expect(await run()).toEqual(['drop', 'notice', 'open']);
    expect(copyEpoch(NAME)).toBe('2');
  });

  it('a copy with the same epoch syncs', async () => {
    storeCopyEpoch(NAME, '3');
    expect(await setup('3').run()).toEqual(['open']);
    expect(copyEpoch(NAME)).toBe('3');
  });

  it("a copy with no stored epoch counts as '0'", async () => {
    expect(copyEpoch(NAME)).toBe('0');
    expect(await setup('0').run()).toEqual(['open']);
    vi.stubGlobal('localStorage', memoryStorage());
    expect(await setup('1').run()).toEqual(['drop', 'notice', 'open']);
  });

  it('no notice for a page that has no copy on this device', async () => {
    expect(await setup('2', false).run()).toEqual(['open']);
    expect(copyEpoch(NAME)).toBe('2');
  });

  it('without a hello (offline) the copy opens and keeps what it has', async () => {
    storeCopyEpoch(NAME, '1');
    expect(await setup(null).run()).toEqual(['open']);
    expect(copyEpoch(NAME)).toBe('1');
  });

  it('the wait for the hello ends after EPOCH_WAIT_MS', async () => {
    vi.useFakeTimers();
    const steps: string[] = [];
    const done = loadCopy({
      name: NAME,
      hello: new Promise(() => {}),
      exists: async () => true,
      drop: async () => void steps.push('drop'),
      open: async () => void steps.push('open'),
      notice: () => steps.push('notice'),
    });
    await vi.advanceTimersByTimeAsync(EPOCH_WAIT_MS);
    await done;
    expect(steps).toEqual(['open']);
    vi.useRealTimers();
  });

  it('a hello that comes after the copy opened tells a stale copy from a current one', () => {
    storeCopyEpoch(NAME, '5');
    expect([isStale(NAME, '5'), isStale(NAME, '6')]).toEqual([false, true]);
    expect(parseRoomMessage('{"type":"hello"}')).toBeNull();
    expect(parseRoomMessage('{"type":"hello","roomsEpoch":4}')).toBeNull();
    expect(parseRoomMessage('{"type":"hello","roomsEpoch":"4"}')).toEqual({ type: 'hello', roomsEpoch: '4' });
  });

  it('the notice waits for an editor even when the room that dropped the copy closed first', () => {
    noticeDropped(NAME);
    expect(hasNotice(NAME)).toBe(true);
    expect(takeNotice(NAME)).toBe(true);
    expect(hasNotice(NAME)).toBe(false);
  });
});

// P8-R77: the client remembers the last epoch it saw, per account; a copy made after that point is
// stamped with it, and only an unstamped copy that was there before counts as '0'.
describe('the last epoch the client saw', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
  });
  const ACCOUNT = 'u';
  const open = (hello: string | null, exists: boolean) => {
    const steps: string[] = [];
    return loadCopy({
      name: NAME,
      account: ACCOUNT,
      hello: Promise.resolve(hello),
      exists: async () => exists,
      drop: async () => void steps.push('drop'),
      open: async () => void steps.push('open'),
      notice: () => steps.push('notice'),
    }).then(() => steps);
  };

  it('a copy made after an epoch was seen is stamped with it, so a later hello of another epoch drops it', async () => {
    rememberEpoch(ACCOUNT, '3');
    expect(await open(null, false)).toEqual(['open']); // new copy, offline
    expect(copyEpoch(NAME)).toBe('3');
    expect(isStale(NAME, '3')).toBe(false);
    expect(isStale(NAME, '4')).toBe(true);
    // The same on another account sees nothing.
    expect(lastEpoch('other')).toBeNull();
  });

  it('a new copy with no epoch known yet is not opened for sync until the first hello, which stamps it (P8-R77b)', async () => {
    vi.useFakeTimers();
    expect(lastEpoch(ACCOUNT)).toBeNull();
    const steps: string[] = [];
    let hello: (e: string) => void = () => {};
    const done = loadCopy({
      name: NAME,
      account: ACCOUNT,
      hello: new Promise((r) => (hello = r)),
      exists: async () => false,
      drop: async () => void steps.push('drop'),
      open: async () => void steps.push('open'),
      notice: () => steps.push('notice'),
    });
    // Past the wait for the hello: still closed, nothing adopted, nothing stamped.
    await vi.advanceTimersByTimeAsync(EPOCH_WAIT_MS * 3);
    expect(steps).toEqual([]);
    expect(copyEpoch(NAME)).toBe('0');
    hello('9');
    await done;
    vi.useRealTimers();
    expect(steps).toEqual(['open']);
    expect(copyEpoch(NAME)).toBe('9');
    expect(lastEpoch(ACCOUNT)).toBe('9');
    expect(isStale(NAME, '10')).toBe(true);
  });

  it('a new copy made offline after an epoch was seen is kept: stamped with the last seen epoch', async () => {
    rememberEpoch(ACCOUNT, '2');
    expect(await open(null, false)).toEqual(['open']);
    expect(copyEpoch(NAME)).toBe('2');
    expect(isStale(NAME, '2')).toBe(false);
  });

  it('a legacy copy with no stamp is dropped once the epoch is above 0, and kept at 0', async () => {
    expect(await open('0', true)).toEqual(['open']);
    vi.stubGlobal('localStorage', memoryStorage());
    expect(await open('1', true)).toEqual(['drop', 'notice', 'open']);
    expect(copyEpoch(NAME)).toBe('1');
  });

  it("only an unstamped copy that was there before counts as '0', whatever the client saw since", async () => {
    rememberEpoch(ACCOUNT, '5');
    expect(await open('5', true)).toEqual(['drop', 'notice', 'open']);
    expect(copyEpoch(NAME)).toBe('5');
  });

  it('a new copy opened while online is stamped with the epoch of that hello, not dropped for an older memory', async () => {
    rememberEpoch(ACCOUNT, '3');
    expect(await open('4', false)).toEqual(['open']);
    expect(copyEpoch(NAME)).toBe('4');
    expect(lastEpoch(ACCOUNT)).toBe('4');
  });
});

// P8-R83/R84: the room closes a stale socket with 4410; the late hello is judged against the epoch
// this document was loaded under, never the shared stamp.
describe('the stale path', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('sessionStorage', memoryStorage());
  });

  it('a hello is judged against the epoch the document was loaded under, not the shared stamp', () => {
    // Tab A re-stamped the shared copy with '2'; tab B's document was loaded under '1'.
    storeCopyEpoch(NAME, '2');
    expect(judgeHello('1', '2')).toBe('stale');
    expect(judgeHello('2', '2')).toBe('ok');
    // A document with nothing loaded yet (new) accepts the first hello.
    expect(judgeHello(null, '2')).toBe('ok');
  });

  it('goes stale once: socket cut first, then the copy closed and deleted, the notice kept, stale set', async () => {
    const steps: string[] = [];
    storeCopyEpoch(NAME, '1');
    const go = createStale({
      name: NAME,
      disconnect: () => void steps.push('disconnect'),
      closeLocal: async () => void steps.push('close'),
      deleteCopy: async () => void steps.push('delete'),
      markStale: () => steps.push('stale'),
    });
    go();
    go();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(steps).toEqual(['disconnect', 'close', 'delete', 'stale']);
    expect(copyEpoch(NAME)).toBe('0'); // the stamp went with the copy
  });

  it('keeps one notice per copy, so two stale pages both show it after a reload', () => {
    addNoticeName('a');
    addNoticeName('b');
    expect(takeNoticeName('a')).toBe(true);
    expect(takeNoticeName('a')).toBe(false);
    expect(takeNoticeName('b')).toBe(true);
  });
});

describe('a room whose epoch cannot be read (close 1011, P8-R84 F5)', () => {
  it('backs off 1 s, doubling, up to 30 s', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(backoffMs)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });

  it('retries on the schedule and starts over after a hello', () => {
    vi.useFakeTimers();
    const provider = { shouldConnect: true, connects: 0, connect() { this.connects++; this.shouldConnect = true; } };
    const retry = createRetry(provider, () => true);
    retry.failed();
    expect(provider.shouldConnect).toBe(false); // the library's own 100 ms retry is off
    vi.advanceTimersByTime(999);
    expect(provider.connects).toBe(0);
    vi.advanceTimersByTime(1);
    expect(provider.connects).toBe(1);
    retry.failed();
    vi.advanceTimersByTime(1999);
    expect(provider.connects).toBe(1);
    vi.advanceTimersByTime(1);
    expect(provider.connects).toBe(2);
    retry.ok();
    retry.failed();
    vi.advanceTimersByTime(1000);
    expect(provider.connects).toBe(3);
    vi.useRealTimers();
  });

  it('does not reconnect a room that was destroyed meanwhile', () => {
    vi.useFakeTimers();
    let alive = true;
    const provider = { shouldConnect: true, connects: 0, connect() { this.connects++; } };
    createRetry(provider, () => alive).failed();
    alive = false;
    vi.advanceTimersByTime(60_000);
    expect(provider.connects).toBe(0);
    vi.useRealTimers();
  });
});
