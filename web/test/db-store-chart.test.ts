import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schema } from '@ernation/shared';
import type { DatabaseInfo, QueryBody, QueryResult } from '../src/api';
import { createDbStore, formulaTypesOf, type DbDeps } from '../src/database/db-store';
import { memoryStorage } from './memory-storage';

// The view-aware store with a chart view (Plan 5 Task 7): the chart's query asks for its y
// calculation, the group caps and a stack's cells instead of rows, and views normalize with the
// formulas' result types as the server does (Task 3 review M4).

const DB = '11111111-1111-4111-8111-111111111111';
const SCHEMA: Schema = {
  properties: [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    { id: 'num', name: 'Sayı', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'default', divide_by: 100 } },
    { id: 'sel', name: 'Durum', type: 'select', config: { options: [{ id: 'a', name: 'A', color: 'red' }, { id: 'b', name: 'B', color: 'blue' }] } },
    { id: 'when', name: 'Tarih', type: 'date', config: { date_format: 'full', time_format: '24' } },
    { id: 'later', name: 'Sonra', type: 'formula', config: { expression: 'dateAdd(prop("Tarih"), 1, "days")' } },
    { id: 'twice', name: 'İki kat', type: 'formula', config: { expression: 'prop("Sayı") * 2' } },
  ],
  sub_items: null,
} as Schema;
const views = [
  { id: 'c1', name: 'Grafik', type: 'chart', group_by: { property: 'sel' }, sub_group_by: { property: 'sel' }, chart: { kind: 'bar_v', y: { fn: 'sum', property: 'twice' } } },
  { id: 'k1', name: 'Takvim', type: 'calendar', calendar: { date_property: 'later' } },
  { id: 't1', name: 'Tablo', type: 'table' },
  { id: 'f1', name: 'Talep formu', type: 'form' },
];
const info = (): DatabaseInfo => ({
  id: DB, title: 'Görevler', icon: null, level: 'full', locked: false, schema: SCHEMA, views: views as never, version: 1, schema_version: 1, inline: false, layout: {}, views_version: 1,
});
const answer: QueryResult = {
  version: 1, total: 3, rows: [], next_cursor: null,
  groups: [{ key: 'a', count: 2, cells: [{ key: 'a', count: 2 }] }], sub_groups: [{ key: 'a', count: 2 }], groups_truncated: true,
};

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function harness(viewId: string | null) {
  const deps: DbDeps = {
    query: vi.fn(async (_body: QueryBody) => answer),
    database: vi.fn(async () => info()),
    connect: vi.fn(() => () => {}),
    now: () => 5000,
    report: () => {},
    random: () => 1,
    storage: memoryStorage(),
    views: vi.fn(async (ops) => ({ views: views.map((v) => (v.id === 'c1' && ops[0]!.op === 'update' ? { ...v, ...(ops[0] as { patch: object }).patch } : v)) as never, views_version: 2 })),
  };
  return { deps, store: createDbStore(DB, deps, { viewId }) };
}
const bodies = (q: unknown) => (q as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0] as QueryBody);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('db-store with a chart view', () => {
  it("a chart view's query asks for its y, the caps and the cells; the answer's sub-groups and cut reach the state", async () => {
    const { store, deps } = harness('c1');
    store.start();
    await flush();
    expect(bodies(deps.query).at(-1)).toMatchObject({ view_id: 'c1', calculations: { twice: 'sum' }, max_groups: 200, max_sub_groups: 50, cells: true, page_size: 1, properties: [] });
    const s = store.getState();
    expect(s.groups[0]!.cells).toEqual([{ key: 'a', count: 2 }]);
    expect(s.subGroups).toEqual([{ key: 'a', count: 2 }]);
    expect(s.groupsTruncated).toBe(true);
    // A table asks for none of it.
    store.setViewId('t1');
    await flush();
    const table = bodies(deps.query).at(-1)!;
    expect(table.view_id).toBe('t1');
    expect(table).not.toHaveProperty('max_groups');
    expect(table).not.toHaveProperty('cells');
  });

  it('changing the chart y reads the chart again with the new calculation', async () => {
    const { store, deps } = harness('c1');
    store.start();
    await flush();
    const before = bodies(deps.query).length;
    const chart = store.getState().view!.chart!;
    await store.updateViews([{ op: 'update', id: 'c1', patch: { chart: { ...chart, y: { fn: 'max', property: 'num' } } } }]);
    await flush();
    expect(bodies(deps.query).length).toBeGreaterThan(before);
    expect(bodies(deps.query).at(-1)!.calculations).toEqual({ num: 'max' });
  });

  it('views normalize with the formulas’ result types: a date formula calendar and a number formula y stay (review M4)', async () => {
    expect([...formulaTypesOf(DB, SCHEMA)]).toEqual([['later', 'date'], ['twice', 'number']]);
    const { store } = harness('k1');
    store.start();
    await flush();
    const byId = new Map(store.getState().views.map((v) => [v.id, v]));
    expect(byId.get('k1')!.calendar.date_property).toBe('later');
    expect(byId.get('c1')!.chart!.y).toEqual({ fn: 'sum', property: 'twice' });
  });

  it('a form view runs no row query; switching to a table reads its rows (Task 8 review M6)', async () => {
    const { store, deps } = harness('f1');
    store.start();
    await flush();
    expect(bodies(deps.query)).toEqual([]);
    expect(store.getState()).toMatchObject({ status: 'ready', rows: [], total: 0 });
    expect(store.getState().view!.type).toBe('form');
    // A live notice reads nothing either.
    await store.refresh();
    await flush();
    expect(bodies(deps.query)).toEqual([]);
    store.setViewId('t1');
    await flush();
    expect(bodies(deps.query).at(-1)!.view_id).toBe('t1');
  });
});
