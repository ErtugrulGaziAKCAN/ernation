import { beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryStorage } from './memory-storage';

// P8-R83/R84: a room that went stale (the room closed it with 4410) with no editor watching ends
// itself: nothing waits to be delivered, its mark is cleared, its copy is deleted and an editor
// opened later gets a fresh room (review finding 2).

type Store<T> = { get(): T; set(v: T): void; subscribe(l: () => void): () => void };
const store = <T,>(v: T): Store<T> => {
  const ls = new Set<() => void>();
  return { get: () => v, set(n) { if (n !== v) { v = n; [...ls].forEach((l) => l()); } }, subscribe: (l) => (ls.add(l), () => ls.delete(l)) };
};
type Fake = {
  pending: Store<boolean>; ended: Store<null | 'no_access' | 'deleted'>; status: Store<'connecting' | 'synced' | 'reconnecting'>; stale: Store<boolean>;
  loaded: Promise<void>; provider: unknown; keepsLocal(): boolean; destroyed: boolean; destroy(): void;
};
const rooms: Fake[] = [];
function fakeRoom(): Fake {
  const r: Fake = {
    pending: store(true),
    ended: store<null | 'no_access' | 'deleted'>(null),
    status: store<'connecting' | 'synced' | 'reconnecting'>('reconnecting'),
    stale: store(false),
    loaded: Promise.resolve(),
    provider: { awareness: { getLocalState: () => ({}), setLocalState: vi.fn() } },
    keepsLocal: () => true,
    destroyed: false,
    destroy() { r.destroyed = true; },
  };
  rooms.push(r);
  return r;
}
const openedWith: { persistAs?: string }[] = [];
vi.mock('../src/editor/room', () => ({ openRoom: (_id: string, o: { persistAs?: string }) => (openedWith.push(o), fakeRoom()) }));

const deleted: string[] = [];
vi.mock('../src/page/unsynced', async (orig) => ({
  ...(await orig<typeof import('../src/page/unsynced')>()),
  deleteCopy: async (name: string) => void deleted.push(name),
  whileUnused: async (_n: string, fn: () => unknown) => (await fn(), true),
}));

describe('a stale room nobody watches', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
    rooms.length = 0;
    deleted.length = 0;
  });

  it('closes itself with its mark cleared and its copy deleted, and the next editor gets a fresh room', async () => {
    const live = await import('../src/editor/live-rooms');
    const unsynced = await import('../src/page/unsynced');
    unsynced.setUnsyncedOwner('u');
    live.setRoomsOwner('u');
    const first = live.acquireRoom('p1') as unknown as Fake;
    live.releaseRoom('p1'); // the editor left; edits wait in the background room
    await Promise.resolve();
    expect(live.isLive('p1')).toBe(true);
    first.stale.set(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(live.isLive('p1')).toBe(false);
    expect(first.destroyed).toBe(true);
    expect(unsynced.hasUnsynced('p1')).toBe(false);
    await vi.waitFor(() => expect(deleted).toEqual(['ern-v2-page-u-p1']));
    const second = live.acquireRoom('p1');
    expect(second).not.toBe(first);
    live.releaseRoom('p1');
  });

  it('openFresh makes the next room of that page open without a device copy, once (N2)', async () => {
    const live = await import('../src/editor/live-rooms');
    live.setRoomsOwner('u');
    openedWith.length = 0;
    live.openFresh('p9');
    live.acquireRoom('p9');
    await new Promise((r) => setTimeout(r, 0)); // its copy loaded
    rooms[rooms.length - 1]!.pending.set(false); // nothing to deliver: it closes when released
    live.releaseRoom('p9');
    live.acquireRoom('p9');
    live.releaseRoom('p9');
    expect(openedWith[0]!.persistAs).toBeUndefined();
    expect(openedWith[1]!.persistAs).toBe('ern-v2-page-u-p9');
  });
});
