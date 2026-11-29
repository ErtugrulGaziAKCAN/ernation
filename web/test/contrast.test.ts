import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CONSENT_COLORS, CONSENT_TOKENS, type ConsentRole } from '@ernation/shared';
import { DARK, LIGHT, flatten, pairs, ratio } from './contrast-lib';

describe.each([
  ['light', LIGHT],
  ['dark', DARK],
] as const)('%s theme contrast (WCAG 2.1 AA)', (_theme, tokens) => {
  it('every real foreground/background pair meets its threshold', () => {
    const failing = pairs
      .map((p) => ({ p, r: ratio(flatten(tokens, [...p.bg, ...p.fg]), flatten(tokens, p.bg)) }))
      .filter(({ p, r }) => r < p.min)
      .map(({ p, r }) => `${p.name}: ${r.toFixed(2)} < ${p.min}`);
    expect(failing).toEqual([]);
  });
});

describe.each([
  ['light', LIGHT],
  ['dark', DARK],
] as const)('%s theme text hierarchy', (_theme, tokens) => {
  const on = (fg: string, bg: string) => ratio(flatten(tokens, [bg, fg]), flatten(tokens, [bg]));
  it('secondary text keeps a visible step above tertiary (>= 1.2x the contrast)', () => {
    for (const bg of ['bg', 'sidebar-bg']) expect(on('text-secondary', bg) / on('text-tertiary', bg)).toBeGreaterThanOrEqual(1.2);
  });
  it('sidebar rows keep a step above sidebar section headers', () => {
    expect(on('sidebar-text', 'sidebar-bg') / on('sidebar-section', 'sidebar-bg')).toBeGreaterThanOrEqual(1.2);
  });
});

describe('every text colour token used in the CSS is measured', () => {
  it('appears in at least one pair', () => {
    const dir = new URL('../src/', import.meta.url);
    const used = new Set<string>();
    for (const f of readdirSync(dir, { recursive: true }).filter((n) => n.endsWith('.css'))) {
      for (const m of readFileSync(new URL(f, dir), 'utf8').matchAll(/var\(--([\w-]+)\)/g)) {
        const n = m[1]!;
        if (/size|weight|line|padding|width|height|^avatar-/.test(n)) continue;
        if (/(^|-)text($|-)|^link$|-ink$/.test(n) || n === 'danger-text') used.add(n);
      }
    }
    const measured = new Set(pairs.map((p) => p.fg[0]));
    // Rows whose colour is a bare token colour for a UI fill are in the list under their own names.
    expect([...used].filter((n) => !measured.has(n))).toEqual([]);
  });
});

describe('the consent page’s colours (shared/src/consent-colors.ts)', () => {
  it.each([
    ['light', LIGHT],
    ['dark', DARK],
  ] as const)('are the %s theme tokens’ values', (theme, tokens) => {
    for (const role of Object.keys(CONSENT_TOKENS) as ConsentRole[]) {
      expect(CONSENT_COLORS[theme][role], role).toBe(tokens[CONSENT_TOKENS[role]]);
    }
  });
});
