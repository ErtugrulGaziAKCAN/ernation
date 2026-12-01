import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseInfo, QueryResult } from '../src/api';
import { createDbStore, type LiveMessage } from '../src/database/db-store';
import { liveConnect, liveFor, setLiveOpener } from '../src/database/live';
import { FOCUSED_MS } from '../src/shell/tree-sync';

// One live socket per database (Plan 5 Task 3, F3): every view of a database on screen shares it;
// open, close and notices reach every subscriber; a close ends every subscription and the stores'
// reconnects open one socket again. `views` notices carry the database's views_version (F8).

const DB = '11111111-1111-4111-8111-111111111111';

type Socket = { send(m: LiveMessage): void; closed: boolean };
let sockets: Socket[] = [];
let restore: ReturnType<typeof setLiveOpener>;

beforeEach(() => {
  vi.useFakeTimers();
  sockets = [];
  restore = setLiveOpener(() => (onMessage) => {
    const s: Socket = { send: onMessage, closed: false };
    sockets.push(s);
    return () => void (s.closed = true);
  });
});
afterEach(() => {
  setLiveOpener(restore);
  vi.useRealTimers();
});

describe('liveFor', () => {
  it('two subscribers of one database share one socket', () => {
    const a = liveFor(DB, () => undefined);
    const b = liveFor(DB, () => undefined);
    expect(sockets).toHaveLength(1);
    a();
    b();
  });

  it('the last unsubscribe closes it', () => {
    const a = liveFor(DB, () => undefined);
    const b = liveFor(DB, () => undefined);
    a();
    expect(sockets[0]!.closed).toBe(false);
    b();
    expect(sockets[0]!.closed).toBe(true);
    // A later subscriber opens a new one.
    const c = liveFor(DB, () => undefined);
    expect(sockets).toHaveLength(2);
    c();
  });

  it('open, close and notices reach every subscriber', async () => {
    const a: LiveMessage[] = [];
    const b: LiveMessage[] = [];
    liveFor(DB, (m) => a.push(m));
    liveFor(DB, (m) => b.push(m));
    sockets[0]!.send({ t: 'open' });
    sockets[0]!.send({ t: 'changed' });
    sockets[0]!.send({ t: 'views', v: 4 });
    // One joining an open socket gets its own open on the next task.
    const c: LiveMessage[] = [];
    liveFor(DB, (m) => c.push(m));
    await vi.advanceTimersByTimeAsync(0);
    expect(c).toEqual([{ t: 'open' }]);
    sockets[0]!.send({ t: 'close', code: 1006 });
    const all = [{ t: 'open' }, { t: 'changed' }, { t: 'views', v: 4 }, { t: 'close', code: 1006 }];
    expect(a).toEqual(all);
    expect(b).toEqual(all);
    expect(c).toEqual([{ t: 'open' }, { t: 'close', code: 1006 }]);
  });

  it('two stores’ reconnect calls after a close open one socket', async () => {
    const info: DatabaseInfo = { id: DB, title: 'Görevler', icon: null, level: 'full', locked: false, schema: { properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} }], sub_items: null }, views: [{ id: 'v1', name: '', type: 'table' }], version: 1, schema_version: 1 };
    const result: QueryResult = { version: 1, total: 0, rows: [], next_cursor: null };
    const deps = () => ({ query: vi.fn(async () => result), database: vi.fn(async () => info), connect: (m: (x: LiveMessage) => void) => liveFor(DB, m), now: () => 1, random: () => 1 });
    const one = createDbStore(DB, deps(), { viewId: null });
    const two = createDbStore(DB, deps(), { viewId: null });
    one.start();
    two.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    sockets[0]!.send({ t: 'open' });
    sockets[0]!.send({ t: 'close', code: 1006 });
    // Both back off the same time (random 1): the first reconnect opens a socket, the second joins it.
    await vi.advanceTimersByTimeAsync(2 * FOCUSED_MS);
    expect(sockets).toHaveLength(2);
    one.stop();
    expect(sockets[1]!.closed).toBe(false);
    two.stop();
    expect(sockets[1]!.closed).toBe(true);
  });

  it('a views notice is forwarded with v', () => {
    class FakeSocket {
      static last: FakeSocket;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: ((e: { code: number }) => void) | null = null;
      constructor() {
        FakeSocket.last = this;
      }
      close() {}
    }
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost' });
    try {
      const got: LiveMessage[] = [];
      const close = liveConnect(DB)((m) => got.push(m));
      FakeSocket.last.onmessage!({ data: JSON.stringify({ t: 'views', db: DB, v: 7 }) });
      FakeSocket.last.onmessage!({ data: JSON.stringify({ t: 'changed', db: DB, v: 9 }) });
      expect(got).toEqual([{ t: 'views', v: 7 }, { t: 'changed' }]);
      close();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
