import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SIZES, SIZE_TOKENS } from '../src/database/table/layout';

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
});
