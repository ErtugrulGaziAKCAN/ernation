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
  { name: 'storage warning (Ayarlar › Çalışma alanı) text on yellow-bg', fg: 'text', bg: ['yellow-bg'], min: 4.5 },
  { name: 'storage warning icon on yellow-bg', fg: 'icon-secondary', bg: ['yellow-bg'], min: 3 },
  { name: 'storage usage text (secondary) on page bg', fg: 'text-secondary', bg: ['bg'], min: 4.5 },
  { name: 'lock banner button hover: text on button-hover over blue-bg', fg: 'text', bg: ['blue-bg', 'button-hover'], min: 4.5 },
  { name: 'read-only chip: text-secondary on gray-bg', fg: 'text-secondary', bg: ['gray-bg'], min: 4.5 },
  { name: 'style tile name: text-secondary on button-hover over menu-bg', fg: 'text-secondary', bg: ['menu-bg', 'button-hover'], min: 4.5 },
  { name: 'selected style tile: link on menu-bg', fg: 'link', bg: ['menu-bg'], min: 4.5 },
  { name: 'selected style tile hovered: link on button-hover over menu-bg', fg: 'link', bg: ['menu-bg', 'button-hover'], min: 4.5 },
  { name: 'checked to-do: text-tertiary on page bg', fg: 'text-tertiary', bg: ['bg'], min: 4.5 },
  { name: 'link in the body on page bg', fg: 'link', bg: ['bg'], min: 4.5 },
  { name: 'cursor label: bg on blue-text', fg: 'bg', bg: ['blue-text'], min: 4.5 },
  // Our blocks (Task 6, web/src/editor/blocks).
  { name: 'code block bar (language, wrap, copy): text-secondary on code-bg over page bg', fg: 'text-secondary', bg: ['bg', 'code-bg'], min: 4.5 },
  { name: 'code block bar hovered: text-secondary on button-hover over code-bg', fg: 'text-secondary', bg: ['bg', 'code-bg', 'button-hover'], min: 4.5 },
  { name: 'code block wrap on: text on button-hover over code-bg', fg: 'text', bg: ['bg', 'code-bg', 'button-hover'], min: 4.5 },
  { name: 'code caption: text-secondary on code-bg', fg: 'text-secondary', bg: ['bg', 'code-bg'], min: 4.5 },
  { name: 'code caption placeholder: text-tertiary on code-bg', fg: 'text-tertiary', bg: ['bg', 'code-bg'], min: 3 },
  { name: 'language picker option: text on menu-bg', fg: 'text', bg: ['menu-bg'], min: 4.5 },
  { name: 'language picker active option: text on bg-hover', fg: 'text', bg: ['bg-hover'], min: 4.5 },
  { name: 'language picker "no results": text-secondary on menu-bg', fg: 'text-secondary', bg: ['menu-bg'], min: 4.5 },
  { name: 'language search: text on page bg', fg: 'text', bg: ['bg'], min: 4.5 },
  { name: 'language search placeholder: text-tertiary on page bg', fg: 'text-tertiary', bg: ['bg'], min: 3 },
  { name: 'empty equation / diagram: text-tertiary on code-bg', fg: 'text-tertiary', bg: ['bg', 'code-bg'], min: 4.5 },
  { name: 'invalid equation / diagram: red-text on code-bg', fg: 'red-text', bg: ['bg', 'code-bg'], min: 4.5 },
  { name: 'equation / diagram source: text on code-bg', fg: 'text', bg: ['bg', 'code-bg'], min: 4.5 },
  { name: 'equation hovered: text on button-hover over page bg', fg: 'text', bg: ['bg', 'button-hover'], min: 4.5 },
  { name: 'source popup hint: text-secondary on menu-bg', fg: 'text-secondary', bg: ['menu-bg'], min: 4.5 },
  { name: 'source popup error: red-text on menu-bg', fg: 'red-text', bg: ['menu-bg'], min: 4.5 },
  { name: 'source popup "Tamam": accent-text on accent', fg: 'accent-text', bg: ['accent'], min: 4.5 },
  { name: 'table of contents item: text-secondary on page bg', fg: 'text-secondary', bg: ['bg'], min: 4.5 },
  { name: 'table of contents item hovered: text-secondary on button-hover', fg: 'text-secondary', bg: ['bg', 'button-hover'], min: 4.5 },
  { name: 'table of contents empty: text-tertiary on page bg', fg: 'text-tertiary', bg: ['bg'], min: 4.5 },
  { name: 'breadcrumb block item: text-secondary on page bg', fg: 'text-secondary', bg: ['bg'], min: 4.5 },
  { name: 'breadcrumb block separator: text-tertiary on page bg', fg: 'text-tertiary', bg: ['bg'], min: 4.5 },
  { name: 'page link / subpage title: text on page bg', fg: 'text', bg: ['bg'], min: 4.5 },
  { name: 'page link hovered: text on button-hover', fg: 'text', bg: ['bg', 'button-hover'], min: 4.5 },
  { name: 'page link icon: icon-secondary on page bg', fg: 'icon-secondary', bg: ['bg'], min: 3 },
  { name: '"Erişilemeyen sayfa": text-tertiary on page bg', fg: 'text-tertiary', bg: ['bg'], min: 4.5 },
  { name: 'mention "@": text-secondary on page bg', fg: 'text-secondary', bg: ['bg'], min: 4.5 },
  { name: 'callout text on its default gray background', fg: 'text', bg: ['gray-bg'], min: 4.5 },
  // Menus, toolbar and block selection (Task 7: SlashMenu, BlockMenu, Toolbar, selection.ts).
  { name: 'slash / mention row title: text on menu-bg', fg: 'text', bg: ['menu-bg'], min: 4.5 },
  { name: 'slash row title highlighted: text on bg-hover', fg: 'text', bg: ['bg-hover'], min: 4.5 },
  { name: 'slash row subtitle: text-secondary on menu-bg', fg: 'text-secondary', bg: ['menu-bg'], min: 4.5 },
  { name: 'slash row subtitle highlighted: text-secondary on bg-hover', fg: 'text-secondary', bg: ['bg-hover'], min: 4.5 },
  { name: 'slash group heading: text-secondary on menu-bg', fg: 'text-secondary', bg: ['menu-bg'], min: 4.5 },
  { name: 'slash "no results": text-secondary on menu-bg', fg: 'text-secondary', bg: ['menu-bg'], min: 4.5 },
  { name: 'slash icon box: text-secondary on page bg', fg: 'text-secondary', bg: ['bg'], min: 4.5 },
  { name: 'block menu search: text on input-bg', fg: 'text', bg: ['input-bg'], min: 4.5 },
  { name: 'block menu search placeholder: text-tertiary on input-bg', fg: 'text-tertiary', bg: ['input-bg'], min: 3 },
  { name: 'block menu shortcut hint: text-tertiary on menu-bg', fg: 'text-tertiary', bg: ['menu-bg'], min: 4.5 },
  { name: 'block menu shortcut hint hovered: text-tertiary on bg-hover', fg: 'text-tertiary', bg: ['bg-hover'], min: 4.5 },
  { name: 'colour swatch "A" (default): text on menu-bg', fg: 'text', bg: ['menu-bg'], min: 4.5 },
  { name: 'selected block text: text on drop-inside over page bg', fg: 'text', bg: ['bg', 'drop-inside'], min: 4.5 },
  { name: 'page picker active option: text on bg-hover', fg: 'text', bg: ['bg-hover'], min: 4.5 },
  // Media blocks, bookmark, pickers and page icons (Task 9: blocks/media.tsx, pdf.tsx, bookmark.tsx, IconPicker, CoverPicker).
  { name: 'media caption: text-secondary on page bg', fg: 'text-secondary', bg: ['bg'], min: 4.5 },
  { name: 'empty media block / "Yükleniyor…": text-secondary on bg-hover', fg: 'text-secondary', bg: ['bg-hover'], min: 4.5 },
  { name: 'empty media block hovered: text on button-hover over bg-hover', fg: 'text', bg: ['bg-hover', 'button-hover'], min: 4.5 },
  { name: 'media icon: icon-secondary on bg-hover', fg: 'icon-secondary', bg: ['bg-hover'], min: 3 },
  { name: 'file row name: text on bg-hover', fg: 'text', bg: ['bg-hover'], min: 4.5 },
  { name: 'file row size and "İndir": text-secondary on bg-hover', fg: 'text-secondary', bg: ['bg-hover'], min: 4.5 },
  { name: 'file row "İndir" hovered: text on button-hover over bg-hover', fg: 'text', bg: ['bg-hover', 'button-hover'], min: 4.5 },
  { name: 'PDF bar name: text on page bg', fg: 'text', bg: ['bg'], min: 4.5 },
  { name: 'PDF bar "Aç" / "İndir": text-secondary on page bg', fg: 'text-secondary', bg: ['bg'], min: 4.5 },
  { name: 'PDF bar link hovered: text on button-hover over page bg', fg: 'text', bg: ['bg', 'button-hover'], min: 4.5 },
  { name: 'resize handle / full-screen button: text on menu-bg', fg: 'text', bg: ['menu-bg'], min: 4.5 },
  { name: 'bookmark title: text on page bg', fg: 'text', bg: ['bg'], min: 4.5 },
  { name: 'bookmark description: text-secondary on page bg', fg: 'text-secondary', bg: ['bg'], min: 4.5 },
  { name: 'bookmark hovered: text on bg-hover', fg: 'text', bg: ['bg-hover'], min: 4.5 },
  { name: 'bookmark description hovered: text-secondary on bg-hover', fg: 'text-secondary', bg: ['bg-hover'], min: 4.5 },
  { name: 'bookmark address field: text on input-bg', fg: 'text', bg: ['input-bg'], min: 4.5 },
  { name: 'bookmark address placeholder: text-tertiary on input-bg', fg: 'text-tertiary', bg: ['input-bg'], min: 3 },
  { name: 'bookmark field error: danger-text on bg-hover', fg: 'danger-text', bg: ['bg-hover'], min: 4.5 },
  { name: 'picker tab: text-secondary on menu-bg', fg: 'text-secondary', bg: ['menu-bg'], min: 4.5 },
  { name: 'picker tab hovered: text-secondary on button-hover over menu-bg', fg: 'text-secondary', bg: ['menu-bg', 'button-hover'], min: 4.5 },
  { name: 'picker tab selected (and its underline): text on menu-bg', fg: 'text', bg: ['menu-bg'], min: 4.5 },
  { name: 'picker hint, group title, "Sonuç yok": text-secondary on menu-bg', fg: 'text-secondary', bg: ['menu-bg'], min: 4.5 },
  { name: 'picker "Yükle" / "Kaydet": accent-text on accent', fg: 'accent-text', bg: ['accent'], min: 4.5 },
  { name: 'picker error: danger-text on menu-bg', fg: 'danger-text', bg: ['menu-bg'], min: 4.5 },
  { name: 'icon colour "Varsayılan" swatch: text on menu-bg', fg: 'text', bg: ['menu-bg'], min: 3 },
  { name: 'icon colour swatch selected ring: accent on menu-bg', fg: 'accent', bg: ['menu-bg'], min: 3 },
  // The version history (Task 10, web/src/history): its panel on sidebar-bg and the comparison marks.
  { name: 'history title, date and toggle label: text on sidebar-bg', fg: 'text', bg: ['sidebar-bg'], min: 4.5 },
  { name: 'history names, "Geri yüklendi", empty text, toggle: text-secondary on sidebar-bg', fg: 'text-secondary', bg: ['sidebar-bg'], min: 4.5 },
  { name: 'history row hovered or selected: text on bg-hover', fg: 'text', bg: ['bg-hover'], min: 4.5 },
  { name: 'history row hovered or selected, names: text-secondary on bg-hover', fg: 'text-secondary', bg: ['bg-hover'], min: 4.5 },
  { name: 'history selected row marker: text-secondary on bg-hover', fg: 'text-secondary', bg: ['bg-hover'], min: 3 },
  { name: 'history close icon: icon-secondary on sidebar-bg', fg: 'icon-secondary', bg: ['sidebar-bg'], min: 3 },
  { name: 'topbar "Geçmiş" pressed: icon-secondary on button-hover over page bg', fg: 'icon-secondary', bg: ['bg', 'button-hover'], min: 3 },
  { name: 'history "Geri yükle": accent-text on accent', fg: 'accent-text', bg: ['accent'], min: 4.5 },
  { name: 'show changes, added block: text on green-bg', fg: 'text', bg: ['green-bg'], min: 4.5 },
  { name: 'show changes, changed block: text on yellow-bg', fg: 'text', bg: ['yellow-bg'], min: 4.5 },
  { name: 'show changes, removed block: red-text on page bg', fg: 'red-text', bg: ['bg'], min: 4.5 },
  // The marks' non-colour cues (bars and glyphs, 3:1): against the page beside them and their own tint.
  ...(['green', 'yellow'] as const).flatMap((c) => [
    { name: `show changes ${c} bar and glyph on page bg`, fg: `${c}-text`, bg: ['bg'], min: 3 },
    { name: `show changes ${c} bar on its tint`, fg: `${c}-text`, bg: [`${c}-bg`], min: 3 },
  ]),
  { name: 'show changes removed bar and glyph: red-text on page bg', fg: 'red-text', bg: ['bg'], min: 3 },
  // Presence and find in page (Task 11: editor/Presence.tsx, editor/FindBar.tsx).
  { name: 'presence "+N": text-secondary on page bg', fg: 'text-secondary', bg: ['bg'], min: 4.5 },
  { name: 'presence avatar hovered: icon-secondary on button-hover over page bg', fg: 'icon-secondary', bg: ['bg', 'button-hover'], min: 3 },
  { name: 'presence "+N" hovered or open: text-secondary on button-hover over page bg', fg: 'text-secondary', bg: ['bg', 'button-hover'], min: 4.5 },
  { name: 'presence list name: text on menu-bg', fg: 'text', bg: ['menu-bg'], min: 4.5 },
  { name: 'presence list status: text-secondary on menu-bg', fg: 'text-secondary', bg: ['menu-bg'], min: 4.5 },
  { name: 'presence list row hovered: text on bg-hover', fg: 'text', bg: ['bg-hover'], min: 4.5 },
  { name: 'presence list row hovered, status: text-secondary on bg-hover', fg: 'text-secondary', bg: ['bg-hover'], min: 4.5 },
  { name: 'find query: text on menu-bg', fg: 'text', bg: ['menu-bg'], min: 4.5 },
  { name: 'find placeholder "Sayfada bul": text-tertiary on menu-bg', fg: 'text-tertiary', bg: ['menu-bg'], min: 3 },
  { name: 'find count / "Sonuç yok": text-secondary on menu-bg', fg: 'text-secondary', bg: ['menu-bg'], min: 4.5 },
  { name: 'find previous / next / close icons: icon-secondary on menu-bg', fg: 'icon-secondary', bg: ['menu-bg'], min: 3 },
  { name: 'find icons hovered: icon-secondary on button-hover over menu-bg', fg: 'icon-secondary', bg: ['menu-bg', 'button-hover'], min: 3 },
  { name: 'find focus ring: accent on menu-bg', fg: 'accent', bg: ['menu-bg'], min: 3 },
  { name: 'find match: text on yellow-bg3 over page bg', fg: 'text', bg: ['bg', 'yellow-bg3'], min: 4.5 },
  { name: 'find current match: text on orange-bg3 over page bg', fg: 'text', bg: ['bg', 'orange-bg3'], min: 4.5 },
  { name: 'find match in a code block: text on yellow-bg3 over code-bg', fg: 'text', bg: ['bg', 'code-bg', 'yellow-bg3'], min: 4.5 },
  // A match paints its text in `text` (::highlight sets the colour), so coloured text, links and inline code read as above.
  ...COLORS.filter((c) => c !== 'teal').flatMap((c) => [
    // Lucide page icons in a block colour, and the picker's colour swatches (graphics, 3:1).
    { name: `Lucide page icon: ${c}-text on page bg`, fg: `${c}-text`, bg: ['bg'], min: 3 },
    { name: `Lucide page icon: ${c}-text on sidebar-bg`, fg: `${c}-text`, bg: ['sidebar-bg'], min: 3 },
    { name: `Lucide page icon in an active row: ${c}-text on button-hover over sidebar-bg`, fg: `${c}-text`, bg: ['sidebar-bg', 'button-hover'], min: 3 },
    { name: `Lucide page icon in a tab: ${c}-text on tab-strip-bg`, fg: `${c}-text`, bg: ['tab-strip-bg'], min: 3 },
    { name: `icon colour swatch: ${c}-text on menu-bg`, fg: `${c}-text`, bg: ['menu-bg'], min: 3 },
  ]),
  ...COLORS.filter((c) => c !== 'teal').flatMap((c) => [
    { name: `colour swatch "A": ${c}-text on menu-bg`, fg: `${c}-text`, bg: ['menu-bg'], min: 4.5 },
    // The swatch is a hidden graphic beside its named row (non-text contrast, 3:1) when the row is hovered.
    { name: `colour swatch "A" (graphic): ${c}-text on bg-hover`, fg: `${c}-text`, bg: ['bg-hover'], min: 3 },
    { name: `colour swatch "A": text on ${c}-bg`, fg: 'text', bg: [`${c}-bg`], min: 4.5 },
  ]),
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
