import { readFileSync } from 'node:fs';
import { CONSENT_PAIRS, CONSENT_TOKENS } from '@ernation/shared';

// Pair list and colour maths for contrast.test.ts.
// WCAG 2.1 AA contrast of the real (foreground, background) pairs in the CSS,
// light and dark. Readability beats Notion pixel parity (spec §3, task 16).
// Thresholds: text 4.5; large text (>= 18px, or >= 14px bold) and
// placeholders 3; UI parts (icons, focus rings) 3. Disabled items are exempt.

const css = readFileSync(new URL('../src/theme.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function block(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('\n}', start));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/--([\w-]+):\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
  return out;
}
export const LIGHT = block(':root');
export const DARK = { ...LIGHT, ...block(":root[data-theme='dark']") };

type Rgba = [number, number, number, number];
function parse(v: string): Rgba {
  // A token naming another (`var(--x)`) is that token's colour in the same theme (resolve()).
  if (v.startsWith('var(')) throw new Error(`unresolved ${v}`);
  const hex = /^#([0-9a-f]{6})$/i.exec(v);
  if (hex) {
    const n = parseInt(hex[1]!, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const m = /^rgba?\(([^)]+)\)$/.exec(v);
  if (!m) throw new Error(`cannot parse colour ${v}`);
  const p = m[1]!.split(',').map((s) => parseFloat(s));
  return [p[0]!, p[1]!, p[2]!, p[3] ?? 1];
}
// Composite layers bottom-first into one opaque colour.
/** A token's value, following `var(--x)` references within the same theme. */
function resolve(tokens: Record<string, string>, v: string): string {
  for (let i = 0; i < 10; i++) {
    const m = /^var\(--([\w-]+)\)$/.exec(v);
    if (!m) return v;
    v = tokens[m[1]!] ?? v;
  }
  return v;
}
export function flatten(tokens: Record<string, string>, layers: string[]): [number, number, number] {
  let acc: [number, number, number] = [255, 255, 255];
  for (const l of layers) {
    const [r, g, b, a] = parse(resolve(tokens, tokens[l] ?? l));
    acc = [r * a + acc[0] * (1 - a), g * a + acc[1] * (1 - a), b * a + acc[2] * (1 - a)];
  }
  return acc;
}
function lum([r, g, b]: [number, number, number]): number {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
export function ratio(a: [number, number, number], b: [number, number, number]): number {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

export interface Pair {
  name: string;
  fg: string[]; // layers (an overlay such as button-hover composites over what is below)
  bg: string[];
  min: number;
}
const TEXT = 4.5;
const LARGE = 3; // large text, placeholders, UI parts
export const pairs: Pair[] = [];
function add(name: string, fg: string, bg: string | string[], min: number): void {
  pairs.push({ name, fg: [fg], bg: Array.isArray(bg) ? bg : [bg], min });
}

const surfaces = ['bg', 'sidebar-bg', 'menu-bg', 'input-bg', 'tab-strip-bg', 'tab-active-bg'];
for (const s of surfaces) add(`text on ${s}`, 'text', s, TEXT);
for (const s of ['bg', 'sidebar-bg', 'menu-bg', 'input-bg', 'tab-strip-bg']) add(`text-secondary on ${s}`, 'text-secondary', s, TEXT);
for (const s of ['bg', 'sidebar-bg', 'menu-bg']) add(`text-tertiary (hints, empty, heading) on ${s}`, 'text-tertiary', s, TEXT);
add('text-tertiary placeholder on input-bg', 'text-tertiary', 'input-bg', LARGE);
add('text-tertiary page-title placeholder (40px) on bg', 'text-tertiary', 'bg', LARGE);
for (const [n, l] of [
  ['bg-hover', ['bg-hover']],
  ['button-hover over bg', ['bg', 'button-hover']],
  ['button-hover over sidebar-bg', ['sidebar-bg', 'button-hover']],
  ['button-hover over menu-bg', ['menu-bg', 'button-hover']],
  ['button-hover over tab-strip-bg', ['tab-strip-bg', 'button-hover']],
  ['bg-hover over menu-bg (menu item hover)', ['menu-bg', 'bg-hover']],
] as const) {
  add(`text on ${n}`, 'text', [...l], TEXT);
  add(`text-secondary on ${n}`, 'text-secondary', [...l], TEXT);
  add(`text-tertiary on ${n}`, 'text-tertiary', [...l], TEXT);
  add(`sidebar-text on ${n}`, 'sidebar-text', [...l], TEXT);
  add(`sidebar-section on ${n}`, 'sidebar-section', [...l], TEXT);
  add(`icon-secondary on ${n}`, 'icon-secondary', [...l], LARGE);
}
for (const s of ['sidebar-bg', 'bg']) {
  add(`sidebar-text on ${s}`, 'sidebar-text', s, TEXT);
  add(`sidebar-section (12px header) on ${s}`, 'sidebar-section', s, TEXT);
  add(`icon-secondary on ${s}`, 'icon-secondary', s, LARGE);
}
for (const s of ['menu-bg', 'tab-active-bg', 'input-bg']) add(`icon-secondary on ${s}`, 'icon-secondary', s, LARGE);
for (const t of ['gray-bg', 'gray-bg3', 'blue-bg']) add(`text on ${t} (chips, avatars, search)`, 'text', t, TEXT);
for (const t of ['gray-bg', 'blue-bg']) {
  add(`text-secondary on ${t} (badge, note)`, 'text-secondary', t, TEXT);
  add(`icon-secondary on ${t}`, 'icon-secondary', t, LARGE);
}
add('selected drop target: sidebar-text on drop-inside over sidebar-bg', 'sidebar-text', ['sidebar-bg', 'drop-inside'], TEXT);
add('primary button: accent-text on accent', 'accent-text', 'accent', TEXT);
add('danger button: accent-text on danger', 'accent-text', 'danger', TEXT);
add('toast: toast-text on toast-bg', 'toast-text', 'toast-bg', TEXT);
add('auth mark: bg on text', 'bg', 'text', TEXT);
for (const s of ['bg', 'menu-bg', 'input-bg', 'bg-hover']) add(`error text: danger-text on ${s}`, 'danger-text', s, TEXT);
add('danger menu item hover over menu-bg', 'danger-text', ['menu-bg', 'bg-hover'], TEXT);
for (const s of ['menu-bg', 'bg', 'blue-bg']) add(`link: link on ${s}`, 'link', s, TEXT);
for (const s of ['bg', 'sidebar-bg', 'menu-bg', 'input-bg']) add(`focus ring / selected border: accent on ${s}`, 'accent', s, LARGE);
add('drop line: drop-line on sidebar-bg', 'drop-line', 'sidebar-bg', LARGE);
add('switch on: accent vs bg', 'accent', 'bg', LARGE);
for (const s of ['bg', 'menu-bg']) add(`switch off track: switch-off vs ${s}`, 'switch-off', s, LARGE);
add('switch off knob: bg on switch-off', 'bg', 'switch-off', LARGE);
add('starred icon: yellow-text on sidebar-bg', 'yellow-text', 'sidebar-bg', LARGE);
add('starred icon: yellow-text on bg', 'yellow-text', 'bg', LARGE);
add('google mark: blue-text on bg', 'blue-text', 'bg', LARGE);
for (const c of ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red', 'teal']) {
  add(`${c} text on page bg`, `${c}-text`, 'bg', TEXT);
  add(`${c} text on its tag background`, `${c}-text`, `${c}-bg`, TEXT);
  add(`${c} avatar initials (ink) on its bg3, 12px`, `${c}-ink`, `${c}-bg3`, TEXT);
}
// Database option tags (Plan 4 Task 10, parity "açık pastel dolgu, koyu metin"): the colour's ink
// on its tertiary background (its `-text` on `-bg3` is under 4.5:1 in both themes), the default
// colour's neutral pair; number bars and rings are UI parts on the page.
for (const c of ['default', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red', 'teal']) {
  add(`database tag: ${c}-ink on ${c}-bg3`, `${c}-ink`, `${c}-bg3`, TEXT);
  if (c !== 'default') add(`database number bar: ${c}-text vs bg`, `${c}-text`, 'bg', LARGE);
}
// The button block (Plan 6 Task 11): its text and its gear icon on the resting and hovered fill.
for (const t of ['button-bg', 'button-bg-hover']) {
  add(`button block: text on ${t}`, 'text', t, TEXT);
  add(`button block: icon-secondary on ${t}`, 'icon-secondary', t, LARGE);
}
// Comments in the editor (Plan 6 Task 4): commented text and links in it on the open and the
// selected highlight; the block badge and the reaction chips (text-secondary on bg, text on the
// highlight when the reader reacted); the underline is a UI part against the page.
for (const t of ['comment-bg', 'comment-bg-active']) {
  add(`commented text: text on ${t} over bg`, 'text', ['bg', t], TEXT);
  add(`commented link: link on ${t} over bg`, 'link', ['bg', t], TEXT);
}
add('comment underline vs bg', 'comment-underline', 'bg', LARGE);
add('block comment badge and reaction chip: text-secondary on bg', 'text-secondary', 'bg', TEXT);
add('own reaction chip: text on comment-bg over bg', 'text', ['bg', 'comment-bg'], TEXT);
add('database empty and restricted values: text-tertiary on bg', 'text-tertiary', 'bg', TEXT);
add('database header and property names: text-secondary on bg', 'text-secondary', 'bg', TEXT);
add('database formula error: danger-text on bg', 'danger-text', 'bg', TEXT);
add('database open-row button: text-secondary on menu-bg', 'text-secondary', 'menu-bg', TEXT);
// The property menu and formula editor (Plan 4 Task 11): colour swatches are the option's bg3 with a
// ring of the colour's text (the default colour's ink) as a UI part on the menu; the editor draws
// strings green, comments secondary, unknown names in the error colour and property chips as blue
// tags on the field's background.
for (const c of ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red']) add(`database colour swatch ring: ${c}-text vs menu-bg`, `${c}-text`, 'menu-bg', LARGE);
add('database colour swatch ring: default-ink vs menu-bg', 'default-ink', 'menu-bg', LARGE);
add('database formula string: green-text on input-bg', 'green-text', 'input-bg', TEXT);
add('database formula comment: text-secondary on input-bg', 'text-secondary', 'input-bg', TEXT);
add('database formula unknown name: danger-text on input-bg', 'danger-text', 'input-bg', TEXT);
add('database formula chip: blue-ink on blue-bg3 over input-bg', 'blue-ink', ['input-bg', 'blue-bg3'], TEXT);
add('database formula help and result: text-secondary on menu-bg', 'text-secondary', 'menu-bg', TEXT);
add('database delete button: accent-text on danger', 'accent-text', 'danger', TEXT);

// Charts (Plan 5 Task 7, F30): every series colour is a chart mark on the page (3:1); axis and
// data labels are text (4.5:1); the axis line is a UI part (3:1). Grid lines are decoration.
for (const c of ['default', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red']) add(`chart series: chart-${c} vs bg`, `chart-${c}`, 'bg', LARGE);
add('chart axis and data labels: chart-label on bg', 'chart-label', 'bg', TEXT);
add('chart tooltip: text on menu-bg', 'text', 'menu-bg', TEXT);
add('chart axis line: chart-axis vs bg', 'chart-axis', 'bg', LARGE);

// The full table (Plan 5 Task 5): the row handle and the group and sub-item toggles are UI parts;
// the drop line and the column resize line too; calculation names and group counts are text, also
// on a hovered row; a group's name is Plan 4's tag (above).
add('table row handle and toggles: icon-secondary vs bg', 'icon-secondary', 'bg', LARGE);
add('table drop line and column resize line: accent vs bg', 'accent', 'bg', LARGE);
add('table calculation names and group counts: text-tertiary on bg', 'text-tertiary', 'bg', TEXT);
add('table calculation on a hovered row: text-tertiary on button-hover over bg', 'text-tertiary', ['bg', 'button-hover'], TEXT);
add('table calculation value: text on bg', 'text', 'bg', TEXT);
// Boards and lists (Plan 5 Task 6, F30): a card's title and its property chips on the card; a
// column's count, "Yeni sayfa" and "Daha fazla yükle" on a coloured column's background (the
// option's --<c>-bg, the default colour's grey); column tags are Plan 4's tag (ink on bg3, above).
add('board card title: text on board-card-bg', 'text', 'board-card-bg', TEXT);
add('board card property: text-secondary on board-card-bg', 'text-secondary', 'board-card-bg', TEXT);
add('board card on hover: text on button-hover over board-card-bg', 'text', ['board-card-bg', 'button-hover'], TEXT);
add('board column count and buttons: text-secondary on bg', 'text-secondary', 'bg', TEXT);
for (const c of ['default', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red', 'teal']) {
  add(`board coloured column count and buttons: text-secondary on ${c}-bg`, 'text-secondary', `${c}-bg`, TEXT);
  add(`board coloured column button hover: text-secondary on button-hover over ${c}-bg`, 'text-secondary', [`${c}-bg`, 'button-hover'], TEXT);
  add(`board column tag on its coloured column: ${c}-ink on ${c}-bg3`, `${c}-ink`, `${c}-bg3`, TEXT);
  add(`board drop line on a coloured column: link vs ${c}-bg`, 'link', `${c}-bg`, LARGE);
  add(`board column icons on a coloured column: icon-secondary vs ${c}-bg`, 'icon-secondary', `${c}-bg`, LARGE);
}
add('board hidden groups and swimlane names: text-secondary on bg', 'text-secondary', 'bg', TEXT);
add('board drop line and drop target: link vs bg', 'link', 'bg', LARGE);
add('list row properties: text-secondary on bg', 'text-secondary', 'bg', TEXT);

// The calendar (Plan 5 Task 13): today's number on its marker; the neighbouring months' days and
// the weekday names; "+{n} daha", the notes and the Tarihsiz count, also hovered or pressed; a
// day's number while a drag would drop there. Event bars are Plan 4's tags (above).
add('calendar today: cal-today-text on cal-today', 'cal-today-text', 'cal-today', TEXT);
add('calendar outside days and weekday names: cal-outside on bg', 'cal-outside', 'bg', TEXT);
add('calendar "+n daha", notes and counts: text-secondary on bg', 'text-secondary', 'bg', TEXT);
add('calendar hovered "+n daha" and pressed Tarihsiz: text-secondary on button-hover over bg', 'text-secondary', ['bg', 'button-hover'], TEXT);
add('calendar day number on a drop target: text on drop-inside over bg', 'text', ['bg', 'drop-inside'], TEXT);
add('calendar outside day on a drop target: cal-outside on drop-inside over bg', 'cal-outside', ['bg', 'drop-inside'], TEXT);

// The OAuth consent page the Worker renders (worker/src/oauth/authorize.ts), by its theme tokens.
for (const [fg, bg, min] of CONSENT_PAIRS) add(`consent page: ${fg} (${CONSENT_TOKENS[fg]}) on ${bg} (${CONSENT_TOKENS[bg]})`, CONSENT_TOKENS[fg], CONSENT_TOKENS[bg], min);
// The gallery (Plan 5 Task 12): the card's title and values on the card and on a hovered card, the
// content preview's text (and a page out of reach in it) on the preview, and the drop bar.
add('gallery card title and values: text on gallery-card-bg', 'text', 'gallery-card-bg', TEXT);
add('gallery hovered card: text on gallery-card-hover', 'text', 'gallery-card-hover', TEXT);
add('gallery card property names and empty notes: text-secondary on gallery-card-bg', 'text-secondary', 'gallery-card-bg', TEXT);
add('gallery content preview: text-secondary on gallery-preview-bg', 'text-secondary', 'gallery-preview-bg', TEXT);
add('gallery preview, unavailable page: text-tertiary on gallery-preview-bg', 'text-tertiary', 'gallery-preview-bg', TEXT);
add('gallery drop bar: drop-line on bg', 'drop-line', 'bg', LARGE);
// Database templates (Plan 6 Task 8): a template page's banner and its "Geri dön", an empty row's
// template list (its heading, its items and a hovered item).
add('template banner: text-secondary on gray-bg', 'text-secondary', 'gray-bg', TEXT);
add('template banner "Geri dön": text on gray-bg', 'text', 'gray-bg', TEXT);
add('empty row templates heading: text-tertiary on bg', 'text-tertiary', 'bg', TEXT);
add('empty row template: text-secondary on bg', 'text-secondary', 'bg', TEXT);
add('empty row template hovered: text on bg-hover', 'text', 'bg-hover', TEXT);
// The Inbox panel (Plan 6 Task 7): its rows on the menu surface, resting and hovered (the hover
// is bg-hover over menu-bg); the unread dot (on the resting row only: a hovered or focused row
// shows its actions there instead) and the "Yalnız okunmamış" switch are UI parts; the reply box
// is an input.
for (const [n, l] of [['menu-bg', ['menu-bg']], ['bg-hover over menu-bg', ['menu-bg', 'bg-hover']]] as const) {
  add(`inbox line: text on ${n}`, 'text', [...l], TEXT);
  add(`inbox snippet and tabs: text-secondary on ${n}`, 'text-secondary', [...l], TEXT);
  add(`inbox time and parent title: text-tertiary on ${n}`, 'text-tertiary', [...l], TEXT);
}
add('inbox unread dot: accent on menu-bg', 'accent', 'menu-bg', LARGE);
add('inbox reply box: text on input-bg', 'text', 'input-bg', TEXT);
add('inbox reply placeholder: text-tertiary on input-bg', 'text-tertiary', 'input-bg', LARGE);
add('inbox switch on: accent vs menu-bg', 'accent', 'menu-bg', LARGE);
add('inbox switch off track: switch-off vs menu-bg', 'switch-off', 'menu-bg', LARGE);
// Backups (Plan 9 Task 3): a backup alert's icon in the Inbox (resting and hovered row); Ayarlar ›
// Yedekler's values and the time-travel line, and a failure newer than the last good night, in the
// settings window (menu-bg); the permanent delete's backup line in its dialog (menu-bg).
add('inbox backup alert icon: icon-secondary on menu-bg', 'icon-secondary', 'menu-bg', LARGE);
add('inbox backup alert icon: icon-secondary on bg-hover over menu-bg', 'icon-secondary', ['menu-bg', 'bg-hover'], LARGE);
add('settings backups values and time travel: text-secondary on menu-bg', 'text-secondary', 'menu-bg', TEXT);
add('settings backups not set up: text on menu-bg', 'text', 'menu-bg', TEXT);
add('settings backups failing: danger-text on menu-bg', 'danger-text', 'menu-bg', TEXT);
add('permanent delete backup line: text-secondary on menu-bg', 'text-secondary', 'menu-bg', TEXT);
// Quick find (Plan 6 Task 2): the box and its placeholder, the filter buttons (off, on, hovered),
// a result's title, path, snippet, "Alan değeri" tag and date on the window and on the selected
// row, "Daha fazla", the truncation hint and the key hint; the date panel's pressed choice.
add('search box text: text on menu-bg', 'text', 'menu-bg', TEXT);
add('search box placeholder: text-tertiary on menu-bg', 'text-tertiary', 'menu-bg', LARGE);
add('search filter button: text-secondary on menu-bg', 'text-secondary', 'menu-bg', TEXT);
add('search filter button hovered: text-secondary on button-hover over menu-bg', 'text-secondary', ['menu-bg', 'button-hover'], TEXT);
add('search filter button on: text on blue-bg', 'text', 'blue-bg', TEXT);
for (const [n, l] of [['menu-bg', ['menu-bg']], ['the selected row (bg-hover over menu-bg)', ['menu-bg', 'bg-hover']]] as const) {
  add(`search result title: text on ${n}`, 'text', [...l], TEXT);
  add(`search result snippet: text-secondary on ${n}`, 'text-secondary', [...l], TEXT);
  add(`search result path and date, truncation and key hints: text-tertiary on ${n}`, 'text-tertiary', [...l], TEXT);
  add(`search result icon: icon-secondary on ${n}`, 'icon-secondary', [...l], LARGE);
}
add('search "Alan değeri" tag: text-secondary on gray-bg', 'text-secondary', 'gray-bg', TEXT);
add('search date choice pressed: text on blue-bg', 'text', 'blue-bg', TEXT);
add('search date choice pressed border: accent vs menu-bg', 'accent', 'menu-bg', LARGE);
// The "İçinde" page chips (fix round 1): the title and the remove button on the chip, hovered too.
add('search page chip remove: text-secondary on blue-bg', 'text-secondary', 'blue-bg', TEXT);
add('search page chip remove hovered: text-secondary on button-hover over blue-bg', 'text-secondary', ['blue-bg', 'button-hover'], TEXT);
