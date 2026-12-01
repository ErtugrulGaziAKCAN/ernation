import { describe, expect, it } from 'vitest';
import type { Computed, PropertyDef, Schema } from '../src/database';
import { runQuery, validateQuery, type QueryCtx, type QueryRow } from '../src/query';

// The calendar's window queries (Plan 5 Task 13): `range` keeps the rows whose date value overlaps
// a window of days, `no_date` the rows whose date property is empty. Both run in runQuery on the
// rows as the reader sees them (F5): the worker hands it masked rows, so a hidden row is never in
// `rows` and a restricted formula is `{ t: 'error', code: 'restricted' }` here. Dates follow F26:
// a tz-bearing date-time is the viewer's day, a tz-less value keeps its wall day.

const P = {
  title: { id: 'title', name: 'Ad', type: 'title', config: {} },
  tarih: { id: 'tarih001', name: 'Tarih', type: 'date', config: { date_format: 'full', time_format: '24' } },
  metin: { id: 'metin001', name: 'Metin', type: 'rich_text', config: {} },
  bitis: { id: 'bitis001', name: 'Bitiş formülü', type: 'formula', config: { expression: 'prop("Tarih")' } },
  sayi: { id: 'sayi0001', name: 'Sayı formülü', type: 'formula', config: { expression: '1' } },
  olusma: { id: 'olusma01', name: 'Oluşturulma', type: 'created_time', config: {} },
} as const satisfies Record<string, PropertyDef>;
const SCHEMA: Schema = { properties: Object.values(P) as PropertyDef[], sub_items: null };
const TYPES = new Map([
  ['bitis001', 'date' as const],
  ['sayi0001', 'number' as const],
]);

const date = (start: string, end: string | null = null, tz: string | null = null) => ({ start, end, tz });
const RESTRICTED: Computed = { t: 'error', code: 'restricted' };

type Spec = { title: string; tarih?: ReturnType<typeof date>; bitis?: Computed; created?: string };
const SPECS: Spec[] = [
  { title: 'Üç Aralık', tarih: date('2026-12-03'), bitis: { t: 'date', v: date('2026-12-03') } },
  { title: 'Kasım sonu aralığı', tarih: date('2026-11-28', '2026-12-02'), bitis: { t: 'date', v: date('2026-11-28', '2026-12-02') } },
  { title: 'Sekiz Aralık', tarih: date('2026-12-08'), bitis: { t: 'date', v: date('2026-12-08') } },
  { title: 'Tarihsiz', created: '2026-12-02T10:00:00Z' },
  // A formula over a related row the reader cannot see: the worker masked it (restricted).
  { title: 'Gizli formül', tarih: date('2026-12-04'), bitis: RESTRICTED },
  // 23:30 on Nov 30 written without a zone: Nov 30 for everyone (F26).
  { title: 'Duvar saati', tarih: date('2026-11-30T23:30') },
  // 23:30 UTC on Nov 30: Nov 30 for everyone, as written (P5-R75).
  { title: 'UTC saati', tarih: date('2026-11-30T23:30', null, 'UTC') },
  { title: 'Boş tarih', tarih: undefined },
];
const ROWS: QueryRow[] = SPECS.map((s, i) => ({
  id: `d0000000-0000-4000-8000-00000000000${i + 1}`, title: s.title, position: `a${i}`,
  created_at: Date.parse(s.created ?? '2026-10-01T09:00:00Z'), created_by: 'x', edited_at: 0, edited_by: 'x', unique_num: null,
  values: s.tarih ? { tarih001: s.tarih } : {}, computed: s.bitis ? { bitis001: s.bitis } : {}, parent_item: null,
}));

const ctx = (tz = 'Europe/Istanbul'): QueryCtx => ({
  now: Date.parse('2026-12-01T09:00:00Z'), tz, week_start: 'monday', locale: 'tr', me: 'x', users: new Map(), titles: new Map(),
});

function titles(q: unknown, tz?: string, rows: readonly QueryRow[] = ROWS): string[] {
  const v = validateQuery(SCHEMA, q, TYPES);
  if (!v.ok) throw new Error(`query refused: ${JSON.stringify(v)}`);
  return runQuery(SCHEMA, rows, v.query, ctx(tz)).entries.map((e) => e.row.title);
}
const refusal = (q: unknown) => validateQuery(SCHEMA, q, TYPES);

describe('range', () => {
  it('range Dec 1–7 returns a single-day row on Dec 3, a range Nov 28–Dec 2, and not one on Dec 8', () => {
    const got = titles({ range: { property: 'tarih001', from: '2026-12-01', to: '2026-12-07' } });
    expect(got).toContain('Üç Aralık');
    expect(got).toContain('Kasım sonu aralığı');
    expect(got).not.toContain('Sekiz Aralık');
    expect(got).not.toContain('Tarihsiz');
    expect(got).not.toContain('Boş tarih');
  });

  it('a tz-less date-time on Nov 30 23:30 is not in a Dec 1 window for a viewer in Asia/Tokyo', () => {
    const dec1 = { range: { property: 'tarih001', from: '2026-12-01', to: '2026-12-01' } };
    const nov30 = { range: { property: 'tarih001', from: '2026-11-30', to: '2026-11-30' } };
    expect(titles(dec1, 'Asia/Tokyo')).not.toContain('Duvar saati');
    expect(titles(nov30, 'Asia/Tokyo')).toContain('Duvar saati');
    // A zoned one is read as written too (P5-R75): Nov 30 for every viewer.
    for (const tz of ['Asia/Tokyo', 'America/Los_Angeles', 'Europe/Istanbul']) {
      expect(titles(dec1, tz)).not.toContain('UTC saati');
      expect(titles(nov30, tz)).toContain('UTC saati');
    }
  });

  it('a range on a created time reads the instant in the viewer zone', () => {
    expect(titles({ range: { property: 'olusma01', from: '2026-12-02', to: '2026-12-02' } })).toEqual(['Tarihsiz']);
  });

  it('a range keeps the filter and the sorts', () => {
    const got = titles({
      range: { property: 'tarih001', from: '2026-11-28', to: '2026-12-31' },
      filter: { property: 'title', condition: 'contains', value: 'Aralık' },
      sorts: [{ property: 'title', direction: 'descending' }],
    });
    expect(got).toEqual(['Üç Aralık', 'Sekiz Aralık']);
  });
});

describe('no_date', () => {
  it('no_date returns only rows with an empty Tarih', () => {
    expect(titles({ no_date: { property: 'tarih001' } })).toEqual(['Tarihsiz', 'Boş tarih']);
  });

  it('range and no_date ignore hidden rows and treat a restricted date formula as no date', () => {
    // The worker leaves a hidden row out of the rows it hands the engine: it is counted nowhere.
    const visible = ROWS.filter((r) => r.title !== 'Üç Aralık');
    const inWindow = titles({ range: { property: 'bitis001', from: '2026-12-01', to: '2026-12-07' } }, undefined, visible);
    expect(inWindow).toEqual(['Kasım sonu aralığı']);
    expect(inWindow).not.toContain('Gizli formül');
    const undated = titles({ no_date: { property: 'bitis001' } }, undefined, visible);
    expect(undated).toContain('Gizli formül');
    expect(undated).not.toContain('Üç Aralık');
  });
});

describe('refusals', () => {
  it('a range on a text property → invalid_range', () => {
    expect(refusal({ range: { property: 'metin001', from: '2026-12-01', to: '2026-12-07' } })).toEqual({ ok: false, code: 'invalid_range' });
    expect(refusal({ range: { property: 'sayi0001', from: '2026-12-01', to: '2026-12-07' } })).toEqual({ ok: false, code: 'invalid_range' });
    expect(refusal({ no_date: { property: 'metin001' } })).toEqual({ ok: false, code: 'invalid_range' });
    expect(refusal({ range: { property: 'nope', from: '2026-12-01', to: '2026-12-07' } })).toEqual({ ok: false, code: 'invalid_range' });
  });

  it('a 63-day window → invalid_range', () => {
    expect(refusal({ range: { property: 'tarih001', from: '2026-11-01', to: '2027-01-02' } })).toEqual({ ok: false, code: 'invalid_range' });
    // 62 days is the most a window may hold.
    expect(refusal({ range: { property: 'tarih001', from: '2026-11-01', to: '2027-01-01' } }).ok).toBe(true);
  });

  it('malformed windows → invalid_range', () => {
    for (const range of [
      { property: 'tarih001', from: '2026-12-07', to: '2026-12-01' },
      { property: 'tarih001', from: '2026-02-30', to: '2026-03-01' },
      { property: 'tarih001', from: '2026-12-01T10:00', to: '2026-12-02' },
      { property: 'tarih001', from: 20261201, to: '2026-12-02' },
      { property: 'tarih001', from: '2026-12-01' },
      'tarih001',
    ]) {
      expect(refusal({ range }), JSON.stringify(range)).toEqual({ ok: false, code: 'invalid_range' });
    }
    expect(refusal({ range: { property: 'tarih001', from: '2026-12-01', to: '2026-12-01' }, no_date: { property: 'tarih001' } })).toEqual({ ok: false, code: 'invalid_range' });
  });
});
