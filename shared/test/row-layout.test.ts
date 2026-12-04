import { describe, expect, it } from 'vitest';
import type { PropertyDef, Schema } from '../src/database';
import { layoutSections, MAX_PINNED, normalizeLayout, type RowLayout } from '../src/views';

// The row page layout (Plan 5 Task 9): one per database (`databases.layout`), read with every row
// page. normalizeLayout keeps only what the schema still holds; layoutSections splits a row's
// properties into the header (pinned), the sections and the ones folded under "{n} alan daha".

const TARGET = '6b0c5a4e-1f2d-4c3b-9a8e-7d6c5b4a3f21';
const PROPS: PropertyDef[] = [
  { id: 'title', name: 'Ad', type: 'title', config: {} },
  {
    id: 'durum', name: 'Durum', type: 'status',
    config: {
      options: [{ id: 'st1', name: 'Başlanmadı', color: 'default' }],
      groups: [{ id: 'to_do', option_ids: ['st1'] }, { id: 'in_progress', option_ids: [] }, { id: 'complete', option_ids: [] }],
      default: 'st1',
    },
  },
  { id: 'sayi', name: 'Sayı', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'default', divide_by: 100 } },
  { id: 'metin', name: 'Metin', type: 'rich_text', config: {} },
  { id: 'tarih', name: 'Tarih', type: 'date', config: { date_format: 'full', time_format: '24' } },
  { id: 'onay', name: 'Onay', type: 'checkbox', config: {} },
  { id: 'proje', name: 'Proje', type: 'relation', config: { target: TARGET, limit: null, partner: null } },
  { id: 'url', name: 'Bağlantı', type: 'url', config: {} },
];
const SCHEMA: Schema = { properties: PROPS, sub_items: null };
const ids = (list: { id: string }[]) => list.map((p) => p.id);
const text = (s: string) => [{ type: 'text', text: s, styles: {} }];

describe('normalizeLayout', () => {
  it('normalizeLayout drops unknown properties and caps pinned at 4', () => {
    const out = normalizeLayout(SCHEMA, {
      pinned: ['durum', 'gone', 'sayi', 'metin', 'tarih', 'onay', 'title'],
      sections: [
        { id: 's1', name: 'Ayrıntılar', properties: ['gone', 'url', 'durum', 'url'] },
        { id: 's1', name: 'Aynı kimlik', properties: ['proje'] },
        { id: 's2', name: 'x'.repeat(500), properties: ['proje'] },
        'nonsense',
      ],
      visibility: { metin: 'hide_empty', gone: 'hidden', sayi: 'nope', url: 'hidden' },
      relations: { proje: 'table', metin: 'table', gone: 'chips' },
      extra: 1,
    });
    expect(out.pinned).toEqual(['durum', 'sayi', 'metin', 'tarih']);
    expect(out.pinned.length).toBe(MAX_PINNED);
    // A pinned property is in no section; a property sits in one section; a section id is used once.
    expect(out.sections).toEqual([
      { id: 's1', name: 'Ayrıntılar', properties: ['url'] },
      { id: 's2', name: 'x'.repeat(100), properties: ['proje'] },
    ]);
    expect(out.visibility).toEqual({ metin: 'hide_empty', url: 'hidden' });
    // Only a relation takes a relation view.
    expect(out.relations).toEqual({ proje: 'table' });
    expect(Object.keys(out).sort()).toEqual(['pinned', 'relations', 'sections', 'visibility']);
  });

  it('anything that is not a layout reads as the empty layout', () => {
    const empty: RowLayout = { pinned: [], sections: [], visibility: {}, relations: {} };
    for (const v of [null, undefined, 'x', 3, [], { pinned: 'durum' }]) expect(normalizeLayout(SCHEMA, v)).toEqual(empty);
  });
});

describe('layoutSections', () => {
  it('hide_empty with an empty value moves the property to hidden', () => {
    const layout = normalizeLayout(SCHEMA, { visibility: { metin: 'hide_empty', sayi: 'hide_empty', url: 'hidden' } });
    const empty = layoutSections(SCHEMA, layout, { metin: text(''), sayi: 0, url: 'https://ornek.test' });
    // Rich text with no characters is empty; a 0 is a value; an always-hidden property is hidden whatever it holds.
    expect(ids(empty.hidden)).toEqual(['metin', 'url']);
    expect(ids(empty.sections.flatMap((s) => s.properties))).toEqual(['durum', 'sayi', 'tarih', 'onay', 'proje']);
    const full = layoutSections(SCHEMA, layout, { metin: text('Not'), sayi: 0 });
    expect(ids(full.hidden)).toEqual(['url']);
    expect(ids(full.sections.flatMap((s) => s.properties))).toContain('metin');
  });

  it('a false formula result is empty, as an unchecked checkbox (review m6)', () => {
    const schema: Schema = { properties: [...PROPS, { id: 'f', name: 'Onaylı mı', type: 'formula', config: { expression: 'true' } } as PropertyDef], sub_items: null };
    const layout = normalizeLayout(schema, { visibility: { f: 'hide_empty', onay: 'hide_empty' } });
    expect(ids(layoutSections(schema, layout, { f: { t: 'boolean', v: false }, onay: false }).hidden)).toEqual(['onay', 'f']);
    expect(ids(layoutSections(schema, layout, { f: { t: 'boolean', v: true }, onay: true }).hidden)).toEqual([]);
  });

  it('a relation holding only rows the reader cannot see is not empty', () => {
    const layout = normalizeLayout(SCHEMA, { visibility: { proje: 'hide_empty' } });
    expect(ids(layoutSections(SCHEMA, layout, { proje: [] }).hidden)).toEqual(['proje']);
    expect(ids(layoutSections(SCHEMA, layout, { proje: [{ hidden: 2 }] }).hidden)).toEqual([]);
  });

  it('properties in no section form the first section in schema order', () => {
    const layout = normalizeLayout(SCHEMA, {
      pinned: ['durum'],
      sections: [
        { id: 'b', name: 'Bağlantılar', properties: ['url', 'proje'] },
        { id: 'z', name: 'Boş bölüm', properties: [] },
      ],
    });
    const out = layoutSections(SCHEMA, layout, {});
    expect(ids(out.pinned)).toEqual(['durum']);
    expect(out.sections.map((s) => s.name)).toEqual([null, 'Bağlantılar']);
    // Sections are told apart by id (two may share a name, review m5).
    expect(out.sections.map((s) => s.id)).toEqual([null, 'b']);
    expect(ids(out.sections[0]!.properties)).toEqual(['sayi', 'metin', 'tarih', 'onay']);
    expect(ids(out.sections[1]!.properties)).toEqual(['url', 'proje']);
    // The title is the page's own: never a property here.
    expect([...ids(out.pinned), ...out.sections.flatMap((s) => ids(s.properties)), ...ids(out.hidden)]).not.toContain('title');
  });
});
