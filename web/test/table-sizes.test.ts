import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SIZES, PHONE_TITLE_COL, SIZE_TOKENS, tableLayout } from '../src/database/table/layout';

// The table's sizes (Plan 5 Task 5, review M11): the defaults it draws with before it reads the
// theme are theme.css's own tokens, so the two cannot drift apart.

describe('table sizes (review M11)', () => {
  it('the defaults are the theme.css tokens', () => {
    const css = readFileSync(new URL('../src/theme.css', import.meta.url), 'utf8');
    const root = css.slice(css.indexOf(':root {'), css.indexOf('\n}', css.indexOf(':root {')));
    for (const [k, token] of Object.entries(SIZE_TOKENS)) {
      const m = new RegExp(`${token}:\\s*([\\d.]+)px`).exec(root);
      expect(m, token).not.toBeNull();
      expect(Number(m![1]), token).toBe(DEFAULT_SIZES[k as keyof typeof DEFAULT_SIZES]);
    }
  });

  it('on a phone the title column is capped at 160 px and only one column is frozen', () => {
    const t = tableLayout([280, 200, 200], 2, DEFAULT_SIZES, true);
    expect(PHONE_TITLE_COL).toBe(160);
    expect(t.widths).toEqual([160, 200, 200]);
    expect(t.frozen).toBe(1);
    // The sticky lefts follow the drawn widths: the next column starts where the capped one ends.
    expect(t.lefts).toEqual([24, 184, 384, 584]);
    expect(t.tableWidth).toBe(24 + 560 + 48);
    expect(tableLayout([120, 200], 1, DEFAULT_SIZES, true).widths).toEqual([120, 200]);
    expect(tableLayout([280, 200], 0, DEFAULT_SIZES, true).frozen).toBe(0);
  });

  it('desktop widths are unchanged', () => {
    const t = tableLayout([280, 200, 200], 2, DEFAULT_SIZES, false);
    expect(t.widths).toEqual([280, 200, 200]);
    expect(t.frozen).toBe(2);
    expect(t.lefts).toEqual([24, 304, 504, 704]);
    expect(t.tableWidth).toBe(24 + 680 + 48);
  });
});
