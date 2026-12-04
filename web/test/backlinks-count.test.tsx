import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Backlinks } from '../src/page/Backlinks';
import { en } from '../src/i18n/en';
import { tr } from '../src/i18n/tr';

// GET /api/pages/:id counts visible backlinks up to 100 (P6-R78): from 100 on the page says "99+".

const first = [{ id: 'a', title: 'A', icon: null, kind: 'page' as const }];

describe('the backlink count', () => {
  it('shows the count up to 99 and "99+" from 100 on, in both modes and both languages', () => {
    expect(tr.backlinks.count(99)).toBe('99 geri bağlantı');
    expect(tr.backlinks.count(100)).toBe('99+ geri bağlantı');
    expect(en.backlinks.count(1)).toBe('1 backlink');
    expect(en.backlinks.count(100)).toBe('99+ backlinks');
    const popover = renderToStaticMarkup(<Backlinks pageId="p" backlinks={{ mode: 'popover', count: 100, first }} />);
    expect(popover).toMatch(/99\+ (geri bağlantı|backlinks)/);
    const expanded = renderToStaticMarkup(<Backlinks pageId="p" backlinks={{ mode: 'expanded', count: 100, first }} />);
    expect(expanded).toContain('<span class="backlinks-n">99+</span>');
    const few = renderToStaticMarkup(<Backlinks pageId="p" backlinks={{ mode: 'expanded', count: 7, first }} />);
    expect(few).toContain('<span class="backlinks-n">7</span>');
  });

  it('a capped count shows no partial list: the newest-first full list comes with "Tümünü göster" (P6-R79)', () => {
    // At the cap, the server's first 20 are the newest of an arbitrary 100, not of all: not shown.
    const expanded = renderToStaticMarkup(<Backlinks pageId="p" backlinks={{ mode: 'expanded', count: 100, first }} />);
    expect(expanded).not.toContain('data-testid="backlink-item"');
    expect(expanded).toContain('data-testid="backlinks-show-all"');
    const few = renderToStaticMarkup(<Backlinks pageId="p" backlinks={{ mode: 'expanded', count: 7, first }} />);
    expect(few).toContain('data-testid="backlink-item"');
  });
});
