import { beforeEach, describe, expect, it } from 'vitest';
import { en } from '../src/i18n/en';
import { tr } from '../src/i18n/tr';
import { filterSlash, readSlashUse, recordSlashUse, slashItems } from '../src/editor/slash-items';
import { memoryStorage } from './memory-storage';

// The slash menu's items (parity 2.8): groups in Notion's order, titles in the interface
// language with aliases in both, a "Suggested" group of the five most used items for an empty
// query, and a filter that folds Turkish letters.

const titles = (items: { title: string }[]) => items.map((i) => i.title);

describe('slash items', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage(), configurable: true });
  });

  it('"başlık" and "heading" both find Heading 1', () => {
    const trGroups = slashItems(tr, {});
    expect(filterSlash(trGroups, 'başlık')[0]?.key).toBe('heading1');
    expect(filterSlash(trGroups, 'heading')[0]?.key).toBe('heading1');
    const enGroups = slashItems(en, {});
    expect(filterSlash(enGroups, 'heading')[0]?.title).toBe('Heading 1');
    expect(filterSlash(enGroups, 'başlık')[0]?.title).toBe('Heading 1');
  });

  it('"/red" lists Red and Red background', () => {
    const found = filterSlash(slashItems(en, {}), 'red');
    expect(titles(found).slice(0, 2)).toEqual(['Red', 'Red background']);
    const trFound = filterSlash(slashItems(tr, {}), 'red');
    expect(titles(trFound).slice(0, 2)).toEqual(['Kırmızı', 'Kırmızı arka plan']);
  });

  it('suggested shows the five most used, only without a query', () => {
    const recent = { heading2: 9, quote: 7, divider: 5, todo: 4, callout: 3, code: 2, bullet: 1 };
    const groups = slashItems(tr, recent);
    expect(groups.map((g) => g.key)).toEqual(['suggested', 'basic', 'media', 'advanced', 'inline', 'actions', 'colors']);
    const suggested = groups[0]!;
    expect(suggested.title).toBe('Önerilenler');
    expect(suggested.items.map((i) => i.key)).toEqual(['heading2', 'quote', 'divider', 'todo', 'callout']);
    const all = filterSlash(groups, '');
    expect(all.slice(0, 5).map((i) => `${i.group}:${i.key}`)).toEqual(['suggested:heading2', 'suggested:quote', 'suggested:divider', 'suggested:todo', 'suggested:callout']);
    expect(filterSlash(groups, 'alıntı').every((i) => i.group !== 'suggested')).toBe(true);
    // Nothing used yet: no suggested group.
    expect(slashItems(tr, {}).map((g) => g.key)).not.toContain('suggested');
  });

  it('filter folds Turkish letters (ı/i, ş/s)', () => {
    const groups = slashItems(tr, {});
    expect(filterSlash(groups, 'baslik')[0]?.key).toBe('heading1');
    expect(filterSlash(groups, 'BAŞLIK')[0]?.key).toBe('heading1');
    expect(titles(filterSlash(groups, 'kirmizi')).slice(0, 2)).toEqual(['Kırmızı', 'Kırmızı arka plan']);
    expect(filterSlash(groups, 'alinti')[0]?.key).toBe('quote');
    expect(filterSlash(groups, 'zzzz')).toEqual([]);
  });

  it('every item has a title and a gray subtitle line in both languages', () => {
    for (const m of [tr, en]) {
      for (const item of filterSlash(slashItems(m, {}), '')) {
        expect(item.title.length).toBeGreaterThan(0);
        expect(item.subtitle.length).toBeGreaterThan(0);
      }
    }
    const text = filterSlash(slashItems(tr, {}), '').find((i) => i.key === 'paragraph')!;
    expect(text.subtitle).toBe('Düz metinle yazmaya başlayın.');
    expect(filterSlash(slashItems(en, {}), '').find((i) => i.key === 'paragraph')!.subtitle).toBe('Just start writing with plain text.');
  });

  it('colors: Default, then each color and its background', () => {
    const colors = slashItems(en, {}).find((g) => g.key === 'colors')!;
    expect(titles(colors.items).slice(0, 5)).toEqual(['Default', 'Gray', 'Gray background', 'Brown', 'Brown background']);
    expect(colors.items).toHaveLength(19);
  });

  it('records uses in localStorage ern.slashUse', () => {
    recordSlashUse('quote');
    recordSlashUse('quote');
    recordSlashUse('divider');
    expect(readSlashUse()).toEqual({ quote: 2, divider: 1 });
    expect(JSON.parse(localStorage.getItem('ern.slashUse')!)).toEqual({ quote: 2, divider: 1 });
  });
});
