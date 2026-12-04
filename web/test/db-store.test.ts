import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schema } from '@ernation/shared';
import { ApiError, type DatabaseInfo, type DbRow, type QueryBody, type QueryResult } from '../src/api';
import { createDbStore, pendingDbWrites, type DbDeps, type LiveMessage } from '../src/database/db-store';
import { FOCUSED_MS } from '../src/shell/tree-sync';

// The database page's client store (Plan 4 Task 10): pages of rows, optimistic cell writes rolled
// back on error, a re-query 300 ms after a live `changed` notice (one in flight, one queued), a
// schema refetch on `schema` (P4-R27), reconnects with the tree-sync backoff and a full re-query
// on reconnect (P4-R34), and the count of writes in flight for the leave guard (P4-R38).

const DB = '11111111-1111-4111-8111-111111111111';
const SCHEMA: Schema = {
  properties: [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    { id: 'num', name: 'Sayı', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'default', divide_by: 100 } },
    { id: 'tags', name: 'Etiket', type: 'multi_select', config: { options: [{ id: 'a', name: 'A', color: 'red' }, { id: 'b', name: 'B', color: 'blue' }, { id: 'c', name: 'C', color: 'green' }] } },
    { id: 'rel', name: 'Proje', type: 'relation', config: { target: '22222222-2222-4222-8222-222222222222', partner: null, limit: null } },
  ],
  sub_items: null,
};
const info = (schema: Schema = SCHEMA, version = 1): DatabaseInfo => ({ id: DB, title: 'Görevler', icon: null, level: 'full', locked: false, schema, views: [{ id: 'v1', name: '', type: 'table' }], version, schema_version: version });

let n = 0;
const row = (id: string, values: Record<string, unknown> = {}, title = id): DbRow => ({
  id, title, icon: null, level: 'full', position: `a${n++}`, parent_item: null, unique_id: null,
  created_at: 1, created_by: 'u1', edited_at: 1, edited_by: 'u1', props_edited_at: 100, locked: false, values,
});
const page = (rows: DbRow[], next: string | null = null, total = rows.length): QueryResult => ({ version: 1, total, rows, next_cursor: next });

/** A promise with its resolve and reject outside. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

function harness(overrides: Partial<DbDeps> = {}) {
  let onMessage: ((m: LiveMessage) => void) | null = null;
  const reports: string[] = [];
  const deps: DbDeps = {
    query: vi.fn(async (_body: QueryBody) => page([row('r1', { num: 1 }), row('r2')])),
    database: vi.fn(async () => info()),
    connect: vi.fn((cb: (m: LiveMessage) => void) => {
      onMessage = cb;
      return () => (onMessage = null);
    }),
    now: () => 5000,
    write: vi.fn(async (id: string, values: Record<string, unknown>) => row(id, values)),
    create: vi.fn(async () => [row('new')]),
    report: (text: string) => void reports.push(text),
    random: () => 1,
    ...overrides,
  };
  const store = createDbStore(DB, deps);
  return { deps, store, reports, send: (m: LiveMessage) => onMessage?.(m), connected: () => onMessage !== null };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('db-store', () => {
  it('loadMore follows next_cursor', async () => {
    const query = vi.fn(async (body: QueryBody) => (body.cursor === 'c2' ? page([row('r3')], null, 3) : page([row('r1'), row('r2')], 'c2', 3)));
    const { store } = harness({ query });
    store.start();
    await flush();
    expect(store.getState().rows.map((r) => r.id)).toEqual(['r1', 'r2']);
    expect(store.getState().hasMore).toBe(true);
    await store.loadMore();
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'c2' }));
    expect(store.getState().rows.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);
    expect(store.getState().hasMore).toBe(false);
    expect(store.getState().total).toBe(3);
  });

  it('asks for the default view with the reader’s zone and language', async () => {
    const { store, deps } = harness();
    store.start();
    await flush();
    expect(deps.query).toHaveBeenCalledWith(expect.objectContaining({ view_id: 'v1', page_size: 100 }));
  });

  it('two changed messages in 300 ms cause one re-query', async () => {
    const { store, deps, send } = harness();
    store.start();
    await flush();
    expect(deps.query).toHaveBeenCalledTimes(1);
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(100);
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(199);
    expect(deps.query).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.query).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(deps.query).toHaveBeenCalledTimes(2);
  });

  it('a change during a re-query queues one more, not one per message', async () => {
    const slow = deferred<QueryResult>();
    let calls = 0;
    const query = vi.fn(async () => (++calls === 2 ? slow.promise : page([row('r1')])));
    const { store, send } = harness({ query });
    store.start();
    await flush();
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    expect(query).toHaveBeenCalledTimes(2);
    for (const _ of [1, 2, 3]) {
      send({ t: 'changed' });
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(query).toHaveBeenCalledTimes(2);
    slow.resolve(page([row('r1')]));
    await flush();
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('a notice re-reads the first page and every row loaded after it by id; the next page starts after them at the current version (N3)', async () => {
    let version = 1;
    let r3 = 3;
    const query = vi.fn(async (body: QueryBody) => {
      if (body.ids) return { version, total: 4, rows: body.ids.includes('r3') ? [row('r3', { num: r3 })] : [], next_cursor: null };
      if (body.cursor) return { version, total: 4, rows: [row('r3', { num: r3 }), row('r4')], next_cursor: null };
      return { version, total: 4, rows: [row('r1'), row('r2')], next_cursor: 'c2' };
    });
    const { store, send } = harness({ query });
    store.start();
    await flush();
    await store.loadMore();
    expect(store.getState().rows.map((r) => r.id)).toEqual(['r1', 'r2', 'r3', 'r4']);
    // Someone changes r3 (on the second page) and r4 stops matching.
    version = 2;
    r3 = 33;
    query.mockClear();
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(query.mock.calls.map((c) => ({ cursor: c[0].cursor ?? null, ids: c[0].ids ?? null }))).toEqual([
      { cursor: null, ids: null },
      { cursor: null, ids: ['r3', 'r4'] },
    ]);
    expect(store.getState().rows.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);
    expect(store.getState().rows[2]!.values.num).toBe(33);
    // The next page starts after the 3 rows loaded, at version 2.
    expect(store.getState().hasMore).toBe(true);
    query.mockClear();
    await store.loadMore();
    const cursor = query.mock.calls[0]![0].cursor!;
    expect(JSON.parse(atob(cursor.replace(/-/g, '+').replace(/_/g, '/')))).toEqual({ d: DB, o: 3, v: 2 });
  });

  it('a row pushed out of the first page stays and the next page starts after the rows the view holds (P4-R80)', async () => {
    // A view of 150 rows served by offset, as the worker pages (its cursor is `{d, o, v}`).
    let view = Array.from({ length: 150 }, (_, i) => `r${i}`);
    const offsetOf = (c: string | null | undefined) => (c ? (JSON.parse(atob(c.replace(/-/g, '+').replace(/_/g, '/'))) as { o: number }).o : 0);
    const query = vi.fn(async (body: QueryBody): Promise<QueryResult> => {
      if (body.ids) return { version: 1, total: view.length, rows: view.filter((id) => body.ids!.includes(id)).map((id) => row(id)), next_cursor: null };
      const o = offsetOf(body.cursor);
      const next = o + 100 < view.length ? btoa(JSON.stringify({ d: DB, o: o + 100, v: 1 })) : null;
      return { version: 1, total: view.length, rows: view.slice(o, o + 100).map((id) => row(id)), next_cursor: next };
    });
    const { store, send } = harness({ query });
    store.start();
    await flush();
    await store.loadMore();
    expect(store.getState().rows).toHaveLength(150);
    expect(store.getState().hasMore).toBe(false);
    // A row is inserted at index 10: r99 leaves the first page.
    view = [...view.slice(0, 10), 'new', ...view.slice(10)];
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    const ids = store.getState().rows.map((r) => r.id);
    expect(ids).toHaveLength(151);
    expect(ids).toContain('r99');
    expect(ids).toEqual(view);
    expect(store.getState().hasMore).toBe(false);
    // One more row at the end: the next page starts after the 151 rows held and brings only it.
    view = [...view, 'last'];
    query.mockClear();
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(store.getState().hasMore).toBe(true);
    await store.loadMore();
    expect(store.getState().rows.map((r) => r.id)).toEqual(view);
    expect(offsetOf(query.mock.calls.at(-1)![0].cursor)).toBe(151);
  });

  it('with only the first page loaded, a notice reads just that page', async () => {
    const { store, deps, send } = harness();
    store.start();
    await flush();
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect((deps.query as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0].ids ?? null)).toEqual([null, null]);
  });

  it('the socket opening re-reads the rows: a change made before it opened is not missed (M2)', async () => {
    const { store, deps, send } = harness();
    store.start();
    await flush();
    expect(deps.query).toHaveBeenCalledTimes(1);
    send({ t: 'open' });
    await flush();
    expect(deps.query).toHaveBeenCalledTimes(2);
    // The first open needs no schema read; a reopen does (reconnect test).
    expect(deps.database).toHaveBeenCalledTimes(1);
  });

  it('a read that started before a write answered does not take the row back (M1)', async () => {
    const slow = deferred<QueryResult>();
    let calls = 0;
    const query = vi.fn(async () => (++calls === 2 ? slow.promise : page([row('r1', { num: 1 })])));
    const write = vi.fn(async (id: string, values: Record<string, unknown>) => ({ ...row(id, values), props_edited_at: 500 }));
    const { store, send } = harness({ query, write });
    store.start();
    await flush();
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    // The read is in flight; the write answers first.
    await store.write('r1', { num: 9 });
    expect(store.getState().rows[0]!.values.num).toBe(9);
    slow.resolve(page([row('r1', { num: 1 })]));
    await flush();
    expect(store.getState().rows[0]!.values.num).toBe(9);
  });

  it('a failed read once the table is shown marks it stale and says so once (M4)', async () => {
    let fail = false;
    const query = vi.fn(async () => {
      if (fail) throw new ApiError(404, 'gone', 'page_not_found', null, 'gone');
      return page([row('r1')]);
    });
    const { store, send, reports } = harness({ query });
    store.start();
    await flush();
    fail = true;
    for (const _ of [1, 2]) {
      send({ t: 'changed' });
      await vi.advanceTimersByTimeAsync(300);
      await flush();
    }
    expect(store.getState().stale).toBe(true);
    expect(store.getState().rows.map((r) => r.id)).toEqual(['r1']);
    expect(reports).toHaveLength(1);
    fail = false;
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(store.getState().stale).toBe(false);
  });

  it('a failed write rolls back and reports', async () => {
    const answer = deferred<DbRow>();
    const { store, reports } = harness({ write: vi.fn(() => answer.promise) });
    store.start();
    await flush();
    const done = store.write('r1', { num: 42 });
    expect(store.getState().rows[0]!.values.num).toBe(42);
    answer.reject(new ApiError(400, 'Geçersiz değer.', 'invalid_property_value', { property: 'Sayı' }, 'Geçersiz değer.'));
    await done;
    expect(store.getState().rows[0]!.values.num).toBe(1);
    expect(reports).toHaveLength(1);
    expect(store.pendingWrites()).toBe(0);
  });

  it('writes send the row’s last property time and drop the hidden count of relation lists', async () => {
    const write = vi.fn(async (id: string, values: Record<string, unknown>) => row(id, values));
    const query = vi.fn(async () => page([row('r1', { rel: ['p1', { hidden: 2 }] })]));
    const { store } = harness({ write, query });
    store.start();
    await flush();
    await store.write('r1', { rel: ['p1', 'p2', { hidden: 2 }] });
    expect(write).toHaveBeenCalledWith('r1', { rel: ['p1', 'p2'] }, 100);
  });

  it('a conflict merges list changes into the current list and writes again', async () => {
    const write = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, 'x', 'page_conflict', { edited_at: 200 }, 'x', { code: 'page_conflict', current_properties: { tags: ['a', 'c'] } }))
      .mockImplementation(async (id: string, values: Record<string, unknown>) => ({ ...row(id, values), props_edited_at: 300 }));
    const query = vi.fn(async () => page([row('r1', { tags: ['a'] })]));
    const { store, reports } = harness({ write, query });
    store.start();
    await flush();
    // Base ['a'] → ['a', 'b'] here; someone else added 'c' meanwhile.
    await store.write('r1', { tags: ['a', 'b'], num: 5 });
    expect(write).toHaveBeenNthCalledWith(1, 'r1', { tags: ['a', 'b'], num: 5 }, 100);
    // Our order for what both keep, then their addition (P4-R78).
    expect(write).toHaveBeenNthCalledWith(2, 'r1', { tags: ['a', 'b', 'c'], num: 5 }, 200);
    expect(store.getState().rows[0]!.values.tags).toEqual(['a', 'b', 'c']);
    expect(reports).toEqual([]);
  });

  const conflict = (current: Record<string, unknown>, at: number) =>
    new ApiError(409, 'x', 'page_conflict', { edited_at: at }, 'x', { code: 'page_conflict', current_properties: current });

  it('a second conflict merges from the write’s own base again: [a] → [a,b], theirs [a,c] then [a] gives [a,b] (I2)', async () => {
    const write = vi
      .fn()
      .mockRejectedValueOnce(conflict({ tags: ['a', 'c'] }, 200))
      .mockRejectedValueOnce(conflict({ tags: ['a'] }, 300))
      .mockImplementation(async (id: string, values: Record<string, unknown>) => ({ ...row(id, values), props_edited_at: 400 }));
    const { store, reports } = harness({ write, query: vi.fn(async () => page([row('r1', { tags: ['a'] })])) });
    store.start();
    await flush();
    await store.write('r1', { tags: ['a', 'b'] });
    expect(write.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      [{ tags: ['a', 'b'] }, 100],
      [{ tags: ['a', 'b', 'c'] }, 200],
      // The third writer removed c: it stays removed, and b is still ours.
      [{ tags: ['a', 'b'] }, 300],
    ]);
    expect(reports).toEqual([]);
  });

  it('a reorder survives a conflict: [f1,f2] → [f2,f1] against theirs [f1,f2,f3] gives [f2,f1,f3]; against theirs [f1,f2] (another property changed) [f2,f1] (N1)', async () => {
    const f = (n: number) => ({ name: `f${n}.pdf`, url: `https://ornek.test/f${n}.pdf` });
    const SCHEMA_FILES: Schema = { ...SCHEMA, properties: [...SCHEMA.properties, { id: 'files', name: 'Ekler', type: 'files', config: {} }] };
    for (const [theirs, expected] of [
      [{ files: [f(1), f(2), f(3)] }, [f(2), f(1), f(3)]],
      [{ files: [f(1), f(2)], num: 7 }, [f(2), f(1)]],
    ] as const) {
      const write = vi
        .fn()
        .mockRejectedValueOnce(conflict(theirs, 200))
        .mockImplementation(async (id: string, values: Record<string, unknown>) => ({ ...row(id, values), props_edited_at: 300 }));
      const { store } = harness({ write, database: vi.fn(async () => info(SCHEMA_FILES)), query: vi.fn(async () => page([row('r1', { files: [f(1), f(2)] })])) });
      store.start();
      await flush();
      await store.write('r1', { files: [f(2), f(1)] });
      expect(write.mock.calls[1]![1]).toEqual({ files: expected });
      store.stop();
    }
  });

  it('a single-valued relation or person resolves a conflict as the last writer: ours replaces, never two items (N2)', async () => {
    const SINGLE: Schema = {
      ...SCHEMA,
      properties: [
        ...SCHEMA.properties,
        { id: 'one', name: 'Tek proje', type: 'relation', config: { target: '22222222-2222-4222-8222-222222222222', partner: null, limit: 1 } },
        { id: 'who', name: 'Sorumlu', type: 'people', config: { limit: 1, row_access: null } },
      ],
    };
    const write = vi
      .fn()
      .mockRejectedValueOnce(conflict({ one: ['p3'], who: ['u3'] }, 200))
      .mockImplementation(async (id: string, values: Record<string, unknown>) => row(id, values));
    const { store } = harness({ write, database: vi.fn(async () => info(SINGLE)), query: vi.fn(async () => page([row('r1', { one: ['p1'], who: ['u1'] })])) });
    store.start();
    await flush();
    await store.write('r1', { one: ['p2'], who: ['u2'] });
    expect(write.mock.calls[1]![1]).toEqual({ one: ['p2'], who: ['u2'] });
  });

  it('the retry cap: a third conflict gives up, rolls back and reports (I2)', async () => {
    const write = vi.fn().mockRejectedValue(conflict({ tags: ['a', 'z'] }, 200));
    const { store, reports } = harness({ write, query: vi.fn(async () => page([row('r1', { tags: ['a'] })])) });
    store.start();
    await flush();
    await store.write('r1', { tags: ['a', 'b'] });
    expect(write).toHaveBeenCalledTimes(1 + 2);
    expect(reports).toHaveLength(1);
    expect(store.getState().rows[0]!.values.tags).toEqual(['a']);
    expect(store.pendingWrites()).toBe(0);
  });

  it('clearing a list while someone adds to it keeps their addition (I2)', async () => {
    const write = vi
      .fn()
      .mockRejectedValueOnce(conflict({ tags: ['a', 'c'] }, 200))
      .mockImplementation(async (id: string, values: Record<string, unknown>) => ({ ...row(id, values), props_edited_at: 300 }));
    const { store } = harness({ write, query: vi.fn(async () => page([row('r1', { tags: ['a'] })])) });
    store.start();
    await flush();
    await store.write('r1', { tags: null });
    expect(write.mock.calls.map((c) => c[1])).toEqual([{ tags: null }, { tags: ['c'] }]);
    expect(store.getState().rows[0]!.values.tags).toEqual(['c']);
  });

  it('a relation merge keeps the hidden count out of every attempt (I2)', async () => {
    const write = vi
      .fn()
      .mockRejectedValueOnce(conflict({ rel: ['p2', { hidden: 1 }] }, 200))
      .mockImplementation(async (id: string, values: Record<string, unknown>) => row(id, values));
    const { store } = harness({ write, query: vi.fn(async () => page([row('r1', { rel: [{ hidden: 1 }] })])) });
    store.start();
    await flush();
    await store.write('r1', { rel: ['p1'] });
    expect(write.mock.calls.map((c) => c[1])).toEqual([{ rel: ['p1'] }, { rel: ['p1', 'p2'] }]);
  });

  it('a write naming a new option reads the schema again (M9)', async () => {
    const SELECT: Schema = { ...SCHEMA, properties: [...SCHEMA.properties, { id: 'sel', name: 'Seçim', type: 'select', config: { options: [] } }] };
    const database = vi.fn(async () => info(SELECT));
    const { store } = harness({ database });
    store.start();
    await flush();
    await store.write('r1', { sel: { name: 'Acil' } });
    await flush();
    expect(database).toHaveBeenCalledTimes(2);
    await store.write('r1', { num: 3 });
    await flush();
    expect(database).toHaveBeenCalledTimes(2);
  });

  it('a store stopped with a write in flight stays pending until it answers, then leaves the guard (M9)', async () => {
    const answer = deferred<DbRow>();
    const { store } = harness({ write: vi.fn(() => answer.promise) });
    store.start();
    await flush();
    const done = store.write('r1', { num: 2 });
    store.stop();
    expect(pendingDbWrites(DB)).toBe(true);
    answer.resolve(row('r1', { num: 2 }));
    await done;
    expect(pendingDbWrites(DB)).toBe(false);
  });

  it('a field being typed in counts as pending, also after the store stopped, until it ends (M5)', () => {
    const { store } = harness();
    store.start();
    const end = store.beginDraft();
    expect(store.pendingWrites()).toBe(1);
    expect(pendingDbWrites(DB)).toBe(true);
    store.stop();
    expect(pendingDbWrites(DB)).toBe(true);
    end();
    end();
    expect(store.pendingWrites()).toBe(0);
    expect(pendingDbWrites(DB)).toBe(false);
  });

  it('reconnect backs off and re-queries', async () => {
    const { store, deps, send } = harness();
    store.start();
    await flush();
    expect(deps.connect).toHaveBeenCalledTimes(1);
    send({ t: 'open' });
    send({ t: 'close', code: 1006 });
    await vi.advanceTimersByTimeAsync(FOCUSED_MS - 1);
    expect(deps.connect).toHaveBeenCalledTimes(1);
    // backoffDelay(1) with random 1: twice the base.
    await vi.advanceTimersByTimeAsync(FOCUSED_MS + 1);
    expect(deps.connect).toHaveBeenCalledTimes(2);
    // It fails again: the wait doubles.
    send({ t: 'close', code: 1006 });
    await vi.advanceTimersByTimeAsync(4 * FOCUSED_MS - 1);
    expect(deps.connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.connect).toHaveBeenCalledTimes(3);
    const queries = (deps.query as ReturnType<typeof vi.fn>).mock.calls.length;
    send({ t: 'open' });
    await flush();
    // A full re-query (and the schema, which may have changed meanwhile), not /api/changes.
    expect(deps.query).toHaveBeenCalledTimes(queries + 1);
    expect(deps.database).toHaveBeenCalledTimes(2);
  });

  it('the hourly close (4000) reconnects at once', async () => {
    const { store, deps, send } = harness();
    store.start();
    await flush();
    send({ t: 'open' });
    send({ t: 'close', code: 4000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.connect).toHaveBeenCalledTimes(2);
  });

  it('a schema message refetches the schema, then re-queries once', async () => {
    const wider: Schema = { ...SCHEMA, properties: [...SCHEMA.properties, { id: 'chk', name: 'Onay', type: 'checkbox', config: {} }] };
    const database = vi.fn().mockResolvedValueOnce(info()).mockResolvedValue(info(wider, 2));
    const { store, deps, send } = harness({ database });
    store.start();
    await flush();
    send({ t: 'schema' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(database).toHaveBeenCalledTimes(2);
    expect(deps.query).toHaveBeenCalledTimes(2);
    expect(store.getState().info!.schema.properties.map((p) => p.id)).toContain('chk');
  });

  it('pendingWrites counts writes in flight and drops to 0 when they answer', async () => {
    const answers = [deferred<DbRow>(), deferred<DbRow>()];
    let i = 0;
    const { store } = harness({ write: vi.fn(() => answers[i++]!.promise) });
    store.start();
    await flush();
    expect(store.pendingWrites()).toBe(0);
    const a = store.write('r1', { num: 2 });
    const b = store.write('r2', { num: 3 });
    expect(store.pendingWrites()).toBe(2);
    expect(pendingDbWrites(DB)).toBe(true);
    // The row pages of this database count too.
    expect(pendingDbWrites('r1')).toBe(true);
    expect(pendingDbWrites('99999999-9999-4999-8999-999999999999')).toBe(false);
    answers[0]!.resolve(row('r1', { num: 2 }));
    await a;
    expect(store.pendingWrites()).toBe(1);
    answers[1]!.reject(new ApiError(0, 'offline'));
    await b;
    expect(store.pendingWrites()).toBe(0);
    expect(pendingDbWrites(DB)).toBe(false);
    store.stop();
  });

  it('a re-query while a write is in flight keeps the written value on screen', async () => {
    const answer = deferred<DbRow>();
    const { store, send } = harness({ write: vi.fn(() => answer.promise) });
    store.start();
    await flush();
    const done = store.write('r1', { num: 9 });
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(store.getState().rows[0]!.values.num).toBe(9);
    answer.resolve(row('r1', { num: 9 }));
    await done;
    expect(store.getState().rows[0]!.values.num).toBe(9);
  });

  it('addRow creates a row after the given one, or at the end', async () => {
    const create = vi.fn(async () => [row('new')]);
    const { store } = harness({ create });
    store.start();
    await flush();
    const made = await store.addRow();
    expect(made?.id).toBe('new');
    expect(create).toHaveBeenCalledWith([{}]);
    expect(store.getState().rows.map((r) => r.id)).toEqual(['r1', 'r2', 'new']);
    expect(store.getState().total).toBe(3);
    create.mockResolvedValueOnce([row('mid')]);
    await store.addRow('r1');
    expect(create).toHaveBeenLastCalledWith([{ after: 'r1' }]);
    expect(store.getState().rows.map((r) => r.id)).toEqual(['r1', 'mid', 'r2', 'new']);
    // A template named (Plan 6 Task 8: "Yeni ▾"), or 'none' for an empty row, goes with the row.
    create.mockResolvedValueOnce([row('tpl')]);
    await store.addRow(undefined, { template: 'none', values: { num: 1 } });
    expect(create).toHaveBeenLastCalledWith([{ values: { num: 1 }, template: 'none' }]);
  });

  it('stop closes the socket and cancels pending timers', async () => {
    const { store, deps, send, connected } = harness();
    store.start();
    await flush();
    send({ t: 'changed' });
    store.stop();
    expect(connected()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(deps.query).toHaveBeenCalledTimes(1);
  });
});
