import { describe, expect, it } from 'vitest';
import type { FType, PropertyDef, Schema } from '../src/database';
import { calcAllowed, normalizeView, type FullView } from '../src/views';

// A status column's per-group counts (Plan 5 Task 5, the P5-R49 carry): Notion's "Calculate" on a
// status column offers "Count per group" and "Percent per group"; no other column does, and a
// chart's y or a board column's total (one number) never takes them.

const DURUM: PropertyDef = {
  id: 'durum', name: 'Durum', type: 'status',
  config: {
    options: [{ id: 'st1', name: 'Başlanmadı', color: 'default' }, { id: 'st2', name: 'Tamamlandı', color: 'green' }],
    groups: [{ id: 'to_do', option_ids: ['st1'] }, { id: 'in_progress', option_ids: [] }, { id: 'complete', option_ids: ['st2'] }],
    default: 'st1',
  },
} as PropertyDef;
const PROPS: PropertyDef[] = [
  { id: 'title', name: 'Ad', type: 'title', config: {} } as PropertyDef,
  DURUM,
  { id: 'sayi', name: 'Sayı', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'default', divide_by: 100 } } as PropertyDef,
  { id: 'etiket', name: 'Etiket', type: 'select', config: { options: [{ id: 'o1', name: 'Kırmızı', color: 'red' }] } } as PropertyDef,
];
const SCHEMA: Schema = { properties: PROPS, sub_items: null };
const TYPES: ReadonlyMap<string, FType> = new Map();
const view = (over: Record<string, unknown>) => ({ id: 'v1', name: 'Tablo', type: 'table', ...over }) as unknown as FullView;
const normalized = (over: Record<string, unknown>) => {
  const r = normalizeView(SCHEMA, view(over), TYPES);
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.view;
};

describe('per-group calculations', () => {
  it('a status column keeps count_per_group and percent_per_group; the title, a number and a select drop them', () => {
    expect(normalized({ calculations: { durum: 'count_per_group', title: 'percent_per_group', sayi: 'count_per_group', etiket: 'count_per_group' } }).calculations).toEqual({ durum: 'count_per_group' });
    expect(normalized({ calculations: { durum: 'percent_per_group' } }).calculations).toEqual({ durum: 'percent_per_group' });
    expect(calcAllowed(DURUM, 'count_per_group', TYPES, { column: true })).toBe(true);
    expect(calcAllowed(PROPS[2], 'count_per_group', TYPES, { column: true })).toBe(false);
  });

  it('a chart y or a board column total is one number: never per group', () => {
    expect(calcAllowed(DURUM, 'count_per_group', TYPES)).toBe(false);
    expect(normalizeView(SCHEMA, view({ type: 'board', group_by: { property: 'durum' }, board: { column_calc: { fn: 'count_per_group', property: 'durum' } } }), TYPES)).toMatchObject({
      ok: false,
      params: { field: 'board' },
    });
  });
});

describe('table sub-item display (Plan 5 Task 5)', () => {
  it('defaults to nested, keeps flattened and off, and refuses anything else', () => {
    expect(normalized({}).table.sub_items).toBe('nested');
    expect(normalized({ table: { sub_items: 'flattened' } }).table).toEqual({ wrap: false, vertical_lines: true, frozen: 1, sub_items: 'flattened', wrapped: [] });
    expect(normalized({ table: { sub_items: 'off' } }).table.sub_items).toBe('off');
    expect(normalizeView(SCHEMA, view({ table: { sub_items: 'tree' } }), TYPES)).toMatchObject({ ok: false, params: { field: 'table' } });
  });

  it('wrapped columns (a column menu\u2019s "Sütunu kaydır") keep known properties only; a deleted one leaves (fix round 1, M13)', () => {
    expect(normalized({ table: { wrapped: ['sayi', 'yok', 'sayi'] } }).table.wrapped).toEqual(['sayi']);
    expect(normalizeView(SCHEMA, view({ table: { wrapped: 'sayi' } }), TYPES)).toMatchObject({ ok: false, params: { field: 'table' } });
    const stored = { ...normalized({ table: { wrapped: ['sayi', 'etiket'] } }) };
    const without: Schema = { properties: PROPS.filter((p) => p.id !== 'etiket'), sub_items: null };
    const r = normalizeView(without, stored, TYPES);
    expect(r.ok && r.view.table.wrapped).toEqual(['sayi']);
  });
});

describe('rollup calculations by the rollup result (Task 5 review I3)', () => {
  const rollup = (id: string, fn: string) => ({ id, name: id, type: 'rollup', config: { relation: 'rel', target: 'title', function: fn } }) as unknown as PropertyDef;
  const LATEST = rollup('enson', 'latest_date');
  const LIST = rollup('liste', 'show_original');
  const SUM = rollup('toplam', 'count');
  const REL = { id: 'rel', name: 'İlişki', type: 'relation', config: { target: 'f0000000-0000-4000-8000-000000000001', partner: null, limit: null } } as unknown as PropertyDef;
  const schema: Schema = { properties: [...PROPS, REL, LATEST, LIST, SUM], sub_items: null };
  const calcs = (c: Record<string, string>) => {
    const r = normalizeView(schema, view({ calculations: c }), TYPES);
    if (!r.ok) throw new Error(JSON.stringify(r));
    return r.view.calculations;
  };

  it('a date rollup takes the date functions and the generic ones; a list rollup the generic ones', () => {
    expect(calcs({ enson: 'earliest_date' })).toEqual({ enson: 'earliest_date' });
    expect(calcs({ enson: 'date_range' })).toEqual({ enson: 'date_range' });
    expect(calcs({ enson: 'count_values' })).toEqual({ enson: 'count_values' });
    expect(calcs({ enson: 'sum' })).toEqual({});
    for (const fn of ['count', 'count_values', 'unique', 'empty', 'not_empty', 'percent_empty']) expect(calcs({ liste: fn })).toEqual({ liste: fn });
    expect(calcs({ liste: 'sum' })).toEqual({});
    expect(calcs({ liste: 'earliest_date' })).toEqual({});
    expect(calcs({ toplam: 'sum' })).toEqual({ toplam: 'sum' });
  });

  it('a chart y or a board total stays numeric: a date or list rollup gives it nothing', () => {
    expect(calcAllowed(LATEST, 'count', TYPES)).toBe(false);
    expect(calcAllowed(LIST, 'count', TYPES)).toBe(false);
    expect(calcAllowed(SUM, 'sum', TYPES)).toBe(true);
  });
});
