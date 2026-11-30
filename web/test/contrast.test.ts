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

// The page editor (web/src/editor/editor.css): body, placeholder, headings, inline code, and
// the block colours (a block's text colour on the page, and text on a block background).
const COLORS = ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red', 'teal'] as const;
const editorPairs: { name: string; fg: string; bg: string[]; min: number }[] = [
  { name: 'body text on page bg', fg: 'text', bg: ['bg'], min: 4.5 },
  { name: 'placeholder (16px) on page bg', fg: 'text-tertiary', bg: ['bg'], min: 3 },
  { name: 'small-text placeholder (14px) on page bg', fg: 'text-tertiary', bg: ['bg'], min: 3 },
  ...(['H1 (30px)', 'H2 (24px)', 'H3 (20px)'] as const).map((h) => ({ name: `${h} on page bg`, fg: 'text', bg: ['bg'], min: 4.5 })),
  { name: 'inline code: red-text on code-bg over page bg', fg: 'red-text', bg: ['bg', 'code-bg'], min: 4.5 },
  { name: 'code block text on code-bg over page bg', fg: 'text', bg: ['bg', 'code-bg'], min: 4.5 },
  { name: 'drag handle / + icon on page bg', fg: 'icon-secondary', bg: ['bg'], min: 3 },
  { name: 'status banner text on gray-bg', fg: 'text', bg: ['gray-bg'], min: 4.5 },
  { name: 'lock banner text on blue-bg', fg: 'text', bg: ['blue-bg'], min: 4.5 },
  { name: 'lock banner button hover: text on button-hover over blue-bg', fg: 'text', bg: ['blue-bg', 'button-hover'], min: 4.5 },
  { name: 'read-only chip: text-secondary on gray-bg', fg: 'text-secondary', bg: ['gray-bg'], min: 4.5 },
  { name: 'style tile name: text-secondary on button-hover over menu-bg', fg: 'text-secondary', bg: ['menu-bg', 'button-hover'], min: 4.5 },
  { name: 'selected style tile: link on menu-bg', fg: 'link', bg: ['menu-bg'], min: 4.5 },
  { name: 'selected style tile hovered: link on button-hover over menu-bg', fg: 'link', bg: ['menu-bg', 'button-hover'], min: 4.5 },
  { name: 'checked to-do: text-tertiary on page bg', fg: 'text-tertiary', bg: ['bg'], min: 4.5 },
  { name: 'link in the body on page bg', fg: 'link', bg: ['bg'], min: 4.5 },
  { name: 'cursor label: bg on blue-text', fg: 'bg', bg: ['blue-text'], min: 4.5 },
  ...COLORS.flatMap((c) => [
    { name: `${c} block text on page bg`, fg: `${c}-text`, bg: ['bg'], min: 4.5 },
    { name: `text on ${c} block background`, fg: 'text', bg: [`${c}-bg`], min: 4.5 },
    { name: `${c} block text on its own background`, fg: `${c}-text`, bg: [`${c}-bg`], min: 4.5 },
    { name: `cursor caret ${c}-text on page bg`, fg: `${c}-text`, bg: ['bg'], min: 3 },
    { name: `cursor label: bg on ${c}-text`, fg: 'bg', bg: [`${c}-text`], min: 4.5 },
  ]),
];

describe.each([
  ['light', LIGHT],
  ['dark', DARK],
] as const)('%s theme editor contrast (WCAG 2.1 AA)', (_theme, tokens) => {
  it('every editor pair meets its threshold', () => {
    const failing = editorPairs
      .map((p) => ({ p, r: ratio(flatten(tokens, [...p.bg, p.fg]), flatten(tokens, p.bg)) }))
      .filter(({ p, r }) => r < p.min)
      .map(({ p, r }) => `${p.name}: ${r.toFixed(2)} < ${p.min}`);
    expect(failing).toEqual([]);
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
