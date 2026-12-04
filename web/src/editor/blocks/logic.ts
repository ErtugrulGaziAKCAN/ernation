
// The DOM-free parts of the editor's blocks, unit tested in web/test/editor-blocks.test.ts:
// numbered-list markers by depth, the table of contents of a document, how a page reference
// (page link, subpage, page mention) is drawn and a date mention's text. Pages and database views
// outside the editor import this module, so it imports no editor library: the code block's
// languages are in languages.ts (web/test/first-load.test.ts keeps the first load free of them).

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

export type PageRefPage = { id: string; title: string; icon: string | null };
export type PageRefView = { kind: 'page'; page: PageRefPage } | { kind: 'missing' } | { kind: 'loading'; label: string };

/**
 * How a reference to a page is drawn: the page's own icon and title from the tree (the pages this
 * person can see, trash and database rows left out); else, with `resolved` (the titles the route
 * answered for ids the tree lacks, P5b-R46), that answer: the page, "page not available" for an id the
 * route omitted, loading (drawn "…") until it answers; without `resolved`, "page not available".
 * While the tree itself loads: the stored label (loading).
 */
export function pageRef(
  pages: ReadonlyMap<string, PageRefPage> | null,
  pageId: string,
  label: string,
  resolved?: ReadonlyMap<string, PageRefPage | null>,
): PageRefView {
  if (!pages) return { kind: 'loading', label };
  const page = pageId ? pages.get(pageId) : undefined;
  if (page) return { kind: 'page', page };
  if (!pageId || !resolved) return { kind: 'missing' };
  const answer = resolved.get(pageId);
  return answer ? { kind: 'page', page: answer } : answer === null ? { kind: 'missing' } : { kind: 'loading', label: '' };
}

export type TableWidths = { columnWidths: (number | null | undefined)[] };

/** A click that opens a page in a new tab: ⌘/Ctrl-click or the middle button. */
export const isNewTabClick = (e: { metaKey: boolean; ctrlKey: boolean; button: number }) => e.metaKey || e.ctrlKey || e.button === 1;

/** A `YYYY-MM-DD` date in the interface language ("30 Kasım 2026" / "November 30, 2026"); anything else as stored. */
export function formatMentionDate(date: string, locale: 'tr' | 'en'): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(d.getTime())) return date;
  return new Intl.DateTimeFormat(locale === 'tr' ? 'tr-TR' : 'en-US', { day: 'numeric', month: 'long', year: 'numeric' }).format(d);
}

/** -1, 0 or 1 when `date` (`YYYY-MM-DD`) is yesterday, today or tomorrow in local time, else null. */
export function relativeDay(date: string, now = new Date()): -1 | 0 | 1 | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const day = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const diff = Math.round((day - today) / 86_400_000);
  return diff === -1 || diff === 0 || diff === 1 ? diff : null;
}
