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

type Fake = {
  room: Room;
  loaded: () => void;
  status: (s: RoomStatus) => void;
  pending: (p: boolean) => void;
  destroyed: boolean;
  /** Reads of the copy again (`rereadLocal`) and what the next one does (default: nothing new). */
  rereads: number;
  onReread: () => Promise<boolean>;
};
const fakes = new Map<string, Fake>();

vi.mock('../src/editor/room', async (orig) => {
  const real = await orig<typeof import('../src/editor/room')>();
  const Y = await import('yjs');
  return {
    ...real,
    openRoom: (pageId: string): Room => {
      const status = real.createStore<RoomStatus>('connecting');
      const ended = real.createStore<RoomEnd | null>(null);
      const pending = real.createStore(false);
      let loaded = () => {};
      const fake = {} as Fake;
      const room = {
        doc: new Y.Doc(),
        status,
        ended,
        pending,
        unsynced: pending,
        loaded: new Promise<void>((r) => (loaded = r)),
        keepsLocal: () => pending.get(),
        rereadLocal: () => (fake.rereads++, fake.onReread()),
        provider: { awareness: { getLocalState: () => ({}), setLocalState() {} } },
        destroy: () => void (fake.destroyed = true),
      } as unknown as Room;
      Object.assign(fake, {
        room,
        loaded: () => loaded(),
        status: (s: RoomStatus) => status.set(s),
        pending: (p: boolean) => pending.set(p),
        destroyed: false,
        rereads: 0,
        onReread: () => Promise.resolve(false),
      });
      fakes.set(pageId, fake);
      return room;
    },
  };
});

import { writeBlocks, type Block } from '@ernation/shared';
import * as Y from 'yjs';
import { acquireRoom, flushStoredRooms, isLive, releaseRoom, setLegacyCopyIo, setRoomsOwner, type LegacyCopyIo } from '../src/editor/live-rooms';
import { hasUnsynced, markUnsynced, onPageHide, setUnsyncedOwner } from '../src/page/unsynced';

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
    // The copy is read once more (nothing new) before the room goes.
    await tick();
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
    await tick();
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
    await tick();
    expect(marker()).toEqual([]);
  });

  it('another tab\u2019s edits written to the shared copy after this room loaded are read, sent and confirmed before the copy goes (P6-R75)', async () => {
    acquireRoom('p5');
    const f = fakes.get('p5')!;
    f.status('synced');
    f.loaded();
    await tick();
    // Tab B typed offline into the same copy and closed; this tab (A, no edits of its own) leaves the page.
    f.onReread = () => (f.pending(true), Promise.resolve(true));
    releaseRoom('p5');
    await tick();
    expect(f.rereads).toBe(1);
    expect(isLive('p5')).toBe(true);
    expect(f.destroyed).toBe(false);
    // The room's mark holds them meanwhile (a window closed now: the next start sends them).
    expect(marker()).toEqual(['p5']);
    // The room confirmed them: the copy is read once more, nothing new, and only then the room goes.
    f.onReread = () => Promise.resolve(false);
    f.pending(false);
    await tick();
    expect(f.rereads).toBe(2);
    expect(isLive('p5')).toBe(false);
    expect(f.destroyed).toBe(true);
    expect(marker()).toEqual([]);
  });

  it('a room settled while shown reads the copy again when it is let go', async () => {
    acquireRoom('p6');
    const f = fakes.get('p6')!;
    f.status('synced');
    f.loaded();
    // Own edits, confirmed: the copy is read again before the mark clears.
    f.pending(true);
    f.pending(false);
    await tick();
    expect(f.rereads).toBe(1);
    expect(marker()).toEqual([]);
    releaseRoom('p6');
    await tick();
    expect(f.rereads).toBe(2);
    expect(isLive('p6')).toBe(false);
  });

  it('a read-only room whose copy brings edits it refuses still closes (the copy is kept for them)', async () => {
    acquireRoom('p9');
    const f = fakes.get('p9')!;
    f.status('synced');
    f.loaded();
    await tick();
    // The read brings edits, but the room refuses this connection's: unsynced, not pending.
    f.onReread = () => Promise.resolve(true);
    releaseRoom('p9');
    await tick();
    expect(isLive('p9')).toBe(false);
    expect(marker()).toEqual([]);
  });

  it('a room ended for an update (close 4426) closes but keeps its copy and mark: the reloaded bundle sends them', async () => {
    acquireRoom('p10');
    const f = fakes.get('p10')!;
    f.status('synced');
    f.loaded();
    f.pending(true);
    await tick();
    expect(marker()).toContain('p10');
    (f.room.ended as unknown as { set(v: RoomEnd): void }).set('update');
    releaseRoom('p10');
    await tick();
    expect(isLive('p10')).toBe(false);
    expect(f.destroyed).toBe(true);
    expect(marker()).toContain('p10');
    // An ended room for no access drops its copy and mark (P6-R76), as before.
    acquireRoom('p11');
    const g = fakes.get('p11')!;
    g.status('synced');
    g.loaded();
    g.pending(true);
    await tick();
    expect(marker()).toContain('p11');
    (g.room.ended as unknown as { set(v: RoomEnd): void }).set('no_access');
    releaseRoom('p11');
    await tick();
    expect(marker()).not.toContain('p11');
  });

  it('a copy that cannot be read again is kept with its mark', async () => {
    localStorage.setItem(`ern.unsynced.${UID}`, JSON.stringify(['p7']));
    acquireRoom('p7');
    const f = fakes.get('p7')!;
    f.onReread = () => Promise.reject(new Error('IndexedDB gone'));
    f.status('synced');
    f.loaded();
    releaseRoom('p7');
    await tick();
    expect(isLive('p7')).toBe(false);
    expect(marker()).toEqual(['p7']);
  });

  it('a window going away writes back the marks this tab still holds (another tab cleared the page)', () => {
    // (Marks this module still holds from tests above, the kept p7's, are written back as well.)
    markUnsynced('p8', { pending: true, atRisk: true });
    expect(marker()).toContain('p8');
    // Another tab of the browser, done with the same page, cleared its mark.
    localStorage.setItem(`ern.unsynced.${UID}`, JSON.stringify(marker().filter((id) => id !== 'p8')));
    onPageHide();
    expect(marker()).toContain('p8');
    markUnsynced('p8', { pending: false, atRisk: false });
    expect(marker()).not.toContain('p8');
  });
});

describe('device copies written by an older editor (P6-R79 A)', () => {
  const legacy = (pageId: string) => `ern-page-${UID}-${pageId}`;
  /** An IndexedDB stand-in for the legacy copies: what exists, what was read and removed, and whether another tab holds one. */
  function fakeIo(copies: Record<string, Uint8Array[]>, held = new Set<string>()) {
    const calls = { read: [] as string[], removed: [] as string[] };
    const io: LegacyCopyIo = {
      existing: async (names) => names.filter((n) => n in copies),
      read: async (name) => (calls.read.push(name), copies[name] ?? []),
      remove: async (name) => void (calls.removed.push(name), delete copies[name]),
      exclusive: async (name, fn) => (held.has(name) ? false : (await fn(), true)),
    };
    setLegacyCopyIo(io);
    return calls;
  }
  const offline = (text: string) => {
    const d = new Y.Doc();
    writeBlocks(d, [{ id: 'eski', type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] } as unknown as Block], 'replace');
    return [Y.encodeStateAsUpdate(d)];
  };
  const settleAll = async () => {
    for (let i = 0; i < 5; i++) await tick();
  };

  beforeEach(() => {
    localStorage.clear();
    fakes.clear();
    setUnsyncedOwner(UID);
    setRoomsOwner(UID);
  });

  it('a marked page\'s legacy copy is merged once the room is synced, then deleted; nothing settles or clears the mark before', async () => {
    localStorage.setItem(`ern.unsynced.${UID}`, JSON.stringify(['m1']));
    const calls = fakeIo({ [legacy('m1')]: offline('Çevrimdışı yazılan') });
    acquireRoom('m1');
    const f = fakes.get('m1')!;
    f.loaded();
    await settleAll();
    // Not synced yet: the copy is not read, the current copy not settled, the mark kept.
    expect(calls.read).toEqual([]);
    expect(f.rereads).toBe(0);
    expect(marker()).toEqual(['m1']);
    f.status('synced');
    await settleAll();
    expect(calls.read).toEqual([legacy('m1')]);
    expect(calls.removed).toEqual([legacy('m1')]);
    expect(JSON.stringify(f.room.doc.getXmlFragment('blocknote').toJSON())).toContain('Çevrimdışı yazılan');
    releaseRoom('m1');
    await settleAll();
    setLegacyCopyIo(null);
  });

  it('an unmarked page\'s legacy copy holds nothing unsent: it is deleted unread', async () => {
    const calls = fakeIo({ [legacy('m2')]: offline('Gönderilmiş') });
    acquireRoom('m2');
    const f = fakes.get('m2')!;
    f.loaded();
    f.status('synced');
    await settleAll();
    expect(calls.read).toEqual([]);
    expect(calls.removed).toEqual([legacy('m2')]);
    expect(JSON.stringify(f.room.doc.getXmlFragment('blocknote').toJSON())).not.toContain('Gönderilmiş');
    releaseRoom('m2');
    await settleAll();
    setLegacyCopyIo(null);
  });

  it('a legacy copy another tab still has open is left alone, and the page keeps its mark and its copy', async () => {
    localStorage.setItem(`ern.unsynced.${UID}`, JSON.stringify(['m3']));
    const calls = fakeIo({ [legacy('m3')]: offline('Eski sekmede açık') }, new Set([legacy('m3')]));
    acquireRoom('m3');
    const f = fakes.get('m3')!;
    f.loaded();
    f.status('synced');
    await settleAll();
    expect(calls.read).toEqual([]);
    expect(calls.removed).toEqual([]);
    releaseRoom('m3');
    await settleAll();
    expect(isLive('m3')).toBe(false);
    expect(marker()).toEqual(['m3']);
    setLegacyCopyIo(null);
  });

  it('a room that ends for no access drops the legacy copy unread, as its own (P6-R76)', async () => {
    localStorage.setItem(`ern.unsynced.${UID}`, JSON.stringify(['m4']));
    const calls = fakeIo({ [legacy('m4')]: offline('Erişim gitti') });
    acquireRoom('m4');
    const f = fakes.get('m4')!;
    f.loaded();
    (f.room.ended as unknown as { set(v: RoomEnd): void }).set('no_access');
    await settleAll();
    expect(calls.read).toEqual([]);
    expect(calls.removed).toEqual([legacy('m4')]);
    releaseRoom('m4');
    await settleAll();
    setLegacyCopyIo(null);
  });
});

