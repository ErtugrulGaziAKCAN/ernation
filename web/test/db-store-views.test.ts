import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cursorJson, type FullView, type Schema, type ViewOp } from '@ernation/shared';
import { ApiError, type DatabaseInfo, type DbRow, type QueryBody, type QueryResult } from '../src/api';
import { createDbStore, PAGE_SIZE, type DbDeps, type LiveMessage, type ViewSource } from '../src/database/db-store';
import { memoryStorage } from './memory-storage';
import { enforcePageCap } from './page-cap';

// The view-aware store (Plan 5 Task 3, F3): the one store of Plan 4 with a view source — the
// active view of a database or of a linked block, personal filter/sort drafts in localStorage
// (F16), in-view search, `views` notices (F8), the bounded re-read after a notice (F4: the first
// page and the rows near the rendered window, ≤ 3 queries; the rest marked stale and re-read when
// scrolled to), the end of a long list in one page, and optimistic row moves.

const DB = '11111111-1111-4111-8111-111111111111';
const LINK = '33333333-3333-4333-8333-333333333333';
const SCHEMA: Schema = {
  properties: [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    { id: 'num', name: 'Sayı', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'default', divide_by: 100 } },
    { id: 'sel', name: 'Durum', type: 'select', config: { options: [{ id: 'a', name: 'A', color: 'red' }, { id: 'b', name: 'B', color: 'blue' }] } },
  ],
  sub_items: null,
};
const plan4View = (id: string, name = '') => ({ id, name, type: 'table' as const });
const info = (views = [plan4View('v1'), plan4View('v2', 'İkinci'), plan4View('v3', 'Üçüncü')], viewsVersion = 3): DatabaseInfo => ({
  id: DB, title: 'Görevler', icon: null, level: 'full', locked: false, schema: SCHEMA, views, version: 1, schema_version: 1, inline: false, layout: {}, views_version: viewsVersion,
});

let n = 0;
const row = (id: string, values: Record<string, unknown> = {}): DbRow => ({
  id, title: id, icon: null, level: 'full', position: `a${n++}`, parent_item: null, unique_id: null,
  created_at: 1, created_by: 'u1', edited_at: 1, edited_by: 'u1', props_edited_at: 100, locked: false, values,
});
const page = (rows: DbRow[], next: string | null = null, total = rows.length): QueryResult => ({ version: 1, total, rows, next_cursor: next });

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

function harness(overrides: Partial<DbDeps> = {}, source: ViewSource = { viewId: null }) {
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
    report: (text: string) => void reports.push(text),
    random: () => 1,
    storage: memoryStorage(),
    ...overrides,
  };
  const store = createDbStore(DB, deps, source);
  return { deps, store, reports, send: (m: LiveMessage) => onMessage?.(m) };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const calls = (q: unknown) => (q as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0] as QueryBody);

/** A server over `count` rows r0…r<count−1> paged by offset like the worker (cursor `{d, o, v}`), answering ids queries too. */
function server(count: number, version = 1) {
  const ids = Array.from({ length: count }, (_, i) => `r${i}`);
  const offsetOf = (c: string | null | undefined) => (c ? (cursorJson(c) as { o: number }).o : 0);
  return vi.fn(async (body: QueryBody): Promise<QueryResult> => {
    enforcePageCap(body);
    if (body.ids) return { version, total: ids.length, rows: ids.filter((id) => body.ids!.includes(id)).map((id) => row(id)), next_cursor: null };
    const o = offsetOf(body.cursor);
    const size = body.page_size ?? PAGE_SIZE;
    const next = o + size < ids.length ? btoa(JSON.stringify({ d: DB, o: o + size, v: version })) : null;
    return { version, total: ids.length, rows: ids.slice(o, o + size).map((id) => row(id)), next_cursor: next };
  });
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('db-store views', () => {
  it('runs normalizeView on the views it reads: a Plan 4 view gets every default', async () => {
    const { store } = harness();
    store.start();
    await flush();
    const v = store.getState().views[0]!;
    expect(v).toMatchObject({ id: 'v1', type: 'table', hidden: [], order: [], load_limit: null, open_in: 'side', sub_items: 'parents_and_children' });
    expect(store.getState().view?.id).toBe('v1');
  });

  it('an older answer arriving after a newer one is dropped', async () => {
    const answers = new Map<string, ReturnType<typeof deferred<QueryResult>>>();
    const query = vi.fn((body: QueryBody) => {
      if (body.view_id === 'v1') return Promise.resolve(page([row('first')]));
      const d = deferred<QueryResult>();
      answers.set(body.view_id!, d);
      return d.promise;
    });
    const { store } = harness({ query });
    store.start();
    await flush();
    store.setViewId('v2');
    store.setViewId('v3');
    expect(query).toHaveBeenCalledTimes(3);
    answers.get('v3')!.resolve(page([row('third')]));
    await flush();
    answers.get('v2')!.resolve(page([row('second')]));
    await flush();
    expect(store.getState().rows.map((r) => r.id)).toEqual(['third']);
    expect(store.getState().view?.id).toBe('v3');
  });

  it('setSearch re-queries once 250 ms after the last keystroke', async () => {
    const { store, deps } = harness();
    store.start();
    await flush();
    for (const q of ['t', 'to', 'top']) {
      store.setSearch(q);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(store.getState().search).toBe('top');
    await vi.advanceTimersByTimeAsync(149);
    expect(deps.query).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.query).toHaveBeenCalledTimes(2);
    expect(calls(deps.query)[1]).toMatchObject({ view_id: 'v1', search: 'top' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(deps.query).toHaveBeenCalledTimes(2);
  });

  it('a views notice with a higher v re-reads the database’s views; an equal v does not', async () => {
    const database = vi.fn().mockResolvedValueOnce(info()).mockResolvedValue(info([plan4View('v1', 'Yeni ad'), plan4View('v2')], 4));
    const { store, send } = harness({ database });
    store.start();
    await flush();
    send({ t: 'views', v: 3 });
    await flush();
    expect(database).toHaveBeenCalledTimes(1);
    send({ t: 'views', v: 4 });
    await flush();
    expect(database).toHaveBeenCalledTimes(2);
    expect(store.getState().views.map((v) => v.name)).toEqual(['Yeni ad', '']);
  });

  it('a linked source re-reads its link set on any views notice of its database', async () => {
    const link = (names: string[]) => ({ id: LINK, host: 'h', block: 'b', database: DB, views: names.map((name, i) => plan4View(`l${i}`, name)) });
    const linked = vi.fn().mockResolvedValueOnce({ link: link(['Bağlı']), database: info() }).mockResolvedValue({ link: link(['Bağlı', 'İkinci bağlı']), database: info() });
    const { store, deps, send } = harness({ linked }, { link: LINK, viewId: 'l0' });
    store.start();
    await flush();
    expect(deps.database).not.toHaveBeenCalled();
    expect(calls(deps.query)[0]).toMatchObject({ link: LINK, view_id: 'l0' });
    // A views notice carries the database's views_version, which a link write leaves unchanged.
    send({ t: 'views', v: 3 });
    await flush();
    expect(linked).toHaveBeenCalledTimes(2);
    expect(linked).toHaveBeenLastCalledWith(LINK, DB);
    expect(store.getState().views.map((v) => v.name)).toEqual(['Bağlı', 'İkinci bağlı']);
  });

  const draft = { filter: { property: 'num', condition: 'greater_than', value: 2 }, sorts: [{ property: 'num', direction: 'descending' }] } as unknown as NonNullable<ReturnType<ReturnType<typeof harness>['store']['getState']>['draft']>;

  it('setDraft writes ern:view-draft:<db>:<id> and a new store reads it back', async () => {
    const storage = memoryStorage();
    const { store, deps } = harness({ storage }, { viewId: 'v2' });
    store.start();
    await flush();
    store.setDraft(draft);
    expect(JSON.parse(storage.getItem(`ern:view-draft:${DB}:v2`)!)).toEqual(draft);
    await flush();
    expect(calls(deps.query).at(-1)).toMatchObject({ view_id: 'v2', filter: draft.filter, sorts: draft.sorts });
    const again = harness({ storage }, { viewId: 'v2' });
    again.store.start();
    await flush();
    expect(again.store.getState().draft).toEqual(draft);
    expect(calls(again.deps.query)[0]).toMatchObject({ filter: draft.filter, sorts: draft.sorts });
  });

  it('a linked view’s draft key uses the link id', async () => {
    const storage = memoryStorage();
    const linked = vi.fn(async () => ({ link: { id: LINK, host: 'h', block: 'b', database: DB, views: [plan4View('l0')] }, database: info() }));
    const { store } = harness({ storage, linked }, { link: LINK, viewId: 'l0' });
    store.start();
    await flush();
    store.setDraft(draft);
    expect(storage.getItem(`ern:view-draft:${LINK}:l0`)).not.toBeNull();
    expect(storage.getItem(`ern:view-draft:${DB}:l0`)).toBeNull();
  });

  it('saveDraft sends one update op with filter and sorts and clears the draft', async () => {
    const storage = memoryStorage();
    const views = vi.fn(async (ops: ViewOp[]) => ({ views: [{ ...plan4View('v1'), ...(ops[0] as { patch: Partial<FullView> }).patch }, plan4View('v2'), plan4View('v3')] as FullView[], views_version: 4 }));
    const { store } = harness({ storage, views });
    store.start();
    await flush();
    store.setDraft(draft);
    await store.saveDraft();
    expect(views).toHaveBeenCalledTimes(1);
    expect(views).toHaveBeenCalledWith([{ op: 'update', id: 'v1', patch: { filter: draft.filter, sorts: draft.sorts } }]);
    expect(store.getState().draft).toBeNull();
    expect(storage.getItem(`ern:view-draft:${DB}:v1`)).toBeNull();
    expect(store.getState().view?.filter).toEqual(draft.filter);
  });

  it('a masked { $hidden } condition value survives normalizeView and is sent back unchanged (P5-R41, P5-R61)', async () => {
    const REL: Schema = { ...SCHEMA, properties: [...SCHEMA.properties, { id: 'rel', name: 'Proje', type: 'relation', config: { target: '22222222-2222-4222-8222-222222222222', partner: null, limit: null } }] };
    const masked = { property: 'rel', condition: 'contains', value: { $hidden: 0 } };
    const database = vi.fn(async () => ({ ...info(), schema: REL, views: [{ ...plan4View('v1'), filter: masked }] as DatabaseInfo['views'] }));
    const views = vi.fn(async (_ops: ViewOp[]) => ({ views: [{ ...plan4View('v1'), filter: masked }] as FullView[], views_version: 4 }));
    const { store } = harness({ database, views });
    store.start();
    await flush();
    expect(store.getState().view?.filter).toEqual(masked);
    store.setDraft({ filter: store.getState().view!.filter, sorts: [{ property: 'num', direction: 'ascending' }] });
    await store.saveDraft();
    expect(views).toHaveBeenCalledWith([{ op: 'update', id: 'v1', patch: { filter: masked, sorts: [{ property: 'num', direction: 'ascending' }] } }]);
  });

  it('a draft equal to the saved view is no draft: its key goes and the rows are not read again (Task 4)', async () => {
    const storage = memoryStorage();
    const saved = { property: 'num', condition: 'greater_than', value: 2 };
    const database = vi.fn(async () => ({ ...info(), views: [{ ...plan4View('v1'), filter: saved }] as DatabaseInfo['views'] }));
    const { store, deps } = harness({ storage, database });
    store.start();
    await flush();
    const reads = calls(deps.query).length;
    store.setDraft({ filter: { value: 2, condition: 'greater_than', property: 'num' } as never, sorts: [] });
    expect(store.getState().draft).toBeNull();
    expect(storage.getItem(`ern:view-draft:${DB}:v1`)).toBeNull();
    await flush();
    expect(calls(deps.query)).toHaveLength(reads);
  });

  it('a draft rule still missing its value is kept in the draft but not sent, and adding it reads nothing (Task 4)', async () => {
    const { store, deps } = harness();
    store.start();
    await flush();
    const reads = calls(deps.query).length;
    const unfinished = { property: 'num', condition: 'greater_than' };
    store.setDraft({ filter: { and: [unfinished] } as never, sorts: [] });
    expect(store.getState().draft?.filter).toEqual({ and: [unfinished] });
    await flush();
    expect(calls(deps.query)).toHaveLength(reads);
    store.setDraft({ filter: { and: [{ ...unfinished, value: 3 }] } as never, sorts: [] });
    await flush();
    expect(calls(deps.query).at(-1)).toMatchObject({ filter: { and: [{ ...unfinished, value: 3 }] } });
    store.setDraft({ filter: { and: [{ ...unfinished, value: 3 }, unfinished] } as never, sorts: [] });
    await flush();
    expect(calls(deps.query).at(-1)).toMatchObject({ filter: { and: [{ ...unfinished, value: 3 }] } });
  });

  it('saveDraft saves the finished rules only (Task 4)', async () => {
    const views = vi.fn(async (ops: ViewOp[]) => ({ views: [{ ...plan4View('v1'), ...(ops[0] as { patch: Partial<FullView> }).patch }] as FullView[], views_version: 4 }));
    const { store } = harness({ views });
    store.start();
    await flush();
    const done = { property: 'num', condition: 'greater_than', value: 3 };
    store.setDraft({ filter: { and: [done, { property: 'num', condition: 'less_than' }] } as never, sorts: [] });
    await store.saveDraft();
    expect(views).toHaveBeenCalledWith([{ op: 'update', id: 'v1', patch: { filter: { and: [done] }, sorts: [] } }]);
  });

  it('storage that throws leaves the draft in memory only', async () => {
    const { store, deps } = harness({ storage: memoryStorage(true) });
    store.start();
    await flush();
    expect(() => store.setDraft(draft)).not.toThrow();
    expect(store.getState().draft).toEqual(draft);
    await flush();
    expect(calls(deps.query).at(-1)).toMatchObject({ filter: draft.filter });
    expect(() => store.resetDraft()).not.toThrow();
    expect(store.getState().draft).toBeNull();
  });

  it('a notice with 3,000 loaded rows sends at most 3 queries and marks the rest stale (F4)', async () => {
    const query = server(3000);
    const { store, send } = harness({ query });
    store.start();
    await flush();
    for (let i = 1; i < 30; i++) await store.loadMore();
    expect(store.getState().rows).toHaveLength(3000);
    store.setWindow(1500, 1530);
    query.mockClear();
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    const sent = calls(query);
    expect(sent.length).toBeLessThanOrEqual(3);
    const reread = new Set([...sent.flatMap((b) => b.ids ?? [])]);
    // The window and one viewport above and below it were read again; ≤ 300 rows in all.
    for (let i = 1469; i <= 1561; i++) expect(reread.has(`r${i}`)).toBe(true);
    expect(reread.size + PAGE_SIZE).toBeLessThanOrEqual(300);
    const stale = store.getState().staleRows;
    expect(stale.size).toBe(3000 - PAGE_SIZE - reread.size);
    expect(stale.has('r2500')).toBe(true);
    expect(stale.has('r1500')).toBe(false);
    // Every row stays in place, in order.
    expect(store.getState().rows.map((r) => r.id)).toEqual(Array.from({ length: 3000 }, (_, i) => `r${i}`));
  });

  it('setWindow over stale rows re-reads them by ids', async () => {
    const query = server(1000);
    const { store, send } = harness({ query });
    store.start();
    await flush();
    for (let i = 1; i < 10; i++) await store.loadMore();
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(store.getState().staleRows.has('r800')).toBe(true);
    query.mockClear();
    store.setWindow(790, 820);
    await flush();
    expect(query).toHaveBeenCalledTimes(1);
    const ids = calls(query)[0]!.ids!;
    expect(ids).toContain('r800');
    expect(ids.every((id) => Number(id.slice(1)) >= 759 && Number(id.slice(1)) <= 851)).toBe(true);
    expect(store.getState().staleRows.has('r800')).toBe(false);
    expect(store.getState().staleRows.has('r950')).toBe(true);
    // The same window again reads nothing.
    store.setWindow(790, 820);
    await flush();
    expect(query).toHaveBeenCalledTimes(1);
  });

  /** A server over a list the test changes: `rows` is read on every call (deletes and filters drop ids from it). */
  function liveServer(rows: string[]) {
    const offsetOf = (c: string | null | undefined) => (c ? (cursorJson(c) as { o: number }).o : 0);
    return vi.fn(async (body: QueryBody): Promise<QueryResult> => {
      // As the Worker: the page size asked, never over MAX_PAGE_SIZE (round 5 m2).
      enforcePageCap(body);
      if (body.ids) return { version: 2, total: rows.length, rows: rows.filter((id) => body.ids!.includes(id)).map((id) => row(id)), next_cursor: null };
      const o = offsetOf(body.cursor);
      const size = body.page_size ?? PAGE_SIZE;
      const next = o + size < rows.length ? btoa(JSON.stringify({ d: DB, o: o + size, v: 2 })) : null;
      return { version: 2, total: rows.length, rows: rows.slice(o, o + size).map((id) => row(id)), next_cursor: next };
    });
  }
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `r${i}`);

  it('a deleted and a filtered-out stale row shift no page: every real row is reached once (review I1)', async () => {
    const rows = ids(400);
    const query = liveServer(rows);
    const { store, send } = harness({ query });
    store.start();
    await flush();
    await store.loadMore();
    await store.loadMore();
    expect(store.getState().rows).toHaveLength(300);
    // Rows 200–299 stay stale after this notice; meanwhile r250 is deleted and r260 no longer matches.
    rows.splice(rows.indexOf('r250'), 1);
    rows.splice(rows.indexOf('r260'), 1);
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(store.getState().staleRows.has('r250')).toBe(true);
    while (store.getState().hasMore) await store.loadMore();
    const got = store.getState().rows.map((r) => r.id);
    expect(got).toEqual(rows);
    expect(new Set(got).size).toBe(got.length);
  });

  it('paging reaches the last row when the stale rows held outnumber what is left (review I1)', async () => {
    const rows = ids(350);
    const query = liveServer(rows);
    const { store, send } = harness({ query });
    store.start();
    await flush();
    await store.loadMore();
    await store.loadMore();
    // 60 stale rows are deleted: 300 held, 290 in the view; the 50 last rows are still to load.
    rows.splice(200, 60);
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(store.getState().hasMore).toBe(true);
    while (store.getState().hasMore) await store.loadMore();
    expect(store.getState().rows.map((r) => r.id)).toEqual(rows);
    expect(store.getState().rows.at(-1)!.id).toBe('r349');
    expect(store.getState().staleRows.size).toBe(0);
  });

  it('a window change during a stale-row read is read after it (review I2)', async () => {
    const base = server(1000);
    let hold: ReturnType<typeof deferred<void>> | null = null;
    const query = vi.fn(async (body: QueryBody) => {
      if (body.ids && hold) await hold.promise;
      return base(body);
    });
    const { store, send } = harness({ query });
    store.start();
    await flush();
    for (let i = 1; i < 10; i++) await store.loadMore();
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    query.mockClear();
    hold = deferred<void>();
    store.setWindow(500, 530);
    store.setWindow(900, 930);
    await flush();
    expect(query).toHaveBeenCalledTimes(1);
    const first = hold;
    hold = null;
    first.resolve();
    await flush();
    await flush();
    expect(query).toHaveBeenCalledTimes(2);
    expect(calls(query)[1]!.ids).toContain('r910');
    expect(store.getState().staleRows.has('r910')).toBe(false);
  });

  it('a window change while a notice re-reads the rows near the old window is read after it (re-review I2)', async () => {
    const base = server(1000);
    let hold: ReturnType<typeof deferred<void>> | null = null;
    const query = vi.fn(async (body: QueryBody) => {
      if (body.ids && hold) await hold.promise;
      return base(body);
    });
    const { store, send } = harness({ query });
    store.start();
    await flush();
    for (let i = 1; i < 10; i++) await store.loadMore();
    hold = deferred<void>();
    query.mockClear();
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    // The first page answered; the ids read of the rows near [0, 99] is in flight. The user scrolls far.
    expect(calls(query).map((b) => !!b.ids)).toEqual([false, true]);
    store.setWindow(900, 930);
    const held = hold;
    hold = null;
    held.resolve();
    await flush();
    await flush();
    const near = calls(query).at(-1)!;
    expect(near.ids).toContain('r910');
    for (const id of ['r869', 'r910', 'r961']) expect(store.getState().staleRows.has(id)).toBe(false);
  });

  it('a notice re-read landing during the stale read before a page is read again, and no row is skipped (re-review)', async () => {
    const rows = ids(400);
    const live = liveServer(rows);
    let holdNext = false;
    let held: ReturnType<typeof deferred<void>> | null = null;
    const query = vi.fn(async (body: QueryBody) => {
      if (body.ids && holdNext) {
        holdNext = false;
        held = deferred<void>();
        await held.promise;
      }
      return live(body);
    });
    const { store, send } = harness({ query });
    store.start();
    await flush();
    await store.loadMore();
    await store.loadMore();
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(store.getState().staleRows.size).toBe(100);
    // The user scrolls to r250: the stale rows near it are read; r200–r218 stay stale.
    store.setWindow(250, 280);
    await flush();
    await flush();
    expect(store.getState().staleRows.size).toBe(19);
    // "Daha fazla yükle": its read of those 19 waits. Meanwhile r150 and r250 go, and a notice
    // re-read (near the new window) lands: r100–r218 are its stale set now, r150 among them.
    holdNext = true;
    const more = store.loadMore();
    await flush();
    rows.splice(rows.indexOf('r250'), 1);
    rows.splice(rows.indexOf('r150'), 1);
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    held!.resolve();
    await more;
    while (store.getState().hasMore) await store.loadMore();
    const got = store.getState().rows.map((r) => r.id);
    expect(got).toEqual(rows);
    expect(new Set(got).size).toBe(got.length);
  });

  it('a page answer that arrives after a notice re-read landed during its query is dropped (re-review 2, M-b)', async () => {
    const live = liveServer(ids(400));
    let hold: ReturnType<typeof deferred<void>> | null = null;
    const query = vi.fn(async (body: QueryBody) => {
      if (body.cursor && hold) await hold.promise;
      return live(body);
    });
    const { store, send } = harness({ query });
    store.start();
    await flush();
    hold = deferred<void>();
    const more = store.loadMore();
    await flush();
    // The page query is in flight; a notice re-read lands meanwhile.
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    const held = hold;
    hold = null;
    held.resolve();
    await more;
    expect(store.getState().rows).toHaveLength(100);
    expect(store.getState().loadingMore).toBe(false);
    // The next "Daha fazla yükle" places the page.
    await store.loadMore();
    expect(store.getState().rows.map((r) => r.id)).toEqual(ids(200));
  });

  it('a notice on a tall window reads at most 300 rows: no follow-up read when the window did not move (re-review 2, M-c)', async () => {
    const query = server(1000);
    const { store, send } = harness({ query });
    store.start();
    await flush();
    for (let i = 1; i < 10; i++) await store.loadMore();
    store.setWindow(400, 599);
    await flush();
    query.mockClear();
    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    await flush();
    const sent = calls(query);
    const rowsRead = sent.reduce((n, b) => n + (b.ids ? b.ids.length : PAGE_SIZE), 0);
    expect(sent.length).toBeLessThanOrEqual(3);
    expect(rowsRead).toBeLessThanOrEqual(300);
  });

  it('a store without a view source ignores views notices (a row page, review I3)', async () => {
    const database = vi.fn(async () => info());
    let onMessage: ((m: LiveMessage) => void) | null = null;
    const store = createDbStore(DB, { query: vi.fn(async () => page([row('r1')])), database, connect: (cb) => ((onMessage = cb), () => undefined), now: () => 1 });
    store.start();
    await flush();
    onMessage!({ t: 'views', v: 9 });
    onMessage!({ t: 'views' });
    await flush();
    expect(database).toHaveBeenCalledTimes(1);
  });

  it('moving the first view, shown without an id, keeps it shown', async () => {
    const views = vi.fn(async () => ({ views: [plan4View('v2', 'İkinci'), plan4View('v1'), plan4View('v3', 'Üçüncü')] as FullView[], views_version: 4 }));
    const { store, deps } = harness({ views });
    store.start();
    await flush();
    await store.updateViews([{ op: 'move', id: 'v1', after: 'v2' }]);
    expect(store.getState().views.map((v) => v.id)).toEqual(['v2', 'v1', 'v3']);
    expect(store.getState().view?.id).toBe('v1');
    expect(deps.query).toHaveBeenCalledTimes(1);
  });

  it('deleting a view removes its draft (review M8)', async () => {
    const storage = memoryStorage();
    storage.setItem(`ern:view-draft:${DB}:v2`, JSON.stringify(draft));
    const views = vi.fn(async () => ({ views: [plan4View('v1'), plan4View('v3')] as FullView[], views_version: 4 }));
    const { store } = harness({ storage, views });
    store.start();
    await flush();
    await store.updateViews([{ op: 'delete', id: 'v2' }]);
    expect(storage.getItem(`ern:view-draft:${DB}:v2`)).toBeNull();
  });

  it('the applied search trails the typed one until its answer (review M6)', async () => {
    const answer = deferred<QueryResult>();
    let calls = 0;
    const query = vi.fn(async () => (++calls === 2 ? answer.promise : page([row('r1'), row('r2'), row('r3')])));
    const { store } = harness({ query });
    store.start();
    await flush();
    store.setSearch('üç');
    await vi.advanceTimersByTimeAsync(250);
    expect(store.getState().search).toBe('üç');
    expect(store.getState().searchApplied).toBe('');
    answer.resolve(page([row('r3')]));
    await flush();
    expect(store.getState().searchApplied).toBe('üç');
  });

  it('a move within its own relation column keeps one hidden count (review M5)', async () => {
    const REL: Schema = { ...SCHEMA, properties: [...SCHEMA.properties, { id: 'rel', name: 'Proje', type: 'relation', config: { target: '22222222-2222-4222-8222-222222222222', partner: null, limit: null } }] };
    const answer = deferred<{ rows: DbRow[] }>();
    const query = vi.fn(async () => page([row('r1', { rel: ['p1', { hidden: 2 }] }), row('r2', { rel: ['p1'] })]));
    const { store } = harness({ query, database: vi.fn(async () => ({ ...info(), schema: REL })), move: vi.fn(() => answer.promise) });
    store.start();
    await flush();
    const done = store.moveRows([{ id: 'r1', after: 'r2', group: { property: 'rel', from: 'p1', to: 'p1' } }]);
    expect(store.getState().rows[1]!.values.rel).toEqual(['p1', { hidden: 2 }]);
    answer.resolve({ rows: [row('r1', { rel: ['p1', { hidden: 2 }] })] });
    await done;
  });

  it('jumpToEnd loads one page at total − 100', async () => {
    const query = server(3000, 7);
    const { store } = harness({ query });
    store.start();
    await flush();
    query.mockClear();
    await store.jumpToEnd();
    expect(query).toHaveBeenCalledTimes(1);
    expect(cursorJson(calls(query)[0]!.cursor!)).toEqual({ d: DB, o: 2900, v: 7 });
    const s = store.getState();
    expect(s.rows).toHaveLength(200);
    expect(s.rows.at(-1)!.id).toBe('r2999');
    expect(s.gap).toEqual({ at: 100, size: 2800 });
    expect(s.hasMore).toBe(true);
    // "Daha fazla yükle" keeps filling the gap from its start (a few rows before it read again, in
    // case a head row's sort value moved it later; re-review N1).
    await store.loadMore();
    expect(cursorJson(calls(query)[1]!.cursor!)).toMatchObject({ o: 90 });
    // Within the server's page cap (round 4 C1): the overlap is part of the 100 rows, 90 new ones.
    expect(calls(query)[1]!.page_size).toBe(100);
    expect(store.getState().rows.slice(0, 190).map((r) => r.id)).toEqual(Array.from({ length: 190 }, (_, i) => `r${i}`));
    expect(store.getState().gap).toEqual({ at: 190, size: 2710 });
  });

  it('a board write through moveRows rolls back on group_not_writable', async () => {
    const answer = deferred<{ rows: DbRow[] }>();
    const move = vi.fn(() => answer.promise);
    const query = vi.fn(async () => page([row('r1', { sel: 'a' }), row('r2', { sel: 'a' }), row('r3', { sel: 'b' })]));
    const { store, reports } = harness({ move, query });
    store.start();
    await flush();
    const done = store.moveRows([{ id: 'r3', after: null, group: { property: 'sel', from: 'b', to: 'a' } }]);
    expect(store.getState().rows.map((r) => r.id)).toEqual(['r3', 'r1', 'r2']);
    expect(store.getState().rows[0]!.values.sel).toBe('a');
    expect(store.pendingWrites()).toBe(1);
    answer.reject(new ApiError(400, 'x', 'group_not_writable', { property: 'Durum' }, 'x'));
    await done;
    expect(store.getState().rows.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);
    expect(store.getState().rows[2]!.values.sel).toBe('b');
    expect(reports).toHaveLength(1);
    expect(store.pendingWrites()).toBe(0);
  });

  it('a move before a row shows right before it; a move with no anchor keeps its place (P5-R81)', async () => {
    const answer = deferred<{ rows: DbRow[] }>();
    const move = vi.fn(() => answer.promise);
    const query = vi.fn(async () => page([row('r1', { sel: 'a' }), row('r2', { sel: 'b' }), row('r3', { sel: 'b' }), row('r4', { sel: 'a' })]));
    const { store } = harness({ move, query });
    store.start();
    await flush();
    void store.moveRows([{ id: 'r4', before: 'r2', group: { property: 'sel', from: 'a', to: 'b' } }]);
    expect(store.getState().rows.map((r) => r.id)).toEqual(['r1', 'r4', 'r2', 'r3']);
    expect(store.getState().rows[1]!.values.sel).toBe('b');
    void store.moveRows([{ id: 'r1', group: { property: 'sel', from: 'a', to: 'c' } }]);
    expect(store.getState().rows.map((r) => r.id)).toEqual(['r1', 'r4', 'r2', 'r3']);
    expect(store.getState().rows[0]!.values.sel).toBe('c');
    answer.resolve({ rows: [] });
  });

  for (const type of ['table', 'gallery'] as const) {
    it(`a ${type} grouped by status groups shows a group:<id> move at once, within and across groups (fix round 3)`, async () => {
      const STATUS: Schema = {
        ...SCHEMA,
        properties: [
          ...SCHEMA.properties,
          {
            id: 'st', name: 'Aşama', type: 'status',
            config: {
              options: [{ id: 'o1', name: 'Başlanmadı', color: 'default' }, { id: 'o2', name: 'Sürüyor', color: 'blue' }, { id: 'o3', name: 'Bitti', color: 'green' }],
              groups: [{ id: 'to_do', option_ids: ['o1'] }, { id: 'in_progress', option_ids: ['o2'] }, { id: 'complete', option_ids: ['o3'] }],
              default: 'o1',
            },
          } as Schema['properties'][number],
        ],
      };
      const view = { id: 'v1', name: '', type, group_by: { property: 'st', by: 'group' } };
      const grouped = (id: string, st: string, group: string) => ({ ...row(id, { st }), group });
      const query = vi.fn(async () => page([grouped('r1', 'o3', 'complete'), grouped('r2', 'o3', 'complete'), grouped('r3', 'o3', 'complete'), grouped('r4', 'o1', 'to_do')]));
      const answer = deferred<{ rows: DbRow[] }>();
      const { store } = harness({ query, database: vi.fn(async () => ({ ...info([view] as never), schema: STATUS })), move: vi.fn(() => answer.promise) });
      store.start();
      await flush();
      const shown = () => store.getState().rows.map((r) => `${r.id}:${(r as { group?: string }).group}:${r.values.st}`);
      // First in its own group, as the table and the gallery send it (moveKey keys).
      void store.moveRows([{ id: 'r3', before: 'r1', group: { property: 'st', from: 'group:complete', to: 'group:complete' } }]);
      expect(shown()).toEqual(['r3:complete:o3', 'r1:complete:o3', 'r2:complete:o3', 'r4:to_do:o1']);
      // Across groups: the entry joins the bare-keyed group with that group's first option.
      void store.moveRows([{ id: 'r4', before: 'r3', group: { property: 'st', from: 'group:to_do', to: 'group:complete' } }]);
      expect(shown()).toEqual(['r4:complete:o3', 'r3:complete:o3', 'r1:complete:o3', 'r2:complete:o3']);
      answer.resolve({ rows: [] });
    });
  }

  it('a successful move keeps the new order and value', async () => {
    const move = vi.fn(async () => ({ rows: [{ ...row('r3', { sel: 'a' }), props_edited_at: 200 }] }));
    const query = vi.fn(async () => page([row('r1', { sel: 'a' }), row('r2', { sel: 'a' }), row('r3', { sel: 'b' })]));
    const { store } = harness({ move, query });
    store.start();
    await flush();
    await store.moveRows([{ id: 'r3', after: 'r1', group: { property: 'sel', from: 'b', to: 'a' } }]);
    expect(store.getState().rows.map((r) => r.id)).toEqual(['r1', 'r3', 'r2']);
    expect(store.getState().rows[1]!.values.sel).toBe('a');
  });
});
