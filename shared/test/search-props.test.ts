import { describe, expect, it } from 'vitest';
import { searchPropsText, type Schema } from '../src/database';

const opt = { id: 'o1', name: 'Kırmızı seçenek', color: 'red' } as const;
const schema: Schema = {
  properties: [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    { id: 'not', name: 'Not', type: 'rich_text', config: {} },
    { id: 'secim', name: 'Seçim', type: 'select', config: { options: [opt] } },
    { id: 'coklu', name: 'Çoklu', type: 'multi_select', config: { options: [opt] } },
    { id: 'puan', name: 'Puan', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'default', divide_by: 100 } },
    { id: 'web', name: 'Web', type: 'url', config: {} },
    { id: 'eposta', name: 'E-posta', type: 'email', config: {} },
    { id: 'tel', name: 'Telefon', type: 'phone', config: {} },
    { id: 'yer', name: 'Yer', type: 'place', config: {} },
    { id: 'kisi', name: 'Kişi', type: 'people', config: { limit: null } },
    { id: 'tarih', name: 'Tarih', type: 'date', config: { date_format: 'full', time_format: '24' } },
    { id: 'f', name: 'Formül', type: 'formula', config: { expression: '"hesap"' } },
  ],
  sub_items: null,
};

describe('searchPropsText', () => {
  it('bold rich_text becomes plain folded text', () => {
    const props = {
      title: 'Başlık burada değil',
      not: [
        { type: 'text', text: 'Çok ', styles: {} },
        { type: 'text', text: 'ÖNEMLİ', styles: { bold: true } },
        { type: 'link', href: 'https://x.test', content: [{ type: 'text', text: ' Bağ', styles: { italic: true } }] },
        { type: 'mention', props: { kind: 'user', id: 'u1', date: '', label: 'Ayşe' }, content: undefined },
        { type: 'mention', props: { kind: 'page', id: 'p1', date: '', label: 'Gizli sayfa' }, content: undefined },
      ],
    };
    expect(searchPropsText(schema, props)).toBe('cok onemli bagayse');
  });

  it('url, email, phone and place name are included', () => {
    const props = {
      web: 'https://Örnek.test/yol',
      eposta: 'ali@ornek.test',
      tel: '+90 555 123',
      yer: { name: 'Kadıköy İskelesi', address: 'Rıhtım Cd.', lat: null, lng: null },
    };
    expect(searchPropsText(schema, props)).toBe('https://ornek.test/yol\nali@ornek.test\n+90 555 123\nkadikoy iskelesi rihtim cd.');
  });

  it('a select option name and a number are not', () => {
    const props = { secim: 'o1', coklu: ['o1'], puan: 42, kisi: ['u1'], tarih: { start: '2026-12-01', end: null, tz: null }, f: 'hesap', title: 'Ad' };
    expect(searchPropsText(schema, props)).toBe('');
    // A value of the wrong shape (stale after a type change) adds nothing either.
    expect(searchPropsText(schema, { not: 'düz metin', web: 12, yer: 'adres' })).toBe('');
  });

  it('the result is cut at 20,000 characters', () => {
    const long = 'a'.repeat(15_000);
    const out = searchPropsText(schema, { web: long, eposta: long });
    expect(out.length).toBe(20_000);
    expect(out.startsWith(long + '\n')).toBe(true);
  });
});
