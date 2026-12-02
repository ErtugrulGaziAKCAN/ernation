import { describe, expect, it } from 'vitest';
import type { FType, PropertyDef, Schema } from '../src/database';
import {
  applyViewOps,
  defaultView,
  EMBEDDED_LOAD_LIMIT,
  embeddedView,
  hiddenPageIds,
  isHiddenValue,
  maskHiddenIds,
  MAX_VIEWS,
  MAX_VIEWS_BYTES,
  normalizeStoredViews,
  normalizeView,
  pruneViews,
  type FullView,
  type ViewOp,
  viewsBytes,
} from '../src/views';
import { validateQuery } from '../src/query';

// Database views (Plan 5 Task 1): the view model, its defaults, validation, the view operations,
// pruning after a schema change and the masking of page ids a reader cannot see.

const TARGET = '6b0c5a4e-1f2d-4c3b-9a8e-7d6c5b4a3f21';
const dateCfg = { date_format: 'full', time_format: '24' } as const;
const PROPS: PropertyDef[] = [
  { id: 'title', name: 'Ad', type: 'title', config: {} },
  { id: 'etiket', name: 'Etiket', type: 'select', config: { options: [{ id: 'opt1', name: 'Kırmızı', color: 'red' }, { id: 'opt2', name: 'Mavi', color: 'blue' }] } },
  {
    id: 'durum', name: 'Durum', type: 'status',
    config: {
      options: [{ id: 'st1', name: 'Başlanmadı', color: 'default' }, { id: 'st2', name: 'Tamamlandı', color: 'green' }],
      groups: [{ id: 'to_do', option_ids: ['st1'] }, { id: 'in_progress', option_ids: [] }, { id: 'complete', option_ids: ['st2'] }],
      default: 'st1',
    },
  },
  { id: 'sayi', name: 'Sayı', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'default', divide_by: 100 } },
  { id: 'metin', name: 'Metin', type: 'rich_text', config: {} },
  { id: 'tarih', name: 'Tarih', type: 'date', config: dateCfg },
  { id: 'dosya', name: 'Dosya', type: 'files', config: {} },
  { id: 'onay', name: 'Onay', type: 'checkbox', config: {} },
  { id: 'proje', name: 'Proje', type: 'relation', config: { target: TARGET, partner: null, limit: null } },
  { id: 'carpim', name: 'Çarpım', type: 'formula', config: { expression: 'prop("Sayı") * 2' } },
  { id: 'yazi', name: 'Yazı', type: 'formula', config: { expression: 'prop("Metin")' } },
  { id: 'gun', name: 'Gün', type: 'formula', config: { expression: 'prop("Tarih")' } },
  { id: 'toplam', name: 'Toplam', type: 'rollup', config: { relation: 'proje', target: 'title', function: 'count' } },
  { id: 'acilis', name: 'Açılış', type: 'created_time', config: dateCfg },
];
const SCHEMA: Schema = { properties: PROPS, sub_items: null };
const TYPES: ReadonlyMap<string, FType> = new Map<string, FType>([['carpim', 'number'], ['yazi', 'text'], ['gun', 'date']]);
const NO_DATES: Schema = { properties: PROPS.filter((p) => p.type !== 'date' && p.id !== 'gun' && p.type !== 'created_time'), sub_items: null };

/** A view as Plan 4 stored it (schema-ops' old zero-argument defaultView). */
const plan4View = (over: Record<string, unknown> = {}) => ({
  id: 'v-plan4', name: '', type: 'table', filter: null, sorts: [], group_by: null, sub_group_by: null, sub_items: 'parents_and_children',
  hidden: [], widths: {}, order: [], open_in: 'side', calculations: {}, ...over,
});
const GROUP_DEFAULTS = { hidden: [], hide_empty: false, sort: 'manual', manual: [], colored: true };

function normalized(input: unknown, schema: Schema = SCHEMA): FullView {
  const r = normalizeView(schema, input, TYPES);
  if (!r.ok) throw new Error(`refused: ${JSON.stringify(r)}`);
  return r.view;
}
let n = 0;
const newId = () => `v-new-${++n}`;
function applied(views: FullView[], ops: ViewOp[]): FullView[] {
  const r = applyViewOps(SCHEMA, views, ops, newId, TYPES);
  if (!r.ok) throw new Error(`refused: ${JSON.stringify(r)}`);
  return r.views;
}
const table = (id: string, name = '') => defaultView('table', SCHEMA, { id, name });

describe('normalizeView', () => {
  it('a Plan 4 view normalizes to a FullView with every default', () => {
    expect(normalized(plan4View())).toEqual({
      ...plan4View(),
      icon: null,
      load_limit: null,
      group_settings: GROUP_DEFAULTS,
      sub_group_settings: GROUP_DEFAULTS,
      table: { wrap: false, vertical_lines: true, frozen: 1, sub_items: 'nested', wrapped: [] },
      board: { preview: 'cover', files_property: null, size: 'medium', fit_image: false, column_calc: { fn: 'count', property: 'title' } },
      gallery: { preview: 'content', files_property: null, size: 'medium', fit_image: false, show_title: true },
      calendar: { date_property: 'tarih', mode: 'month', show_weekends: true },
      chart: null,
      form: null,
      default_template: null,
    });
  });

  it('a calendar date_property naming a text property → invalid_view {field: "calendar"}', () => {
    expect(normalizeView(SCHEMA, plan4View({ calendar: { date_property: 'metin', mode: 'month', show_weekends: true } }), TYPES))
      .toEqual({ ok: false, code: 'invalid_view', params: { field: 'calendar' } });
    // Date-like: a date, a created or edited time, a formula with a date result.
    for (const id of ['tarih', 'acilis', 'gun']) expect(normalized(plan4View({ calendar: { date_property: id } })).calendar.date_property).toBe(id);
    expect(normalizeView(SCHEMA, plan4View({ calendar: { date_property: 'carpim' } }), TYPES)).toMatchObject({ ok: false, params: { field: 'calendar' } });
  });

  it('a Plan 4 view with calculations {Sayı: "sum"} keeps them typed; {Sayı: "bogus"} drops that entry', () => {
    expect(normalized(plan4View({ calculations: { sayi: 'sum', title: 'count_values' } })).calculations).toEqual({ sayi: 'sum', title: 'count_values' });
    expect(normalized(plan4View({ calculations: { sayi: 'bogus', title: 'count' } })).calculations).toEqual({ title: 'count' });
    // List rollup functions are no calculations, and a function must fit the property's type (a status column's per-group counts: views-calc.test.ts).
    expect(normalized(plan4View({ calculations: { sayi: 'show_original', title: 'sum', durum: 'count_per_group', tarih: 'earliest_date' } })).calculations)
      .toEqual({ durum: 'count_per_group', tarih: 'earliest_date' });
  });

  it('sum on a formula with a number result is kept; on a formula with a text result it is dropped', () => {
    expect(normalized(plan4View({ calculations: { carpim: 'sum', yazi: 'sum' } })).calculations).toEqual({ carpim: 'sum' });
    expect(normalized(plan4View({ calculations: { gun: 'latest_date', yazi: 'count_values' } })).calculations).toEqual({ gun: 'latest_date', yazi: 'count_values' });
    // A rollup with a number result takes number functions (a chart's y, Task 7 review M9); a list rollup none.
    const liste: PropertyDef = { id: 'liste', name: 'Liste', type: 'rollup', config: { relation: 'proje', target: 'title', function: 'show_original' } } as PropertyDef;
    const withList: Schema = { properties: [...PROPS, liste], sub_items: null };
    expect(normalized(plan4View({ calculations: { toplam: 'sum', liste: 'sum' } }), withList).calculations).toEqual({ toplam: 'sum' });
    // A list rollup's column takes the generic functions (Task 5 review I3; views-calc.test.ts).
    expect(normalized(plan4View({ calculations: { liste: 'count' } }), withList).calculations).toEqual({ liste: 'count' });
  });

  it('a filter on an unknown property → invalid_view {field: "filter"}', () => {
    expect(normalizeView(SCHEMA, plan4View({ filter: { property: 'yok', condition: 'is_empty' } }), TYPES))
      .toEqual({ ok: false, code: 'invalid_view', params: { field: 'filter' } });
    expect(normalizeView(SCHEMA, plan4View({ sorts: [{ property: 'yok', direction: 'ascending' }] }), TYPES)).toMatchObject({ ok: false, params: { field: 'sorts' } });
    expect(normalizeView(SCHEMA, plan4View({ group_by: { property: 'dosya' } }), TYPES)).toMatchObject({ ok: false, params: { field: 'group_by' } });
    // A formula condition is checked against the formula's result type.
    expect(normalizeView(SCHEMA, plan4View({ filter: { property: 'yazi', condition: 'greater_than', value: 3 } }), TYPES)).toMatchObject({ ok: false, params: { field: 'filter' } });
    expect(normalized(plan4View({ filter: { property: 'carpim', condition: 'greater_than', value: 3 } })).filter).toEqual({ property: 'carpim', condition: 'greater_than', value: 3 });
  });

  it('drops hidden, order and widths entries of unknown properties; widths stay within 32–2000 px', () => {
    const v = normalized(plan4View({ hidden: ['sayi', 'yok'], order: ['yok', 'tarih', 'title'], widths: { sayi: 120, yok: 90 } }));
    expect([v.hidden, v.order, v.widths]).toEqual([['sayi'], ['tarih', 'title'], { sayi: 120 }]);
    for (const w of [31, 2001, 'geniş']) expect(normalizeView(SCHEMA, plan4View({ widths: { sayi: w } }), TYPES)).toMatchObject({ ok: false, params: { field: 'widths' } });
    expect(normalizeView(SCHEMA, plan4View({ type: 'timeline' }), TYPES)).toMatchObject({ ok: false, params: { field: 'type' } });
    expect(normalizeView(SCHEMA, plan4View({ load_limit: 30 }), TYPES)).toMatchObject({ ok: false, params: { field: 'load_limit' } });
    expect(normalizeView(SCHEMA, plan4View({ board: { files_property: 'metin' } }), TYPES)).toMatchObject({ ok: false, params: { field: 'board' } });
    expect(normalized(plan4View({ board: { files_property: 'dosya', size: 'large' } })).board).toMatchObject({ files_property: 'dosya', size: 'large', preview: 'cover' });
  });

  it('a show_if pointing at a later question → invalid_view {field: "form"}', () => {
    const q = (property: string, show_if: unknown = null) => ({ property, label: null, description: null, required: false, show_if });
    const form = (questions: unknown[]) => plan4View({ type: 'form', form: { title: 'Başvuru', description: '', questions, submit_label: null, confirmation: null } });
    expect(normalizeView(SCHEMA, form([q('title', { property: 'etiket', any_of: ['opt1'] }), q('etiket')]), TYPES))
      .toEqual({ ok: false, code: 'invalid_view', params: { field: 'form' } });
    // An earlier select (option ids) or checkbox ("true"/"false") question is fine; a text one is not.
    const ok = normalized(form([q('etiket'), q('onay'), q('title', { property: 'etiket', any_of: ['opt2'] }), q('sayi', { property: 'onay', any_of: ['true'] })]));
    expect(ok.form!.questions.map((x) => x.show_if)).toEqual([null, null, { property: 'etiket', any_of: ['opt2'] }, { property: 'onay', any_of: ['true'] }]);
    expect(normalizeView(SCHEMA, form([q('metin'), q('title', { property: 'metin', any_of: ['x'] })]), TYPES)).toMatchObject({ ok: false, params: { field: 'form' } });
  });
});

describe('defaultView', () => {
  it('defaultView table has sub_items parents_and_children', () => {
    const v = table('v1');
    expect(v).toMatchObject({ id: 'v1', name: '', type: 'table', sub_items: 'parents_and_children', open_in: 'side', group_by: null, chart: null, form: null });
    expect(normalized(v)).toEqual(v);
  });

  it('defaultView board groups by the status property', () => {
    // The status comes after a select in the schema: a status wins.
    expect(defaultView('board', SCHEMA, { id: 'b', name: 'Pano' }).group_by).toEqual({ property: 'durum' });
    const noStatus: Schema = { properties: PROPS.filter((p) => p.type !== 'status'), sub_items: null };
    expect(defaultView('board', noStatus, { id: 'b', name: 'Pano' }).group_by).toEqual({ property: 'etiket' });
    expect(defaultView('board', { properties: [PROPS[0]!], sub_items: null }, { id: 'b', name: 'Pano' }).group_by).toBeNull();
    expect(defaultView('chart', SCHEMA, { id: 'c', name: 'Grafik' })).toMatchObject({
      group_by: { property: 'durum' },
      chart: { kind: 'bar_v', y: { fn: 'count', property: 'title' }, colors: 'auto', title: null, data_labels: false, hide_empty: true, legend: true },
      // A chart hides empty groups through its group settings: the server drops them before the 200-group cap (Task 7 review M1).
      group_settings: { hide_empty: true },
      sub_group_settings: { hide_empty: true },
    });
    expect(defaultView('board', SCHEMA, { id: 'b', name: 'Pano' }).group_settings.hide_empty).toBe(false);
  });

  it('defaultView gallery hides every property but the title', () => {
    const v = defaultView('gallery', SCHEMA, { id: 'g', name: 'Galeri' });
    expect(v.hidden).toEqual(PROPS.filter((p) => p.id !== 'title').map((p) => p.id));
    expect(normalized(v)).toEqual(v);
  });

  it('defaultView calendar picks the first date property, and null without one', () => {
    expect(defaultView('calendar', SCHEMA, { id: 'k', name: 'Takvim' }).calendar).toEqual({ date_property: 'tarih', mode: 'month', show_weekends: true });
    expect(defaultView('calendar', NO_DATES, { id: 'k', name: 'Takvim' }).calendar.date_property).toBeNull();
  });

  it('defaultView form asks every writable property and skips formula, rollup and created_time', () => {
    const v = defaultView('form', SCHEMA, { id: 'f', name: 'Form' });
    expect(v.form!.questions.map((q) => q.property)).toEqual(['title', 'etiket', 'durum', 'sayi', 'metin', 'tarih', 'dosya', 'onay', 'proje']);
    expect(v.form!.questions.every((q) => !q.required && q.show_if === null && q.label === null)).toBe(true);
    expect(normalized(v)).toEqual(v);
  });
});

describe('applyViewOps', () => {
  it('update replaces only the patched fields', () => {
    const base = normalized(plan4View({ sorts: [{ property: 'sayi', direction: 'descending' }], hidden: ['metin'] }));
    const [v] = applied([base], [{ op: 'update', id: base.id, patch: { name: 'Yüksekler', table: { wrap: true, vertical_lines: false, frozen: 2 } } }]);
    expect(v).toEqual({ ...base, name: 'Yüksekler', table: { wrap: true, vertical_lines: false, frozen: 2, sub_items: 'nested', wrapped: [] } });
    // A patch is validated as a whole view; the id stays.
    expect(applyViewOps(SCHEMA, [base], [{ op: 'update', id: base.id, patch: { filter: { property: 'yok', condition: 'is_empty' } as never } }], newId, TYPES))
      .toEqual({ ok: false, code: 'invalid_view', params: { field: 'filter' } });
    expect(applyViewOps(SCHEMA, [base], [{ op: 'update', id: 'yok', patch: { name: 'x' } }], newId, TYPES)).toEqual({ ok: false, code: 'view_not_found' });
  });

  it('duplicate puts the copy right after the original with a new id', () => {
    const views = [table('a', 'A'), table('b', 'B')];
    const out = applied(views, [{ op: 'duplicate', id: 'a', name: 'A kopya' }]);
    expect(out.map((v) => v.name)).toEqual(['A', 'A kopya', 'B']);
    expect(out[1]!.id).not.toBe('a');
    expect({ ...out[1]!, id: 'a', name: 'A' }).toEqual(views[0]);
  });

  it('move with after null puts the view first', () => {
    const views = [table('a'), table('b'), table('c')];
    expect(applied(views, [{ op: 'move', id: 'c', after: null }]).map((v) => v.id)).toEqual(['c', 'a', 'b']);
    expect(applied(views, [{ op: 'move', id: 'a', after: 'b' }]).map((v) => v.id)).toEqual(['b', 'a', 'c']);
    // An add lands at the end, after a view, or first.
    const added = applied(views, [{ op: 'add', view: { type: 'board', name: 'Pano' }, after: 'a' }, { op: 'add', view: { type: 'list', name: 'Liste' } }]);
    expect(added.map((v) => v.name)).toEqual(['', 'Pano', '', '', 'Liste']);
    expect(added[1]).toMatchObject({ type: 'board', group_by: { property: 'durum' } });
  });

  it('deleting the last view → last_view', () => {
    expect(applyViewOps(SCHEMA, [table('a')], [{ op: 'delete', id: 'a' }], newId, TYPES)).toEqual({ ok: false, code: 'last_view' });
    expect(applied([table('a'), table('b')], [{ op: 'delete', id: 'a' }]).map((v) => v.id)).toEqual(['b']);
  });

  it('the 101st view → view_limit {max: 100}', () => {
    const views = Array.from({ length: MAX_VIEWS - 1 }, (_, i) => table(`v${i}`));
    expect(applied(views, [{ op: 'add', view: { type: 'table', name: 'Yüzüncü' } }])).toHaveLength(100);
    expect(applyViewOps(SCHEMA, views, [{ op: 'add', view: { type: 'table', name: '100' } }, { op: 'duplicate', id: 'v0', name: '101' }], newId, TYPES))
      .toEqual({ ok: false, code: 'view_limit', params: { max: 100 } });
  });

  it('a set over 256 KB → views_too_large', () => {
    const big = { property: 'metin', condition: 'contains', value: 'ş'.repeat(10_000) } as const;
    const adds: ViewOp[] = Array.from({ length: 14 }, (_, i) => ({ op: 'add', view: { type: 'table', name: `Büyük ${i}`, filter: big } }));
    expect(applyViewOps(SCHEMA, [table('a')], adds, newId, TYPES)).toEqual({ ok: false, code: 'views_too_large' });
    expect(applied([table('a')], adds.slice(0, 10))).toHaveLength(11);
  });
});

describe('pruneViews', () => {
  const form = (questions: string[]) => ({ title: 'F', description: '', questions: questions.map((property) => ({ property, label: null, description: null, required: false, show_if: null })), submit_label: null, confirmation: null });

  it('pruneViews drops a deleted property from hidden, order, widths, calculations and questions', () => {
    const v = normalized(plan4View({ type: 'form', hidden: ['sayi', 'metin'], order: ['sayi', 'title'], widths: { sayi: 90, title: 300 }, calculations: { sayi: 'sum', title: 'count' }, form: form(['title', 'sayi']) }));
    const without: Schema = { properties: PROPS.filter((p) => p.id !== 'sayi'), sub_items: null };
    const [out] = pruneViews(without, [v], { changed: new Set(['sayi']), formulaTypes: TYPES });
    expect(out).toMatchObject({ hidden: ['metin'], order: ['title'], widths: { title: 300 }, calculations: { title: 'count' } });
    expect(out!.form!.questions.map((q) => q.property)).toEqual(['title']);
  });

  it('pruneViews leaves views that name no changed property untouched', () => {
    const a = normalized(plan4View({ id: 'a', hidden: ['metin'], sorts: [{ property: 'tarih', direction: 'ascending' }] }));
    const b = normalized(plan4View({ id: 'b', calculations: { sayi: 'sum' } }));
    const out = pruneViews(SCHEMA, [a, b], { changed: new Set(['sayi']), formulaTypes: TYPES });
    expect(out[0]).toBe(a);
    expect(out[1]).toEqual(b);
  });

  it('pruneViews keeps a valid filter on a formula with a date result', () => {
    const v = normalized(plan4View({ filter: { and: [{ property: 'gun', condition: 'before', value: '2026-01-01' }, { property: 'sayi', condition: 'greater_than', value: 2 }] } }));
    // Sayı became text: its number condition goes, the date formula's condition stays.
    const retyped: Schema = { properties: PROPS.map((p) => (p.id === 'sayi' ? { id: 'sayi', name: 'Sayı', type: 'rich_text', config: {} } : p)), sub_items: null };
    const [out] = pruneViews(retyped, [v], { changed: new Set(['sayi']), formulaTypes: TYPES });
    expect(out!.filter).toEqual({ and: [{ property: 'gun', condition: 'before', value: '2026-01-01' }] });
  });
});

describe('hidden page ids', () => {
  it('maskHiddenIds turns a relation condition value into a numbered { $hidden } placeholder and drops a hidden group key', () => {
    const H = '0f9e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f';
    const V = '1a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d';
    const PERSON = '2b3c4d5e-6f7a-4b2c-8d3e-4f5a6b7c8d9e';
    const v = normalized(plan4View({
      type: 'board',
      filter: { or: [{ property: 'proje', condition: 'contains', value: H }, { property: 'proje', condition: 'contains', value: V }] },
      group_by: { property: 'proje' },
      group_settings: { hidden: [H], hide_empty: false, sort: 'manual', manual: [V, H], colored: true },
    }));
    const people = normalized(plan4View({ id: 'p', filter: { property: 'title', condition: 'equals', value: PERSON } }));
    // Every id-shaped value counts, whatever the property's type (P5-R43): the reader's own rule (a page they see, a person they may list) decides.
    expect(hiddenPageIds([v, people]).sort()).toEqual([H, V, PERSON].sort());
    const [out, same] = maskHiddenIds([v, people], new Set([H]));
    expect(out!.filter).toEqual({ or: [{ property: 'proje', condition: 'contains', value: { $hidden: 0 } }, { property: 'proje', condition: 'contains', value: V }] });
    expect(out!.group_settings).toEqual({ hidden: [], hide_empty: false, sort: 'manual', manual: [V], colored: true });
    expect(same).toBe(people);
    expect(JSON.stringify(out)).not.toContain(H);
  });
});

describe('fix round 1: page-valued formulas and rollups, kept hidden ids, stored-set repair', () => {
  const H = '0f9e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f';
  const H2 = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
  const A = '1a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d';
  const B = '4d5e6f7a-8b9c-4d0e-8f1a-2b3c4d5e6f7a';
  const PAGES: Schema = {
    properties: [
      ...PROPS,
      { id: 'sayfa', name: 'Sayfalar', type: 'formula', config: { expression: 'prop("Proje")' } },
      { id: 'kisi', name: 'Kişi', type: 'formula', config: { expression: 'prop("Ad")' } },
      { id: 'liste', name: 'Liste', type: 'rollup', config: { relation: 'proje', target: 'title', function: 'show_original' } },
    ],
    sub_items: null,
  };
  const PTYPES: ReadonlyMap<string, FType> = new Map<string, FType>([...TYPES, ['sayfa', { list: { page: TARGET } }], ['kisi', 'text']]);
  const norm = (input: unknown) => {
    const r = normalizeView(PAGES, input, PTYPES);
    if (!r.ok) throw new Error(`refused: ${JSON.stringify(r)}`);
    return r.view;
  };

  it('hiddenPageIds counts a page-valued formula, a list rollup quantifier and a formula-grouped board; maskHiddenIds masks them', () => {
    const v = norm(plan4View({
      type: 'board',
      filter: { and: [
        { property: 'sayfa', condition: 'contains', value: H },
        { property: 'liste', condition: 'contains', rollup: { quantifier: 'any', condition: 'equals', value: H2 } },
        { property: 'kisi', condition: 'equals', value: A },
      ] },
      group_by: { property: 'sayfa' },
      group_settings: { hidden: [H], hide_empty: false, sort: 'manual', manual: [A, H], colored: true },
    }));
    expect(hiddenPageIds([v]).sort()).toEqual([A, H, H2].sort());
    const [out] = maskHiddenIds([v], new Set([H, H2]));
    expect(JSON.stringify(out)).not.toMatch(new RegExp(`${H}|${H2}`));
    expect(out!.filter).toEqual({ and: [
      { property: 'sayfa', condition: 'contains', value: { $hidden: 0 } },
      { property: 'liste', condition: 'contains', rollup: { quantifier: 'any', condition: 'equals', value: { $hidden: 1 } } },
      { property: 'kisi', condition: 'equals', value: A },
    ] });
  });

  describe('a save gives each masked rule back its own stored id; anything else holding a placeholder is refused (P5-R59, P5-R61)', () => {
    const X = H;
    const Y = H2;
    type Rule = { property: string; condition: string; value: unknown };
    const rule = (v: unknown): Rule => ({ property: 'proje', condition: 'contains', value: v });
    const hid = (n: number) => ({ $hidden: n });
    const stored = norm(plan4View({ filter: { or: [rule(X), rule(Y), rule(A)] } }));
    const unseen = new Set([X, Y]);
    const masked = maskHiddenIds([stored], unseen)[0]!.filter as { or: Rule[] };
    const write = (op: ViewOp, from = stored) => applyViewOps(PAGES, [from], [op], newId, PTYPES, unseen);
    const save = (filter: unknown, from = stored) => {
      const r = write({ op: 'update', id: from.id, patch: { filter } } as ViewOp, from);
      if (!r.ok) throw new Error(JSON.stringify(r));
      return r.views[0]!;
    };
    const refused = { ok: false, code: 'invalid_view', params: { field: 'filter' } };

    it('two hidden rules on one key: deleting the first keeps the second its own id, then deleting it leaves neither', () => {
      expect(masked.or.map((c) => c.value)).toEqual([hid(0), hid(1), A]);
      const once = save({ or: [masked.or[1], masked.or[2]] });
      expect(once.filter).toEqual({ or: [rule(Y), rule(A)] });
      // The member reads the new set and deletes the remaining hidden rule.
      const again = maskHiddenIds([once], unseen)[0]!.filter as { or: Rule[] };
      expect(again.or[0]!.value).toEqual(hid(0));
      const twice = save({ or: [again.or[1]] }, once);
      expect(twice.filter).toEqual({ or: [rule(A)] });
      expect(JSON.stringify(twice)).not.toMatch(new RegExp(`${X}|${Y}`));
    });

    it('reordered and nested rules keep their ids', () => {
      expect(save({ or: [masked.or[2], masked.or[1], masked.or[0]] }).filter).toEqual({ or: [rule(A), rule(Y), rule(X)] });
      expect(save({ or: [{ and: [masked.or[1]] }, masked.or[0]] }).filter).toEqual({ or: [{ and: [rule(Y)] }, rule(X)] });
    });

    it('re-review probe 1: a stored text "hidden" stays text and takes no id when the hidden rule beside it is deleted', () => {
      const withText = norm(plan4View({ filter: { or: [rule(Y), rule('hidden'), rule(A)] } }));
      const seen = maskHiddenIds([withText], unseen)[0]!.filter as { or: Rule[] };
      expect(seen.or.map((c) => c.value)).toEqual([hid(0), 'hidden', A]);
      expect(save({ or: [seen.or[1], seen.or[2]] }, withText).filter).toEqual({ or: [rule('hidden'), rule(A)] });
    });

    it('re-review probe 2: an add holding a placeholder is refused, so none is ever stored to collide with a real one', () => {
      expect(write({ op: 'add', view: { type: 'table', name: 'Kopya', filter: { or: [rule(hid(0))] } } } as ViewOp)).toEqual(refused);
      // A slot-looking string is text: it is stored as typed and never taken for a placeholder.
      const added = write({ op: 'add', view: { type: 'table', name: 'Metin', filter: { or: [rule('hidden:0'), rule(X)] } } } as ViewOp);
      if (!added.ok) throw new Error(JSON.stringify(added));
      const text = added.views[1]!;
      const seen = maskHiddenIds([text], unseen)[0]!.filter as { or: Rule[] };
      expect(seen.or.map((c) => c.value)).toEqual(['hidden:0', hid(0)]);
      // Deleting the masked rule leaves the text alone; X goes with its rule.
      expect(save({ or: [seen.or[0]] }, text).filter).toEqual({ or: [rule('hidden:0')] });
    });

    it('a forged, copied, out-of-range or re-keyed placeholder is refused on update; nothing moves', () => {
      expect(write({ op: 'update', id: stored.id, patch: { filter: { or: [masked.or[1], masked.or[1]] } } } as ViewOp)).toEqual(refused);
      expect(write({ op: 'update', id: stored.id, patch: { filter: { or: [rule(hid(7))] } } } as ViewOp)).toEqual(refused);
      expect(write({ op: 'update', id: stored.id, patch: { filter: { or: [{ property: 'proje', condition: 'does_not_contain', value: hid(0) }] } } } as ViewOp)).toEqual(refused);
      expect(write({ op: 'update', id: stored.id, patch: { filter: { or: [{ property: 'title', condition: 'equals', value: hid(0) }] } } } as ViewOp)).toEqual(refused);
      // A writer who was masked nothing has no placeholder to send.
      expect(applyViewOps(PAGES, [stored], [{ op: 'update', id: stored.id, patch: { filter: masked } } as ViewOp], newId, PTYPES, new Set())).toEqual(refused);
    });

    it('the browser\'s optimistic copy (no unseen set) keeps placeholders as they are, and a query never matches one', () => {
      const r = applyViewOps(PAGES, [stored], [{ op: 'update', id: stored.id, patch: { filter: masked } } as ViewOp], newId, PTYPES);
      expect(r.ok && r.views[0]!.filter).toEqual(masked);
      expect(validateQuery(PAGES, { filter: masked }, PTYPES).ok).toBe(true);
      expect(isHiddenValue({ $hidden: 3 })).toBe(true);
      for (const v of ['hidden', 'hidden:0', { $hidden: -1 }, { $hidden: 1.5 }, { $hidden: 0, x: 1 }]) expect(isHiddenValue(v)).toBe(false);
    });
  });

  it('an update saving the masked filter and group settings keeps the stored hidden ids (P5-R41)', () => {
    const stored = norm(plan4View({
      type: 'board',
      filter: { or: [{ property: 'proje', condition: 'contains', value: H }, { property: 'proje', condition: 'contains', value: A }] },
      group_by: { property: 'proje' },
      group_settings: { hidden: [H], hide_empty: false, sort: 'manual', manual: [A, H, B], colored: true },
    }));
    const unseen = new Set([H]);
    const [masked] = maskHiddenIds([stored], unseen);
    // The member reorders the columns, keeps the masked condition and adds one.
    const patch = {
      filter: { or: [...(masked!.filter as { or: unknown[] }).or, { property: 'title', condition: 'contains', value: 'yeni' }] },
      group_settings: { ...masked!.group_settings, manual: [B, A] },
    };
    const r = applyViewOps(PAGES, [stored], [{ op: 'update', id: stored.id, patch } as ViewOp], newId, PTYPES, unseen);
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.views[0]!.filter).toEqual({ or: [
      { property: 'proje', condition: 'contains', value: H },
      { property: 'proje', condition: 'contains', value: A },
      { property: 'title', condition: 'contains', value: 'yeni' },
    ] });
    expect(r.views[0]!.group_settings).toMatchObject({ hidden: [H], manual: [B, A, H] });
    // A removed hidden condition stays removed; a new group property drops the old keys.
    const removed = applyViewOps(PAGES, [stored], [{ op: 'update', id: stored.id, patch: { filter: { property: 'proje', condition: 'contains', value: A } } } as ViewOp], newId, PTYPES, unseen);
    expect(removed.ok && removed.views[0]!.filter).toEqual({ property: 'proje', condition: 'contains', value: A });
    const regrouped = applyViewOps(PAGES, [stored], [{ op: 'update', id: stored.id, patch: { group_by: { property: 'etiket' }, group_settings: { hidden: [], hide_empty: false, sort: 'manual', manual: [], colored: true } } } as ViewOp], newId, PTYPES, unseen);
    expect(regrouped.ok && regrouped.views[0]!.group_settings).toMatchObject({ hidden: [], manual: [] });
    // A regroup or an ungroup with no settings in the patch starts with fresh settings: the old keys never carry over (P5-R43).
    for (const group_by of [{ property: 'etiket' }, null]) {
      const r = applyViewOps(PAGES, [stored], [{ op: 'update', id: stored.id, patch: { group_by } } as ViewOp], newId, PTYPES, unseen);
      if (!r.ok) throw new Error(JSON.stringify(r));
      expect(r.views[0]!.group_settings).toEqual({ hidden: [], hide_empty: false, sort: 'manual', manual: [], colored: true });
    }
    // The same group property keeps them.
    const same = applyViewOps(PAGES, [stored], [{ op: 'update', id: stored.id, patch: { group_by: { property: 'proje' } } } as ViewOp], newId, PTYPES, unseen);
    expect(same.ok && same.views[0]!.group_settings).toEqual(stored.group_settings);
    // An add holding a literal "hidden" stays "hidden": only stored ids come back.
    const added = applyViewOps(PAGES, [stored], [{ op: 'add', view: { type: 'table', name: 'Yeni', filter: { property: 'proje', condition: 'contains', value: 'hidden' } } } as ViewOp], newId, PTYPES, unseen);
    expect(added.ok && added.views[1]!.filter).toEqual({ property: 'proje', condition: 'contains', value: 'hidden' });
  });

  it('a stored view that fails validation keeps its filter and sorts; only the failing setting is reset', () => {
    const warn = console.warn;
    const logged: string[] = [];
    console.warn = (m: string) => void logged.push(m);
    try {
      const stored = { ...plan4View({ id: 'bozuk', filter: { property: 'sayi', condition: 'greater_than', value: 2 }, sorts: [{ property: 'tarih', direction: 'ascending' }] }), widths: { sayi: 5 }, load_limit: 7 };
      const [v] = normalizeStoredViews(SCHEMA, [stored], TYPES);
      expect(v).toMatchObject({ id: 'bozuk', filter: stored.filter, sorts: stored.sorts, widths: {}, load_limit: null });
      expect(logged.map((m) => JSON.parse(m).field).sort()).toEqual(['load_limit', 'widths']);
      expect(logged.every((m) => JSON.parse(m).event === 'VIEW_FIELD_RESET')).toBe(true);
    } finally {
      console.warn = warn;
    }
  });
});

describe('fix round 4: the caps count the set as the writer sees it (review M1)', () => {
  // Ids of nothing the writer got masked: the stored keys a save restores.
  const U = Array.from({ length: 5 }, (_, i) => `00000000-0000-4000-8000-00000000000${i}`);
  const board = (keys: string[]) => normalized(plan4View({ id: 'pano', type: 'board', group_by: { property: 'etiket' }, group_settings: { ...GROUP_DEFAULTS, hidden: keys, manual: keys } }));

  it('the key cap (MAX_STORED_GROUP_KEYS, P5-R47) counts only the writer\'s own list; restored keys go past it up to the stored maximum', () => {
    const save = (unseen: string[], n: number) => {
      const keys = Array.from({ length: n }, (_, i) => `k${i}`);
      const r = applyViewOps(SCHEMA, [board(unseen)], [{ op: 'update', id: 'pano', patch: { group_settings: { ...GROUP_DEFAULTS, hidden: keys, manual: keys } } } as ViewOp], newId, TYPES, new Set(unseen));
      return r.ok ? { ok: true, manual: r.views[0]!.group_settings.manual.length, hidden: r.views[0]!.group_settings.hidden.length } : r;
    };
    for (const n of [195, 196, 200, 201, 395, 396, 400, 401]) {
      const none = save([], n);
      const five = save(U, n);
      expect(five.ok, `${n}`).toBe(none.ok);
      if (none.ok) expect(five).toEqual({ ok: true, manual: Math.min(n + 5, 400), hidden: Math.min(n + 5, 400) });
      else expect(five).toEqual(none);
    }
    expect(save([], 401)).toEqual({ ok: false, code: 'invalid_view', params: { field: 'group_settings' } });
    // An add is the writer's own list too; a duplicate copies the stored view, restored keys and all.
    const many = Array.from({ length: 401 }, (_, i) => `k${i}`);
    expect(applyViewOps(SCHEMA, [table('a')], [{ op: 'add', view: { type: 'board', name: 'Fazla', group_settings: { manual: many } } } as ViewOp], newId, TYPES))
      .toEqual({ ok: false, code: 'invalid_view', params: { field: 'group_settings' } });
    const restored = applyViewOps(SCHEMA, [board(U)], [{ op: 'update', id: 'pano', patch: { group_settings: { ...GROUP_DEFAULTS, manual: many.slice(0, 200) } } } as ViewOp], newId, TYPES, new Set(U));
    if (!restored.ok) throw new Error(JSON.stringify(restored));
    const copied = applyViewOps(SCHEMA, restored.views, [{ op: 'duplicate', id: 'pano', name: 'Kopya' }], newId, TYPES, new Set(U));
    expect(copied.ok && copied.views[1]!.group_settings.manual).toHaveLength(205);
  });

  it('the 256 KB cap counts the set with the restored ids masked', () => {
    const filler = (i: number, len: number) => normalized(plan4View({ id: `f${i}`, filter: { property: 'metin', condition: 'contains', value: 'a'.repeat(len) } }));
    const set = (unseen: string[], last: number) => [board(unseen), ...Array.from({ length: 12 }, (_, i) => filler(i, 20_000)), filler(12, last)];
    const rename = (unseen: string[], last: number) =>
      applyViewOps(SCHEMA, set(unseen, last), [{ op: 'update', id: 'pano', patch: { name: 'Yeni' } } as ViewOp], newId, TYPES, new Set(unseen));
    // The longest last filter value whose set, renamed, fits with no hidden key stored.
    const fits = MAX_VIEWS_BYTES - viewsBytes(set([], 0).map((v) => (v.id === 'pano' ? { ...v, name: 'Yeni' } : v)));
    expect(fits).toBeGreaterThan(0);
    expect(fits).toBeLessThanOrEqual(20_000);
    for (const last of [fits, fits + 1]) {
      const none = rename([], last);
      const five = rename(U, last);
      expect(five.ok, `${last}`).toBe(none.ok);
      if (!none.ok) expect(five).toEqual(none);
    }
    expect(rename(U, fits).ok && viewsBytes((rename(U, fits) as { views: FullView[] }).views)).toBeGreaterThan(MAX_VIEWS_BYTES);
    expect(rename([], fits + 1)).toEqual({ ok: false, code: 'views_too_large' });
  });
});

describe('the first view of a database in a page body (P5-R83, review I1)', () => {
  it('embeddedView gives a view without a load limit 25 and keeps a chosen one', () => {
    const v = table('v1');
    expect(v.load_limit).toBeNull();
    expect(embeddedView(v).load_limit).toBe(EMBEDDED_LOAD_LIMIT);
    expect(EMBEDDED_LOAD_LIMIT).toBe(25);
    expect(embeddedView({ ...v, load_limit: 50 }).load_limit).toBe(50);
    // Normalization keeps a stored 25 and a stored null ("Tümü") apart.
    const [kept, all] = normalizeStoredViews(SCHEMA, [embeddedView(table('a')), table('b')], TYPES);
    expect(kept!.load_limit).toBe(25);
    expect(all!.load_limit).toBeNull();
  });
});
