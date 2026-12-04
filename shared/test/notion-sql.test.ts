import { describe, expect, it } from 'vitest';
import type { PropertyDef, Schema } from '../src/database';
import { sqlRows, sqlTable } from '../src/notion';
import { CTX, DS, HIDDEN_PAGE, ORIGIN, P, PEOPLE, ROW, ROWS, SCHEMA } from './fixtures/notion-objects';

// Plan 7 Task 8: a data source as the SQLite table MCP `query` mode `sql` reads (Notion MCP's
// column conventions), and the reader's masked rows as that table's values.

const URL_PROP = { id: 'url00001', name: 'URL', type: 'url', config: {} } as unknown as PropertyDef;
const ID_PROP = { id: 'id000001', name: 'id', type: 'rich_text', config: {} } as unknown as PropertyDef;
const FIXTURE: Schema = { properties: [...SCHEMA.properties, URL_PROP, ID_PROP], sub_items: null };
const ROW2 = { ...ROW, values: { ...ROW.values, url00001: 'https://ornek.test/kendi', id000001: [{ type: 'text', text: 'K-1', styles: {} }] } };

describe('sqlTable', () => {
  const t = sqlTable(FIXTURE, DS);

  it('is named by the data source URL', () => {
    expect(t.name).toBe(`collection://${DS}`);
    expect(t.create.startsWith(`CREATE TABLE "collection://${DS}" (`)).toBe(true);
  });

  it('names columns as Notion MCP does: url, createdTime, then one per property by name', () => {
    const names = t.columns.map((c) => c.name);
    expect(names.slice(0, 2)).toEqual(['url', 'createdTime']);
    expect(t.columns.slice(0, 2).every((c) => c.prop === null)).toBe(true);
    expect(names).toContain('Görev');
    expect(names).toContain('Notlar');
    // Date properties expand to three columns; created_time keeps its own name.
    expect(names).toContain('date:Tarih:start');
    expect(names).toContain('date:Tarih:end');
    expect(names).toContain('date:Tarih:is_datetime');
    expect(names).not.toContain('Tarih');
    expect(names).toContain('Oluşma');
    // A property named like a system column (any case) is `userDefined:`.
    expect(names).toContain('userDefined:URL');
    expect(names).toContain('userDefined:id');
    expect(names.filter((n) => n.toLowerCase() === 'url')).toEqual(['url']);
    // Every column is distinct ignoring case (SQLite's rule).
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length);
  });

  it('types numbers REAL and unique ids INTEGER; computed columns keep their values as they come', () => {
    expect(t.create).toContain('"Puan" REAL');
    expect(t.create).toContain('"Kimlik" INTEGER');
    expect(t.create).toContain('"date:Tarih:is_datetime" INTEGER');
    expect(t.create).toContain('"İki kat",');
    expect(t.create).toContain('"url" TEXT PRIMARY KEY');
  });

  it('doubles quotes in identifiers', () => {
    const q = sqlTable({ properties: [{ id: 'q1', name: 'a"b', type: 'rich_text', config: {} } as unknown as PropertyDef], sub_items: null }, DS);
    expect(q.create).toContain('"a""b" TEXT');
  });
});

describe('sqlRows', () => {
  const t = sqlTable(FIXTURE, DS);
  const [row] = sqlRows(FIXTURE, [ROW2], CTX);
  const cell = (name: string) => row![t.columns.findIndex((c) => c.name === name)];

  it('gives one value per column, in column order', () => {
    expect(row).toHaveLength(t.columns.length);
    expect(cell('url')).toBe(`${ORIGIN}/p/${ROWS.self}`);
    expect(cell('createdTime')).toBe('2026-11-20T09:00:00.000Z');
  });

  it('reads values as Notion MCP does', () => {
    expect(cell('Görev')).toBe('Giriş ekranı');
    expect(cell('Notlar')).toBe('Bkz. belge');
    expect(cell('Puan')).toBe(12.5);
    expect(cell('Öncelik')).toBe('Yüksek');
    expect(cell('Durum')).toBe('İşlemde');
    expect(cell('Etiketler')).toBe('["arayüz","veri"]');
    expect(cell('date:Tarih:start')).toBe('2026-12-01T00:30:00.000+03:00');
    expect(cell('date:Tarih:end')).toBeNull();
    expect(cell('date:Tarih:is_datetime')).toBe(1);
    expect(cell('Bitti')).toBe('__YES__');
    expect(cell('Adres')).toBe('https://ornek.test');
    expect(cell('Posta')).toBe('ada@ornek.test');
    expect(cell('Telefon')).toBe('+90 555 000 00 00');
    expect(cell('Kimlik')).toBe(7);
    expect(cell('Oluşma')).toBe('2026-11-20T09:00:00.000Z');
    expect(cell('Oluşturan')).toBe(PEOPLE.ada);
    expect(cell('Toplam')).toBe(20);
    expect(cell('Puanlar')).toBe('8, 12');
    expect(cell('İki kat')).toBe(25);
    expect(cell('userDefined:URL')).toBe('https://ornek.test/kendi');
    expect(cell('userDefined:id')).toBe('K-1');
    expect(JSON.parse(cell('Dosyalar') as string)).toEqual([`${ORIGIN}/api/files/${ROWS.self}/f0000000-0000-4000-8000-000000000001`, 'https://ornek.test/d.png']);
  });

  it('people are ids (never emails), relations are the URLs of the rows the reader sees, every one of them', () => {
    expect(JSON.parse(cell('Kişiler') as string)).toEqual([PEOPLE.ada, PEOPLE.gizli]);
    expect(JSON.parse(cell('Bağlı') as string)).toEqual([`${ORIGIN}/p/${ROWS.other}`, `${ORIGIN}/p/${ROWS.third}`]);
    expect(row!.join(' ')).not.toContain(HIDDEN_PAGE);
    const many = Array.from({ length: 30 }, (_, i) => `d0000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`);
    const [r] = sqlRows(FIXTURE, [{ ...ROW, values: { ...ROW.values, bagli001: many } }], CTX);
    expect(JSON.parse(r![t.columns.findIndex((c) => c.name === 'Bağlı')] as string)).toHaveLength(30);
  });

  it('empty values are NULL, an unchecked box __NO__, empty lists []', () => {
    const [e] = sqlRows(FIXTURE, [{ ...ROW, title: [], values: {}, computed: {}, unique_num: null }], CTX);
    const at = (name: string) => e![t.columns.findIndex((c) => c.name === name)];
    expect(at('Görev')).toBe('');
    expect(at('Puan')).toBeNull();
    expect(at('Öncelik')).toBeNull();
    expect(at('Etiketler')).toBe('[]');
    expect(at('date:Tarih:start')).toBeNull();
    expect(at('date:Tarih:is_datetime')).toBeNull();
    expect(at('Bitti')).toBe('__NO__');
    expect(at('Bağlı')).toBe('[]');
    expect(at('Kimlik')).toBeNull();
    expect(at('Toplam')).toBeNull();
  });

  it('a mention of a page the reader cannot see reads as the inaccessible label', () => {
    const values = { ...ROW.values, notlar01: [{ type: 'mention', props: { kind: 'page', id: HIDDEN_PAGE } }] };
    const [r] = sqlRows(FIXTURE, [{ ...ROW, values }], CTX);
    const text = r![t.columns.findIndex((c) => c.name === 'Notlar')] as string;
    expect(text).not.toContain(HIDDEN_PAGE);
    expect(text).toBe('Erişilemeyen sayfa');
  });

  it('an all-day date has is_datetime 0', () => {
    const [r] = sqlRows(FIXTURE, [{ ...ROW, values: { ...ROW.values, tarih001: { start: '2026-12-01', end: '2026-12-03', tz: null } } }], CTX);
    const at = (name: string) => r![t.columns.findIndex((c) => c.name === name)];
    expect([at('date:Tarih:start'), at('date:Tarih:end'), at('date:Tarih:is_datetime')]).toEqual(['2026-12-01', '2026-12-03', 0]);
  });

  void P;
});
