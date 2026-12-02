import { describe, expect, it } from 'vitest';
import { runQuery, type QueryCtx, type QueryRow } from '../src/query';
import { fromNotionFilter, fromNotionSorts, toNotionFilter, toNotionSorts } from '../src/notion';
import type { PropertyDef } from '../src/database';
import { DB, P, PEOPLE, ROUND_TRIP_FILTERS, SCHEMA } from './fixtures/notion-objects';

// Plan 7 Task 2: Notion filters and sorts ↔ Plan 4's query model.

const ok = (f: unknown) => {
  const r = fromNotionFilter(SCHEMA, f);
  if (!r.ok) throw new Error(`refused: ${JSON.stringify(r)} for ${JSON.stringify(f)}`);
  return r.filter;
};

describe('fromNotionFilter', () => {
  it("Atlas's timestamp filter → a Plan 4 timestamp condition carrying the instant", () => {
    expect(ok({ timestamp: 'last_edited_time', last_edited_time: { on_or_after: '2026-11-20T10:00:00.000Z' } })).toEqual({
      timestamp: 'last_edited_time',
      condition: 'on_or_after',
      value: '2026-11-20T10:00:00.000Z',
    });
  });

  it('and / or → nested groups; status by option and group name', () => {
    expect(
      ok({
        and: [
          { property: 'Durum', status: { equals: 'Tamamlandı' } },
          { or: [{ property: 'Durum', status: { equals: 'In progress' } }, { property: 'Bitti', checkbox: { equals: true } }] },
        ],
      }),
    ).toEqual({
      and: [
        { property: 'durum001', condition: 'equals', value: 'st-tamm' },
        { or: [{ property: 'durum001', condition: 'equals', value: 'group:in_progress' }, { property: 'bitti001', condition: 'equals', value: true }] },
      ],
    });
  });

  it('three levels → invalid_filter', () => {
    const leaf = { property: 'Bitti', checkbox: { equals: true } };
    expect(fromNotionFilter(SCHEMA, { and: [{ or: [leaf] }] }).ok).toBe(true);
    expect(fromNotionFilter(SCHEMA, { and: [{ or: [{ and: [leaf] }] }] })).toEqual({ ok: false, code: 'invalid_filter' });
  });

  it('select equals an unknown option matches nothing', () => {
    const f = ok({ property: 'Öncelik', select: { equals: 'Orta' } });
    const rows: QueryRow[] = ['op-yuks', 'op-dusk', undefined].map((v, i) => ({
      id: `r${i}`,
      title: `r${i}`,
      position: `a${i}`,
      created_at: 0,
      created_by: PEOPLE.ada,
      edited_at: 0,
      edited_by: PEOPLE.ada,
      unique_num: i,
      values: v ? { oncelik1: v } : {},
      computed: {},
      parent_item: null,
    }));
    const ctx: QueryCtx = { now: 0, tz: 'UTC', week_start: 'monday', locale: 'tr', me: PEOPLE.ada, users: new Map(), titles: new Map() };
    expect(runQuery(SCHEMA, rows, { filter: f }, ctx).entries).toEqual([]);
    expect(runQuery(SCHEMA, rows, { filter: ok({ property: 'Öncelik', select: { does_not_equal: 'Orta' } }) }, ctx).entries).toHaveLength(3);
    expect(ok({ property: 'Etiketler', multi_select: { contains: 'yok' } })).toEqual({ property: 'etiket01', condition: 'contains', value: '' });
  });

  it('a filter by property id works like by name', () => {
    expect(ok({ property: 'puan0001', number: { greater_than: 3 } })).toEqual(ok({ property: 'Puan', number: { greater_than: 3 } }));
    expect(ok({ property: 'title', title: { equals: 'x' } })).toEqual({ property: 'title', condition: 'equals', value: 'x' });
  });

  it('phone_number contains', () => {
    expect(ok({ property: 'Telefon', phone_number: { contains: '555' } })).toEqual({ property: 'tel00001', condition: 'contains', value: '555' });
  });

  it('rollup any number greater_than', () => {
    expect(ok({ property: 'Puanlar', rollup: { any: { number: { greater_than: 5 } } } })).toEqual({
      property: 'puanlar1',
      condition: 'greater_than',
      rollup: { quantifier: 'any', condition: 'greater_than', value: 5 },
    });
    expect(ok({ property: 'Toplam', rollup: { number: { equals: 20 } } })).toEqual({ property: 'toplam01', condition: 'equals', value: 20 });
  });

  it('a {"$hidden": 1} relation value survives fromNotionFilter and toNotionFilter unchanged', () => {
    const f = { property: 'bagli001', relation: { contains: { $hidden: 1 } } };
    const plan4 = ok(f);
    expect(plan4).toEqual({ property: 'bagli001', condition: 'contains', value: { $hidden: 1 } });
    expect(toNotionFilter(SCHEMA, plan4)).toEqual(f);
  });

  it('toNotionFilter(fromNotionFilter(x)) equals x for every fixture filter', () => {
    for (const x of ROUND_TRIP_FILTERS) expect(toNotionFilter(SCHEMA, ok(x)), JSON.stringify(x)).toEqual(x);
  });

  it('every Notion condition shape: is_empty true, relative periods {}, created_by and timestamps', () => {
    expect(ok({ property: 'Notlar', rich_text: { is_empty: true } })).toEqual({ property: 'notlar01', condition: 'is_empty' });
    expect(ok({ property: 'Tarih', date: { next_month: {} } })).toEqual({ property: 'tarih001', condition: 'next_month' });
    expect(ok({ property: 'Oluşturan', created_by: { contains: PEOPLE.ada } })).toEqual({ property: 'olusan01', condition: 'contains', value: PEOPLE.ada });
    expect(ok({ property: 'Kişiler', people: { contains: PEOPLE.ada.toUpperCase() } })).toEqual({ property: 'kisi0001', condition: 'contains', value: PEOPLE.ada });
    expect(ok({ property: 'İki kat', formula: { date: { after: '2026-12-01' } } })).toEqual({ property: 'iki00001', condition: 'after', value: '2026-12-01' });
    expect(ok({ property: 'Kimlik', unique_id: { less_than: 9 } })).toEqual({ property: 'kimlik01', condition: 'less_than', value: 9 });
    expect(ok({ timestamp: 'created_time', created_time: { before: '2026-12-01' } })).toEqual({ timestamp: 'created_time', condition: 'before', value: '2026-12-01' });
  });

  it('a formula sub-key takes only its own conditions, and must match the formula type when known', () => {
    expect(fromNotionFilter(SCHEMA, { property: 'İki kat', formula: { number: { contains: 'x' } } })).toEqual({ ok: false, code: 'invalid_filter', params: { property: 'İki kat' } });
    expect(fromNotionFilter(SCHEMA, { property: 'İki kat', formula: { string: { greater_than: 1 } } })).toMatchObject({ ok: false });
    const types = { formulaTypes: new Map([['iki00001', 'number' as const]]) };
    expect(fromNotionFilter(SCHEMA, { property: 'İki kat', formula: { string: { equals: 'x' } } }, types)).toMatchObject({ ok: false, code: 'invalid_filter' });
    expect(fromNotionFilter(SCHEMA, { property: 'İki kat', formula: { number: { equals: 50 } } }, types)).toMatchObject({ ok: true });
  });

  it('refuses what Notion refuses: wrong type keys, unknown properties, people me, is_empty false, two conditions', () => {
    const bad: [unknown, string | undefined][] = [
      [{ property: 'Puan', rich_text: { contains: 'x' } }, 'Puan'],
      [{ property: 'Yok', number: { equals: 1 } }, 'Yok'],
      [{ property: 'Kişiler', people: { contains: 'me' } }, 'Kişiler'],
      [{ property: 'Notlar', rich_text: { is_empty: false } }, 'Notlar'],
      [{ property: 'Puan', number: { equals: 1, greater_than: 2 } }, 'Puan'],
      [{ property: 'Puan', number: { equals: 'bir' } }, 'Puan'],
      [{ property: 'Tarih', date: { after: 'dün' } }, 'Tarih'],
      [{ property: 'Puan', number: { contains: 1 } }, 'Puan'],
      [{ property: 'Toplam', rollup: { any: { number: { equals: 1 } } } }, 'Toplam'],
      [{ timestamp: 'edited', edited: { after: '2026-12-01' } }, undefined],
      ['durum', undefined],
      [{ and: 'x' }, undefined],
    ];
    for (const [f, property] of bad) {
      const r = fromNotionFilter(SCHEMA, f);
      expect(r, JSON.stringify(f)).toEqual(property === undefined ? { ok: false, code: 'invalid_filter' } : { ok: false, code: 'invalid_filter', params: { property } });
    }
  });
});

describe('toNotionFilter', () => {
  it('writes ids as names, status groups as group names and a removed property as a group that matches nothing', () => {
    expect(toNotionFilter(SCHEMA, { property: 'durum001', condition: 'equals', value: 'group:complete' })).toEqual({ property: 'durum001', status: { equals: 'Complete' } });
    expect(toNotionFilter(SCHEMA, { property: 'oncelik1', condition: 'is_not_empty' })).toEqual({ property: 'oncelik1', select: { is_not_empty: true } });
    expect(toNotionFilter(SCHEMA, { property: 'silindi1', condition: 'is_empty' })).toEqual({ or: [] });
    expect(toNotionFilter(SCHEMA, { property: 'tarih001', condition: 'equals', value: { relative: 'today' } })).toEqual({ property: 'tarih001', date: { equals: { relative: 'today' } } });
  });

  it("a rollup quantifier's item key comes from the target property; a formula's sub-key from its type", () => {
    const people = { id: 'kisiler2', name: 'Kişileri', type: 'rollup', config: { relation: 'bagli001', target: 'kisi0001', function: 'show_original' } } as unknown as PropertyDef;
    const schema = { ...SCHEMA, properties: [...SCHEMA.properties, people] };
    const f = { property: 'kisiler2', condition: 'contains', rollup: { quantifier: 'any', condition: 'contains', value: PEOPLE.ada } } as const;
    expect(toNotionFilter(schema, f, { schemaOf: (db) => (db === DB ? schema : null) })).toEqual({ property: 'kisiler2', rollup: { any: { people: { contains: PEOPLE.ada } } } });
    expect(toNotionFilter(schema, f)).toEqual({ property: 'kisiler2', rollup: { any: { rich_text: { contains: PEOPLE.ada } } } });
    const roundTrip = { property: 'kisiler2', rollup: { any: { people: { contains: PEOPLE.ada } } } };
    const back = fromNotionFilter(schema, roundTrip);
    expect(back.ok && toNotionFilter(schema, back.filter, { schemaOf: () => schema })).toEqual(roundTrip);
    expect(toNotionFilter(SCHEMA, { property: 'iki00001', condition: 'is_empty' }, { formulaTypes: new Map([['iki00001', 'number']]) })).toEqual({ property: 'iki00001', formula: { number: { is_empty: true } } });
  });
});

describe('sorts', () => {
  it('sorts by property (name or id) and by timestamp', () => {
    const r = fromNotionSorts(SCHEMA, [
      { property: 'Puan', direction: 'descending' },
      { property: 'tarih001', direction: 'ascending' },
      { timestamp: 'last_edited_time', direction: 'ascending' },
    ]);
    expect(r).toEqual({
      ok: true,
      sorts: [
        { property: 'puan0001', direction: 'descending' },
        { property: 'tarih001', direction: 'ascending' },
        { timestamp: 'last_edited_time', direction: 'ascending' },
      ],
    });
    expect(toNotionSorts(SCHEMA, r.ok ? r.sorts : [])).toEqual([
      { property: 'puan0001', direction: 'descending' },
      { property: 'tarih001', direction: 'ascending' },
      { timestamp: 'last_edited_time', direction: 'ascending' },
    ]);
  });

  it('refuses unknown properties, relations, bad directions and too many sorts', () => {
    for (const bad of [
      [{ property: 'Yok', direction: 'ascending' }],
      [{ property: P.relation!.name, direction: 'ascending' }],
      [{ property: 'Puan', direction: 'up' }],
      { property: 'Puan', direction: 'ascending' },
      Array(11).fill({ property: 'Puan', direction: 'ascending' }),
    ]) {
      expect(fromNotionSorts(SCHEMA, bad), JSON.stringify(bad)).toEqual({ ok: false, code: 'invalid_sort' });
    }
    expect(fromNotionSorts(SCHEMA, [])).toEqual({ ok: true, sorts: [] });
  });
});
