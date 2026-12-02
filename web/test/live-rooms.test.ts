// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Room, RoomEnd, RoomStatus } from '../src/editor/room';

// The rooms a tab keeps open per page (F2) and the account's marker of pages whose edits a closed
// window kept on the device (page/unsynced.ts). A room that opens a copy the marker names takes the
// mark over: it clears once the copy is in the document and the room holds everything, also when
// the copy holds nothing the room lacks (the closed window's edits had reached the room before its
// confirmation did: loading the copy then makes no update, CI run 46868474550).

vi.hoisted(() => {
  // Node's own localStorage stub shadows jsdom's: a Map-backed one stands in.
  const m = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, String(v)), removeItem: (k: string) => void m.delete(k), clear: () => m.clear() },
  });
});

type Fake = { room: Room; loaded: () => void; status: (s: RoomStatus) => void; pending: (p: boolean) => void };
const fakes = new Map<string, Fake>();

vi.mock('../src/editor/room', async (orig) => {
  const real = await orig<typeof import('../src/editor/room')>();
  return {
    ...real,
    openRoom: (pageId: string): Room => {
      const status = real.createStore<RoomStatus>('connecting');
      const ended = real.createStore<RoomEnd | null>(null);
      const pending = real.createStore(false);
      let loaded = () => {};
      const room = {
        status,
        ended,
        pending,
        unsynced: pending,
        loaded: new Promise<void>((r) => (loaded = r)),
        keepsLocal: () => pending.get(),
        provider: { awareness: { getLocalState: () => ({}), setLocalState() {} } },
        destroy() {},
      } as unknown as Room;
      fakes.set(pageId, { room, loaded: () => loaded(), status: (s) => status.set(s), pending: (p) => pending.set(p) });
      return room;
    },
  };
});

import { acquireRoom, flushStoredRooms, isLive, releaseRoom, setRoomsOwner } from '../src/editor/live-rooms';
import { hasUnsynced, setUnsyncedOwner } from '../src/page/unsynced';

const UID = 'u1';
const marker = () => JSON.parse(localStorage.getItem(`ern.unsynced.${UID}`) ?? '[]') as string[];
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('live rooms and the unsynced marker', () => {
  beforeEach(() => {
    localStorage.clear();
    fakes.clear();
    setUnsyncedOwner(UID);
    setRoomsOwner(UID);
  });

  it('a flushed copy that holds nothing the room lacks clears its mark when the room closes', async () => {
    localStorage.setItem(`ern.unsynced.${UID}`, JSON.stringify(['p1']));
    const done = flushStoredRooms(UID, ['p1']);
    const f = fakes.get('p1')!;
    // The room syncs before the copy is loaded; the copy then adds nothing: no own edit at any point.
    f.status('synced');
    expect(marker()).toEqual(['p1']);
    f.loaded();
    await done;
    await tick();
    expect(isLive('p1')).toBe(false);
    expect(marker()).toEqual([]);
  });

  it('the mark stays until the copy is loaded and its edits are confirmed; leaving meanwhile is not at risk', async () => {
    localStorage.setItem(`ern.unsynced.${UID}`, JSON.stringify(['p2']));
    const done = flushStoredRooms(UID, ['p2']);
    const f = fakes.get('p2')!;
    f.status('synced');
    f.status('reconnecting');
    // Not loaded yet: the copy and its mark stay on the device, so the window need not ask.
    expect(marker()).toEqual(['p2']);
    expect(hasUnsynced('p2')).toBe(false);
    // The copy brings edits the room lacks.
    f.pending(true);
    f.loaded();
    await done;
    expect(marker()).toEqual(['p2']);
    expect(hasUnsynced('p2')).toBe(true);
    expect(isLive('p2')).toBe(true);
    f.status('synced');
    f.pending(false);
    expect(isLive('p2')).toBe(false);
    expect(marker()).toEqual([]);
    expect(hasUnsynced('p2')).toBe(false);
  });

  it('an editor opening a marked page clears the mark once its copy is in and nothing waits', async () => {
    localStorage.setItem(`ern.unsynced.${UID}`, JSON.stringify(['p3', 'other']));
    acquireRoom('p3');
    const f = fakes.get('p3')!;
    f.status('synced');
    f.loaded();
    await tick();
    expect(isLive('p3')).toBe(true);
    expect(marker()).toEqual(['other']);
    releaseRoom('p3');
    expect(isLive('p3')).toBe(false);
    expect(marker()).toEqual(['other']);
  });

  it('a page the marker does not name is not marked by opening it', async () => {
    acquireRoom('p4');
    const f = fakes.get('p4')!;
    f.status('synced');
    f.loaded();
    await tick();
    expect(marker()).toEqual([]);
    releaseRoom('p4');
    expect(marker()).toEqual([]);
  });
});
