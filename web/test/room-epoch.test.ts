import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addNoticeName, backoffMs, createRetry, createStale, EPOCH_WAIT_MS, hasNotice, holdStaleReloads, judgeHello, lastEpoch, loadCopy, noteStaleReload,
  noticeDropped, peekCopy, rememberEpoch, shouldReloadForStale, STALE_RELOAD_WINDOW_MS, takeNotice, takeNoticeName,
} from '../src/editor/room-epoch';
import { parseRoomMessage } from '../src/editor/room';
import { memoryStorage } from './memory-storage';

// The rooms epoch (Plan 8 Task 5, F24; P8-R77b, R83, R84, N1/N2): the epoch of a device copy is kept in
// the copy's own IndexedDB (loadCopy's `peek` reads it, `open(epoch)` writes it); a copy of another epoch is
// deleted before it opens (and so before any sync), with a notice; a copy with no stamp is legacy = '0'.

const NAME = 'ern-page-u-p';
const ACCOUNT = 'u';

type Peek = { exists: boolean; stamp: string | null };
function setup(o: { hello: string | null; peek: Peek; account?: string | null }) {
  const steps: string[] = [];
  const run = () =>
    loadCopy({
      name: NAME,
      account: o.account === undefined ? ACCOUNT : o.account,
      hello: Promise.resolve(o.hello),
      peek: async () => o.peek,
      drop: async () => void steps.push('drop'),
      open: async (epoch) => void steps.push(`open:${epoch}`),
      notice: () => steps.push('notice'),
    }).then(() => steps);
  return { steps, run };
}

describe('the rooms epoch of a device copy', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('sessionStorage', memoryStorage());
  });
  afterEach(() => vi.unstubAllGlobals());

  it('a stored copy with another epoch is discarded before sync and the notice shows', async () => {
    // The copy goes first, the (empty) copy opens after it, stamped with the room's epoch.
    expect(await setup({ hello: '2', peek: { exists: true, stamp: '1' } }).run()).toEqual(['drop', 'notice', 'open:2']);
  });

  it('a copy with the same epoch syncs', async () => {
    expect(await setup({ hello: '3', peek: { exists: true, stamp: '3' } }).run()).toEqual(['open:3']);
  });

  it("a copy with no stored epoch is legacy and counts as '0': kept at 0, dropped above 0 (P8-R77b)", async () => {
    expect(await setup({ hello: '0', peek: { exists: true, stamp: null } }).run()).toEqual(['open:0']);
    expect(await setup({ hello: '1', peek: { exists: true, stamp: null } }).run()).toEqual(['drop', 'notice', 'open:1']);
  });

  it('no notice for a page that has no copy on this device; it is stamped with the hello', async () => {
    expect(await setup({ hello: '2', peek: { exists: false, stamp: null } }).run()).toEqual(['open:2']);
    expect(lastEpoch(ACCOUNT)).toBe('2');
  });

  it('without a hello (offline) a copy opens with its own stamp and keeps what it has', async () => {
    expect(await setup({ hello: null, peek: { exists: true, stamp: '1' } }).run()).toEqual(['open:1']);
    expect(await setup({ hello: null, peek: { exists: true, stamp: null } }).run()).toEqual(['open:0']);
  });

  it('a new copy made offline after an epoch was seen is stamped with the last seen epoch', async () => {
    rememberEpoch(ACCOUNT, '2');
    expect(await setup({ hello: null, peek: { exists: false, stamp: null } }).run()).toEqual(['open:2']);
  });

  it('a new copy with no epoch known yet is not opened until the first hello (P8-R77b)', async () => {
    vi.useFakeTimers();
    expect(lastEpoch(ACCOUNT)).toBeNull();
    const steps: string[] = [];
    let hello: (e: string) => void = () => {};
    const done = loadCopy({
      name: NAME,
      account: ACCOUNT,
      hello: new Promise((r) => (hello = r)),
      peek: async () => ({ exists: false, stamp: null }),
      drop: async () => void steps.push('drop'),
      open: async (e) => void steps.push(`open:${e}`),
      notice: () => steps.push('notice'),
    });
    await vi.advanceTimersByTimeAsync(EPOCH_WAIT_MS * 3);
    expect(steps).toEqual([]);
    hello('9');
    await done;
    vi.useRealTimers();
    expect(steps).toEqual(['open:9']);
  });

  it('the wait for the hello ends after EPOCH_WAIT_MS', async () => {
    vi.useFakeTimers();
    const steps: string[] = [];
    const done = loadCopy({
      name: NAME,
      hello: new Promise(() => {}),
      peek: async () => ({ exists: true, stamp: '4' }),
      drop: async () => void steps.push('drop'),
      open: async (e) => void steps.push(`open:${e}`),
      notice: () => steps.push('notice'),
    });
    await vi.advanceTimersByTimeAsync(EPOCH_WAIT_MS);
    await done;
    vi.useRealTimers();
    expect(steps).toEqual(['open:4']);
  });

  it('blocked or full storage changes nothing about the copy: the epoch it opens with comes from the hello, never a storage read (N2)', async () => {
    const full = memoryStorage();
    full.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    vi.stubGlobal('localStorage', full);
    vi.stubGlobal('sessionStorage', memoryStorage(true));
    expect(await setup({ hello: '5', peek: { exists: true, stamp: '5' } }).run()).toEqual(['open:5']);
    expect(await setup({ hello: '5', peek: { exists: false, stamp: null } }).run()).toEqual(['open:5']);
    expect(lastEpoch(ACCOUNT)).toBeNull(); // not remembered, and nothing threw
    // The notice and the reload guard fall back quietly too.
    addNoticeName('x');
    expect(takeNoticeName('x')).toBe(false);
  });

  it('the room parses the hello message', () => {
    expect(parseRoomMessage('{"type":"hello","roomsEpoch":"4"}')).toEqual({ type: 'hello', roomsEpoch: '4' });
    expect(parseRoomMessage('{"type":"hello"}')).toBeNull();
    expect(parseRoomMessage('{"type":"hello","roomsEpoch":4}')).toBeNull();
  });

  it('the notice waits for an editor even when the room that dropped the copy closed first', () => {
    noticeDropped(NAME);
    expect(hasNotice(NAME)).toBe(true);
    expect(takeNotice(NAME)).toBe(true);
    expect(hasNotice(NAME)).toBe(false);
  });
});

describe('the stale path', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('sessionStorage', memoryStorage());
  });
  afterEach(() => vi.unstubAllGlobals());

  it('a hello is judged against the epoch the document was loaded under', () => {
    expect(judgeHello('1', '2')).toBe('stale');
    expect(judgeHello('2', '2')).toBe('ok');
    expect(judgeHello(null, '2')).toBe('ok');
  });

  it('goes stale once: socket cut first, then the copy closed and deleted, the notice kept, stale set', async () => {
    const steps: string[] = [];
    const go = createStale({
      name: NAME,
      disconnect: () => void steps.push('disconnect'),
      closeLocal: async () => void steps.push('close'),
      deleteCopy: async () => void steps.push('delete'),
      markStale: () => steps.push('stale'),
    });
    go();
    go();
    await new Promise((r) => setTimeout(r, 0));
    expect(steps).toEqual(['disconnect', 'close', 'delete', 'stale']);
    expect(takeNoticeName(NAME)).toBe(true);
  });

  it('keeps one notice per copy, so two stale pages both show it after a reload', () => {
    addNoticeName('a');
    addNoticeName('b');
    expect(takeNoticeName('a')).toBe(true);
    expect(takeNoticeName('a')).toBe(false);
    expect(takeNoticeName('b')).toBe(true);
  });
});

// N2: a page reloads for a 4410 at most once a minute; a second one inside it opens without its copy.
describe('the reload loop guard', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('allows the first reload, refuses a second within a minute, allows one after it', () => {
    const state: { value: unknown } = { value: null };
    vi.stubGlobal('history', {
      get state() {
        return state.value;
      },
      replaceState: (s: unknown) => void (state.value = s),
    });
    expect(shouldReloadForStale(1_000)).toBe(true);
    noteStaleReload(1_000);
    expect(shouldReloadForStale(1_000 + STALE_RELOAD_WINDOW_MS - 1)).toBe(false);
    expect(shouldReloadForStale(1_000 + STALE_RELOAD_WINDOW_MS)).toBe(true);
  });

  it('keeps what else lives in the history state', () => {
    const state: { value: unknown } = { value: { route: 'p' } };
    vi.stubGlobal('history', { get state() { return state.value; }, replaceState: (s: unknown) => void (state.value = s) });
    noteStaleReload(5);
    expect(state.value).toMatchObject({ route: 'p' });
  });

  it('with a history that cannot be written the guard cannot see the last reload and allows it', () => {
    vi.stubGlobal('history', { state: null, replaceState: () => { throw new Error('blocked'); } });
    noteStaleReload(1);
    expect(shouldReloadForStale(2)).toBe(true);
  });
});

describe('the reload loop guard per page (O3)', () => {
  beforeEach(() => {
    vi.stubGlobal('sessionStorage', memoryStorage());
    vi.stubGlobal('history', { state: null, replaceState: () => { throw new Error('wiped or blocked'); } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('with a history state that cannot hold it, sessionStorage still refuses a second reload within a minute', () => {
    expect(shouldReloadForStale(1_000, 'p1')).toBe(true);
    noteStaleReload(1_000, 'p1');
    expect(shouldReloadForStale(2_000, 'p1')).toBe(false);
    expect(shouldReloadForStale(2_000, 'p2')).toBe(true); // another page has its own count
    expect(shouldReloadForStale(1_000 + STALE_RELOAD_WINDOW_MS, 'p1')).toBe(true);
  });

  it('bounds the reloads of a page over ten minutes: at most three', () => {
    const t = (n: number) => 1_000 + n * STALE_RELOAD_WINDOW_MS;
    for (let n = 0; n < 3; n++) {
      expect(shouldReloadForStale(t(n), 'p1')).toBe(true);
      noteStaleReload(t(n), 'p1');
    }
    expect(shouldReloadForStale(t(3), 'p1')).toBe(false);
    expect(shouldReloadForStale(t(10), 'p1')).toBe(true); // ten minutes after the first
  });
});

// The owner's room reset in Settings (P8-R101 item 3) closes this tab's own open rooms with 4410: a
// tab reload would end the reset's loop, so while it runs a stale page reopens in place instead.
describe('the reload hold while this tab resets the rooms', () => {
  beforeEach(() => {
    vi.stubGlobal('sessionStorage', memoryStorage());
    vi.stubGlobal('history', { state: null, replaceState: () => undefined });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('refuses a reload while held, allows it once every hold is released; a release twice counts once', () => {
    const a = holdStaleReloads();
    const b = holdStaleReloads();
    expect(shouldReloadForStale(1_000, 'p1')).toBe(false);
    a();
    a();
    expect(shouldReloadForStale(1_000, 'p1')).toBe(false);
    b();
    expect(shouldReloadForStale(1_000, 'p1')).toBe(true);
  });
});

// O2: peekCopy with a fake IndexedDB.
describe('peekCopy', () => {
  afterEach(() => vi.unstubAllGlobals());

  function fakeDb(o: { stores: string[]; stamp?: unknown }) {
    const calls = { closed: 0, deleted: [] as string[] };
    const db = {
      objectStoreNames: { contains: (n: string) => o.stores.includes(n) },
      close: () => void calls.closed++,
      transaction: () => ({ objectStore: () => ({ get: () => { const r: { result: unknown; onsuccess?: () => void } = { result: o.stamp }; queueMicrotask(() => r.onsuccess?.()); return r; } }) }),
    };
    vi.stubGlobal('indexedDB', {
      open: () => {
        const req: { result: unknown; onsuccess?: () => void; onerror?: () => void; onupgradeneeded?: () => void } = { result: db };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
      deleteDatabase: (n: string) => void calls.deleted.push(n),
    });
    return calls;
  }

  it('a copy with its stores reads its stamp, closes the connection and deletes nothing', async () => {
    const calls = fakeDb({ stores: ['updates', 'custom'], stamp: '3' });
    expect(await peekCopy('c')).toEqual({ exists: true, stamp: '3' });
    expect(calls).toMatchObject({ closed: 1, deleted: [] });
  });

  it('a copy with no stamp is a legacy copy', async () => {
    fakeDb({ stores: ['updates', 'custom'] });
    expect(await peekCopy('c')).toEqual({ exists: true, stamp: null });
  });

  it('a database with no Yjs stores (what an aborted open leaves in some browsers) is no copy, and is deleted', async () => {
    const calls = fakeDb({ stores: [] });
    expect(await peekCopy('c')).toEqual({ exists: false, stamp: null });
    expect(calls).toMatchObject({ closed: 1, deleted: ['c'] });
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
    expect(provider.shouldConnect).toBe(false);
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
