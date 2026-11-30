import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createHistoryStorage } from '../src/history/storage';

// The version history's storage for BlockNote's versioning controller (Plan 3 Task 10): rows of
// GET /api/pages/:id/history become VersionSnapshots, `next` the cursor; content and restore go to
// their endpoints; the backend has no create, rename or remove.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const signal = new AbortController().signal;

afterEach(() => vi.unstubAllGlobals());

describe('createHistoryStorage', () => {
  it('maps API rows to VersionSnapshot and the next cursor', async () => {
    const calls: string[] = [];
    const pages = [
      {
        versions: [
          { id: 'v3', at: 3000, actors: [{ id: 'u2', name: 'Bea' }], kind: 'restore', restored_from: 'v1', restored_from_at: 1000 },
          { id: 'v2', at: 2000, actors: [{ id: 'u1', name: 'Ali' }, { id: 'u2', name: 'Bea' }], kind: 'auto', restored_from: null, restored_from_at: null },
        ],
        next: 2000,
      },
      { versions: [{ id: 'v1', at: 1000, actors: [], kind: 'auto', restored_from: null, restored_from_at: null }], next: null },
    ];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url);
      return json(pages[calls.length - 1]);
    }));
    const storage = createHistoryStorage('p1');
    expect(storage.historyIncludesBeginning).toBe(false);
    expect(storage.create).toBeUndefined();
    expect(storage.rename).toBeUndefined();
    expect(storage.remove).toBeUndefined();

    const first = await storage.list(signal);
    expect(first).toEqual({
      ok: true,
      value: {
        snapshots: [
          { id: 'v3', createdAt: 3000, by: ['u2'], restoredFrom: { id: 'v1', createdAt: 1000 }, metadata: { actors: [{ id: 'u2', name: 'Bea' }], kind: 'restore' } },
          { id: 'v2', createdAt: 2000, by: ['u1', 'u2'], metadata: { actors: [{ id: 'u1', name: 'Ali' }, { id: 'u2', name: 'Bea' }], kind: 'auto' } },
        ],
        nextCursor: '2000',
      },
    });
    expect(storage.historyIncludesBeginning).toBe(false);
    const second = await storage.list(signal, '2000');
    expect(second.ok && second.value.nextCursor).toBeUndefined();
    expect(second.ok && second.value.snapshots.map((s) => s.id)).toEqual(['v1']);
    // The last page reached: the list holds the first version.
    expect(storage.historyIncludesBeginning).toBe(true);
    expect(calls).toEqual(['/api/pages/p1/history?limit=20', '/api/pages/p1/history?limit=20&before=2000']);
  });

  it('getContent returns the version bytes; failures are typed', async () => {
    const d = new Y.Doc();
    d.getXmlFragment('blocknote').insert(0, [new Y.XmlElement('blockGroup')]);
    const update = Y.encodeStateAsUpdate(d);
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/v1')) return new Response(new Uint8Array(update), { headers: { 'content-type': 'application/octet-stream' } });
      if (url.endsWith('/gone')) return json({ error: 'Sürüm bulunamadı.', code: 'version_not_found' }, 404);
      if (url.endsWith('/no')) return json({ code: 'forbidden' }, 403);
      throw new TypeError('offline');
    });
    vi.stubGlobal('fetch', fetch);
    const storage = createHistoryStorage('p1');
    const got = await storage.getContent('v1', signal);
    expect(got.ok && [...got.value]).toEqual([...update]);
    expect(await storage.getContent('gone', signal)).toEqual({ ok: false, error: { type: 'not-found', code: 'version_not_found' } });
    expect(await storage.getContent('no', signal)).toEqual({ ok: false, error: { type: 'forbidden', code: 'forbidden' } });
    expect(await storage.getContent('net', signal)).toEqual({ ok: false, error: { type: 'network' } });
    expect(fetch.mock.calls[0]![0]).toBe('/api/pages/p1/history/v1');
  });

  it('restore posts JSON and waits until the live document holds the restored state itself, not any update', async () => {
    const live = new Y.Doc();
    const room = new Y.Doc();
    let posted: RequestInit | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      posted = init;
      // The room's restore transaction, and what it answers about it.
      room.getMap('x').set('restored', 1);
      return json({ edited_at: 5, state: { client: room.clientID, clock: Y.getState(room.store, room.clientID) } });
    }));
    const storage = createHistoryStorage('p1', { live });
    let done = false;
    const result = storage.restore!('v1').then((r) => ((done = true), r));
    // Another person's keystroke reaches the live document first: not the restore.
    await new Promise((r) => setTimeout(r, 5));
    const other = new Y.Doc();
    other.getMap('x').set('typing', 1);
    Y.applyUpdate(live, Y.encodeStateAsUpdate(other));
    await new Promise((r) => setTimeout(r, 5));
    expect(done).toBe(false);
    // The room's update arrives over the socket.
    Y.applyUpdate(live, Y.encodeStateAsUpdate(room));
    expect(await result).toEqual({ ok: true, value: undefined });
    expect(posted?.method).toBe('POST');
    expect(posted?.headers).toEqual({ 'content-type': 'application/json' });
    expect(posted?.body).toBe('{}');
  });

  it('a restore whose state arrived before its answer resolves at once', async () => {
    const live = new Y.Doc();
    const room = new Y.Doc();
    vi.stubGlobal('fetch', vi.fn(async () => {
      room.getMap('x').set('restored', 1);
      // The socket is quicker than the answer.
      Y.applyUpdate(live, Y.encodeStateAsUpdate(room));
      return json({ edited_at: 5, state: { client: room.clientID, clock: Y.getState(room.store, room.clientID) } });
    }));
    expect(await createHistoryStorage('p1', { live }).restore!('v1')).toEqual({ ok: true, value: undefined });
  });

  it('a restore whose state proves nothing (null, clock 0, or a clock the page had before) is not done at once', async () => {
    const room = new Y.Doc();
    room.getMap('x').set('earlier', 1);
    const known = { client: room.clientID, clock: Y.getState(room.store, room.clientID) };
    for (const state of [null, { client: 7, clock: 0 }, known]) {
      const live = new Y.Doc();
      Y.applyUpdate(live, Y.encodeStateAsUpdate(room));
      vi.stubGlobal('fetch', vi.fn(async () => json({ edited_at: 5, state })));
      let done = false;
      const result = createHistoryStorage('p1', { live, waitMs: 60 }).restore!('v1').then((r) => ((done = true), r));
      await new Promise((r) => setTimeout(r, 20));
      expect(done, JSON.stringify(state)).toBe(false);
      // At the latest after the wait it reports done (the restore did land on the server).
      expect(await result).toEqual({ ok: true, value: undefined });
    }
  });

  it('a refused restore is a typed failure that keeps the server code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ code: 'content_save_retry' }, 503)));
    expect(await createHistoryStorage('p1').restore!('v1')).toEqual({ ok: false, error: { type: 'server', status: 503, code: 'content_save_retry' } });
    // A lock is a 409 like a conflict, told apart by its code.
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'Sayfa kilitli; önce kilidi açın.', code: 'page_locked' }, 409)));
    expect(await createHistoryStorage('p1').restore!('v1')).toEqual({ ok: false, error: { type: 'conflict', code: 'page_locked' } });
  });
});
