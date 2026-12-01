import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schema } from '@ernation/shared';
import type { DatabaseInfo, DbRow, QueryBody, QueryResult } from '../src/api';
import { createDbStore, formulaTypesOf, type DbDeps, type LiveMessage } from '../src/database/db-store';
import { memoryStorage } from './memory-storage';

// The view-aware store with a calendar view (Plan 5 Task 13): one `range` query covers the grid
// shown (six weeks, or seven days) and is sent again on navigation and notices, never row pages;
// the undated rows ("Tarihsiz") come from a `no_date` query, read with the view, not on navigation;
// a cross-database formula is typed by the server (`formula_types`), so a calendar on it keeps
// its date property here too.

const DB = '11111111-1111-4111-8111-111111111111';
const SCHEMA: Schema = {
  properties: [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    { id: 'when', name: 'Tarih', type: 'date', config: { date_format: 'full', time_format: '24' } },
    { id: 'rel', name: 'Proje', type: 'relation', config: { target: '22222222-2222-4222-8222-222222222222', partner: null, limit: null } },
    { id: 'due', name: 'Teslim', type: 'formula', config: { expression: 'prop("Proje").first().prop("Teslim")' } },
  ],
  sub_items: null,
} as Schema;
const views = [
  { id: 'k1', name: 'Takvim', type: 'calendar', group_by: { property: 'title' }, calendar: { date_property: 'when', mode: 'month', show_weekends: true } },
  { id: 'k2', name: 'Teslim takvimi', type: 'calendar', calendar: { date_property: 'due', mode: 'week', show_weekends: true } },
  { id: 't1', name: 'Tablo', type: 'table' },
];
const info = (types?: Record<string, unknown>): DatabaseInfo => ({
  id: DB, title: 'Görevler', icon: null, level: 'full', locked: false, schema: SCHEMA, views: views as never, version: 1, schema_version: 1,
  ...(types ? { formula_types: types as never } : {}),
});
const row = (id: string, values: Record<string, unknown>): DbRow => ({
  id, title: id, icon: null, level: 'full', position: 'a0', parent_item: null, unique_id: null,
  created_at: 1, created_by: 'u1', edited_at: 1, edited_by: 'u1', props_edited_at: 100, locked: false, values,
});
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function harness(viewId: string, types?: Record<string, unknown>) {
  let onMessage: ((m: LiveMessage) => void) | null = null;
  const deps: DbDeps = {
    query: vi.fn(async (body: QueryBody): Promise<QueryResult> =>
      body.no_date
        ? { version: 1, total: 120, rows: [row('n1', {})], next_cursor: 'c' }
        : { version: 1, total: 1, rows: [row('r1', { when: { start: '2026-12-03', end: null, tz: null } })], next_cursor: null },
    ),
    database: vi.fn(async () => info(types)),
    connect: vi.fn((cb: (m: LiveMessage) => void) => {
      onMessage = cb;
      return () => (onMessage = null);
    }),
    now: () => Date.now(),
    write: vi.fn(async (id: string, values: Record<string, unknown>) => row(id, values)),
    report: () => {},
    storage: memoryStorage(),
  };
  return { deps, store: createDbStore(DB, deps, { viewId }), send: (m: LiveMessage) => onMessage?.(m) };
}
const bodies = (q: unknown) => (q as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0] as QueryBody);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-01T09:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('db-store with a calendar view', () => {
  it("reads the month grid shown with one range query (500 rows, no groups) and the undated rows with no_date", async () => {
    const { store, deps } = harness('k1');
    store.start();
    await flush();
    const sent = bodies(deps.query);
    expect(sent).toHaveLength(2);
    const range = sent.find((b) => b.range)!;
    expect(range).toMatchObject({ view_id: 'k1', range: { property: 'when', from: '2026-11-30', to: '2027-01-10' }, page_size: 500, group_by: null, sub_group_by: null });
    // Only what the calendar draws (review M14): the date property (this schema has no select or status to colour by).
    expect(range.properties).toEqual(['when']);
    expect(range).not.toHaveProperty('no_date');
    const undated = sent.find((b) => b.no_date)!;
    expect(undated).toMatchObject({ view_id: 'k1', no_date: true, page_size: 100, group_by: null });
    expect(undated).not.toHaveProperty('range');
    const s = store.getState();
    expect(s.rows.map((r) => r.id)).toEqual(['r1']);
    expect(s.noDate).toMatchObject({ total: 120, hasMore: true });
    expect(s.noDate!.rows.map((r) => r.id)).toEqual(['n1']);
    expect(s.calendarWindow).toEqual({ from: '2026-11-30', to: '2027-01-10' });
    store.stop();
  });

  it('navigating to the next month is one query request; a notice reads the window and the undated rows again', async () => {
    const { store, deps, send } = harness('k1');
    store.start();
    await flush();
    send({ t: 'open' });
    await flush();
    const before = bodies(deps.query).length;
    store.setCalendarWindow({ from: '2026-12-28', to: '2027-02-07' });
    await flush();
    const after = bodies(deps.query).slice(before);
    expect(after).toHaveLength(1);
    expect(after[0]!.range).toEqual({ property: 'when', from: '2026-12-28', to: '2027-02-07' });
    // The same window again reads nothing.
    store.setCalendarWindow({ from: '2026-12-28', to: '2027-02-07' });
    await flush();
    expect(bodies(deps.query).length).toBe(before + 1);

    send({ t: 'changed' });
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    const notice = bodies(deps.query).slice(before + 1);
    expect(notice).toHaveLength(2);
    expect(notice.find((b) => b.range)!.range).toEqual({ property: 'when', from: '2026-12-28', to: '2027-02-07' });
    expect(notice.some((b) => b.no_date)).toBe(true);
    store.stop();
  });

  it('a write to an undated row shows on it at once and sends its own property time', async () => {
    const { store, deps } = harness('k1');
    store.start();
    await flush();
    const done = store.write('n1', { when: { start: '2026-12-20', end: null, tz: null } });
    expect(store.getState().noDate!.rows[0]!.values.when).toEqual({ start: '2026-12-20', end: null, tz: null });
    await done;
    expect(deps.write).toHaveBeenCalledWith('n1', { when: { start: '2026-12-20', end: null, tz: null } }, 100);
    store.stop();
  });

  it('a colour property shown after the calendar loaded is read again and its values arrive (re-review N1)', async () => {
    const schema = {
      properties: [...SCHEMA.properties, { id: 'sel', name: 'Durum', type: 'select', config: { options: [{ id: 'a', name: 'A', color: 'red' }] } }],
      sub_items: null,
    } as Schema;
    let set = [{ id: 'k1', name: 'Takvim', type: 'calendar', hidden: ['sel'], calendar: { date_property: 'when', mode: 'month', show_weekends: true } }];
    const deps: DbDeps = {
      // The server answers only the properties asked for (`properties`).
      query: vi.fn(async (body: QueryBody): Promise<QueryResult> => {
        const values: Record<string, unknown> = { when: { start: '2026-12-03', end: null, tz: null }, sel: 'a' };
        const shown = Object.fromEntries(Object.entries(values).filter(([k]) => !body.properties || body.properties.includes(k)));
        return body.no_date ? { version: 1, total: 0, rows: [], next_cursor: null } : { version: 1, total: 1, rows: [row('r1', shown)], next_cursor: null };
      }),
      database: vi.fn(async () => ({ ...info(), schema, views: set as never })),
      connect: vi.fn(() => () => {}),
      now: () => Date.now(),
      report: () => {},
      storage: memoryStorage(),
      views: vi.fn(async (ops) => {
        set = set.map((v) => ({ ...v, ...(ops[0] as { patch: object }).patch }));
        return { views: set as never, views_version: 2 };
      }),
    };
    const store = createDbStore(DB, deps, { viewId: 'k1' });
    store.start();
    await flush();
    expect(store.getState().rows[0]!.values).not.toHaveProperty('sel');
    const before = bodies(deps.query).length;
    await store.updateViews([{ op: 'update', id: 'k1', patch: { hidden: [] } }]);
    await flush();
    const after = bodies(deps.query).slice(before);
    expect(after.find((b) => b.range)!.properties).toEqual(['when', 'sel']);
    expect(store.getState().rows[0]!.values.sel).toBe('a');
    store.stop();
  });

  it('a table view asks for no window and no undated rows', async () => {
    const { store, deps } = harness('t1');
    store.start();
    await flush();
    const sent = bodies(deps.query);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty('range');
    expect(sent[0]).not.toHaveProperty('no_date');
    expect(store.getState().noDate).toBeNull();
    store.stop();
  });

  it("a calendar on a formula reading another database keeps its date property with the server's types (Task 3 M4)", async () => {
    // Typed here alone, the formula is `any`: its calendar would fall back to the first date property.
    expect(formulaTypesOf(DB, SCHEMA).get('due')).toBe('any');
    const { store, deps } = harness('k2', { due: 'date' });
    store.start();
    await flush();
    expect(store.getState().view?.calendar.date_property).toBe('due');
    expect(formulaTypesOf(DB, store.getState().info!.schema).get('due')).toBe('date');
    // Week mode: the seven days of this week (Monday first).
    expect(bodies(deps.query).find((b) => b.range)!.range).toEqual({ property: 'due', from: '2026-11-30', to: '2026-12-06' });
    store.stop();
  });
});
