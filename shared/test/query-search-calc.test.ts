import { describe, expect, it } from 'vitest';
import type { Computed, PropertyDef, Schema } from '../src/database';
import {
  calculate,
  encodeCursor,
  matchesSearch,
  MAX_GROUPS,
  MAX_PER_GROUP_ROWS,
  pagePerGroup,
  perGroupSize,
  runQuery,
  validateQuery,
  type QueryCtx,
  type QueryOptions,
  type QueryRow,
} from '../src/query';

// In-view search, calculations and group settings (Plan 5 Task 2, F5). Invented data in the shape
// of the worker's view fixtures (worker/test/db-helpers.ts, e2e seedViewsDb): status Durum
// (Başlanmadı, Sürüyor, Tamamlandı, Engelli), multi_select Etiketler, number Sayı, date Tarih,
// rich_text Metin, people Sorumlu, relation Proje, a checkbox, a text formula and a restricted one.

const DB = '7c1e2f30-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const PROJECTS = ['e0000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000002'] as const;
/** A related page the reader cannot see: not in `ctx.titles`. */
const HIDDEN = 'e0000000-0000-4000-8000-0000000000ff';
const DENIZ = { id: 'a1b2c3d4-0000-4000-8000-000000000001', name: 'Deniz Kaya', email: 'deniz@ornek.test' };
const ECE = { id: 'a1b2c3d4-0000-4000-8000-000000000002', name: 'Ece Yıldız', email: 'ece-posta@ornek.test' };
/** An account with no name: never found by its email. */
const ADSIZ = { id: 'a1b2c3d4-0000-4000-8000-000000000003', name: '', email: 'gizlikisi@ornek.test' };

const P = {
  title: { id: 'title', name: 'Ad', type: 'title', config: {} },
  durum: {
    id: 'durum001', name: 'Durum', type: 'status',
    config: {
      options: [
        { id: 'st-basla', name: 'Başlanmadı', color: 'default' },
        { id: 'st-surer', name: 'Sürüyor', color: 'blue' },
        { id: 'st-bitti', name: 'Tamamlandı', color: 'green' },
        { id: 'st-engel', name: 'Engelli', color: 'red' },
      ],
      groups: [
        { id: 'to_do', option_ids: ['st-basla'] },
        { id: 'in_progress', option_ids: ['st-surer', 'st-engel'] },
        { id: 'complete', option_ids: ['st-bitti'] },
      ],
      default: 'st-basla',
    },
  },
  etiketler: {
    id: 'etiket01', name: 'Etiketler', type: 'multi_select',
    config: { options: [{ id: 'tag-tasa', name: 'Tasarım', color: 'purple' }, { id: 'tag-yazi', name: 'Yazılım', color: 'blue' }, { id: 'tag-bos', name: 'Boş etiket', color: 'default' }] },
  },
  sayi: { id: 'sayi0001', name: 'Sayı', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'green', divide_by: 100 } },
  tarih: { id: 'tarih001', name: 'Tarih', type: 'date', config: { date_format: 'full', time_format: '24' } },
  metin: { id: 'metin001', name: 'Metin', type: 'rich_text', config: {} },
  sorumlu: { id: 'sorumlu1', name: 'Sorumlu', type: 'people', config: { limit: null } },
  proje: { id: 'proje001', name: 'Proje', type: 'relation', config: { target: 'f0000000-0000-4000-8000-000000000001', partner: null, limit: null } },
  onay: { id: 'onay0001', name: 'Onay', type: 'checkbox', config: {} },
  kod: { id: 'kod00001', name: 'Kod', type: 'formula', config: { expression: '"Kod " + prop("Ad")' } },
  gizli: { id: 'gizli001', name: 'Gizli formül', type: 'formula', config: { expression: 'prop("Proje").first()' } },
} as const satisfies Record<string, PropertyDef>;

const SCHEMA: Schema = { properties: Object.values(P) as PropertyDef[], sub_items: null };
const ROW_IDS = Array.from({ length: 7 }, (_, i) => `d0000000-0000-4000-8000-00000000000${i + 1}`);
const text = (v: string) => [{ type: 'text', text: v, styles: {} }];
const n = (v: number): Computed => ({ t: 'number', v });
const RESTRICTED: Computed = { t: 'error', code: 'restricted' };

type Spec = { title: string; values?: Record<string, unknown>; computed?: Record<string, Computed> };
const SPECS: Spec[] = [
  {
    title: 'Toplantı notları',
    values: { durum001: 'st-basla', etiket01: ['tag-tasa'], sayi0001: 10, tarih001: { start: '2026-12-01', end: null, tz: null }, metin001: text("İstanbul'da toplantı"), sorumlu1: [DENIZ.id], proje001: [PROJECTS[0], HIDDEN], onay0001: true },
    computed: { kod00001: { t: 'text', v: 'Kod Toplantı notları' }, gizli001: RESTRICTED },
  },
  {
    title: 'Giriş ekranı',
    values: { durum001: 'st-surer', etiket01: ['tag-tasa', 'tag-yazi'], sayi0001: 4, tarih001: { start: '2026-12-05', end: '2026-12-09', tz: null }, sorumlu1: [ECE.id], proje001: [PROJECTS[0]] },
    computed: { kod00001: { t: 'text', v: 'Kod Giriş ekranı' }, gizli001: { t: 'page', v: PROJECTS[0] } },
  },
  {
    title: 'Test planı',
    values: { durum001: 'st-bitti', etiket01: ['tag-yazi'], sayi0001: 7, sorumlu1: [ADSIZ.id], proje001: [PROJECTS[1]], onay0001: false },
    computed: { kod00001: { t: 'text', v: 'Kod Test planı' }, gizli001: { t: 'page', v: PROJECTS[1] } },
  },
  {
    title: 'Yayın',
    values: { durum001: 'st-engel', tarih001: { start: '2026-11-20', end: null, tz: null }, proje001: [HIDDEN], onay0001: true },
    computed: { kod00001: { t: 'text', v: 'Kod Yayın' }, gizli001: RESTRICTED },
  },
  { title: 'Çeviri', values: { durum001: 'st-surer', sayi0001: 1, etiket01: ['tag-tasa'] }, computed: { kod00001: { t: 'text', v: 'Kod Çeviri' } } },
  { title: 'Arşiv', values: { durum001: 'st-bitti' }, computed: { kod00001: { t: 'text', v: 'Kod Arşiv' } } },
  { title: 'Taslak', values: { durum001: 'st-basla', sayi0001: 20 }, computed: { kod00001: { t: 'text', v: 'Kod Taslak' } } },
];
const ROWS: QueryRow[] = SPECS.map((s, i) => ({
  id: ROW_IDS[i]!, title: s.title, position: `a${i}`, created_at: Date.parse('2026-11-01T09:00:00Z') + i * 60_000, created_by: DENIZ.id,
  edited_at: Date.parse('2026-11-02T09:00:00Z'), edited_by: DENIZ.id, unique_num: null, values: s.values ?? {}, computed: s.computed ?? {}, parent_item: null,
}));

/** The DO's account names carry emails too: the search must never read them. */
const ctx = (over: Partial<QueryCtx> = {}): QueryCtx => ({
  now: Date.parse('2026-12-01T09:00:00Z'), tz: 'Europe/Istanbul', week_start: 'monday', locale: 'tr', me: DENIZ.id,
  users: new Map([DENIZ, ECE, ADSIZ].map((u) => [u.id, { name: u.name, email: u.email }])),
  titles: new Map([[PROJECTS[0], 'Kuzey projesi'], [PROJECTS[1], 'Güney projesi']]),
  ...over,
});

function run(q: unknown, opts: QueryOptions = {}) {
  const v = validateQuery(SCHEMA, q);
  if (!v.ok) throw new Error(`query refused: ${JSON.stringify(v)}`);
  return runQuery(SCHEMA, ROWS, v.query, ctx(), opts);
}
const titles = (q: unknown, opts: QueryOptions) => run(q, opts).entries.map((e) => e.row.title);
const found = (q: string) => ROWS.filter((r) => matchesSearch(SCHEMA, r, q, ctx())).map((r) => r.title);

describe('in-view search', () => {
  it('search "istanbul" finds a row whose Metin is "İstanbul\'da toplantı"', () => {
    expect(found('istanbul')).toEqual(['Toplantı notları']);
    expect(found('  İSTANBUL ')).toEqual(['Toplantı notları']);
    expect(titles({}, { search: 'istanbul' })).toEqual(['Toplantı notları']);
    // Blank text matches everything.
    expect(found('   ')).toHaveLength(ROWS.length);
  });

  it('search matches a select option name and a formula result', () => {
    expect(found('yazılım')).toEqual(['Giriş ekranı', 'Test planı']);
    expect(found('surüyor')).toEqual(['Giriş ekranı', 'Çeviri']);
    expect(found('kod arsiv')).toEqual(['Arşiv']);
    // A related page the reader can see by its title, a hidden one never; a restricted value has no text.
    expect(found('güney')).toEqual(['Test planı']);
    expect(found(HIDDEN)).toEqual([]);
  });

  it("search matches a person's name and never their email", () => {
    expect(found('deniz kaya')).toEqual(['Toplantı notları']);
    expect(found('Yıldız')).toEqual(['Giriş ekranı']);
    expect(found('deniz@ornek')).toEqual([]);
    expect(found('ece-posta')).toEqual([]);
    // A person without a name shows no text: their email is never searched.
    expect(found('gizlikisi')).toEqual([]);
  });

  it('search with a filter returns the intersection', () => {
    const filter = { property: P.sayi.id, condition: 'greater_than', value: 5 };
    expect(titles({ filter }, {})).toEqual(['Toplantı notları', 'Test planı', 'Taslak']);
    expect(titles({}, { search: 'kod t' })).toEqual(['Toplantı notları', 'Test planı', 'Taslak']);
    expect(titles({ filter }, { search: 'planı' })).toEqual(['Test planı']);
    expect(titles({ filter }, { search: 'çeviri' })).toEqual([]);
  });
});

describe('calculations', () => {
  const calc = (fn: Parameters<typeof calculate>[0], prop: PropertyDef | 'title', rows = ROWS) => calculate(fn, prop, rows, ctx());

  it('calculate sum, average, median, min, max, range over a number property with an empty value', () => {
    // Sayı: 10, 4, 7, (empty), 1, (empty), 20.
    expect(calc('sum', P.sayi)).toEqual(n(42));
    expect(calc('average', P.sayi)).toEqual(n(8.4));
    expect(calc('median', P.sayi)).toEqual(n(7));
    expect(calc('min', P.sayi)).toEqual(n(1));
    expect(calc('max', P.sayi)).toEqual(n(20));
    expect(calc('range', P.sayi)).toEqual(n(19));
    expect(calc('average', P.sayi, [ROWS[3]!])).toEqual({ t: 'empty' });
  });

  it('count, count_values, unique, empty, not_empty, percent_empty, percent_not_empty', () => {
    expect(calc('count', P.etiketler)).toEqual(n(7));
    // Tasarım ×3, Yazılım ×2 across 4 rows; 3 rows empty.
    expect(calc('count_values', P.etiketler)).toEqual(n(5));
    expect(calc('unique', P.etiketler)).toEqual(n(2));
    expect(calc('empty', P.etiketler)).toEqual(n(3));
    expect(calc('not_empty', P.etiketler)).toEqual(n(4));
    expect(calc('percent_empty', P.etiketler)).toEqual(n(3 / 7));
    expect(calc('percent_not_empty', P.etiketler)).toEqual(n(4 / 7));
    // The title counts as text: the empty title is empty.
    expect(calc('not_empty', 'title', [...ROWS, { ...ROWS[0]!, id: 'x', title: '' }])).toEqual(n(7));
  });

  it('earliest_date, latest_date, date_range', () => {
    expect(calc('earliest_date', P.tarih)).toEqual({ t: 'date', v: { start: '2026-11-20', end: null, tz: null } });
    expect(calc('latest_date', P.tarih)).toEqual({ t: 'date', v: { start: '2026-12-09', end: null, tz: null } });
    expect(calc('date_range', P.tarih)).toEqual(n(19));
  });

  it('checked, unchecked, percent_checked, percent_unchecked', () => {
    expect(calc('checked', P.onay)).toEqual(n(2));
    expect(calc('unchecked', P.onay)).toEqual(n(5));
    expect(calc('percent_checked', P.onay)).toEqual(n(2 / 7));
    expect(calc('percent_unchecked', P.onay)).toEqual(n(5 / 7));
  });

  it('a restricted value counts as empty and a relation counts visible ids only', () => {
    // Gizli formül: restricted on R1 and R4, a page on R2 and R3, nothing on the rest.
    expect(calc('empty', P.gizli)).toEqual(n(5));
    expect(calc('count_values', P.gizli)).toEqual(n(2));
    // Proje: R1 [P0, hidden], R2 [P0], R3 [P1], R4 [hidden]: two visible pages, three visible values; R4 is empty.
    expect(calc('count_values', P.proje)).toEqual(n(3));
    expect(calc('unique', P.proje)).toEqual(n(2));
    expect(calc('not_empty', P.proje)).toEqual(n(3));
  });

  it('per-group calculations under a status group', () => {
    const r = run({ group_by: { property: P.durum.id, by: 'group' } }, { calculations: { [P.sayi.id]: 'sum', title: 'count' } });
    expect(r.calculations).toEqual({ [P.sayi.id]: n(42), title: n(7) });
    expect(r.groups!.map((g) => [g.key, g.count, g.calculations])).toEqual([
      ['to_do', 2, { [P.sayi.id]: n(30), title: n(2) }],
      ['in_progress', 3, { [P.sayi.id]: n(5), title: n(3) }],
      ['complete', 2, { [P.sayi.id]: n(7), title: n(2) }],
    ]);
    // The search narrows the whole set and each group alike.
    const s = run({ group_by: { property: P.durum.id, by: 'group' } }, { search: 'kod t', calculations: { [P.sayi.id]: 'sum' } });
    expect(s.calculations).toEqual({ [P.sayi.id]: n(37) });
    expect(s.groups!.map((g) => [g.key, g.count, g.calculations![P.sayi.id]])).toEqual([['to_do', 2, n(30)], ['in_progress', 0, n(0)], ['complete', 1, n(7)]]);
  });
});

describe('group settings, per-group paging and caps', () => {
  const settings = (over: Partial<NonNullable<QueryOptions['group_settings']>>) => ({ hidden: [], hide_empty: false, sort: 'manual' as const, manual: [], ...over });

  it('group_settings hide a group, hide empty groups and order descending', () => {
    const q = { group_by: { property: P.durum.id } };
    // Status options in group order: Engelli sits in the in-progress group.
    expect(run(q).groups!.map((g) => [g.key, g.count])).toEqual([['st-basla', 2], ['st-surer', 2], ['st-engel', 1], ['st-bitti', 2]]);
    const r = run(q, { group_settings: settings({ hidden: ['st-surer'], hide_empty: true, sort: 'descending' }), search: 'kod t' });
    // Kod T…: Toplantı notları, Test planı, Taslak; Engelli is empty after the search, Sürüyor hidden.
    expect(r.groups!.map((g) => [g.key, g.count])).toEqual([['st-bitti', 1], ['st-basla', 2]]);
    expect(r.entries.map((e) => [e.group, e.row.title])).toEqual([['st-bitti', 'Test planı'], ['st-basla', 'Toplantı notları'], ['st-basla', 'Taslak']]);
    // A hidden group's rows leave with it; manual order lists keys first, the rest after in the engine's order.
    const m = run(q, { group_settings: settings({ hidden: ['st-basla'], manual: ['st-engel', 'st-bitti'] }) });
    expect(m.groups!.map((g) => g.key)).toEqual(['st-engel', 'st-bitti', 'st-surer']);
    expect(m.entries.every((e) => e.group !== 'st-basla')).toBe(true);
    // The empty group stays last when descending.
    const tags = run({ group_by: { property: P.etiketler.id } }, { group_settings: settings({ sort: 'descending' }) });
    expect(tags.groups!.map((g) => g.key)).toEqual(['tag-bos', 'tag-yazi', 'tag-tasa', '']);
  });

  it('whole-set calculations leave out the rows of hidden groups, as the entries do (final review M3)', () => {
    const q = { group_by: { property: P.durum.id } };
    const all = run(q, { calculations: { title: 'count', [P.sayi.id]: 'sum' } });
    const hid = run(q, { calculations: { title: 'count', [P.sayi.id]: 'sum' }, group_settings: settings({ hidden: ['st-basla'] }) });
    // Başlanmadı holds Toplantı notları (10) and Taslak (20).
    expect(all.calculations![P.sayi.id]).toEqual(n(42));
    expect(hid.calculations![P.sayi.id]).toEqual(n(12));
    expect(hid.calculations!.title).toEqual(n(new Set(hid.entries.map((e) => e.row.id)).size));
    // A multi-group row counts once while one of its groups is shown.
    const tags = run({ group_by: { property: P.etiketler.id } }, { calculations: { title: 'count' }, group_settings: settings({ hidden: ['tag-tasa'] }) });
    expect(tags.calculations!.title).toEqual(n(new Set(tags.entries.map((e) => e.row.id)).size));
  });

  it("per_group 2 returns two rows per group with each group's next_cursor", () => {
    const r = run({ group_by: { property: P.durum.id, by: 'group' } });
    const paged = pagePerGroup(r, 2, (key, offset) => encodeCursor(DB, offset, 9, key));
    expect(paged.entries.map((e) => [e.group, e.row.title])).toEqual([
      ['to_do', 'Toplantı notları'], ['to_do', 'Taslak'],
      ['in_progress', 'Giriş ekranı'], ['in_progress', 'Yayın'],
      ['complete', 'Test planı'], ['complete', 'Arşiv'],
    ]);
    expect(paged.groups.map((g) => [g.key, g.count, g.next_cursor])).toEqual([
      ['to_do', 2, null],
      ['in_progress', 3, encodeCursor(DB, 2, 9, 'in_progress')],
      ['complete', 2, null],
    ]);
    expect(JSON.parse(atob(paged.groups[1]!.next_cursor!.replace(/-/g, '+').replace(/_/g, '/')))).toEqual({ d: DB, o: 2, v: 9, g: 'in_progress' });
  });

  it('per_group answers at most MAX_PER_GROUP_ROWS entries: the per-group size shrinks with the number of groups (P5-R84)', () => {
    // 300 groups (exact titles), 2 rows each: per_group 100 would answer 600 entries.
    const many: QueryRow[] = [];
    for (let i = 0; i < 600; i++) many.push({ ...ROWS[0]!, id: `r-${i}`, title: `Kart ${String(i % 300).padStart(3, '0')}`, values: {}, computed: {} });
    const v = validateQuery(SCHEMA, { group_by: { property: 'title', by: 'exact' } });
    if (!v.ok) throw new Error(JSON.stringify(v));
    const r = runQuery(SCHEMA, many, v.query, ctx(), { max_groups: MAX_GROUPS });
    expect(r.groups).toHaveLength(MAX_GROUPS);
    expect(r.groups_truncated).toBe(true);
    expect(r.groups_total).toBe(300);
    const paged = pagePerGroup(r, 100, (key, offset) => `${key}@${offset}`);
    expect(paged.entries.length).toBeLessThanOrEqual(MAX_PER_GROUP_ROWS);
    expect(perGroupSize(100, MAX_GROUPS)).toBe(2);
    // Each group still pages on from where its first rows stop.
    expect(paged.groups.every((g) => g.next_cursor === null)).toBe(true);
    const fewer = pagePerGroup(r, 1, (key, offset) => `${key}@${offset}`);
    expect(fewer.entries).toHaveLength(MAX_GROUPS);
    expect(fewer.groups[0]!.next_cursor).toBe(`${fewer.groups[0]!.key}@1`);
    // Few groups keep the asked size.
    expect(perGroupSize(25, 4)).toBe(25);
    expect(perGroupSize(100, 7)).toBe(71);
  });

  it('max_groups 3 truncates and sets groups_truncated', () => {
    const q = { group_by: { property: P.durum.id } };
    const r = run(q, { max_groups: 3 });
    expect(r.groups!.map((g) => g.key)).toEqual(['st-basla', 'st-surer', 'st-engel']);
    expect(r.groups_truncated).toBe(true);
    expect(r.entries.some((e) => e.group === 'st-bitti')).toBe(false);
    // Hidden and empty groups do not count toward the cap.
    const fits = run(q, { max_groups: 3, group_settings: settings({ hidden: ['st-surer'] }) });
    expect(fits.groups!.map((g) => g.key)).toEqual(['st-basla', 'st-engel', 'st-bitti']);
    expect(fits.groups_truncated).toBeUndefined();
    expect(run(q, { max_groups: 4 }).groups_truncated).toBeUndefined();
    // Sub-groups have their own cap.
    const sub = run({ group_by: { property: P.durum.id, by: 'group' }, sub_group_by: { property: P.etiketler.id } }, { max_sub_groups: 2 });
    expect(sub.sub_groups!.map((g) => g.key)).toEqual(['tag-tasa', 'tag-yazi']);
    expect(sub.sub_groups_truncated).toBe(true);
    expect(sub.sub_groups_total).toBe(4);
    // A cap that cuts nothing gives what no cap gives (P5-R85 defaults stay cheap).
    expect(run(q, { max_groups: 1000, max_sub_groups: 50 })).toEqual(run(q));
  });
});

describe('chart cells (Plan 5 Task 7)', () => {
  const q = { group_by: { property: P.durum.id, by: 'group' }, sub_group_by: { property: P.etiketler.id } };
  const cellsOf = (r: ReturnType<typeof run>) => r.groups!.map((g) => [g.key, g.cells?.map((c) => [c.key, c.count, c.calculations?.[P.sayi.id]])]);

  it('cells hold the count and calculations of each (group, sub-group) pair, in sub-group order', () => {
    const r = run(q, { cells: true, calculations: { [P.sayi.id]: 'sum' } });
    expect(cellsOf(r)).toEqual([
      ['to_do', [['tag-tasa', 1, n(10)], ['', 1, n(20)]]],
      ['in_progress', [['tag-tasa', 2, n(5)], ['tag-yazi', 1, n(4)], ['', 1, n(0)]]],
      ['complete', [['tag-yazi', 1, n(7)], ['', 1, n(0)]]],
    ]);
    // Without the option, or without a sub-group, no cells.
    expect(run(q, { calculations: { [P.sayi.id]: 'sum' } }).groups!.every((g) => g.cells === undefined)).toBe(true);
    expect(run({ group_by: q.group_by }, { cells: true }).groups!.every((g) => g.cells === undefined)).toBe(true);
  });

  it('cells follow the sub-group cap and settings: a cut or hidden sub-group has no cell', () => {
    const settings = { hidden: ['tag-yazi'], hide_empty: false, sort: 'manual' as const, manual: [] };
    const r = run(q, { cells: true, max_sub_groups: 1, sub_group_settings: settings });
    expect(r.sub_groups!.map((g) => g.key)).toEqual(['tag-tasa']);
    expect(cellsOf(r)).toEqual([
      ['to_do', [['tag-tasa', 1, undefined]]],
      ['in_progress', [['tag-tasa', 2, undefined]]],
      ['complete', []],
    ]);
  });
});

describe('calculations on a number rollup (Task 7 review M9)', () => {
  it('sum and average read the rollup results; a restricted one counts as empty', () => {
    const toplam = { id: 'toplam01', name: 'Toplam', type: 'rollup', config: { relation: P.proje.id, target: 'title', function: 'count' } } as PropertyDef;
    const rows = ROWS.slice(0, 3).map((r, i) => ({ ...r, computed: { ...r.computed, toplam01: i === 2 ? RESTRICTED : n(i + 2) } }));
    expect(calculate('sum', toplam, rows, ctx())).toEqual(n(5));
    expect(calculate('average', toplam, rows, ctx())).toEqual(n(2.5));
    expect(calculate('empty', toplam, rows, ctx())).toEqual(n(1));
  });
});

describe("status columns count per group, as Notion's (Plan 5 Task 5, P5-R49 carry)", () => {
  it('count_per_group and percent_per_group under a status column count each status group of the kept rows', () => {
    const r = run({}, { calculations: { [P.durum.id]: 'count_per_group' } });
    expect(r.calculations![P.durum.id]).toEqual({ t: 'groups', v: [{ key: 'to_do', n: 2 }, { key: 'in_progress', n: 3 }, { key: 'complete', n: 2 }] });
    const p = run({ filter: { property: P.sayi.id, condition: 'is_not_empty' } }, { calculations: { [P.durum.id]: 'percent_per_group' } });
    // Kept: Toplantı (to_do), Giriş (in_progress), Test (complete), Çeviri (in_progress), Taslak (to_do).
    expect(p.calculations![P.durum.id]).toEqual({ t: 'groups', v: [{ key: 'to_do', n: 0.4 }, { key: 'in_progress', n: 0.4 }, { key: 'complete', n: 0.2 }] });
  });
});

describe('calculations on date and list rollups (Task 5 review I3)', () => {
  it('count_values and unique read a list rollup; earliest_date and date_range a date rollup', () => {
    const liste = { id: 'liste001', name: 'Liste', type: 'rollup', config: { relation: P.proje.id, target: 'title', function: 'show_original' } } as PropertyDef;
    const enson = { id: 'enson001', name: 'En son', type: 'rollup', config: { relation: P.proje.id, target: 'title', function: 'latest_date' } } as PropertyDef;
    const list = (...v: string[]): Computed => ({ t: 'list', v: v.map((x) => ({ t: 'text', v: x })) }) as Computed;
    const date = (d: string): Computed => ({ t: 'date', v: { start: d, end: null, tz: null } }) as Computed;
    const rows = ROWS.slice(0, 3).map((r, i) => ({
      ...r,
      computed: { ...r.computed, liste001: [list('A', 'B'), list(), list('A')][i]!, enson001: [date('2026-12-01'), date('2026-12-05'), { t: 'empty' } as Computed][i]! },
    }));
    expect(calculate('count_values', liste, rows, ctx())).toEqual(n(3));
    expect(calculate('not_empty', liste, rows, ctx())).toEqual(n(2));
    expect(calculate('unique', liste, rows, ctx())).toEqual(n(2));
    expect(calculate('earliest_date', enson, rows, ctx())).toMatchObject({ t: 'date' });
    expect(calculate('date_range', enson, rows, ctx())).toEqual(n(4));
    expect(calculate('empty', enson, rows, ctx())).toEqual(n(1));
  });
});

describe('sub-items off: top-level rows only (Task 5 review M9)', () => {
  it('top_level keeps the top-level rows that pass; sub-items and context ancestors leave, and calculations count what is shown', async () => {
    const { TREE_SCHEMA, QUERY_ROWS, qctx, nums } = await import('./fixtures/query-rows');
    const v = validateQuery(TREE_SCHEMA, {});
    if (!v.ok) throw new Error('refused');
    const all = runQuery(TREE_SCHEMA, QUERY_ROWS, v.query, qctx(), { calculations: { title: 'count' } });
    const top = runQuery(TREE_SCHEMA, QUERY_ROWS, v.query, qctx(), { top_level: true, calculations: { title: 'count' } });
    // Tree: R1 → R2, R3; R3 → R4; R5 → R6 (fixtures/query-rows.ts).
    expect(nums(top.entries.map((e) => e.row))).toEqual([5, 7, 1, 8, 9, 10, 12, 11]);
    expect(top.calculations).toEqual({ title: n(8) });
    expect(all.calculations).toEqual({ title: n(12) });
    const filtered = validateQuery(TREE_SCHEMA, { filter: { property: 'adet0001', condition: 'greater_than', value: 10 } });
    if (!filtered.ok) throw new Error('refused');
    // R1 shows only as R2's ancestor (context): off, it is not drawn.
    expect(nums(runQuery(TREE_SCHEMA, QUERY_ROWS, filtered.query, qctx(), { top_level: true }).entries.map((e) => e.row))).toEqual([5, 8, 10, 12]);
  });
});
