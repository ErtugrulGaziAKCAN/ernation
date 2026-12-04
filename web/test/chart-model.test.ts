import { describe, expect, it } from 'vitest';
import { defaultView, type FullView, type Schema } from '@ernation/shared';
import type { QueryGroup, QueryResult } from '../src/api';
import { chartQuery, chartSeries, hideEmptyPatch, numericY } from '../src/database/chart/chart-model';
import { PALETTE, ringColors } from '../src/database/chart/Chart';
import { typePatch } from '../src/database/views/LayoutMenu';

// The chart's data (Plan 5 Task 7): categories, series and the total from the query's group counts
// and calculations, all computed by the server on the reader's masked rows (F5); people the reader
// cannot list are named from `people` (F29).

const DENIZ = 'a1b2c3d4-0000-4000-8000-000000000001';
const ECE = 'a1b2c3d4-0000-4000-8000-000000000002';
const SCHEMA: Schema = {
  properties: [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    {
      id: 'durum', name: 'Durum', type: 'status',
      config: {
        options: [
          { id: 'bsl', name: 'Başlanmadı', color: 'default' },
          { id: 'sry', name: 'Sürüyor', color: 'blue' },
          { id: 'tmm', name: 'Tamamlandı', color: 'green' },
        ],
        groups: [
          { id: 'to_do', option_ids: ['bsl'] },
          { id: 'in_progress', option_ids: ['sry'] },
          { id: 'complete', option_ids: ['tmm'] },
        ],
        default: 'bsl',
      },
    },
    { id: 'sayi', name: 'Sayı', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'default', divide_by: 100 } },
    { id: 'sorumlu', name: 'Sorumlu', type: 'people', config: { limit: null, row_access: null } },
    { id: 'metin', name: 'Metin', type: 'rich_text', config: {} },
    { id: 'iki', name: 'İki kat', type: 'formula', config: { expression: 'prop("Sayı") * 2' } },
    { id: 'proje', name: 'Proje', type: 'relation', config: { target: 'f0000000-0000-4000-8000-000000000001', partner: null, limit: null } },
    { id: 'kac', name: 'Proje sayısı', type: 'rollup', config: { relation: 'proje', target: 'title', function: 'count' } },
    { id: 'liste', name: 'Projeler', type: 'rollup', config: { relation: 'proje', target: 'title', function: 'show_original' } },
  ],
  sub_items: null,
};
const n = (v: number) => ({ t: 'number' as const, v });
/** A chart view; `hide_empty` is "Boş grupları gizle", which lives in the group settings (review M1). */
const chart = (over: Partial<NonNullable<FullView['chart']>> = {}, view: Partial<FullView> = {}): FullView => {
  const v = { ...defaultView('chart', SCHEMA, { id: 'c1', name: 'Grafik' }), ...view };
  const withChart = { ...v, chart: { ...v.chart!, ...over } };
  return over.hide_empty === undefined ? withChart : { ...withChart, ...hideEmptyPatch(withChart, over.hide_empty) };
};
const answer = (groups: QueryGroup[], extra: Partial<QueryResult> = {}): QueryResult => ({ version: 1, total: 0, rows: [], next_cursor: null, groups, ...extra });
const label = (key: string) => (key === '' ? 'Boş' : `#${key}`);

describe('chartSeries', () => {
  it('count by status gives three categories in group order with option colours', () => {
    const view = chart({ hide_empty: false });
    expect(view.group_by).toEqual({ property: 'durum' });
    const got = chartSeries(answer([{ key: 'bsl', count: 4 }, { key: 'sry', count: 7 }, { key: 'tmm', count: 2 }]), view, SCHEMA, label);
    expect(got.categories).toEqual([
      { key: 'bsl', label: 'Başlanmadı', color: 'default' },
      { key: 'sry', label: 'Sürüyor', color: 'blue' },
      { key: 'tmm', label: 'Tamamlandı', color: 'green' },
    ]);
    expect(got.series).toEqual([{ key: '', label: '', color: null, values: [4, 7, 2] }]);
    expect(got.truncated).toBe(false);
    // Status groups ("Grup") take the group colours; their names come from `labels`.
    const byGroup = chartSeries(answer([{ key: 'to_do', count: 4 }, { key: 'in_progress', count: 9 }]), chart({ hide_empty: false }, { group_by: { property: 'durum', by: 'group' } }), SCHEMA, label);
    expect(byGroup.categories).toEqual([
      { key: 'to_do', label: '#to_do', color: 'gray' },
      { key: 'in_progress', label: '#in_progress', color: 'blue' },
    ]);
  });

  it('sum of Sayı stacked by Sorumlu gives one series per person, named from people', () => {
    const view = chart({ y: { fn: 'sum', property: 'sayi' } }, { sub_group_by: { property: 'sorumlu' } });
    const cell = (key: string, count: number, sum: number) => ({ key, count, calculations: { sayi: n(sum) } });
    const got = chartSeries(
      answer(
        [
          { key: 'bsl', count: 3, calculations: { sayi: n(30) }, cells: [cell(DENIZ, 2, 10), cell(ECE, 1, 20)] },
          { key: 'sry', count: 2, calculations: { sayi: n(5) }, cells: [cell(ECE, 1, 5), cell('', 1, 0)] },
        ],
        { sub_groups: [{ key: DENIZ, count: 2 }, { key: ECE, count: 2 }, { key: '', count: 1 }], people: { [ECE]: 'Ece Yıldız' } },
      ),
      view,
      SCHEMA,
      (key) => (key === DENIZ ? 'Deniz Kaya' : label(key)),
    );
    expect(got.categories.map((c) => c.key)).toEqual(['bsl', 'sry']);
    expect(got.series).toEqual([
      { key: DENIZ, label: 'Deniz Kaya', color: null, values: [10, null] },
      { key: ECE, label: 'Ece Yıldız', color: null, values: [20, 5] },
      { key: '', label: 'Boş', color: 'default', values: [null, 0] },
    ]);
    // A donut takes one series: the groups' own values, whatever the stack.
    const donut = chartSeries(answer([{ key: 'bsl', count: 3, calculations: { sayi: n(30) } }]), chart({ kind: 'donut', y: { fn: 'sum', property: 'sayi' } }, { sub_group_by: { property: 'sorumlu' } }), SCHEMA, label);
    expect(donut.series).toEqual([{ key: '', label: '', color: null, values: [30] }]);
  });

  it('hide_empty drops the empty group', () => {
    const groups = [{ key: 'bsl', count: 4 }, { key: 'sry', count: 0 }, { key: 'tmm', count: 2 }];
    expect(chartSeries(answer(groups), chart({ hide_empty: true }), SCHEMA, label).categories.map((c) => c.key)).toEqual(['bsl', 'tmm']);
    expect(chartSeries(answer(groups), chart({ hide_empty: false }), SCHEMA, label).series[0]!.values).toEqual([4, 0, 2]);
    // A stack's empty series goes too.
    const stacked = chartSeries(
      answer([{ key: 'bsl', count: 4, cells: [{ key: DENIZ, count: 4 }] }], { sub_groups: [{ key: DENIZ, count: 4 }, { key: ECE, count: 0 }] }),
      chart({ hide_empty: true }, { sub_group_by: { property: 'sorumlu' } }),
      SCHEMA,
      label,
    );
    expect(stacked.series.map((s) => [s.key, s.values])).toEqual([[DENIZ, [4]]]);
  });

  it('number kind returns the total only', () => {
    const got = chartSeries(answer([{ key: 'bsl', count: 4 }], { calculations: { sayi: n(42) } }), chart({ kind: 'number', y: { fn: 'average', property: 'sayi' } }), SCHEMA, label);
    expect(got).toEqual({ categories: [], series: [], total: 42, truncated: false, stacksTruncated: false });
    // Count: the whole set's count, which a multi-valued group would count twice.
    expect(chartSeries(answer([], { calculations: { title: n(9) } }), chart({ kind: 'number' }), SCHEMA, label).total).toBe(9);
    // No number (an empty set's average): no total.
    expect(chartSeries(answer([], { calculations: { sayi: { t: 'empty' } as never } }), chart({ kind: 'number', y: { fn: 'average', property: 'sayi' } }), SCHEMA, label).total).toBeNull();
  });

  it('truncated is true past 200 groups', () => {
    const groups = Array.from({ length: 200 }, (_, i) => ({ key: `k${i}`, count: 1 }));
    const view = chart({}, { group_by: { property: 'metin' } });
    const got = chartSeries(answer(groups, { groups_truncated: true }), view, SCHEMA, label);
    expect(got.truncated).toBe(true);
    expect(got.categories).toHaveLength(200);
    expect(chartSeries(answer(groups), view, SCHEMA, label).truncated).toBe(false);
  });

  it('the empty group is grey; a formula or text value "hidden" reads as itself; no axis gives nothing (review M7, M8)', () => {
    const got = chartSeries(answer([{ key: 'bsl', count: 2 }, { key: '', count: 1 }]), chart(), SCHEMA, label);
    expect(got.categories).toEqual([{ key: 'bsl', label: 'Başlanmadı', color: 'default' }, { key: '', label: 'Boş', color: 'default' }]);
    const text = chartSeries(answer([{ key: 'hidden', count: 2 }]), chart({}, { group_by: { property: 'iki' } }), SCHEMA, label);
    expect(text.categories[0]!.label).toBe('#hidden');
    expect(chartSeries(answer([]), chart({}, { group_by: null }), SCHEMA, label)).toEqual({ categories: [], series: [], total: null, truncated: false, stacksTruncated: false });
  });

  it('stacksTruncated says stacks past 50 were cut (review M2)', () => {
    const view = chart({}, { sub_group_by: { property: 'sorumlu' } });
    const groups = [{ key: 'bsl', count: 1, cells: [{ key: DENIZ, count: 1 }] }];
    expect(chartSeries(answer(groups, { sub_groups: [{ key: DENIZ, count: 1 }], sub_groups_truncated: true }), view, SCHEMA, label).stacksTruncated).toBe(true);
    expect(chartSeries(answer(groups, { sub_groups: [{ key: DENIZ, count: 1 }] }), view, SCHEMA, label).stacksTruncated).toBe(false);
  });

  it('"Boş grupları gizle" writes the group settings the server applies before its cap, and the chart setting with them (review M1)', () => {
    const v = chart();
    expect(v.group_settings.hide_empty).toBe(true);
    const off = hideEmptyPatch(v, false);
    expect(off.group_settings).toEqual({ ...v.group_settings, hide_empty: false });
    expect(off.sub_group_settings).toEqual({ ...v.sub_group_settings, hide_empty: false });
    expect(off.chart!.hide_empty).toBe(false);
  });
});

describe('chartQuery and numericY', () => {
  it('a chart view asks for its y calculation, the group caps and, when stacked, the cells; other views ask nothing', () => {
    expect(chartQuery(chart({ y: { fn: 'sum', property: 'sayi' } }, { sub_group_by: { property: 'sorumlu' } }))).toEqual({
      calculations: { sayi: 'sum' }, max_groups: 200, max_sub_groups: 50, cells: true, page_size: 1, properties: [],
    });
    expect(chartQuery(chart())).toEqual({ calculations: { title: 'count' }, max_groups: 200, max_sub_groups: 50, page_size: 1, properties: [] });
    expect(chartQuery(defaultView('table', SCHEMA, { id: 't', name: '' }))).toEqual({});
    expect(chartQuery(null)).toEqual({});
  });

  it('numericY lists the number properties a y function fits, a number formula by its result type', () => {
    const types = new Map([['iki', 'number' as const]]);
    // A rollup whose function gives a number too (review M9); a list rollup does not.
    expect(numericY(SCHEMA, types).map((p) => p.id)).toEqual(['sayi', 'iki', 'kac']);
    expect(numericY(SCHEMA, new Map()).map((p) => p.id)).toEqual(['sayi', 'kac']);
  });
});

describe('ring colours and a layout switch to chart (re-review N1, N2)', () => {
  it('no palette colour sits next to itself around a ring, the last slice included', () => {
    for (let n = 1; n <= 40; n++) {
      const idx = ringColors(n, PALETTE.length);
      expect(idx).toHaveLength(n);
      for (let i = 1; i < n; i++) expect(idx[i], `n=${n} i=${i}`).not.toBe(idx[i - 1]);
      if (n > 2) expect(idx[n - 1], `n=${n} wrap`).not.toBe(idx[0]);
    }
    // Below the palette's length nothing changes: blue first, then the rest in order.
    expect(ringColors(3, 8)).toEqual([0, 1, 2]);
    expect(ringColors(9, 8)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 1]);
  });

  it('a table switched to chart hides empty groups as a new chart does; a former chart keeps its own setting', () => {
    const table = defaultView('table', SCHEMA, { id: 't', name: 'Tablo' });
    const patch = typePatch(table, 'chart', SCHEMA);
    expect(patch.group_settings!.hide_empty).toBe(true);
    expect(patch.sub_group_settings!.hide_empty).toBe(true);
    expect(patch.chart).toEqual(defaultView('chart', SCHEMA, { id: 't', name: 'Tablo' }).chart);
    const former = { ...chart({ hide_empty: false }), type: 'table' as const };
    const back = typePatch(former, 'chart', SCHEMA);
    expect(back.group_settings).toBeUndefined();
    expect(back.chart).toBeUndefined();
  });
});
