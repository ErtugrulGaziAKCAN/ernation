import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cursorJson, type Schema } from '@ernation/shared';
import type { DatabaseInfo, DbRow, QueryBody, QueryResult } from '../src/api';
import { createDbStore, entryKey, type DbDeps, type LiveMessage } from '../src/database/db-store';
import { flatten, loadAction } from '../src/database/table/virtual-rows';
import { memoryStorage } from './memory-storage';

// The store under the virtual table (Plan 5 Task 5):
// - an `ids` read answers only the rows it names, so its `total` is theirs (worker query.ts: the
//   entries of the read); the view's total stays the one its pages gave (found by the e2e);
// - one notice stays within F4 (≤ 3 queries, ≤ 300 rows) at the end of a 3,000-row list when it
//   brings a new row (fix round 1, review I1);
// - a row in two groups is two entries, held through pages, re-reads and writes (P5-R63, review I2).

const DB = '11111111-1111-4111-8111-111111111111';
const SCHEMA: Schema = { properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} }], sub_items: null };
const info: DatabaseInfo = {
  id: DB, title: 'Büyük tablo', icon: null, level: 'full', locked: false, schema: SCHEMA, views: [{ id: 'v1', name: '', type: 'table' }], version: 1, schema_version: 1, inline: false, layout: {}, views_version: 1,
};
const row = (id: string): DbRow => ({
  id, title: id, icon: null, level: 'full', position: id, parent_item: null, unique_id: null, created_at: 1, created_by: 'u1', edited_at: 1, edited_by: 'u1', props_edited_at: 100, locked: false, values: {},
});

/** A server like the worker: pages by offset, and an ids read whose total counts only the rows it names. */
function server(count: number) {
  const ids = Array.from({ length: count }, (_, i) => `r${i}`);
  return vi.fn(async (body: QueryBody): Promise<QueryResult> => {
    if (body.ids) {
      const named = ids.filter((id) => body.ids!.includes(id));
      return { version: 1, total: named.length, rows: named.map(row), next_cursor: null };
    }
    const o = body.cursor ? (cursorJson(body.cursor) as { o: number }).o : 0;
    const size = body.page_size ?? 100;
    return { version: 1, total: ids.length, rows: ids.slice(o, o + size).map(row), next_cursor: o + size < ids.length ? btoa(JSON.stringify({ d: DB, o: o + size, v: 1 })) : null };
  });
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the view total under ids reads', () => {
  it('a window read of stale rows and a settle before the next page leave the view total as its pages gave it', async () => {
    let onMessage: ((m: LiveMessage) => void) | null = null;
    const query = server(3000);
    const deps: DbDeps = {
      query,
      database: async () => info,
      connect: (cb) => ((onMessage = cb), () => (onMessage = null)),
      now: () => 5000,
      storage: memoryStorage(),
    };
    const store = createDbStore(DB, deps, { viewId: null });
    store.start();
    await flush();
    for (let i = 0; i < 4; i++) await store.loadMore();
    expect(store.getState().rows).toHaveLength(500);
    // A notice: the first page and the rows near the window are read; the others stay stale.
    store.setWindow(0, 30);
    onMessage!({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(store.getState().staleRows.size).toBeGreaterThan(0);
    expect(store.getState().total).toBe(3000);
    // The window reaches stale rows: they are read by id; the total stays the view's.
    store.setWindow(400, 430);
    await flush();
    expect(query.mock.calls.at(-1)![0].ids).toContain('r410');
    expect(store.getState().total).toBe(3000);
    // The next page first reads every stale row by id: the total stays, and the page follows.
    await store.loadMore();
    expect(store.getState().total).toBe(3000);
    expect(store.getState().rows).toHaveLength(600);
    expect(store.getState().hasMore).toBe(true);
    store.stop();
  });
});

/** A server whose list grows: `count()` rows r0…, paged by offset, ids reads answering the rows named; every read counted. */
function growing(count: () => number) {
  const sent: QueryBody[] = [];
  const read: number[] = [];
  const fn = vi.fn(async (body: QueryBody): Promise<QueryResult> => {
    sent.push(body);
    const ids = Array.from({ length: count() }, (_, i) => `r${i}`);
    if (body.ids) {
      const named = ids.filter((id) => body.ids!.includes(id));
      read.push(named.length);
      return { version: 2, total: named.length, rows: named.map(row), next_cursor: null };
    }
    const o = body.cursor ? (cursorJson(body.cursor) as { o: number }).o : 0;
    const size = body.page_size ?? 100;
    const rows = ids.slice(o, o + size);
    read.push(rows.length);
    return { version: 2, total: ids.length, rows: rows.map(row), next_cursor: o + size < ids.length ? btoa(JSON.stringify({ d: DB, o: o + size, v: 2 })) : null };
  });
  return { fn, sent, read };
}

describe('F4 at the end of the list (review I1)', () => {
  it('a notice that adds a row while 3,000 are held and the window is at the end reads ≤ 3 queries and ≤ 300 rows, and the new row is held', async () => {
    let n = 3000;
    let onMessage: ((m: LiveMessage) => void) | null = null;
    const server = growing(() => n);
    const store = createDbStore(DB, { query: server.fn, database: async () => info, connect: (cb) => ((onMessage = cb), () => (onMessage = null)), now: () => 5000, storage: memoryStorage() }, { viewId: null });
    store.start();
    await flush();
    while (store.getState().rows.length < 3000) await store.loadMore();
    store.setWindow(2970, 2999);
    await flush();
    const before = server.sent.length;
    const readBefore = server.read.length;
    // A teammate adds a row at the end.
    n = 3001;
    onMessage!({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    // The table's auto-load sees a placeholder at the end: the last page by offset, never every stale row.
    const st = store.getState();
    expect(st.total).toBe(3001);
    expect(st.staleRows.size).toBeGreaterThan(2000);
    const items = flatten({ rows: st.rows, gap: st.gap, total: st.total }, null, new Set());
    const action = loadAction(items, 2960, 3001, {
      limited: false, hasMore: st.hasMore, unloaded: st.gap ? st.gap.size : Math.max(0, st.total - st.rows.length), busy: st.loadingMore, gap: !!st.gap, total: st.total, held: st.rows.length, stale: st.staleRows.size, pageSize: 100,
    });
    expect(action).toBe('end');
    await store.jumpToEnd();
    await flush();
    // The new row shifts the window a little: no stale row is read for that (a fourth query).
    store.setWindow(2971, 3000);
    await flush();
    const queries = server.sent.length - before;
    const rowsRead = server.read.slice(readBefore).reduce((a, b) => a + b, 0);
    expect(queries).toBeLessThanOrEqual(3);
    expect(rowsRead).toBeLessThanOrEqual(300);
    expect(store.getState().rows.some((r) => r.id === 'r3000')).toBe(true);
    expect(store.getState().rows).toHaveLength(3001);
    // Nothing is left to load: no next read at the end of the list.
    const after = store.getState();
    expect(Math.max(0, after.total - after.rows.length)).toBe(0);
    store.stop();
  });
});

/** A server grouped by tags: rows r0…r149 all in A, r0…r9 also in B; entries in group order, paged by offset. */
function tagged() {
  const values: Record<string, string> = {};
  const entries = () => [
    ...Array.from({ length: 150 }, (_, i) => ({ ...row(`r${i}`), values: { tag: values[`r${i}`] ?? '' }, group: 'A' })),
    ...Array.from({ length: 10 }, (_, i) => ({ ...row(`r${i}`), values: { tag: values[`r${i}`] ?? '' }, group: 'B' })),
  ];
  const fn = vi.fn(async (body: QueryBody): Promise<QueryResult> => {
    const all = entries();
    const groups = [{ key: 'A', count: 150 }, { key: 'B', count: 10 }];
    if (body.ids) {
      const named = all.filter((e) => body.ids!.includes(e.id));
      return { version: 1, total: named.length, rows: named, next_cursor: null, groups };
    }
    const o = body.cursor ? (cursorJson(body.cursor) as { o: number }).o : 0;
    return { version: 1, total: all.length, rows: all.slice(o, o + 100), next_cursor: o + 100 < all.length ? btoa(JSON.stringify({ d: DB, o: o + 100, v: 1 })) : null, groups };
  });
  return { fn, values };
}

describe('a row in two groups (P5-R63, review I2)', () => {
  it('both entries of a row stay held after the next page, a notice re-read, an ids read and a local write', async () => {
    let onMessage: ((m: LiveMessage) => void) | null = null;
    const server = tagged();
    const write = vi.fn(async (id: string, values: Record<string, unknown>) => ({ ...row(id), values, props_edited_at: 500 }));
    const store = createDbStore(DB, { query: server.fn, database: async () => info, connect: (cb) => ((onMessage = cb), () => (onMessage = null)), now: () => 5000, write, storage: memoryStorage() }, { viewId: null });
    store.start();
    await flush();
    const entriesOf = (id: string) => store.getState().rows.filter((r) => r.id === id).map((r) => (r as { group?: string }).group);
    expect(entriesOf('r5')).toEqual(['A']);
    await store.loadMore();
    // Page 2 holds r5's B entry: kept beside its A entry, not dropped as a row already held.
    expect(entriesOf('r5')).toEqual(['A', 'B']);
    expect(store.getState().rows).toHaveLength(160);
    expect(new Set(store.getState().rows.map(entryKey)).size).toBe(160);
    // A notice with the window over group B: the first page plus the rows near it by id.
    store.setWindow(150, 159);
    onMessage!({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(entriesOf('r5')).toEqual(['A', 'B']);
    expect(store.getState().rows).toHaveLength(160);
    // An ids read of stale rows near a moved window keeps every entry too.
    store.setWindow(100, 140);
    await flush();
    expect(entriesOf('r5')).toEqual(['A', 'B']);
    expect(store.getState().rows).toHaveLength(160);
    // A write in one group shows in both; neither entry changes group.
    await store.write('r5', { tag: 'x' });
    const r5 = store.getState().rows.filter((r) => r.id === 'r5');
    expect(r5.map((r) => [(r as { group?: string }).group, r.values.tag])).toEqual([['A', 'x'], ['B', 'x']]);
    store.stop();
  });
});
