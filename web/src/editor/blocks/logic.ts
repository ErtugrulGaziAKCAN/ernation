import { codeBlockOptions } from '@blocknote/code-block';
import { normalizeForSearch } from '@ernation/shared';

// The DOM-free parts of the editor's blocks, unit tested in web/test/editor-blocks.test.ts:
// numbered-list markers by depth, the table of contents of a document, the code block's
// language search, how a page reference (page link, subpage, page mention) is drawn and a
// table fitted to the page.

/** 1 → a, 26 → z, 27 → aa (lower-alpha, as CSS counts). */
export function toAlpha(n: number): string {
  let out = '';
  let v = Math.max(1, Math.floor(n));
  while (v > 0) {
    v -= 1;
    out = String.fromCharCode(97 + (v % 26)) + out;
    v = Math.floor(v / 26);
  }
  return out;
}

const ROMAN: [number, string][] = [
  [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
  [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
];

/** 1 → i, 4 → iv (lower-roman); past 3999 it falls back to the number. */
export function toRoman(n: number): string {
  let v = Math.floor(n);
  if (v < 1 || v > 3999) return String(n);
  let out = '';
  for (const [value, digits] of ROMAN) {
    while (v >= value) {
      out += digits;
      v -= value;
    }
  }
  return out;
}

/**
 * A numbered item's marker (without the dot): its number in the style of its nesting depth,
 * as in Notion: depth 0 decimal, 1 lower-alpha, 2 lower-roman, then again from decimal.
 */
export function listMarker(index: number, depth: number): string {
  const style = ((depth % 3) + 3) % 3;
  return style === 0 ? String(index) : style === 1 ? toAlpha(index) : toRoman(index);
}

type InlineLike = { type: string; text?: string; content?: unknown; props?: Record<string, unknown> };
type BlockLike = { id: string; type: string; props: Record<string, unknown>; content?: unknown; children: BlockLike[] };

/** A block's inline content as plain text (mentions by their label, equations by their source). */
export function inlineText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const c of content as InlineLike[]) {
    if (c.type === 'text') out += c.text ?? '';
    else if (c.type === 'link') out += inlineText(c.content);
    else if (c.type === 'mention') out += String(c.props?.label || c.props?.date || '');
    else if (c.type === 'inlineEquation') out += String(c.props?.latex ?? '');
  }
  return out;
}

export type TocEntry = { id: string; level: 1 | 2 | 3; text: string };

/** Every H1–H3 of a document, in reading order (inside columns and toggles too). */
export function tocEntries(blocks: readonly BlockLike[]): TocEntry[] {
  const out: TocEntry[] = [];
  const walk = (list: readonly BlockLike[]) => {
    for (const b of list) {
      if (b.type === 'heading') {
        const level = Number(b.props.level);
        if (level === 1 || level === 2 || level === 3) out.push({ id: b.id, level, text: inlineText(b.content) });
      }
      walk(b.children);
    }
  };
  walk(blocks);
  return out;
}

/** The languages of the code block's picker: key and display name, in the package's order. */
export const LANGUAGES = codeBlockOptions.supportedLanguages as Record<string, { name: string; aliases?: string[] }>;

/** A fence's language as the picker knows it: its key, the key one of its aliases names, else plain text. */
export function knownLanguage(language: string): string {
  if (Object.hasOwn(LANGUAGES, language)) return language;
  const lower = language.toLowerCase();
  return Object.entries(LANGUAGES).find(([key, l]) => key === lower || l.aliases?.includes(lower))?.[0] ?? 'text';
}

/** The picker's languages matching a search (name, key or alias, Turkish letters folded); all for an empty query. */
export function searchLanguages(query: string): { key: string; name: string }[] {
  const q = normalizeForSearch(query.trim());
  const all = Object.entries(LANGUAGES).map(([key, l]) => ({ key, name: l.name, aliases: l.aliases ?? [] }));
  const hits = q ? all.filter((l) => [l.name, l.key, ...l.aliases].some((s) => normalizeForSearch(s).includes(q))) : all;
  // A name that starts with the query comes first (typing "ja" puts Java before JavaScript's neighbours).
  if (q) hits.sort((a, b) => Number(!normalizeForSearch(a.name).startsWith(q)) - Number(!normalizeForSearch(b.name).startsWith(q)));
  return hits.map(({ key, name }) => ({ key, name }));
}

export type PageRefPage = { id: string; title: string; icon: string | null };
export type PageRefView = { kind: 'page'; page: PageRefPage } | { kind: 'missing' } | { kind: 'loading'; label: string };

/**
 * How a reference to a page is drawn: the page's own icon and title from the tree; "page not
 * available" when the tree (which holds every page this person can see, trash left out) does
 * not have it; the stored label while the tree is still loading.
 */
export function pageRef(pages: ReadonlyMap<string, PageRefPage> | null, pageId: string, label: string): PageRefView {
  if (!pages) return { kind: 'loading', label };
  const page = pageId ? pages.get(pageId) : undefined;
  return page ? { kind: 'page', page } : { kind: 'missing' };
}

export type TableWidths = { columnWidths: (number | null | undefined)[] };

/** A table's content with every column width back to automatic ("Sayfaya sığdır"): the table spans the page. */
export function fitToPage<T extends TableWidths>(content: T): T {
  return { ...content, columnWidths: content.columnWidths.map(() => null) };
}

/** A click that opens a page in a new tab: ⌘/Ctrl-click or the middle button. */
export const isNewTabClick = (e: { metaKey: boolean; ctrlKey: boolean; button: number }) => e.metaKey || e.ctrlKey || e.button === 1;
