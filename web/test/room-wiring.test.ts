// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EDITOR_SCHEMA_VERSION } from '@ernation/shared';
import { memoryStorage } from './memory-storage';

// room.ts's wiring of the rooms epoch (Plan 8 Task 5; N1, review 5, 9b): the epoch a connect claims,
// the 1011 retry, the 4410 handler and the late hello, with a fake provider, a fake y-indexeddb and
// a fake copy store in place of the network and IndexedDB.

type Handler = (...a: unknown[]) => void;
class FakeProvider {
  static all: FakeProvider[] = [];
  handlers = new Map<string, Set<Handler>>();
  ws = null;
  shouldConnect = true;
  connects = 0;
  disconnects = 0;
  awareness = { getLocalState: () => null, setLocalState() {} };
  _unloadHandler = () => {};
  constructor(public host: string, public room: string, public doc: unknown, public opts: { params: () => Promise<{ epoch: string }> }) {
    FakeProvider.all.push(this);
  }
  on(n: string, f: Handler) {
    if (!this.handlers.has(n)) this.handlers.set(n, new Set());
    this.handlers.get(n)!.add(f);
  }
  off(n: string, f: Handler) {
    this.handlers.get(n)?.delete(f);
  }
  emit(n: string, ...a: unknown[]) {
    for (const f of [...(this.handlers.get(n) ?? [])]) f(...a);
  }
  disconnect() {
    this.shouldConnect = false;
    this.disconnects++;
  }
  connect() {
    this.shouldConnect = true;
    this.connects++;
  }
  sendMessage() {}
  _reconnectWS() {}
  destroy() {}
}
vi.mock('y-partyserver/provider', () => ({ default: FakeProvider }));

const stamps = new Map<string, string>();
const opened: string[] = [];
vi.mock('y-indexeddb', () => ({
  IndexeddbPersistence: class {
    whenSynced: Promise<unknown>;
    constructor(public name: string) {
      opened.push(name);
      this.whenSynced = Promise.resolve(this);
    }
    set(_k: string, v: string) {
      stamps.set(this.name, v);
      return Promise.resolve();
    }
    destroy() {
      return Promise.resolve();
    }
  },
}));

const copies = new Map<string, string | null>(); // copy name -> stamp (null = legacy)
const deleted: string[] = [];
vi.mock('../src/page/unsynced', async (orig) => ({
  ...(await orig<typeof import('../src/page/unsynced')>()),
  deleteCopy: async (name: string) => {
    deleted.push(name);
    copies.delete(name);
  },
}));
vi.mock('../src/editor/room-epoch', async (orig) => ({
  ...(await orig<typeof import('../src/editor/room-epoch')>()),
  peekCopy: async (name: string) => ({ exists: copies.has(name), stamp: copies.get(name) ?? null }),
}));

const NAME = 'ern-page-u-p1';
const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

async function open(persist = true, ready?: Promise<unknown>) {
  const { openRoom } = await import('../src/editor/room');
  const room = openRoom('p1', persist ? { persistAs: NAME, account: 'u', ...(ready ? { ready } : {}) } : {});
  const provider = FakeProvider.all[FakeProvider.all.length - 1]!;
  return { room, provider, claim: () => provider.opts.params() };
}
const hello = (p: FakeProvider, epoch: string) => p.emit('custom-message', JSON.stringify({ type: 'hello', roomsEpoch: epoch }));

describe('room.ts and the rooms epoch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('indexedDB', {});
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('sessionStorage', memoryStorage());
    FakeProvider.all = [];
    stamps.clear();
    copies.clear();
    deleted.length = 0;
    opened.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a document with no copy claims `new`, and after the first hello the epoch it holds', async () => {
    const { provider, claim } = await open();
    expect(await claim()).toEqual({ schema: String(EDITOR_SCHEMA_VERSION), epoch: 'new' });
    hello(provider, '3');
    await vi.advanceTimersByTimeAsync(0);
    expect(await claim()).toEqual({ schema: String(EDITOR_SCHEMA_VERSION), epoch: '3' });
  });

  it('a hello that comes before the copy opens sets the epoch the document holds: a reconnect claims it, never `new` (O1)', async () => {
    // The copy cannot open yet (its lock is not granted): the document holds only what the room sent.
    const { provider, claim } = await open(true, new Promise(() => {}));
    expect(await claim()).toEqual({ schema: String(EDITOR_SCHEMA_VERSION), epoch: 'new' });
    hello(provider, '3');
    await vi.advanceTimersByTimeAsync(0);
    expect(await claim()).toEqual({ schema: String(EDITOR_SCHEMA_VERSION), epoch: '3' });
  });

  it('a 4410 sets the room closed: a copy the pending wait would open afterwards is never recreated (O4)', async () => {
    copies.set(NAME, '1');
    const { room, provider } = await open();
    provider.emit('connection-close', { code: 4410 });
    await vi.advanceTimersByTimeAsync(10_000); // past the 2.5 s wait of the copy that never got its hello
    await flush();
    expect(opened).toEqual([]);
    expect(room.stale.get()).toBe(true);
  });

  it('a device copy that has not opened yet claims its own stamp, a legacy one claims 0, never `new` (N1)', async () => {
    copies.set(NAME, '2');
    expect(await (await open()).claim()).toEqual({ schema: String(EDITOR_SCHEMA_VERSION), epoch: '2' });
    copies.set(NAME, null);
    expect(await (await open()).claim()).toEqual({ schema: String(EDITOR_SCHEMA_VERSION), epoch: '0' });
  });

  it('a copy the 2.5 s wait opens before a slow hello keeps claiming its own epoch and is stamped with it', async () => {
    copies.set(NAME, '2');
    const { room, provider, claim } = await open();
    await vi.advanceTimersByTimeAsync(2500);
    await room.loaded;
    expect(opened).toEqual([NAME]);
    expect(stamps.get(NAME)).toBe('2');
    expect(await claim()).toEqual({ schema: String(EDITOR_SCHEMA_VERSION), epoch: '2' });
    // The slow hello agrees: nothing happens. (A disagreeing one is the 4410 path below.)
    hello(provider, '2');
    await flush();
    expect(room.stale.get()).toBe(false);
  });

  it('a hello that disagrees with the epoch of the open document cuts the socket and drops the copy', async () => {
    copies.set(NAME, '1');
    const { room, provider } = await open();
    hello(provider, '1');
    await vi.advanceTimersByTimeAsync(0);
    await room.loaded;
    expect(stamps.get(NAME)).toBe('1');
    // The room was rolled back while the page was open: the next hello says 2.
    hello(provider, '2');
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(provider.disconnects).toBe(1);
    expect(deleted).toEqual([NAME]);
    expect(room.stale.get()).toBe(true);
  });

  it('a 4410 close does the same, once, and shows no `ended` state', async () => {
    copies.set(NAME, '1');
    const { room, provider } = await open();
    hello(provider, '1');
    await vi.advanceTimersByTimeAsync(0);
    await room.loaded;
    provider.emit('connection-close', { code: 4410 });
    provider.emit('connection-close', { code: 4410 });
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(provider.disconnects).toBe(1);
    expect(deleted).toEqual([NAME]);
    expect(room.stale.get()).toBe(true);
    expect(room.ended.get()).toBeNull();
  });

  it('a 4410 for a copy that never opened deletes it too (the claim was refused before any hello)', async () => {
    copies.set(NAME, '1');
    const { room, provider } = await open();
    provider.emit('connection-close', { code: 4410 });
    await vi.advanceTimersByTimeAsync(0);
    await flush();
    expect(deleted).toEqual([NAME]);
    expect(room.stale.get()).toBe(true);
    expect(opened).toEqual([]);
  });

  it('a 1011 close switches the library retry off and retries after 1 s, 2 s, 4 s; a hello starts over', async () => {
    const { provider } = await open(false);
    provider.emit('connection-close', { code: 1011 });
    expect(provider.shouldConnect).toBe(false);
    await vi.advanceTimersByTimeAsync(999);
    expect(provider.connects).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(provider.connects).toBe(1);
    provider.emit('connection-close', { code: 1011 });
    await vi.advanceTimersByTimeAsync(1999);
    expect(provider.connects).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(provider.connects).toBe(2);
    hello(provider, '0');
    provider.emit('connection-close', { code: 1011 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(provider.connects).toBe(3);
  });

  it('a 1013 close (the owner\'s maintenance, P8-R105) backs off as a 1011 does, never the library\'s 100 ms; the room says maintenance until a hello', async () => {
    const { room, provider } = await open(false);
    expect(room.maintenance.get()).toBe(false);
    // The room accepts the socket, then closes it: the library would retry at once.
    provider.emit('connection-close', { code: 1013 });
    expect(provider.shouldConnect).toBe(false);
    expect(room.maintenance.get()).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(provider.connects).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(provider.connects).toBe(1);
    // Refused again at once on its connect: the wait doubles (2 s, then 4 s), so a long maintenance
    // costs one try every 30 s at most.
    provider.emit('connection-close', { code: 1013 });
    await vi.advanceTimersByTimeAsync(1999);
    expect(provider.connects).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(provider.connects).toBe(2);
    for (let i = 0; i < 8; i++) {
      provider.emit('connection-close', { code: 1013 });
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(provider.connects).toBe(10);
    provider.emit('connection-close', { code: 1013 });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(provider.connects).toBe(10);
    // Maintenance over: the hello clears the notice and the schedule starts over.
    hello(provider, '0');
    expect(room.maintenance.get()).toBe(false);
  });

  it('a room given back while its first connect still asks for the claim never opens a socket (the library switches a destroyed provider back on once the answer comes)', async () => {
    const { openRoom } = await import('../src/editor/room');
    const room = openRoom('p1', { persistAs: NAME, ready: Promise.resolve(), account: 'u' });
    const provider = FakeProvider.all[FakeProvider.all.length - 1]!;
    const asked = provider.opts.params(); // the connect's params, still waiting for the copy's stamp
    room.destroy();
    let answered = false;
    void asked.then(() => (answered = true));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(answered).toBe(false);
  });

  it('another close code retries nothing by itself and a destroyed room never reconnects', async () => {
    const { room, provider } = await open(false);
    provider.emit('connection-close', { code: 1006 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(provider.connects).toBe(0);
    provider.emit('connection-close', { code: 1011 });
    room.destroy();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(provider.connects).toBe(0);
  });
});
