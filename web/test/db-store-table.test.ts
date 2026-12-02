import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cursorJson, MAX_PAGE_SIZE, type Schema } from '@ernation/shared';
import { ApiError, type DatabaseInfo, type DbRow, type QueryBody, type QueryResult } from '../src/api';
import { createDbStore, entryKey, type DbDeps, type LiveMessage } from '../src/database/db-store';
import { flatten, loadAction } from '../src/database/table/virtual-rows';
import { unloadedOf } from '../src/database/table/use-store-window';
import { memoryStorage } from './memory-storage';
import { enforcePageCap } from './page-cap';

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
    enforcePageCap(body);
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
    enforcePageCap(body);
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

/**
 * A server grouped by tags: rows r0…r149 all in A, the rows in `inB` (r0…r9 at first) also in B;
 * entries in group order, paged by offset; a group cursor (`g`) pages one group's entries; ids reads
 * answer every entry of the rows named. Every read counted.
 */
function tagged() {
  const values: Record<string, string> = {};
  const inB = new Set(Array.from({ length: 10 }, (_, i) => `r${i}`));
  /** Order within B: the ids in this list order (a move reorders it). */
  let orderB = Array.from({ length: 150 }, (_, i) => `r${i}`);
  const entries = () => [
    ...Array.from({ length: 150 }, (_, i) => ({ ...row(`r${i}`), values: { tag: values[`r${i}`] ?? '' }, group: 'A' })),
    ...orderB.filter((id) => inB.has(id)).map((id) => ({ ...row(id), values: { tag: values[id] ?? '' }, group: 'B' })),
  ];
  const read: number[] = [];
  const fn = vi.fn(async (body: QueryBody): Promise<QueryResult> => {
    enforcePageCap(body);
    const all = entries();
    const groups = [{ key: 'A', count: 150 }, { key: 'B', count: inB.size }];
    if (body.ids) {
      const named = all.filter((e) => body.ids!.includes(e.id));
      read.push(named.length);
      return { version: 1, total: named.length, rows: named, next_cursor: null, groups };
    }
    const c = body.cursor ? (cursorJson(body.cursor) as { o: number; g?: string }) : { o: 0 };
    const size = body.page_size ?? 100;
    const list = body.group !== undefined ? all.filter((e) => e.group === body.group) : all;
    const rows = list.slice(c.o, c.o + size);
    read.push(rows.length);
    return { version: 1, total: all.length, rows, next_cursor: c.o + size < list.length ? btoa(JSON.stringify({ d: DB, o: c.o + size, v: 1, ...(body.group !== undefined ? { g: body.group } : {}) })) : null, groups };
  });
  return { fn, values, inB, read, reorderB: (ids: string[]) => (orderB = ids) };
}

/** A grouped store over `tagged()`, started, with both pages loaded. */
async function taggedStore(over: Partial<DbDeps> = {}) {
  let onMessage: ((m: LiveMessage) => void) | null = null;
  const server = tagged();
  const write = vi.fn(async (id: string, values: Record<string, unknown>) => ({ ...row(id), values, props_edited_at: 500 }));
  const store = createDbStore(DB, { query: server.fn, database: async () => info, connect: (cb) => ((onMessage = cb), () => (onMessage = null)), now: () => 5000, write, storage: memoryStorage(), ...over }, { viewId: null });
  store.start();
  await flush();
  await store.loadMore();
  const notice = async () => {
    onMessage!({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
  };
  const entriesOf = (id: string) => store.getState().rows.filter((r) => r.id === id).map((r) => (r as { group?: string }).group);
  return { store, server, notice, entriesOf };
}

describe('a row in two groups (P5-R63, review I2)', () => {
  it('both entries of a row stay held after the next page, a notice re-read, an ids read and a local write', async () => {
    const { store, notice, entriesOf } = await taggedStore();
    // Page 2 held r5's B entry: kept beside its A entry, not dropped as a row already held.
    expect(entriesOf('r5')).toEqual(['A', 'B']);
    expect(store.getState().rows).toHaveLength(160);
    expect(new Set(store.getState().rows.map(entryKey)).size).toBe(160);
    // A notice with the window over group B: the first page plus the rows near it by id.
    store.setWindow(150, 159);
    await notice();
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

describe('entries joining and leaving groups (re-review M-r1)', () => {
  it('a tag removed drops the row from that group only; a tag added brings it into that group', async () => {
    const { store, server, notice, entriesOf } = await taggedStore();
    expect(entriesOf('r5')).toEqual(['A', 'B']);
    // r5 loses B, r145 gains it; the window over group B re-reads both rows by id (r145's A entry is near it).
    server.inB.delete('r5');
    server.inB.add('r145');
    store.setWindow(150, 159);
    await notice();
    expect(entriesOf('r5')).toEqual(['A']);
    expect(entriesOf('r145')).toEqual(['A', 'B']);
    // r145's B entry sits in group B, after the last B entry held.
    const keys = store.getState().rows.map(entryKey);
    expect(keys.indexOf(entryKey({ ...row('r145'), group: 'B' } as never))).toBeGreaterThan(keys.indexOf(entryKey({ ...row('r9'), group: 'B' } as never)));
    store.stop();
  });

  it('dragging a two-group row within one group moves that group\u2019s entry only (re-review I2b)', async () => {
    const move = vi.fn(async () => ({ rows: [{ ...row('r5'), props_edited_at: 600 }] }));
    const { store, entriesOf } = await taggedStore({ move });
    const before = store.getState().rows.map(entryKey);
    const aAt = before.indexOf(entryKey({ ...row('r5'), group: 'A' } as never));
    // r5's B entry goes after r8's B entry.
    await store.moveRows([{ id: 'r5', after: 'r8', group: { property: 'tag', from: 'B', to: 'B' } }]);
    const after = store.getState().rows.map(entryKey);
    expect(after.indexOf(entryKey({ ...row('r5'), group: 'A' } as never))).toBe(aAt);
    const bOrder = store.getState().rows.filter((r) => (r as { group?: string }).group === 'B').map((r) => r.id);
    expect(bOrder).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r6', 'r7', 'r8', 'r5', 'r9']);
    expect(entriesOf('r5')).toEqual(['A', 'B']);
    store.stop();
  });
});

describe('F4 in a grouped table (re-review I1b, M-r4)', () => {
  it('a notice that adds a row to the last group of a grouped 3,000-row table reads ≤ 3 queries and ≤ 300 rows, and the row is held', async () => {
    // 3,000 rows in A; B holds r0…r9 and gets a new member at the end of its group.
    const extra = new Set<string>();
    let onMessage: ((m: LiveMessage) => void) | null = null;
    const sent: QueryBody[] = [];
    const read: number[] = [];
    const ids = Array.from({ length: 3000 }, (_, i) => `r${i}`);
    const entries = () => [...ids.map((id) => ({ ...row(id), group: 'A' })), ...[...ids.slice(0, 10), ...extra].map((id) => ({ ...row(id), group: 'B' }))];
    const query = vi.fn(async (body: QueryBody): Promise<QueryResult> => {
      enforcePageCap(body);
      sent.push(body);
      const all = entries();
      const groups = [{ key: 'A', count: 3000 }, { key: 'B', count: 10 + extra.size }];
      if (body.ids) {
        const named = all.filter((e) => body.ids!.includes(e.id));
        read.push(named.length);
        return { version: 2, total: named.length, rows: named, next_cursor: null, groups };
      }
      const c = body.cursor ? (cursorJson(body.cursor) as { o: number }).o : 0;
      const size = body.page_size ?? 100;
      const list = body.group !== undefined ? all.filter((e) => e.group === body.group) : all;
      const rows = list.slice(c, c + size);
      read.push(rows.length);
      return { version: 2, total: all.length, rows, next_cursor: c + size < list.length ? btoa(JSON.stringify({ d: DB, o: c + size, v: 2 })) : null, groups };
    });
    const store = createDbStore(DB, { query, database: async () => info, connect: (cb) => ((onMessage = cb), () => (onMessage = null)), now: () => 5000, storage: memoryStorage() }, { viewId: null });
    store.start();
    await flush();
    while (store.getState().rows.length < 3010) await store.loadMore();
    // The window at the end: group B's rows.
    store.setWindow(2970, 3009);
    await flush();
    const before = sent.length;
    const readBefore = read.length;
    extra.add('r100');
    onMessage!({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    const st = store.getState();
    expect(st.staleRows.size).toBeGreaterThan(2000);
    const items = flatten({ rows: st.rows, gap: st.gap, total: st.total }, { groups: st.groups }, new Set());
    const action = loadAction(items, items.length - 40, items.length, {
      limited: false, hasMore: st.hasMore, unloaded: Math.max(0, st.total - st.rows.length), busy: st.loadingMore, gap: !!st.gap, total: st.total, held: st.rows.length, stale: st.staleRows.size, pageSize: 100,
    });
    expect(action).toEqual({ group: 'B' });
    await store.loadMore('B');
    await flush();
    expect(sent.length - before).toBeLessThanOrEqual(3);
    expect(read.slice(readBefore).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(300);
    expect(store.getState().rows.some((r) => r.id === 'r100' && (r as { group?: string }).group === 'B')).toBe(true);
    store.stop();
  });

  it('one notice never reads more than 300 rows: a tall window\u2019s re-read leaves the end read nothing to spend', async () => {
    let n = 3000;
    let onMessage: ((m: LiveMessage) => void) | null = null;
    const server = growing(() => n);
    const store = createDbStore(DB, { query: server.fn, database: async () => info, connect: (cb) => ((onMessage = cb), () => (onMessage = null)), now: () => 5000, storage: memoryStorage() }, { viewId: null });
    store.start();
    await flush();
    while (store.getState().rows.length < 3000) await store.loadMore();
    // A window of 200 rows at the end: the re-read near it takes all of its 200 rows.
    store.setWindow(2800, 2999);
    await flush();
    const readBefore = server.read.length;
    n = 3001;
    onMessage!({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    await store.jumpToEnd();
    await flush();
    expect(server.read.slice(readBefore).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(300);
    store.stop();
  });
});

/** What the virtual table's window asks for at items [start, end), run until it asks nothing (each action awaited, as the hook does one at a time). */
async function scrollTo(store: ReturnType<typeof createDbStore>, start: number, end: number): Promise<void> {
  for (let k = 0; k < 200; k++) {
    const st = store.getState();
    const items = flatten({ rows: st.rows, gap: st.gap, total: st.total }, null, new Set());
    const action = loadAction(items, start, end, {
      limited: false, hasMore: st.hasMore, unloaded: Math.max(0, st.total - st.rows.length), busy: st.loadingMore, gap: !!st.gap, gapAt: st.gap?.at, total: st.total, held: st.rows.length, stale: st.staleRows.size, pageSize: 100,
    });
    if (!action) return;
    if (action === 'more') await store.loadMore();
    else if (action === 'end') await store.jumpToEnd();
    else if ('at' in action) await store.loadAt(action.at);
    else await store.loadMore(action.group);
    await flush();
  }
  throw new Error('the window never settled');
}

/** The list index of each row held, as the table draws it (a gap counted). */
const indexes = (store: ReturnType<typeof createDbStore>) => {
  const { rows, gap } = store.getState();
  return new Map(rows.map((r, i) => [r.id, gap && i >= gap.at ? i + gap.size : i]));
};

describe('jump to the middle (P5-R83)', () => {
  it('dragging the scrollbar to row 5,000 of 10,000 reads that window in one query (before: 50 sequential pages)', async () => {
    const query = server(10000);
    const store = createDbStore(DB, { query, database: async () => info, connect: () => () => undefined, now: () => 5000, storage: memoryStorage() }, { viewId: null });
    store.start();
    await flush();
    const before = query.mock.calls.length;
    await scrollTo(store, 4990, 5030);
    expect(query.mock.calls.length - before).toBe(1);
    const at = indexes(store);
    // Every row drawn sits at its own list index, and the rows before stay unloaded.
    for (let i = 4990; i < 5030; i++) expect(at.get(`r${i}`)).toBe(i);
    expect(store.getState().rows).toHaveLength(200);
    expect(store.getState().total).toBe(10000);
    store.stop();
  });

  it('scrolling on from the middle reads the next and the previous pages there, and the rows meet the head without doubles', async () => {
    const query = server(1000);
    const store = createDbStore(DB, { query, database: async () => info, connect: () => () => undefined, now: () => 5000, storage: memoryStorage() }, { viewId: null });
    store.start();
    await flush();
    await scrollTo(store, 500, 540);
    // Down past the stretch: the page after it, one query.
    let n = query.mock.calls.length;
    await scrollTo(store, 600, 640);
    expect(query.mock.calls.length - n).toBe(1);
    // Up into the gap right before the stretch: the page before it, one query.
    n = query.mock.calls.length;
    await scrollTo(store, 440, 480);
    expect(query.mock.calls.length - n).toBe(1);
    // Up to the head: the gap fills from its start until it meets the stretch.
    await scrollTo(store, 100, 140);
    await scrollTo(store, 200, 240);
    await scrollTo(store, 300, 340);
    await scrollTo(store, 380, 420);
    const at = indexes(store);
    const ids = store.getState().rows.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const [id, i] of at) expect(id).toBe(`r${i}`);
    expect(at.get('r399')).toBe(399);
    expect(store.getState().gap).toBeNull();
    // To the end: the last page alone, the rows between unloaded.
    await scrollTo(store, 960, 1000);
    for (const [id, i] of indexes(store)) expect(id).toBe(`r${i}`);
    expect(indexes(store).get('r999')).toBe(999);
    store.stop();
  });

  it('a notice while a middle stretch is held re-reads the rows near the window and keeps the stretch in place', async () => {
    let onMessage: ((m: LiveMessage) => void) | null = null;
    const query = server(3000);
    const store = createDbStore(DB, { query, database: async () => info, connect: (cb) => ((onMessage = cb), () => (onMessage = null)), now: () => 5000, storage: memoryStorage() }, { viewId: null });
    store.start();
    await flush();
    await scrollTo(store, 1500, 1540);
    store.setWindow(1500, 1540);
    onMessage!({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(query.mock.calls.at(-1)![0].ids).toContain('r1510');
    for (const [id, i] of indexes(store)) expect(id).toBe(`r${i}`);
    expect(store.getState().total).toBe(3000);
    expect(store.getState().hasMore).toBe(true);
    store.stop();
  });
});

describe('a list reporting its window (P5-R83 I2)', () => {
  it('a list with 300 rows loaded re-reads row 250 after it is scrolled into view following a notice, and at once when it is in view', async () => {
    let onMessage: ((m: LiveMessage) => void) | null = null;
    const query = server(1000);
    const store = createDbStore(DB, { query, database: async () => info, connect: (cb) => ((onMessage = cb), () => (onMessage = null)), now: () => 5000, storage: memoryStorage() }, { viewId: null });
    store.start();
    await flush();
    await store.loadMore();
    await store.loadMore();
    expect(store.getState().rows).toHaveLength(300);
    const notice = async () => {
      onMessage!({ t: 'changed' });
      await vi.advanceTimersByTimeAsync(300);
      await flush();
    };
    // In view at the top: row 250 is past the notice's re-read, stale.
    store.setWindow(0, 30);
    await notice();
    expect(store.getState().staleRows.has('r250')).toBe(true);
    // Scrolled to it: read by id.
    store.setWindow(240, 270);
    await flush();
    expect(query.mock.calls.at(-1)![0].ids).toContain('r250');
    expect(store.getState().staleRows.has('r250')).toBe(false);
    // While it is in view, the next notice re-reads it with the first page.
    const n = query.mock.calls.length;
    await notice();
    expect(query.mock.calls.slice(n).some(([b]) => b.ids?.includes('r250'))).toBe(true);
    expect(store.getState().staleRows.has('r250')).toBe(false);
    store.stop();
  });
});

describe('a sort value edited after a jump to the middle (re-review N1)', () => {
  it('a head row the server now places in the gap moves there; the gap stays open until it meets the stretch; no row lost, none out of order', async () => {
    // A view sorted by `v` (the server orders by it): r{i} holds v = i.
    const v = new Map(Array.from({ length: 1000 }, (_, i) => [`r${i}`, i]));
    const ordered = () => [...v.keys()].sort((a, b) => v.get(a)! - v.get(b)!);
    const query = vi.fn(async (body: QueryBody): Promise<QueryResult> => {
      enforcePageCap(body);
      const ids = ordered();
      if (body.ids) {
        const named = ids.filter((id) => body.ids!.includes(id));
        return { version: 2, total: named.length, rows: named.map((id) => ({ ...row(id), props_edited_at: 100 + v.get(id)! })), next_cursor: null };
      }
      const o = body.cursor ? (cursorJson(body.cursor) as { o: number }).o : 0;
      const size = body.page_size ?? 100;
      return { version: 2, total: ids.length, rows: ids.slice(o, o + size).map(row), next_cursor: o + size < ids.length ? btoa(JSON.stringify({ d: DB, o: o + size, v: 2 })) : null };
    });
    let onMessage: ((m: LiveMessage) => void) | null = null;
    const store = createDbStore(DB, { query, database: async () => info, connect: (cb) => ((onMessage = cb), () => (onMessage = null)), now: () => 5000, storage: memoryStorage() }, { viewId: null });
    store.start();
    await flush();
    // A jump to the middle: rows 0–99 held, a stretch from 800.
    await scrollTo(store, 790, 830);
    expect(store.getState().gap).toMatchObject({ at: 100 });
    // Someone sets r5's value between r450 and r451; the notice re-reads near the window only.
    v.set('r5', 450.5);
    store.setWindow(800, 830);
    onMessage!({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    // The reader scrolls down from the head: page after page fills the gap, through the one holding r5.
    for (let k = 0; k < 20 && store.getState().gap; k++) await store.loadMore();
    expect(store.getState().gap).toBeNull();
    // Then on to the end.
    for (let k = 0; k < 5 && store.getState().hasMore; k++) await store.loadMore();
    const ids = store.getState().rows.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(1000);
    expect(ids).toEqual(ordered());
    store.stop();
  });
});

describe('pages within the server cap, and no retry loop (round 4 C1)', () => {
  it('⌘↓ then filling the gap from the head: every page ≤ MAX_PAGE_SIZE, the gap fills, the rows in order', async () => {
    const query = server(3000);
    const reported: string[] = [];
    const store = createDbStore(DB, { query, database: async () => info, connect: () => () => undefined, now: () => 5000, storage: memoryStorage(), report: (t) => reported.push(t) }, { viewId: null });
    store.start();
    await flush();
    await store.jumpToEnd();
    expect(store.getState().gap).not.toBeNull();
    for (let k = 0; k < 60 && store.getState().gap; k++) await store.loadMore(undefined, { auto: true });
    expect(store.getState().gap).toBeNull();
    expect(reported).toEqual([]);
    expect(query.mock.calls.every(([b]) => b.ids || (b.page_size ?? 100) <= MAX_PAGE_SIZE)).toBe(true);
    expect(store.getState().rows.map((r) => r.id)).toEqual(Array.from({ length: 3000 }, (_, i) => `r${i}`));
    store.stop();
  });

  it('a refused page is told once and the window’s loads wait out a backoff; a click asks at once; the retry runs when it ends', async () => {
    const ok = server(500);
    let refuse = false;
    const query = vi.fn(async (body: QueryBody) => {
      if (refuse && body.cursor) throw new ApiError(400, 'Geçersiz istek.', 'invalid_request');
      return ok(body);
    });
    const reported: string[] = [];
    const store = createDbStore(DB, { query, database: async () => info, connect: () => () => undefined, now: () => 5000, storage: memoryStorage(), report: (t) => reported.push(t), random: () => 0 }, { viewId: null });
    store.start();
    await flush();
    refuse = true;
    const before = query.mock.calls.length;
    // The window asks again on every render: only the first goes out.
    for (let k = 0; k < 5; k++) await store.loadMore(undefined, { auto: true });
    expect(query.mock.calls.length - before).toBe(1);
    expect(reported).toHaveLength(1);
    const retry = store.getState().loadRetry;
    // A click is the reader's: it asks (and fails, told no more in this streak).
    await store.loadMore();
    expect(query.mock.calls.length - before).toBe(2);
    expect(reported).toHaveLength(1);
    // The backoff ends: the view's effect re-runs (loadRetry moved) and the next load goes out.
    refuse = false;
    await vi.advanceTimersByTimeAsync(130_000);
    expect(store.getState().loadRetry).toBeGreaterThan(retry);
    await store.loadMore(undefined, { auto: true });
    expect(store.getState().rows).toHaveLength(200);
    store.stop();
  });
});

describe('the backoff ends with any successful read, and a replaced request starts none (round 5 m1)', () => {
  it('a successful notice re-read, and a new search, end the backoff at once', async () => {
    let onMessage: ((m: LiveMessage) => void) | null = null;
    const ok = server(500);
    let refuse = false;
    const query = vi.fn(async (body: QueryBody) => {
      if (refuse && body.cursor) throw new ApiError(503, 'Geçici hata.', 'content_save_retry');
      return ok(body);
    });
    const store = createDbStore(DB, { query, database: async () => info, connect: (cb) => ((onMessage = cb), () => (onMessage = null)), now: () => 5000, storage: memoryStorage(), report: () => undefined, random: () => 0 }, { viewId: null });
    store.start();
    await flush();
    refuse = true;
    await store.loadMore(undefined, { auto: true });
    const calls = () => query.mock.calls.length;
    let n = calls();
    await store.loadMore(undefined, { auto: true });
    expect(calls()).toBe(n);
    // The server is healthy again: a notice's re-read succeeds and ends the backoff (no 10 s wait).
    refuse = false;
    const retry = store.getState().loadRetry;
    onMessage!({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(store.getState().loadRetry).toBeGreaterThan(retry);
    n = calls();
    await store.loadMore(undefined, { auto: true });
    expect(calls()).toBe(n + 1);
    expect(store.getState().rows).toHaveLength(200);
    // A failure streak again, then a new search (a reset read) ends it too.
    refuse = true;
    await store.loadMore(undefined, { auto: true });
    refuse = false;
    store.setSearch('r1');
    await vi.advanceTimersByTimeAsync(250);
    await flush();
    n = calls();
    await store.loadMore(undefined, { auto: true });
    expect(calls()).toBe(n + 1);
    store.stop();
  });

  it('a page load whose request a newer one replaced (a new view or search) starts no backoff', async () => {
    const ok = server(500);
    let fail: ((e: unknown) => void) | null = null;
    const query = vi.fn(async (body: QueryBody) => {
      if (body.cursor && !fail) return new Promise<QueryResult>((_, reject) => (fail = reject));
      return ok(body);
    });
    const reported: string[] = [];
    const store = createDbStore(DB, { query, database: async () => info, connect: () => () => undefined, now: () => 5000, storage: memoryStorage(), report: (t) => reported.push(t), random: () => 0 }, { viewId: null });
    store.start();
    await flush();
    const loading = store.loadMore(undefined, { auto: true });
    await flush();
    // The reader searches meanwhile: the page request is replaced, then fails.
    store.setSearch('r2');
    await vi.advanceTimersByTimeAsync(250);
    await flush();
    fail!(new ApiError(503, 'Geçici hata.', 'content_save_retry'));
    await loading;
    expect(reported).toEqual([]);
    // No backoff: the next automatic load goes out at once.
    const n = query.mock.calls.length;
    await store.loadMore(undefined, { auto: true });
    expect(query.mock.calls.length).toBe(n + 1);
    store.stop();
  });
});

describe('a group cap and "Daha fazla yükle" (round 4 M1)', () => {
  it('after a notice, the next page follows the entries listed, not total: no empty page', async () => {
    let onMessage: ((m: LiveMessage) => void) | null = null;
    // 1,000 groups listed of 1,200 (one entry each): total 1,200 counts every match, entries_listed 1,000.
    const listed = Array.from({ length: 1000 }, (_, i) => `r${i}`);
    const query = vi.fn(async (body: QueryBody): Promise<QueryResult> => {
      enforcePageCap(body);
      const groups = listed.map((id) => ({ key: id, count: 1 }));
      const cut = { groups_truncated: true as const, groups_total: 1200, entries_listed: 1000 };
      if (body.ids) {
        const named = listed.filter((id) => body.ids!.includes(id));
        return { version: 1, total: named.length, rows: named.map((id) => ({ ...row(id), group: id })), next_cursor: null, groups, ...cut };
      }
      const o = body.cursor ? (cursorJson(body.cursor) as { o: number }).o : 0;
      const size = body.page_size ?? 100;
      return { version: 1, total: 1200, rows: listed.slice(o, o + size).map((id) => ({ ...row(id), group: id })), next_cursor: o + size < listed.length ? btoa(JSON.stringify({ d: DB, o: o + size, v: 1 })) : null, groups, ...cut };
    });
    const grouped: DatabaseInfo = { ...info, views: [{ id: 'v1', name: '', type: 'table', group_by: { property: 'title', by: 'exact' } } as never] };
    const store = createDbStore(DB, { query, database: async () => grouped, connect: (cb) => ((onMessage = cb), () => (onMessage = null)), now: () => 5000, storage: memoryStorage() }, { viewId: null });
    store.start();
    await flush();
    for (let k = 0; k < 12 && store.getState().hasMore; k++) await store.loadMore();
    expect(store.getState().rows).toHaveLength(1000);
    expect(store.getState().hasMore).toBe(false);
    // A notice: the re-read keeps every listed row; no page is left to load.
    store.setWindow(0, 30);
    onMessage!({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    const st = store.getState();
    expect(st.total).toBe(1200);
    expect(st.listed).toBe(1000);
    // Nothing left to load: no "Daha fazla yükle" (it shows only while rows are unloaded).
    expect(unloadedOf(st)).toBe(0);
    const n = query.mock.calls.length;
    await store.loadMore();
    // Stale rows may be settled by id, but no page past the listed entries is asked, and then none is left.
    expect(query.mock.calls.slice(n).some(([b]) => !b.ids)).toBe(false);
    expect(store.getState().hasMore).toBe(false);
    store.stop();
  });
});
