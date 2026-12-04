import { describe, expect, it } from 'vitest';
import type { PropertyDef } from '@ernation/shared';
import type { DbRow } from '../src/api';
import { cellView, type CellCtx } from '../src/database/cells';
import { en } from '../src/i18n/en';
import { tr } from '../src/i18n/tr';

// What a table cell and a row page show for each property type (Plan 4 Task 10): numbers with
// their bar or ring, option tags in their colour, dates and ranges, unique IDs, relation titles
// with the count of related pages the reader cannot see, and computed values the reader may not
// see ("Erişim yok") or that failed ("Formül hatası" with the reason).

const ctx = (over: Partial<CellCtx> = {}): CellCtx => ({
  m: tr,
  locale: 'tr',
  tz: 'Europe/Istanbul',
  now: Date.UTC(2026, 11, 1, 9),
  users: new Map([['u1', { name: 'Ayşe Yılmaz', email: 'ayse@ornek.test' }]]),
  titles: new Map([['p1', 'Web sitesi']]),
  ...over,
});
const row = (values: Record<string, unknown>, extra: Partial<DbRow> = {}): DbRow => ({
  id: 'r1', title: 'Görev', icon: null, level: 'full', position: 'a0', parent_item: null, unique_id: null,
  created_at: Date.UTC(2026, 10, 30, 10), created_by: 'u1', edited_at: Date.UTC(2026, 10, 30, 10), edited_by: 'u1', props_edited_at: null, locked: false, values, ...extra,
});
const number = (cfg: Partial<Extract<PropertyDef, { type: 'number' }>['config']> = {}): PropertyDef => ({
  id: 'n', name: 'Puan', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'green', divide_by: 100, ...cfg },
});

describe('cell display', () => {
  it('a number shows its text, and as a bar its width is value / divide_by (at most full)', () => {
    expect(cellView(number(), row({ n: 1234.5 }), ctx())).toMatchObject({ kind: 'number', text: '1234,5' });
    expect(cellView(number({ show_as: 'bar', divide_by: 10 }), row({ n: 7 }), ctx())).toMatchObject({ kind: 'number', text: '7', bar: 0.7, color: 'green' });
    expect(cellView(number({ show_as: 'bar', divide_by: 10 }), row({ n: 25 }), ctx())).toMatchObject({ bar: 1 });
    expect(cellView(number({ show_as: 'bar', divide_by: 10 }), row({ n: -3 }), ctx())).toMatchObject({ bar: 0 });
    expect(cellView(number({ show_as: 'ring', divide_by: 4 }), row({ n: 1 }), ctx())).toMatchObject({ ring: 0.25 });
    expect(cellView(number({ format: 'percent' }), row({ n: 0.5 }), ctx({ locale: 'en', m: en }))).toMatchObject({ text: '50%' });
    expect(cellView(number(), row({}), ctx())).toEqual({ kind: 'empty' });
  });

  it('select tags carry their colour class; multi-select keeps the order written', () => {
    const select: PropertyDef = { id: 's', name: 'Durum', type: 'select', config: { options: [{ id: 'o1', name: 'Acil', color: 'red' }, { id: 'o2', name: 'Sonra', color: 'default' }] } };
    expect(cellView(select, row({ s: 'o1' }), ctx())).toEqual({ kind: 'tags', tags: [{ id: 'o1', name: 'Acil', className: 'db-tag tag-red' }] });
    const multi: PropertyDef = { ...select, type: 'multi_select' } as PropertyDef;
    expect(cellView(multi, row({ s: ['o2', 'o1', 'gone'] }), ctx())).toEqual({
      kind: 'tags',
      tags: [
        { id: 'o2', name: 'Sonra', className: 'db-tag tag-default' },
        { id: 'o1', name: 'Acil', className: 'db-tag tag-red' },
      ],
    });
  });

  it('a date range shows start → end in the language and the property’s format', () => {
    const date: PropertyDef = { id: 'd', name: 'Tarih', type: 'date', config: { date_format: 'full', time_format: '24' } };
    const v = { start: '2026-12-01', end: '2026-12-05', tz: null };
    expect(cellView(date, row({ d: v }), ctx())).toEqual({ kind: 'text', text: '1 Aralık 2026 → 5 Aralık 2026' });
    expect(cellView(date, row({ d: v }), ctx({ locale: 'en', m: en }))).toEqual({ kind: 'text', text: 'December 1, 2026 → December 5, 2026' });
    expect(cellView({ ...date, config: { date_format: 'dmy', time_format: '24' } }, row({ d: { start: '2026-12-01T14:30', end: null, tz: 'Europe/Istanbul' } }), ctx())).toEqual({
      kind: 'text',
      text: '01/12/2026 14:30',
    });
  });

  it('a unique ID shows the row’s address', () => {
    const uid: PropertyDef = { id: 'u', name: 'Kimlik', type: 'unique_id', config: { prefix: 'GOREV' } };
    expect(cellView(uid, row({}, { unique_id: 'GOREV-7' }), ctx())).toEqual({ kind: 'text', text: 'GOREV-7' });
  });

  it('a relation lists the titles it can see and says how many it cannot', () => {
    const rel: PropertyDef = { id: 'rel', name: 'Proje', type: 'relation', config: { target: 'db2', partner: null, limit: null } };
    expect(cellView(rel, row({ rel: ['p1', { hidden: 2 }] }), ctx())).toEqual({
      kind: 'pages',
      pages: [{ id: 'p1', title: 'Web sitesi' }],
      hidden: 2,
      hiddenText: 'Erişiminiz olmayan 2 sayfa',
    });
    // English counts in the singular and the plural (M10).
    expect(cellView(rel, row({ rel: [{ hidden: 1 }] }), ctx({ locale: 'en', m: en }))).toMatchObject({ pages: [], hidden: 1, hiddenText: '1 page you don’t have access to' });
    expect(cellView(rel, row({ rel: [{ hidden: 3 }] }), ctx({ locale: 'en', m: en }))).toMatchObject({ hiddenText: '3 pages you don’t have access to' });
    // A title not known yet reads as untitled, never as the id.
    expect(cellView(rel, row({ rel: ['p9'] }), ctx())).toMatchObject({ pages: [{ id: 'p9', title: '' }], hidden: 0, hiddenText: null });
  });

  it('a computed value read from a page the reader cannot see says "Erişim yok"; a failed formula says so with the reason', () => {
    const formula: PropertyDef = { id: 'f', name: 'Hesap', type: 'formula', config: { expression: 'prop("Puan") * 2' } };
    expect(cellView(formula, row({ f: { t: 'error', code: 'restricted' } }), ctx())).toEqual({ kind: 'restricted', text: 'Erişim yok' });
    expect(cellView(formula, row({ f: { t: 'error', code: 'restricted' } }), ctx({ locale: 'en', m: en }))).toEqual({ kind: 'restricted', text: 'No access' });
    expect(cellView(formula, row({ f: { t: 'error', code: 'unknown_property', params: { name: 'Yok' } } }), ctx())).toEqual({
      kind: 'error',
      text: 'Formül hatası',
      tip: 'Alan bulunamadı: Yok',
    });
    expect(cellView(formula, row({ f: { t: 'number', v: 8 } }), ctx())).toEqual({ kind: 'text', text: '8' });
    expect(cellView(formula, row({ f: { t: 'boolean', v: true } }), ctx())).toEqual({ kind: 'check', checked: true });
  });

  it('a person the reader may not list (a placeholder of the Notion import) is named from the answer, in cells only (Plan 8 Task 2 review 2)', () => {
    const people: PropertyDef = { id: 'p', name: 'Kişi', type: 'people', config: { limit: null, row_access: null } };
    const names = { ph1: 'Ayrılan Kişi' };
    expect(cellView(people, row({ p: ['u1', 'ph1', 'u9'] }), ctx({ names }))).toEqual({
      kind: 'people', people: [{ id: 'u1', name: 'Ayşe Yılmaz' }, { id: 'ph1', name: 'Ayrılan Kişi' }, { id: 'u9', name: '' }],
    });
    expect(cellView({ id: 'cb', name: 'Oluşturan', type: 'created_by', config: {} }, row({}, { created_by: 'ph1' }), ctx({ names })))
      .toEqual({ kind: 'people', people: [{ id: 'ph1', name: 'Ayrılan Kişi' }] });
  });

  it('people, authors, times, links and checkboxes', () => {
    const people: PropertyDef = { id: 'p', name: 'Kişi', type: 'people', config: { limit: null, row_access: null } };
    expect(cellView(people, row({ p: ['u1', 'u9'] }), ctx())).toEqual({ kind: 'people', people: [{ id: 'u1', name: 'Ayşe Yılmaz' }, { id: 'u9', name: '' }] });
    expect(cellView({ id: 'cb', name: 'Oluşturan', type: 'created_by', config: {} }, row({}), ctx())).toEqual({ kind: 'people', people: [{ id: 'u1', name: 'Ayşe Yılmaz' }] });
    expect(cellView({ id: 'ct', name: 'Oluşturulma', type: 'created_time', config: { date_format: 'full', time_format: '24' } }, row({}), ctx())).toEqual({
      kind: 'text',
      text: '30 Kasım 2026 13:00',
    });
    expect(cellView({ id: 'url', name: 'Site', type: 'url', config: {} }, row({ url: 'ornek.test/a' }), ctx())).toEqual({ kind: 'link', text: 'ornek.test/a', href: 'https://ornek.test/a' });
    expect(cellView({ id: 'em', name: 'E-posta', type: 'email', config: {} }, row({ em: 'a@b.test' }), ctx())).toEqual({ kind: 'link', text: 'a@b.test', href: 'mailto:a@b.test' });
    expect(cellView({ id: 'ph', name: 'Telefon', type: 'phone', config: {} }, row({ ph: '+90 555 000 00 00' }), ctx())).toEqual({ kind: 'link', text: '+90 555 000 00 00', href: 'tel:+905550000000' });
    expect(cellView({ id: 'c', name: 'Onay', type: 'checkbox', config: {} }, row({}), ctx())).toEqual({ kind: 'check', checked: false });
    expect(cellView({ id: 'pl', name: 'Yer', type: 'place', config: {} }, row({ pl: { name: '', address: 'Kadıköy, İstanbul', lat: null, lng: null } }), ctx())).toEqual({
      kind: 'text',
      text: 'Kadıköy, İstanbul',
    });
  });
});
