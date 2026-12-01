import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cursorJson, type Schema } from '@ernation/shared';
import type { DatabaseInfo, DbRow, QueryBody, QueryResult } from '../src/api';
import { createDbStore, type DbDeps, type LiveMessage } from '../src/database/db-store';
import { memoryStorage } from './memory-storage';

// The store under the virtual table (Plan 5 Task 5): an `ids` read answers only the rows it names,
// so its `total` is theirs (worker query.ts: the entries of the read); the view's total stays the
// one its pages gave. Taking an ids read's total made a 3,000-row table shrink to 100 items once a
// window read ran after a notice (found by e2e/database-table.spec.ts).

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
