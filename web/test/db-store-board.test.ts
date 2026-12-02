import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cursorJson, encodeCursor, type PropertyDef, type Schema } from '@ernation/shared';
import type { DatabaseInfo, DbRow, QueryBody, QueryResult, StoredView } from '../src/api';
import { createDbStore, type DbDeps, type LiveMessage } from '../src/database/db-store';
import { memoryStorage } from './memory-storage';
import { enforcePageCap } from './page-cap';

// The store under a board (Plan 5 Task 6): one per-group read (`per_group` = load limit ?? 25) with
// the column calculation; a column's next rows; rows a column loaded survive a notice's re-read
// (Task 3 review M2) within F4 (≤ 3 queries, ≤ 300 rows across every column); a card in two columns
// moved within one leaves its copy in the other (P5-R67); a status board grouped by its groups
// moves cards into `group:<id>` and shows them in that column at once.

const DB = '11111111-1111-4111-8111-111111111111';
const durum = {
  id: 'durum', name: 'Durum', type: 'status',
  config: {
    options: [
      { id: 'bsl', name: 'Başlanmadı', color: 'default' },
      { id: 'tmm', name: 'Tamamlandı', color: 'green' },
    ],
    groups: [
      { id: 'to_do', option_ids: ['bsl'] },
      { id: 'in_progress', option_ids: [] },
      { id: 'complete', option_ids: ['tmm'] },
    ],
    default: 'bsl',
  },
} as unknown as PropertyDef;
const etiket = { id: 'etiket', name: 'Etiketler', type: 'multi_select', config: { options: [{ id: 'x', name: 'X', color: 'red' }, { id: 'y', name: 'Y', color: 'blue' }] } } as unknown as PropertyDef;
const SCHEMA: Schema = { properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} } as PropertyDef, durum, etiket, { id: 'sayi', name: 'Sayı', type: 'number', config: {} } as unknown as PropertyDef], sub_items: null };

const boardView = (extra: Partial<StoredView> = {}): StoredView => ({ id: 'v1', name: 'Pano', type: 'board', group_by: { property: 'durum' }, ...extra }) as StoredView;
const infoWith = (view: StoredView): DatabaseInfo => ({
  id: DB, title: 'Görevler', icon: null, level: 'full', locked: false, schema: SCHEMA, views: [view], version: 1, schema_version: 1, inline: false, layout: {}, views_version: 1,
});
const row = (id: string, values: Record<string, unknown>): DbRow => ({
  id, title: id, icon: null, level: 'full', position: id, parent_item: null, unique_id: null, created_at: 1, created_by: 'u1', edited_at: 1, edited_by: 'u1', props_edited_at: 100, locked: false, values,
});

type Entry = { row: DbRow; group: string };
/** A board server: rows grouped by `key(row)` (one entry per key), per-group pages, one group's pages, ids reads; every read counted. */
function boardServer(all: () => DbRow[], keys: (r: DbRow) => string[], order: string[]) {
  const sent: QueryBody[] = [];
  const read: number[] = [];
  const fn = vi.fn(async (body: QueryBody): Promise<QueryResult> => {
    enforcePageCap(body);
    sent.push(body);
    let entries: Entry[] = all().flatMap((r) => keys(r).map((group) => ({ row: r, group })));
    entries.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
    if (body.ids) entries = entries.filter((e) => body.ids!.includes(e.row.id));
    const groups = order.map((key) => ({ key, count: entries.filter((e) => e.group === key).length }));
    const out = (list: Entry[]) => list.map((e) => ({ ...e.row, group: e.group }));
    if (body.ids) {
      read.push(entries.length);
      return { version: 2, total: entries.length, rows: out(entries), groups, next_cursor: null };
    }
    if (body.group !== undefined) {
      const mine = entries.filter((e) => e.group === body.group);
      const o = body.cursor ? (cursorJson(body.cursor) as { o: number }).o : 0;
      const size = body.page_size ?? 100;
      const page = mine.slice(o, o + size);
      read.push(page.length);
      return { version: 2, total: entries.length, rows: out(page), groups, next_cursor: o + size < mine.length ? encodeCursor(DB, o + size, 2, body.group) : null };
    }
    const n = body.per_group!;
    const page = order.flatMap((key) => entries.filter((e) => e.group === key).slice(0, n));
    read.push(page.length);
    return {
      version: 2, total: entries.length, rows: out(page), next_cursor: null,
      groups: groups.map((g) => ({ ...g, next_cursor: g.count > n ? encodeCursor(DB, n, 2, g.key) : null })),
    };
  });
  return { fn, sent, read };
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function open(view: StoredView, server: ReturnType<typeof boardServer>, extra: Partial<DbDeps> = {}) {
  let onMessage: ((m: LiveMessage) => void) | null = null;
  const store = createDbStore(DB, {
    query: server.fn, database: async () => infoWith(view), connect: (cb) => ((onMessage = cb), () => (onMessage = null)), now: () => 5000, storage: memoryStorage(), ...extra,
  }, { viewId: null });
  return { store, notice: () => onMessage!({ t: 'changed' }) };
}

const columnOf = (rows: (DbRow & { group?: string })[], key: string) => rows.filter((r) => r.group === key).map((r) => r.id);

describe('a board in the store', () => {
  it('reads per_group = load limit ?? 25 with the column calculation; a column loads its next rows by its own cursor', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => row(`r${i}`, { durum: i < 50 ? 'bsl' : 'tmm', sayi: i }));
    const server = boardServer(() => rows, (r) => [r.values.durum as string], ['bsl', 'tmm']);
    const { store } = open(boardView({ board: { preview: 'none', files_property: null, size: 'medium', fit_image: false, column_calc: { fn: 'sum', property: 'sayi' } } }), server);
    store.start();
    await flush();
    const first = server.sent[0]!;
    expect(first.per_group).toBe(25);
    expect(first.calculations).toEqual({ sayi: 'sum' });
    expect(columnOf(store.getState().rows, 'bsl')).toHaveLength(25);
    expect(columnOf(store.getState().rows, 'tmm')).toHaveLength(10);
    await store.loadMore('bsl');
    const next = server.sent.at(-1)!;
    expect(next).toMatchObject({ group: 'bsl', page_size: 25 });
    expect(next.per_group).toBeUndefined();
    expect(columnOf(store.getState().rows, 'bsl')).toEqual(rows.slice(0, 50).map((r) => r.id));
    expect(store.getState().groups.find((g) => g.key === 'bsl')!.next_cursor).toBeNull();
    store.stop();

    // A load limit of 10 is the column's page.
    const limited = boardServer(() => rows, (r) => [r.values.durum as string], ['bsl', 'tmm']);
    const ten = open(boardView({ load_limit: 10, board: { preview: 'none', files_property: null, size: 'medium', fit_image: false, column_calc: null } }), limited);
    ten.store.start();
    await flush();
    expect(limited.sent[0]!.per_group).toBe(10);
    // No column calculation ("Yok"): none asked (not the table's).
    expect(limited.sent[0]!.calculations).toEqual({});
    ten.store.stop();
  });

  it("keeps the server's group cap: groups_truncated with the total, fewer cards a column, and each column loads on (P5-R84)", async () => {
    // 300 columns of 3 cards: the server answers 200 columns and 2 cards each (500 rows a call at most).
    const order = Array.from({ length: 300 }, (_, i) => `g${String(i).padStart(3, '0')}`);
    const rows = order.flatMap((key) => [0, 1, 2].map((j) => row(`${key}-${j}`, { durum: key })));
    const server = boardServer(() => rows, (r) => [r.values.durum as string], order);
    const capped = vi.fn(async (body: QueryBody): Promise<QueryResult> => {
      if (body.per_group === undefined) return server.fn(body);
      const per = Math.max(1, Math.min(body.per_group, Math.floor(500 / 200)));
      const full = await server.fn({ ...body, per_group: per });
      const kept = new Set(order.slice(0, 200));
      return { ...full, rows: full.rows.filter((r) => kept.has(r.group!)), groups: full.groups!.filter((g) => kept.has(g.key)), groups_truncated: true, groups_total: 300 };
    });
    const { store } = open(boardView(), { ...server, fn: capped });
    store.start();
    await flush();
    expect(server.sent[0]!.per_group).toBe(2);
    expect(capped.mock.calls[0]![0].per_group).toBe(25);
    const state = store.getState();
    expect(state.groupsTruncated).toBe(true);
    expect(state.groupsTotal).toBe(300);
    expect(state.groups).toHaveLength(200);
    expect(state.rows).toHaveLength(400);
    // A column goes on from the cards the server gave, by its own cursor.
    await store.loadMore('g007');
    expect(server.sent.at(-1)).toMatchObject({ group: 'g007' });
    expect(columnOf(store.getState().rows, 'g007')).toEqual(['g007-0', 'g007-1', 'g007-2']);
    expect(store.getState().groups.find((g) => g.key === 'g007')!.next_cursor).toBeNull();
    store.stop();
  });

  it("a notice on a capped board re-reads the shown cards first, holds every card once, and keeps the server's cut (P5-R83 I2 with P5-R84)", async () => {
    const order = Array.from({ length: 300 }, (_, i) => `g${String(i).padStart(3, '0')}`);
    const rows = order.flatMap((key) => [0, 1, 2].map((j) => row(`${key}-${j}`, { durum: key, sayi: 0 })));
    const server = boardServer(() => rows, (r) => [r.values.durum as string], order);
    const capped = vi.fn(async (body: QueryBody): Promise<QueryResult> => {
      if (body.per_group === undefined) return server.fn(body);
      const per = Math.max(1, Math.min(body.per_group, Math.floor(500 / 200)));
      const full = await server.fn({ ...body, per_group: per });
      const kept = new Set(order.slice(0, 200));
      return { ...full, rows: full.rows.filter((r) => kept.has(r.group!)), groups: full.groups!.filter((g) => kept.has(g.key)), groups_truncated: true, groups_total: 300 };
    });
    const { store, notice } = open(boardView(), { ...server, fn: capped });
    store.start();
    await flush();
    // The reader loads the rest of g010 and looks at its last card.
    await store.loadMore('g010');
    expect(columnOf(store.getState().rows, 'g010')).toEqual(['g010-0', 'g010-1', 'g010-2']);
    store.showRows(['g010-2']);
    await flush();
    const edited = rows.find((r) => r.id === 'g010-2')!;
    edited.values = { ...edited.values, sayi: 5 };
    edited.props_edited_at = 900;
    notice();
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    const state = store.getState();
    // The server's cut stands: 200 columns, the total of 300 groups, every card held once.
    expect(state.groups).toHaveLength(200);
    expect(state.groupsTotal).toBe(300);
    const ids = state.rows.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(columnOf(state.rows, 'g010')).toEqual(['g010-0', 'g010-1', 'g010-2']);
    expect(state.rows.find((r) => r.id === 'g010-2')!.values.sayi).toBe(5);
    expect(state.staleRows.has('g010-2')).toBe(false);
    // Each column's paging follows the server's per-group cursor: g000 goes on from the card it gave.
    await store.loadMore('g000');
    expect(columnOf(store.getState().rows, 'g000')).toEqual(['g000-0', 'g000-1', 'g000-2']);
    store.stop();
  });

  it('keeps the server\'s swimlane and table group caps with their totals (P5-R85)', async () => {
    const rows = [row('a', { durum: 'bsl', etiket: ['x'] }), row('b', { durum: 'tmm', etiket: ['y'] })];
    const server = boardServer(() => rows, (r) => [r.values.durum as string], ['bsl', 'tmm']);
    const flagged = vi.fn(async (body: QueryBody): Promise<QueryResult> => ({
      ...(await server.fn(body)), sub_groups: [{ key: 'x', count: 1 }], sub_groups_truncated: true, sub_groups_total: 75, groups_truncated: true, groups_total: 1200,
    }));
    const lanes = open(boardView({ sub_group_by: { property: 'etiket' } } as Partial<StoredView>), { ...server, fn: flagged });
    lanes.store.start();
    await flush();
    expect(lanes.store.getState()).toMatchObject({ subGroupsTruncated: true, subGroupsTotal: 75, groupsTruncated: true, groupsTotal: 1200 });
    lanes.store.stop();
    // A grouped table: the same flags, no per-group read.
    const table = open({ id: 'v1', name: 'Tablo', type: 'table', group_by: { property: 'durum' } } as StoredView, { ...server, fn: flagged });
    table.store.start();
    await flush();
    expect(flagged.mock.calls.at(-1)![0].per_group).toBeUndefined();
    expect(table.store.getState()).toMatchObject({ groupsTruncated: true, groupsTotal: 1200 });
    table.store.stop();
  });

  it('rows a column loaded survive the next notice re-read, within F4 (≤ 3 queries, ≤ 300 rows), and the column goes on after them (Task 3 M2)', async () => {
    const rows = Array.from({ length: 160 }, (_, i) => row(`r${i}`, { durum: i < 150 ? 'bsl' : 'tmm' }));
    const server = boardServer(() => rows, (r) => [r.values.durum as string], ['bsl', 'tmm']);
    const { store, notice } = open(boardView(), server);
    store.start();
    await flush();
    for (let i = 0; i < 4; i++) await store.loadMore('bsl');
    expect(columnOf(store.getState().rows, 'bsl')).toHaveLength(125);
    // A teammate edits a row far down the column.
    rows[100] = { ...rows[100]!, title: 'yeni ad', props_edited_at: 200 };
    const sentBefore = server.sent.length;
    const readBefore = server.read.length;
    notice();
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    const queries = server.sent.length - sentBefore;
    const rowsRead = server.read.slice(readBefore).reduce((a, b) => a + b, 0);
    expect(queries).toBeLessThanOrEqual(3);
    expect(rowsRead).toBeLessThanOrEqual(300);
    const bsl = columnOf(store.getState().rows, 'bsl');
    expect(bsl).toHaveLength(125);
    expect(store.getState().rows.find((r) => r.id === 'r100')!.title).toBe('yeni ad');
    // The column's next cards: from the 100 the notice read in place, those held past them read
    // again in their place with the next 25 (review M3).
    await store.loadMore('bsl');
    expect(cursorJson(server.sent.at(-1)!.cursor!)).toMatchObject({ o: 100, g: 'bsl' });
    expect(server.sent.at(-1)!.page_size).toBe(50);
    expect(columnOf(store.getState().rows, 'bsl')).toEqual(rows.slice(0, 150).map((r) => r.id));
    store.stop();
  });

  it('many columns: one notice still reads ≤ 300 rows, the rows past that kept (stale) and read again in place when the column loads more', async () => {
    const keys = Array.from({ length: 20 }, (_, i) => `k${i}`);
    // k0 holds 40 cards, every other column 25.
    const rows = keys.flatMap((k, j) => Array.from({ length: j === 0 ? 40 : 25 }, (_, i) => row(`${k}-${i}`, { durum: k, n: j })));
    const server = boardServer(() => rows, (r) => [r.values.durum as string], keys);
    const { store, notice } = open(boardView(), server);
    store.start();
    await flush();
    expect(store.getState().rows).toHaveLength(500);
    const sentBefore = server.sent.length;
    const readBefore = server.read.length;
    notice();
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(server.sent.length - sentBefore).toBeLessThanOrEqual(3);
    expect(server.read.slice(readBefore).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(300);
    expect(store.getState().rows).toHaveLength(500);
    expect(store.getState().staleRows.size).toBeGreaterThan(0);
    // k0 loads more: the cards it holds past the 15 the notice read in place are read again in their
    // place with its next ones, one query (one gone meanwhile drops out; review M3).
    const gone = rows.findIndex((r) => r.id === 'k0-20');
    rows.splice(gone, 1);
    const before = server.sent.length;
    await store.loadMore('k0');
    const [page, extra] = server.sent.slice(before);
    expect(extra).toBeUndefined();
    expect(cursorJson(page!.cursor!)).toMatchObject({ o: 15, g: 'k0' });
    expect([...store.getState().staleRows].some((id) => id.startsWith('k0-'))).toBe(false);
    expect(columnOf(store.getState().rows, 'k0')).toEqual(rows.filter((r) => r.values.durum === 'k0').map((r) => r.id));
    store.stop();
  });

  it('a card entering between the cards a column holds shows after the notice, and "Daha fazla yükle" stays in step with the count (review M3)', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => row(`r${i}`, { durum: 'bsl' }));
    const server = boardServer(() => rows, (r) => [r.values.durum as string], ['bsl', 'tmm']);
    const { store, notice } = open(boardView(), server);
    store.start();
    await flush();
    await store.loadMore('bsl');
    expect(columnOf(store.getState().rows, 'bsl')).toHaveLength(50);
    // A teammate's card lands at place 30 of the column (inside what is held, past the first 25).
    rows.splice(30, 0, row('yeni', { durum: 'bsl' }));
    notice();
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(columnOf(store.getState().rows, 'bsl').slice(0, 51)).toEqual(rows.slice(0, 51).map((r) => r.id));
    // The rest follows the count exactly.
    while (store.getState().groups.find((g) => g.key === 'bsl')!.next_cursor) await store.loadMore('bsl');
    expect(columnOf(store.getState().rows, 'bsl')).toEqual(rows.map((r) => r.id));
    expect(store.getState().groups.find((g) => g.key === 'bsl')!.count).toBe(61);
    store.stop();
  });

  it('a card entering past what a notice can re-read in place is found by the column\'s next "Daha fazla yükle" (review M3)', async () => {
    const rows = Array.from({ length: 160 }, (_, i) => row(`r${i}`, { durum: 'bsl' }));
    const server = boardServer(() => rows, (r) => [r.values.durum as string], ['bsl', 'tmm']);
    const { store, notice } = open(boardView(), server);
    store.start();
    await flush();
    for (let i = 0; i < 4; i++) await store.loadMore('bsl');
    expect(columnOf(store.getState().rows, 'bsl')).toHaveLength(125);
    rows.splice(110, 0, row('yeni', { durum: 'bsl' }));
    notice();
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    await store.loadMore('bsl');
    expect(columnOf(store.getState().rows, 'bsl').slice(0, 150)).toEqual(rows.slice(0, 150).map((r) => r.id));
    while (store.getState().groups.find((g) => g.key === 'bsl')!.next_cursor) await store.loadMore('bsl');
    expect(columnOf(store.getState().rows, 'bsl')).toEqual(rows.map((r) => r.id));
    store.stop();
  });

  it('a card in two columns reordered within one column leaves its copy in the other unchanged (P5-R67)', async () => {
    const rows = [row('r', { etiket: ['x', 'y'] }), row('q', { etiket: ['x'] }), row('s', { etiket: ['y'] })];
    const server = boardServer(() => rows, (r) => r.values.etiket as string[], ['x', 'y']);
    let release!: () => void;
    const { store } = open(boardView({ group_by: { property: 'etiket' } }), server, {
      move: () => new Promise((done) => (release = () => done({ rows: [] }))),
    });
    store.start();
    await flush();
    expect(columnOf(store.getState().rows, 'x')).toEqual(['r', 'q']);
    expect(columnOf(store.getState().rows, 'y')).toEqual(['r', 's']);
    // r dragged below s within Y: the move names its source group (Y).
    const moving = store.moveRows([{ id: 'r', after: 's', group: { property: 'etiket', from: 'y', to: 'y' } }]);
    await flush();
    expect(columnOf(store.getState().rows, 'y')).toEqual(['s', 'r']);
    expect(columnOf(store.getState().rows, 'x')).toEqual(['r', 'q']);
    release();
    await moving;
    expect(columnOf(store.getState().rows, 'y')).toEqual(['s', 'r']);
    expect(columnOf(store.getState().rows, 'x')).toEqual(['r', 'q']);
    store.stop();
  });

  it('a status board by group: a card moved into group:complete shows in that column at once, with the group’s first option', async () => {
    const rows = [row('a', { durum: 'bsl' }), row('b', { durum: 'tmm' })];
    const statusGroup = (r: DbRow) => [r.values.durum === 'tmm' ? 'complete' : 'to_do'];
    const server = boardServer(() => rows, statusGroup, ['to_do', 'in_progress', 'complete']);
    let release!: () => void;
    const { store } = open(boardView({ group_by: { property: 'durum', by: 'group' } }), server, {
      move: () => new Promise((done) => (release = () => done({ rows: [] }))),
    });
    store.start();
    await flush();
    const moving = store.moveRows([{ id: 'a', after: 'b', group: { property: 'durum', from: 'group:to_do', to: 'group:complete' } }]);
    await flush();
    expect(columnOf(store.getState().rows, 'complete')).toEqual(['b', 'a']);
    expect(store.getState().rows.find((r) => r.id === 'a')!.values.durum).toBe('tmm');
    release();
    await moving;
    expect(columnOf(store.getState().rows, 'complete')).toEqual(['b', 'a']);
    store.stop();
  });

  it('a card dropped first in a column (after: null with its target group, P5-R76) lands first in that column only', async () => {
    const rows = [row('a', { durum: 'bsl' }), row('b', { durum: 'bsl' }), row('c', { durum: 'tmm' }), row('d', { durum: 'tmm' })];
    const server = boardServer(() => rows, (r) => [r.values.durum as string], ['bsl', 'tmm']);
    let release!: () => void;
    const { store } = open(boardView(), server, { move: () => new Promise((done) => (release = () => done({ rows: [] }))) });
    store.start();
    await flush();
    const moving = store.moveRows([{ id: 'b', after: null, group: { property: 'durum', from: 'bsl', to: 'tmm' } }]);
    await flush();
    expect(columnOf(store.getState().rows, 'tmm')).toEqual(['b', 'c', 'd']);
    expect(columnOf(store.getState().rows, 'bsl')).toEqual(['a']);
    release();
    await moving;
    expect(columnOf(store.getState().rows, 'tmm')).toEqual(['b', 'c', 'd']);
    expect(columnOf(store.getState().rows, 'bsl')).toEqual(['a']);
    store.stop();
  });

  it('a sorted board\'s column change writes the value: the card shows in its new column at once and goes back when refused (review M4)', async () => {
    const rows = [row('a', { durum: 'bsl' }), row('b', { durum: 'tmm' })];
    const server = boardServer(() => rows, (r) => [r.values.durum as string], ['bsl', 'tmm']);
    let answer!: (ok: boolean) => void;
    const reported: string[] = [];
    const sent: unknown[] = [];
    const { store } = open(boardView(), server, {
      write: (id, values) => (sent.push({ id, values }), new Promise((done, fail) => (answer = (ok) => (ok ? done({ ...row(id, { durum: 'tmm' }), props_edited_at: 200 }) : fail(new Error('kilitli')))))),
      report: (t) => reported.push(t),
    });
    store.start();
    await flush();
    let writing = store.write('a', { durum: 'tmm' }, { regroup: { group: { from: 'bsl', to: 'tmm' } } });
    await flush();
    expect(sent).toEqual([{ id: 'a', values: { durum: 'tmm' } }]);
    expect(columnOf(store.getState().rows, 'tmm')).toContain('a');
    expect(columnOf(store.getState().rows, 'bsl')).toEqual([]);
    answer(false);
    await writing;
    expect(columnOf(store.getState().rows, 'bsl')).toEqual(['a']);
    expect(reported).toHaveLength(1);
    writing = store.write('a', { durum: 'tmm' }, { regroup: { group: { from: 'bsl', to: 'tmm' } } });
    await flush();
    answer(true);
    await writing;
    expect(columnOf(store.getState().rows, 'tmm').sort()).toEqual(['a', 'b']);
    expect(columnOf(store.getState().rows, 'bsl')).toEqual([]);
    store.stop();
  });

  it('a sorted board\'s column change puts the card at its sorted place and moves the column counts at once (re-review N4)', async () => {
    // Sorted by Sayı, descending: Tamamlandı holds 9, 5, 1.
    const rows = [row('a', { durum: 'bsl', sayi: 7 }), row('x', { durum: 'tmm', sayi: 9 }), row('y', { durum: 'tmm', sayi: 5 }), row('z', { durum: 'tmm', sayi: 1 })];
    const server = boardServer(() => rows, (r) => [r.values.durum as string], ['bsl', 'tmm']);
    let answer!: (ok: boolean) => void;
    const { store } = open(boardView({ sorts: [{ property: 'sayi', direction: 'descending' }] }), server, {
      write: (id) => new Promise((done, fail) => (answer = (ok) => (ok ? done({ ...row(id, { durum: 'tmm', sayi: 7 }), props_edited_at: 200 }) : fail(new Error('reddedildi'))))),
      report: () => {},
    });
    store.start();
    await flush();
    const bySayi = (p: { values: Record<string, unknown> }, q: { values: Record<string, unknown> }) => (q.values.sayi as number) - (p.values.sayi as number);
    const count = (key: string) => store.getState().groups.find((g) => g.key === key)!.count;
    let writing = store.write('a', { durum: 'tmm' }, { regroup: { group: { from: 'bsl', to: 'tmm' } }, place: bySayi });
    await flush();
    expect(columnOf(store.getState().rows, 'tmm')).toEqual(['x', 'a', 'y', 'z']);
    expect([count('bsl'), count('tmm')]).toEqual([0, 4]);
    answer(false);
    await writing;
    expect(columnOf(store.getState().rows, 'bsl')).toEqual(['a']);
    expect([count('bsl'), count('tmm')]).toEqual([1, 3]);
    writing = store.write('a', { durum: 'tmm' }, { regroup: { group: { from: 'bsl', to: 'tmm' } }, place: bySayi });
    await flush();
    answer(true);
    await writing;
    expect(columnOf(store.getState().rows, 'tmm')).toEqual(['x', 'a', 'y', 'z']);
    expect([count('bsl'), count('tmm')]).toEqual([0, 4]);
    store.stop();
  });

  it('"+" in a column header adds the row at the top of that column', async () => {
    const rows = [row('a', { durum: 'bsl' })];
    const server = boardServer(() => rows, (r) => [r.values.durum as string], ['bsl', 'tmm']);
    const { store } = open(boardView(), server, { create: async () => [row('n', { durum: 'tmm' })] });
    store.start();
    await flush();
    await store.addRow(null, { values: { durum: 'tmm' }, group: 'tmm' });
    expect(store.getState().rows[0]!.id).toBe('n');
    expect(store.getState().groups.find((g) => g.key === 'tmm')!.count).toBe(1);
    store.stop();
  });

  it('cards past a notice\u2019s 300 rows are read again when shown: those on screen during the notice first, the others as they come into view (P5-R83 I2)', async () => {
    const keys = Array.from({ length: 6 }, (_, i) => `k${i}`);
    // 6 columns × 60 cards, every one loaded (load limit 100): a notice reads 50 a column at most.
    const rows = keys.flatMap((k) => Array.from({ length: 60 }, (_, i) => row(`${k}-${i}`, { durum: k, sayi: 0 })));
    const server = boardServer(() => rows, (r) => [r.values.durum as string], keys);
    const { store, notice } = open(boardView({ load_limit: 100 }), server);
    store.start();
    await flush();
    expect(store.getState().rows).toHaveLength(360);
    // The reader looks at the bottom of the first column; a teammate edits a card there and one out of view.
    store.showRows(['k0-55', 'k0-56', 'k0-57', 'k0-58', 'k0-59']);
    await flush();
    const edit = (id: string) => {
      const r = rows.find((x) => x.id === id)!;
      r.values = { ...r.values, sayi: 7 };
      r.props_edited_at = 900;
    };
    edit('k0-58');
    edit('k3-57');
    const sentBefore = server.sent.length;
    const readBefore = server.read.length;
    notice();
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    const value = (id: string) => store.getState().rows.find((r) => r.id === id)!.values.sayi;
    expect(value('k0-58')).toBe(7);
    expect(store.getState().staleRows.has('k0-58')).toBe(false);
    // Still within F4.
    expect(server.sent.length - sentBefore).toBeLessThanOrEqual(3);
    expect(server.read.slice(readBefore).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(300);
    // The card out of view stays stale until it is shown, then it is read by id.
    expect(store.getState().staleRows.has('k3-57')).toBe(true);
    expect(value('k3-57')).toBe(0);
    store.showRows(['k3-55', 'k3-56', 'k3-57']);
    await flush();
    expect(server.sent.at(-1)!.ids).toEqual(expect.arrayContaining(['k3-57']));
    expect(value('k3-57')).toBe(7);
    expect(store.getState().rows).toHaveLength(360);
    store.stop();
  });

  it('an unsorted drop into another column moves both column counts and a count figure at once, and keeps them after the answer (review M1)', async () => {
    const rows = [row('a', { durum: 'bsl' }), row('b', { durum: 'bsl' }), row('c', { durum: 'tmm' })];
    const server = boardServer(() => rows, (r) => [r.values.durum as string], ['bsl', 'tmm']);
    // The column figure is the default count of the rows.
    const query = async (body: QueryBody) => {
      const r = await server.fn(body);
      return { ...r, groups: r.groups?.map((g) => ({ ...g, calculations: { title: { t: 'number' as const, v: g.count } } })) };
    };
    let release!: () => void;
    const { store } = open(boardView({ board: { preview: 'none', files_property: null, size: 'medium', fit_image: false, column_calc: { fn: 'count', property: 'title' } } }), server, {
      query,
      move: () => new Promise((done) => (release = () => done({ rows: [] }))),
    });
    store.start();
    await flush();
    const figures = () => store.getState().groups.map((g) => [g.key, g.count, (g.calculations?.title as { v: number } | undefined)?.v]);
    expect(figures()).toEqual([['bsl', 2, 2], ['tmm', 1, 1]]);
    const moving = store.moveRows([{ id: 'a', after: 'c', group: { property: 'durum', from: 'bsl', to: 'tmm' } }]);
    await flush();
    expect(figures()).toEqual([['bsl', 1, 1], ['tmm', 2, 2]]);
    release();
    await moving;
    expect(figures()).toEqual([['bsl', 1, 1], ['tmm', 2, 2]]);
    store.stop();
  });

  it('a notice re-read landing while a card is added does not count it twice (review M2)', async () => {
    const rows = [row('a', { durum: 'bsl' })];
    const server = boardServer(() => rows, (r) => [r.values.durum as string], ['bsl', 'tmm']);
    let made!: () => void;
    const { store, notice } = open(boardView(), server, {
      create: () =>
        new Promise((done) =>
          (made = () => done([row('n', { durum: 'tmm' })])),
        ),
    });
    store.start();
    await flush();
    const adding = store.addRow(null, { values: { durum: 'tmm' }, group: 'tmm' });
    await flush();
    // The server wrote the row; its notice's re-read lands before the create answers.
    rows.push(row('n', { durum: 'tmm' }));
    notice();
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    made();
    await adding;
    expect(store.getState().groups.find((g) => g.key === 'tmm')!.count).toBe(1);
    expect(store.getState().rows.filter((r) => r.id === 'n')).toHaveLength(1);
    store.stop();
  });
});
