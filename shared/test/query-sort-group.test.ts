import { describe, expect, it } from 'vitest';
import { runQuery, validateQuery, type QueryCtx } from '../src/query';
import type { Schema } from '../src/database';
import { FLAT_SCHEMA, HIDDEN_PAGE, ids, nums, qctx, QUERY_ROWS, TREE_SCHEMA } from './fixtures/query-rows';

function query(q: unknown, ctx: QueryCtx = qctx(), schema: Schema = FLAT_SCHEMA) {
  const v = validateQuery(schema, q);
  if (!v.ok) throw new Error(`query refused: ${JSON.stringify(v)}`);
  return runQuery(schema, QUERY_ROWS, v.query, ctx);
}
const order = (q: unknown, ctx?: QueryCtx, schema?: Schema) => nums(query(q, ctx, schema).entries.map((e) => e.row));
const asc = (property: string) => ({ property, direction: 'ascending' });
const desc = (property: string) => ({ property, direction: 'descending' });
const groupsOf = (q: unknown, ctx?: QueryCtx) => query(q, ctx).groups?.map((g) => [g.key, g.count]);

describe('sorting', () => {
  it('select sorts by option order, not by name', () => {
    // Yüksek, Orta, Düşük is the option order; by name it would be Düşük, Orta, Yüksek.
    expect(order({ sorts: [asc('oncelik1')] })).toEqual([5, 1, 9, 2, 7, 11, 6, 10, 3, 4, 8, 12]);
    expect(order({ sorts: [desc('oncelik1')] })).toEqual([6, 10, 3, 2, 7, 11, 5, 1, 9, 4, 8, 12]);
  });

  it('a date rollup (latest_date) sorts by date and a text-valued formula by text; a show_original or count_per_group rollup → invalid_sort', () => {
    expect(order({ sorts: [asc('sontesl1')] })).toEqual([2, 4, 1, 3, 5, 6, 7, 8, 9, 10, 12, 11]);
    expect(order({ sorts: [asc('kod00001')] })).toEqual([5, 7, 1, 6, 2, 3, 10, 11, 12, 4, 8, 9]);
    for (const property of ['adetler1', 'durumlr1']) {
      expect(validateQuery(FLAT_SCHEMA, { sorts: [asc(property)] })).toEqual({ ok: false, code: 'invalid_sort', params: { property } });
    }
  });

  it('a relation is not sortable; unknown properties and more than 10 sorts → invalid_sort', () => {
    expect(validateQuery(FLAT_SCHEMA, { sorts: [asc('ilgili01')] })).toEqual({ ok: false, code: 'invalid_sort', params: { property: 'ilgili01' } });
    expect(validateQuery(FLAT_SCHEMA, { sorts: [asc('yok')] })).toEqual({ ok: false, code: 'invalid_sort', params: { property: 'yok' } });
    expect(validateQuery(FLAT_SCHEMA, { sorts: [{ property: 'title', direction: 'up' }] })).toMatchObject({ ok: false, code: 'invalid_sort' });
    expect(validateQuery(FLAT_SCHEMA, { sorts: Array(10).fill(asc('title')) }).ok).toBe(true);
    expect(validateQuery(FLAT_SCHEMA, { sorts: Array(11).fill(asc('title')) })).toEqual({ ok: false, code: 'invalid_sort' });
  });

  it('two sorts: status (group order, then option order), then number descending', () => {
    expect(order({ sorts: [asc('durum001'), desc('adet0001')] })).toEqual([12, 8, 2, 11, 6, 5, 1, 9, 10, 7, 3, 4]);
  });

  it('empty values sort last ascending and descending', () => {
    expect(order({ sorts: [asc('adet0001')] })).toEqual([6, 1, 11, 3, 7, 2, 8, 4, 10, 12, 5, 9]);
    expect(order({ sorts: [desc('adet0001')] })).toEqual([5, 12, 10, 4, 8, 2, 7, 3, 11, 1, 6, 9]);
  });

  it('"Çiçek" sorts between "Cam" and "Dere" in tr', () => {
    const titles = query({ sorts: [asc('title')] }).entries.map((e) => e.row.title);
    expect(titles).toEqual(['Ankara', 'Bina', 'Cam', 'cep', 'Çiçek', 'Dere', 'Elma', 'Fener', 'Göl', 'İstanbul ofisi', 'Zeytin', '']);
  });

  it('people sort by name; timestamps sort by time', () => {
    // Deniz Kaya (R1, R3), Ece Yıldız (R2), Irmak (R4), Işık (R7); the rest are empty.
    expect(order({ sorts: [asc('sorumlu1')] }).slice(0, 5)).toEqual([1, 3, 2, 4, 7]);
    expect(order({ sorts: [{ timestamp: 'created_time', direction: 'descending' }] }).slice(0, 3)).toEqual([11, 10, 9]);
  });

  it('no sorts → position, then created_at, then id', () => {
    // R11 and R12 share a position; R12 was created first.
    expect(order({})).toEqual([5, 4, 2, 6, 7, 1, 8, 9, 10, 3, 12, 11]);
  });
});

describe('grouping', () => {
  it('status by group → keys to_do, in_progress, complete with counts', () => {
    const r = query({ group_by: { property: 'durum001', by: 'group' } });
    expect(r.groups).toEqual([
      { key: 'to_do', value: 'to_do', count: 5 },
      { key: 'in_progress', value: 'in_progress', count: 3 },
      { key: 'complete', value: 'complete', count: 4 },
    ]);
    expect(r.entries.map((e) => [nums([e.row])[0], e.group])).toEqual([
      [2, 'to_do'], [6, 'to_do'], [8, 'to_do'], [12, 'to_do'], [11, 'to_do'],
      [5, 'in_progress'], [1, 'in_progress'], [9, 'in_progress'],
      [4, 'complete'], [7, 'complete'], [10, 'complete'], [3, 'complete'],
    ]);
  });

  it('select by option order, every option listed, empty last', () => {
    expect(groupsOf({ group_by: { property: 'oncelik1' } })).toEqual([['opt-yuks', 3], ['opt-orta', 3], ['opt-dusu', 3], ['', 3]]);
  });

  it('a multi_select row with two tags appears in both groups', () => {
    const r = query({ group_by: { property: 'etiket01' } });
    expect(r.groups?.map((g) => [g.key, g.count])).toEqual([['tag-tasa', 2], ['tag-yazi', 1], ['tag-test', 1], ['', 9]]);
    expect(r.entries.filter((e) => nums([e.row])[0] === 1).map((e) => e.group)).toEqual(['tag-tasa', 'tag-test']);
    expect(r.entries).toHaveLength(13);
  });

  it('date by month, by relative bucket', () => {
    expect(groupsOf({ group_by: { property: 'teslim01', by: 'month' } })).toEqual([['2026-11', 3], ['2026-12', 3], ['2027-01', 1], ['', 5]]);
    // Today is 2026-12-01 in Istanbul.
    expect(groupsOf({ group_by: { property: 'teslim01', by: 'relative' } })).toEqual([
      ['today', 2], ['yesterday', 0], ['past_7_days', 2], ['past_30_days', 1], ['tomorrow', 0], ['next_7_days', 0], ['next_30_days', 1],
      ['2027-01', 1], ['', 5],
    ]);
  });

  it('number ranges { start: 0, end: 100, step: 10 } with below and above', () => {
    const r = query({ group_by: { property: 'adet0001', by: { start: 0, end: 100, step: 10 } } });
    expect(r.groups?.map((g) => [g.key, g.count])).toEqual([
      ['below', 1], ['0', 4], ['10', 1], ['20', 1], ['40', 1], ['60', 1], ['90', 1], ['above', 1], ['', 1],
    ]);
    expect(r.groups?.[1]?.value).toEqual({ start: 0, end: 10 });
    expect(r.groups?.[0]?.value).toEqual({ start: null, end: 0 });
    expect(validateQuery(FLAT_SCHEMA, { group_by: { property: 'adet0001', by: { start: 0, end: 100, step: 0 } } })).toMatchObject({ ok: false, code: 'invalid_group' });
    expect(validateQuery(FLAT_SCHEMA, { group_by: { property: 'adet0001', by: { start: 0, end: 1e9, step: 1 } } })).toMatchObject({ ok: false, code: 'invalid_group' });
  });

  it('decimal range buckets keep [start, end): 0.3 lands in the 0.3 bucket', () => {
    const rows = [0.3, 0.6, 0.29, 0.7].map((v, i) => ({ ...QUERY_ROWS[i]!, values: { adet0001: v } }));
    const v = validateQuery(FLAT_SCHEMA, { group_by: { property: 'adet0001', by: { start: 0, end: 1, step: 0.1 } } });
    if (!v.ok) throw new Error('refused');
    const r = runQuery(FLAT_SCHEMA, rows, v.query, qctx());
    expect(r.groups?.map((g) => [g.key, g.count])).toEqual([['0.2', 1], ['0.3', 1], ['0.6', 1], ['0.7', 1]]);
    expect(r.groups?.[1]?.value).toEqual({ start: 0.3, end: 0.4 });
  });

  it('a whitespace-only text is in the empty group, which stays last', () => {
    const rows = [...QUERY_ROWS, { ...QUERY_ROWS[0]!, id: 'd0000000-0000-4000-8000-000000000099', title: '   ', computed: {} }];
    for (const by of ['alphabet', 'exact']) {
      const v = validateQuery(FLAT_SCHEMA, { group_by: { property: 'title', by } });
      if (!v.ok) throw new Error('refused');
      const groups = runQuery(FLAT_SCHEMA, rows, v.query, qctx()).groups!;
      expect(groups.at(-1)).toEqual({ key: '', value: null, count: 2 });
      expect(groups.filter((g) => g.key.trim() === '')).toHaveLength(1);
    }
  });

  it('text alphabet groups "Ç" separately from "C" in tr, together in en', () => {
    const by = { group_by: { property: 'title', by: 'alphabet' } };
    expect(groupsOf(by)).toEqual([
      ['A', 1], ['B', 1], ['C', 2], ['Ç', 1], ['D', 1], ['E', 1], ['F', 1], ['G', 1], ['İ', 1], ['Z', 1], ['', 1],
    ]);
    expect(groupsOf(by, qctx({ locale: 'en' }))).toEqual([
      ['A', 1], ['B', 1], ['C', 3], ['D', 1], ['E', 1], ['F', 1], ['G', 1], ['I', 1], ['Z', 1], ['', 1],
    ]);
  });

  it('sub-group under group', () => {
    const r = query({ group_by: { property: 'durum001', by: 'group' }, sub_group_by: { property: 'oncelik1' } });
    expect(r.sub_groups?.map((g) => [g.key, g.count])).toEqual([['opt-yuks', 3], ['opt-orta', 3], ['opt-dusu', 3], ['', 3]]);
    expect(r.entries.slice(0, 5).map((e) => [nums([e.row])[0], e.group, e.sub_group])).toEqual([
      [2, 'to_do', 'opt-orta'], [11, 'to_do', 'opt-orta'], [6, 'to_do', 'opt-dusu'], [8, 'to_do', ''], [12, 'to_do', ''],
    ]);
    expect(validateQuery(FLAT_SCHEMA, { sub_group_by: { property: 'oncelik1' } })).toEqual({ ok: false, code: 'invalid_group' });
  });

  it('relation groups by page; a page the viewer cannot see is no group', () => {
    const r = query({ group_by: { property: 'ilgili01' } });
    expect(r.groups).toEqual([{ key: ids(2)[0], value: ids(2)[0], count: 1 }, { key: '', value: null, count: 11 }]);
    expect(JSON.stringify(r.groups)).not.toContain(HIDDEN_PAGE);
    expect(r.entries.some((e) => e.group === HIDDEN_PAGE)).toBe(false);
  });

  it('a group property deleted after validation leaves the result ungrouped', () => {
    const v = validateQuery(FLAT_SCHEMA, { group_by: { property: 'oncelik1' } });
    if (!v.ok) throw new Error('refused');
    const without = { ...FLAT_SCHEMA, properties: FLAT_SCHEMA.properties.filter((p) => p.id !== 'oncelik1') };
    const r = runQuery(without, QUERY_ROWS, v.query, qctx());
    expect(r.groups).toBeUndefined();
    expect(r.entries).toHaveLength(12);
  });

  it('groups that do not fit the property → invalid_group', () => {
    const bad = (group_by: unknown) => validateQuery(FLAT_SCHEMA, { group_by });
    expect(bad({ property: 'ekler001' })).toEqual({ ok: false, code: 'invalid_group', params: { property: 'ekler001' } });
    expect(bad({ property: 'adet0001', by: 'alphabet' })).toMatchObject({ ok: false, code: 'invalid_group' });
    expect(bad({ property: 'oncelik1', by: 'group' })).toMatchObject({ ok: false, code: 'invalid_group' });
    expect(bad({ property: 'adetler1' })).toMatchObject({ ok: false, code: 'invalid_group' });
    expect(bad({ property: 'yok' })).toEqual({ ok: false, code: 'invalid_group', params: { property: 'yok' } });
  });
});

describe('sub-item scopes', () => {
  // Tree: R1 → R2, R3; R3 → R4; R5 → R6. The filter keeps R2, R4, R5, R8, R10 and R12.
  const filter = { property: 'adet0001', condition: 'greater_than', value: 10 };
  const scoped = (sub_items?: string) => {
    const r = query({ filter, ...(sub_items ? { sub_items } : {}) }, qctx(), TREE_SCHEMA);
    return { rows: nums(r.entries.map((e) => e.row)), context: nums(r.entries.filter((e) => e.context).map((e) => e.row)) };
  };

  it('no filter: every row in tree order (parents, then their sub-items)', () => {
    expect(order({}, qctx(), TREE_SCHEMA)).toEqual([5, 6, 7, 1, 2, 3, 4, 8, 9, 10, 12, 11]);
  });

  it('parents: filters top-level rows and keeps every descendant of a passing parent', () => {
    expect(scoped('parents')).toEqual({ rows: [5, 6, 8, 10, 12], context: [] });
  });

  it('children: keeps every top-level row and filters sub-items; a failing ancestor of a passing sub-item is context', () => {
    expect(scoped('children')).toEqual({ rows: [5, 7, 1, 2, 3, 4, 8, 9, 10, 12, 11], context: [3] });
  });

  it('parents_and_children (default): filters every row and brings the ancestors of a passing sub-item as context', () => {
    const expected = { rows: [5, 1, 2, 3, 4, 8, 10, 12], context: [1, 3] };
    expect(scoped('parents_and_children')).toEqual(expected);
    expect(scoped()).toEqual(expected);
  });

  it('an unknown scope → invalid_filter', () => {
    expect(validateQuery(TREE_SCHEMA, { sub_items: 'all' })).toEqual({ ok: false, code: 'invalid_filter' });
  });
});
