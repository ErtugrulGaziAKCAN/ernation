import { describe, expect, it } from 'vitest';
import { MAX_FILTER_GROUPS, runQuery, validateQuery, type Filter, type QueryCtx, type QueryRow } from '../src/query';
import { MAX_TEXT_CHARS, type FType, type Schema } from '../src/database';
import { FLAT_SCHEMA, HIDDEN_PAGE, ids, nums, qctx, QUERY_ROWS } from './fixtures/query-rows';

/** The rows (1-based numbers, ascending) a filter keeps; the filter must validate. */
function keep(filter: unknown, ctx: QueryCtx = qctx(), schema: Schema = FLAT_SCHEMA): number[] {
  const v = validateQuery(schema, { filter });
  if (!v.ok) throw new Error(`filter refused: ${JSON.stringify(v)}`);
  return nums(runQuery(schema, QUERY_ROWS, v.query, ctx).entries.map((e) => e.row)).sort((a, b) => a - b);
}
const refused = (filter: unknown) => validateQuery(FLAT_SCHEMA, { filter });
const ALL = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
const without = (...out: number[]) => ALL.filter((n) => !out.includes(n));

describe('text conditions', () => {
  it('compare case- and Turkish-folded text: "istanbul" contains-matches "İstanbul"', () => {
    expect(keep({ property: 'title', condition: 'contains', value: 'istanbul' })).toEqual([4]);
    expect(keep({ property: 'title', condition: 'equals', value: 'ANKARA' })).toEqual([5]);
    expect(keep({ property: 'title', condition: 'does_not_equal', value: 'ankara' })).toEqual(without(5));
    expect(keep({ property: 'title', condition: 'starts_with', value: 'c' })).toEqual([1, 2, 6]);
    expect(keep({ property: 'title', condition: 'ends_with', value: 'OFİSİ' })).toEqual([4]);
    expect(keep({ property: 'title', condition: 'does_not_contain', value: 'a' })).toEqual([2, 3, 6, 8, 9, 11, 12]);
    expect(keep({ property: 'title', condition: 'is_empty' })).toEqual([9]);
    expect(keep({ property: 'title', condition: 'is_not_empty' })).toEqual(without(9));
  });

  it('a formula with a text result takes the text conditions', () => {
    expect(keep({ property: 'kod00001', condition: 'contains', value: 'ISTANBUL' })).toEqual([4]);
    expect(keep({ property: 'kod00001', condition: 'is_empty' })).toEqual([9]);
  });
});

describe('number conditions', () => {
  it('compare numbers; empty matches only is_empty and the negative condition', () => {
    expect(keep({ property: 'adet0001', condition: 'greater_than_or_equal_to', value: 40 })).toEqual([4, 5, 10, 12]);
    expect(keep({ property: 'adet0001', condition: 'less_than', value: 3 })).toEqual([1, 6]);
    expect(keep({ property: 'adet0001', condition: 'equals', value: 5 })).toEqual([3]);
    expect(keep({ property: 'adet0001', condition: 'does_not_equal', value: 5 })).toEqual(without(3));
    expect(keep({ property: 'adet0001', condition: 'is_empty' })).toEqual([9]);
    expect(keep({ property: 'kimlik01', condition: 'greater_than', value: 10 })).toEqual([11, 12]);
  });

  it('a formula with a number result: less_than', () => {
    expect(keep({ property: 'tutar001', condition: 'less_than', value: 10 })).toEqual([1, 6, 11]);
  });
});

describe('select, status, multi_select, people, checkbox and files conditions', () => {
  it('select equals an option id', () => {
    expect(keep({ property: 'oncelik1', condition: 'equals', value: 'opt-orta' })).toEqual([2, 7, 11]);
    expect(keep({ property: 'oncelik1', condition: 'is_empty' })).toEqual([4, 8, 12]);
  });

  it('status group:complete matches both complete options', () => {
    expect(keep({ property: 'durum001', condition: 'equals', value: 'group:complete' })).toEqual([3, 4, 7, 10]);
    expect(keep({ property: 'durum001', condition: 'equals', value: 'st-iptal' })).toEqual([4]);
    expect(keep({ property: 'durum001', condition: 'does_not_equal', value: 'group:to_do' })).toEqual([1, 3, 4, 5, 7, 9, 10]);
    expect(refused({ property: 'durum001', condition: 'equals', value: 'group:waiting' })).toMatchObject({ ok: false, code: 'invalid_filter' });
  });

  it('multi_select contains an option id', () => {
    expect(keep({ property: 'etiket01', condition: 'contains', value: 'tag-tasa' })).toEqual([1, 2]);
    expect(keep({ property: 'etiket01', condition: 'does_not_contain', value: 'tag-tasa' })).toEqual(without(1, 2));
  });

  it("people contains 'me' (the viewer)", () => {
    expect(keep({ property: 'sorumlu1', condition: 'contains', value: 'me' })).toEqual([1, 3]);
    expect(keep({ property: 'sorumlu1', condition: 'does_not_contain', value: 'me' })).toEqual(without(1, 3));
    expect(keep({ property: 'sorumlu1', condition: 'is_empty' })).toEqual([5, 6, 8, 9, 10, 11, 12]);
  });

  it('relation contains a page id; a page the viewer cannot see never matches', () => {
    expect(keep({ property: 'ilgili01', condition: 'contains', value: ids(2)[0] })).toEqual([1]);
    expect(keep({ property: 'ilgili01', condition: 'contains', value: HIDDEN_PAGE })).toEqual([]);
    expect(keep({ property: 'ilgili01', condition: 'does_not_contain', value: HIDDEN_PAGE })).toEqual(ALL);
    expect(keep({ property: 'ilgili01', condition: 'is_not_empty' })).toEqual([1, 3]);
  });

  it('checkbox equals; an unset checkbox is unchecked', () => {
    expect(keep({ property: 'onayli01', condition: 'equals', value: true })).toEqual([1, 4]);
    expect(keep({ property: 'onayli01', condition: 'does_not_equal', value: true })).toEqual(without(1, 4));
  });

  it('files is_empty', () => {
    expect(keep({ property: 'ekler001', condition: 'is_empty' })).toEqual(without(1, 5));
    expect(keep({ property: 'ekler001', condition: 'is_not_empty' })).toEqual([1, 5]);
  });
});

describe('rollup conditions', () => {
  const amounts = (quantifier: 'any' | 'every' | 'none') => ({
    property: 'adetler1',
    condition: 'is_not_empty',
    rollup: { quantifier, condition: 'greater_than', value: 4 },
  });

  it('a list rollup takes any / every / none with an inner greater_than', () => {
    expect(keep(amounts('any'))).toEqual([1, 4]);
    // `every` needs at least one related value; `none` keeps rows with no values.
    expect(keep(amounts('every'))).toEqual([4]);
    expect(keep(amounts('none'))).toEqual(without(1, 4));
  });

  it('a list rollup without a quantifier takes only is_empty / is_not_empty', () => {
    expect(keep({ property: 'adetler1', condition: 'is_not_empty' })).toEqual([1, 2, 4]);
    expect(refused({ property: 'adetler1', condition: 'greater_than', value: 4 })).toMatchObject({ ok: false, code: 'invalid_filter' });
  });

  it('a date rollup takes the date conditions, and a quantifier only fits a list rollup', () => {
    expect(keep({ property: 'sontesl1', condition: 'after', value: '2026-12-04' })).toEqual([1, 3]);
    expect(refused({ property: 'sontesl1', condition: 'after', value: '2026-12-04', rollup: { quantifier: 'any', condition: 'is_empty' } })).toMatchObject({
      ok: false,
      code: 'invalid_filter',
      params: { property: 'sontesl1' },
    });
  });
});

describe('date conditions', () => {
  it('timestamp last_edited_time on_or_after a day', () => {
    // R2 was edited 2026-11-28T20:00Z, still 28 November in Istanbul.
    expect(keep({ timestamp: 'last_edited_time', condition: 'on_or_after', value: '2026-11-29' })).toEqual([1, 3]);
    expect(keep({ timestamp: 'created_time', condition: 'before', value: '2026-11-03' })).toEqual([1, 12]);
  });

  it("relative date conditions use the viewer's time zone and week start", () => {
    const today = { property: 'teslim01', condition: 'equals', value: { relative: 'today' } };
    // 22:30 UTC on 30 November is 1 December in Istanbul; R5's range covers both days.
    expect(keep(today)).toEqual([1, 5, 7]);
    expect(keep(today, qctx({ tz: 'UTC' }))).toEqual([5]);
    // 2026-11-29 is a Sunday: in this week only when weeks start on Sunday.
    const week = { property: 'teslim01', condition: 'this_week' };
    expect(keep(week, qctx({ week_start: 'sunday' }))).toEqual([1, 2, 5, 7]);
    expect(keep(week, qctx({ week_start: 'monday' }))).toEqual([1, 5, 7]);
  });

  it('before, after, between and the relative days', () => {
    expect(keep({ property: 'teslim01', condition: 'before', value: { relative: 'one_week_ago' } })).toEqual([4]);
    expect(keep({ property: 'teslim01', condition: 'on_or_after', value: { relative: 'one_month_from_now' } })).toEqual([6]);
    expect(keep({ property: 'teslim01', condition: 'between', value: { start: '2026-12-01', end: '2026-12-15' } })).toEqual([1, 3, 5, 7]);
    expect(keep({ property: 'teslim01', condition: 'next_month' })).toEqual([1, 3, 5, 7]);
    expect(keep({ property: 'teslim01', condition: 'this_year' })).toEqual([1, 2, 3, 4, 5, 7]);
    expect(keep({ property: 'teslim01', condition: 'is_empty' })).toEqual([8, 9, 10, 11, 12]);
  });
});

describe('instant precision (P7-R10/F3)', () => {
  // Two rows edited five minutes apart; R1's date value is 10:00 Istanbul (07:00Z), R2's 10:10 UTC
  // (a floating time reads as UTC), R3's a day.
  const base = QUERY_ROWS[0]!;
  const rows: QueryRow[] = [
    { ...base, id: 'i1', edited_at: Date.parse('2026-12-01T10:00:00Z'), values: { teslim01: { start: '2026-12-01T10:00', end: null, tz: 'Europe/Istanbul' } } },
    { ...base, id: 'i2', edited_at: Date.parse('2026-12-01T10:05:00Z'), values: { teslim01: { start: '2026-12-01T10:10', end: null, tz: null } } },
    { ...base, id: 'i3', edited_at: Date.parse('2026-12-02T10:05:00Z'), values: { teslim01: { start: '2026-12-01', end: null, tz: null } } },
  ];
  const kept = (filter: unknown, ctx: QueryCtx = qctx()) => {
    const v = validateQuery(FLAT_SCHEMA, { filter });
    if (!v.ok) throw new Error(`filter refused: ${JSON.stringify(v)}`);
    return runQuery(FLAT_SCHEMA, rows, v.query, ctx).entries.map((e) => e.row.id).sort();
  };
  const edited = (condition: string, value: unknown) => kept({ timestamp: 'last_edited_time', condition, value });

  it('a timestamp filter with a time compares instants', () => {
    expect(edited('on_or_after', '2026-12-01T10:03:00.000Z')).toEqual(['i2', 'i3']);
    expect(edited('before', '2026-12-01T10:03:00.000Z')).toEqual(['i1']);
    expect(edited('on_or_before', '2026-12-01T10:05:00.000Z')).toEqual(['i1', 'i2']);
    expect(edited('after', '2026-12-01T10:05:00.000Z')).toEqual(['i3']);
    expect(edited('equals', '2026-12-01T13:05:00+03:00')).toEqual(['i2']);
    expect(edited('between', { start: '2026-12-01T09:59:00Z', end: '2026-12-01T10:01:00Z' })).toEqual(['i1']);
    expect(kept({ timestamp: 'created_time', condition: 'on_or_after', value: '2026-11-02T09:00:00.000Z' })).toEqual(['i1', 'i2', 'i3']);
  });

  it('a timed date property value compares instants', () => {
    const due = (condition: string, value: unknown) => kept({ property: 'teslim01', condition, value });
    // 10:00 Istanbul is 07:00Z.
    expect(due('before', '2026-12-01T07:30:00Z')).toEqual(['i1']);
    expect(due('after', '2026-12-01T07:00:00Z')).toEqual(['i2']);
    expect(due('on_or_after', '2026-12-01T10:10:00Z')).toEqual(['i2', 'i3']);
    // A day value (i3) against an instant: the instant's day in the viewer's zone.
    expect(due('equals', '2026-12-01T07:00:00.000Z')).toEqual(['i1', 'i3']);
    expect(due('equals', '2026-12-01T20:00:00Z')).toEqual(['i3']);
    expect(due('equals', '2026-12-01T22:00:00Z')).toEqual([]);
  });

  it('a date-only value keeps day semantics', () => {
    expect(edited('on_or_after', '2026-12-01')).toEqual(['i1', 'i2', 'i3']);
    expect(edited('equals', '2026-12-01')).toEqual(['i1', 'i2']);
    expect(kept({ property: 'teslim01', condition: 'equals', value: '2026-12-01' })).toEqual(['i1', 'i2', 'i3']);
    expect(kept({ property: 'teslim01', condition: 'after', value: '2026-11-30' })).toEqual(['i1', 'i2', 'i3']);
  });

  it('a time without a zone is UTC, with or without seconds, and fractions past milliseconds are read (as Notion reads them)', () => {
    expect(edited('after', '2026-12-01T10:03:00')).toEqual(['i2', 'i3']);
    expect(edited('after', '2026-12-01T10:03')).toEqual(['i2', 'i3']);
    expect(edited('before', '2026-12-01T10:03')).toEqual(['i1']);
    expect(kept({ property: 'teslim01', condition: 'equals', value: '2026-12-01T07:00' })).toEqual(['i1', 'i3']);
    expect(edited('on_or_before', '2026-12-01T10:05:00.000999+00:00')).toEqual(['i1', 'i2']);
    expect(edited('before', '2026-12-01T10:05:00.123456Z')).toEqual(['i1', 'i2']);
  });

  it('refuses a zone out of range and dates or times that do not exist', () => {
    for (const value of ['2026-12-01T10:00:00+25:00', '2026-02-30T10:00:00Z', '2026-12-01T24:00:00Z', '2026-12-01T10:00:60']) {
      expect(validateQuery(FLAT_SCHEMA, { filter: { timestamp: 'last_edited_time', condition: 'after', value } }), value).toMatchObject({ ok: false, code: 'invalid_filter' });
    }
  });
});

describe('filter groups and validation', () => {
  it('and / or groups combine conditions', () => {
    const f: Filter = {
      or: [
        { and: [{ property: 'oncelik1', condition: 'equals', value: 'opt-yuks' }, { property: 'adet0001', condition: 'greater_than', value: 100 }] },
        { property: 'title', condition: 'equals', value: 'bina' },
      ],
    };
    expect(keep(f)).toEqual([5, 7]);
    expect(keep({ and: [] })).toEqual(ALL);
  });

  it('nested and/or: 3 groups are accepted, 4 → invalid_filter', () => {
    const leaf = { property: 'adet0001', condition: 'greater_than', value: 10 };
    const three = { and: [{ or: [{ and: [leaf] }] }] };
    expect(validateQuery(FLAT_SCHEMA, { filter: three }).ok).toBe(true);
    expect(keep(three)).toEqual([2, 4, 5, 8, 10, 12]);
    expect(refused({ or: [three] })).toEqual({ ok: false, code: 'invalid_filter' });
  });

  it('at most 100 conditions', () => {
    const leaf = { property: 'adet0001', condition: 'is_empty' };
    expect(validateQuery(FLAT_SCHEMA, { filter: { and: Array(100).fill(leaf) } }).ok).toBe(true);
    expect(refused({ and: Array(101).fill(leaf) })).toEqual({ ok: false, code: 'invalid_filter' });
  });

  it('empty groups count toward a group cap: 100,000 of them → invalid_filter', () => {
    expect(refused({ and: Array.from({ length: 100_000 }, () => ({ and: [] })) })).toEqual({ ok: false, code: 'invalid_filter' });
    const groups = (n: number) => ({ and: Array.from({ length: n }, () => ({ or: [] })) });
    // The outer group counts too.
    expect(validateQuery(FLAT_SCHEMA, { filter: groups(MAX_FILTER_GROUPS - 1) }).ok).toBe(true);
    expect(refused(groups(MAX_FILTER_GROUPS))).toEqual({ ok: false, code: 'invalid_filter' });
  });

  it('a condition value longer than the text limit → invalid_filter {property}', () => {
    const long = 'a'.repeat(200_000);
    const bad = { ok: false, code: 'invalid_filter', params: { property: 'title' } };
    expect(refused({ property: 'title', condition: 'does_not_contain', value: long })).toEqual(bad);
    expect(refused({ and: Array(100).fill({ property: 'title', condition: 'does_not_contain', value: long }) })).toEqual(bad);
    expect(refused({ property: 'adetler1', condition: 'is_not_empty', rollup: { quantifier: 'any', condition: 'contains', value: long } })).toEqual({
      ok: false,
      code: 'invalid_filter',
      params: { property: 'adetler1' },
    });
    expect(validateQuery(FLAT_SCHEMA, { filter: { property: 'title', condition: 'contains', value: 'a'.repeat(MAX_TEXT_CHARS) } }).ok).toBe(true);
    expect(refused({ property: 'title', condition: 'contains', value: 'a'.repeat(MAX_TEXT_CHARS + 1) })).toEqual(bad);
  });

  it('with formulaTypes, a formula condition must fit the formula result type', () => {
    const types = new Map<string, FType>([['tutar001', 'number'], ['kod00001', 'text']]);
    const check = (filter: unknown) => validateQuery(FLAT_SCHEMA, { filter }, types);
    const bad = { ok: false, code: 'invalid_filter', params: { property: 'tutar001' } };
    expect(check({ property: 'tutar001', condition: 'this_week' })).toEqual(bad);
    expect(check({ property: 'tutar001', condition: 'equals', value: '4' })).toEqual(bad);
    expect(check({ property: 'tutar001', condition: 'less_than', value: 10 }).ok).toBe(true);
    expect(check({ property: 'kod00001', condition: 'greater_than', value: 1 })).toMatchObject({ ok: false, code: 'invalid_filter' });
    expect(check({ property: 'kod00001', condition: 'starts_with', value: 'c' }).ok).toBe(true);
    // Without the types every family's conditions stay allowed.
    expect(validateQuery(FLAT_SCHEMA, { filter: { property: 'tutar001', condition: 'this_week' } }).ok).toBe(true);
    // A formula missing from the map keeps the union.
    expect(validateQuery(FLAT_SCHEMA, { filter: { property: 'tutar001', condition: 'this_week' } }, new Map()).ok).toBe(true);
  });

  it('unknown property → invalid_filter {property}', () => {
    expect(refused({ property: 'yok', condition: 'is_empty' })).toEqual({ ok: false, code: 'invalid_filter', params: { property: 'yok' } });
  });

  it('a condition or value that does not fit the type → invalid_filter {property}', () => {
    const bad = { ok: false, code: 'invalid_filter', params: { property: 'adet0001' } };
    expect(refused({ property: 'adet0001', condition: 'contains', value: '1' })).toEqual(bad);
    expect(refused({ property: 'adet0001', condition: 'equals', value: '1' })).toEqual(bad);
    expect(refused({ property: 'teslim01', condition: 'equals', value: '2026-13-01' })).toMatchObject({ code: 'invalid_filter' });
    expect(refused({ property: 'teslim01', condition: 'equals', value: { relative: 'next_decade' } })).toMatchObject({ code: 'invalid_filter' });
    expect(refused({ property: 'ekler001', condition: 'contains', value: 'plan' })).toMatchObject({ code: 'invalid_filter' });
    expect(refused({ property: 'onayli01', condition: 'equals', value: 'true' })).toMatchObject({ code: 'invalid_filter' });
    expect(refused({ timestamp: 'created_time', condition: 'contains', value: 'x' })).toEqual({ ok: false, code: 'invalid_filter' });
    expect(refused({ and: 'x' })).toEqual({ ok: false, code: 'invalid_filter' });
  });
});
