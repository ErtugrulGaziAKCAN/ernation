import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PHONE_MAX_PX, PHONE_QUERY, TOUCH_QUERY } from '../src/ui/viewport';

// One breakpoint (Plan "mobile web", Architecture): CSS cannot read a variable inside @media, so the
// phone range is written as the literal `(max-width: 767px)` everywhere and checked here.

const SRC = new URL('../src/', import.meta.url);
const REPO = new URL('../../', import.meta.url);

/** The narrow-window rules that predate the phone layout, by file: their widths stay as they are. */
const LEGACY: Record<string, number[]> = {
  'app.css': [900],
  'settings/settings.css': [720, 600],
  'database/board/board.css': [600],
  'database/peek/peek.css': [900],
  'editor/editor.css': [600],
};

describe('phone breakpoint', () => {
  it('every phone-range max-width @media in web/src uses exactly (max-width: 767px)', () => {
    const bad: string[] = [];
    for (const rel of readdirSync(SRC, { recursive: true }).filter((n) => n.endsWith('.css'))) {
      const css = readFileSync(new URL(rel, SRC), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      for (const m of css.matchAll(/@media\s*([^{]*)\{/g)) {
        for (const w of m[1]!.matchAll(/max-width:\s*(\d+(?:\.\d+)?)(px|em|rem)/g)) {
          const px = w[2] === 'px' ? Number(w[1]) : Number(w[1]) * 16;
          if (px > 1024) continue; // a tablet or desktop rule, not the phone range
          if (px === PHONE_MAX_PX && w[2] === 'px') continue;
          if (w[2] === 'px' && (LEGACY[rel] ?? []).includes(px)) continue;
          bad.push(`${rel}: @media ${m[1]!.trim()}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('PHONE_QUERY equals the CSS literal', () => {
    expect(PHONE_QUERY).toBe(`(max-width: ${PHONE_MAX_PX}px)`);
    expect(TOUCH_QUERY).toBe('(hover: none) and (pointer: coarse)');
    const theme = readFileSync(new URL('theme.css', SRC), 'utf8');
    expect(theme).toContain(`@media ${PHONE_QUERY} {`);
  });

  it('desktop/src/main.js minWidth is greater than PHONE_MAX_PX', () => {
    const main = readFileSync(new URL('desktop/src/main.js', REPO), 'utf8');
    const min = Number(/minWidth:\s*(\d+)/.exec(main)?.[1]);
    expect(min).toBeGreaterThan(PHONE_MAX_PX);
  });

  it('index.html viewport meta keeps interactive-widget=resizes-content and has viewport-fit=cover', () => {
    const html = readFileSync(new URL('web/index.html', REPO), 'utf8');
    const meta = /<meta name="viewport" content="([^"]*)"/.exec(html)?.[1] ?? '';
    expect(meta).toContain('interactive-widget=resizes-content');
    expect(meta).toContain('viewport-fit=cover');
  });
});
