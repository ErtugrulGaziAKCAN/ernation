// Notion rich text as the REST API reads it → ErNation inline content: the read side Plan 8's
// import uses for page bodies, comments and rich text cells alike (P8-R64). Unlike Plan 7's
// fromRichText (a /v1 request, refused whole when one object is wrong) a read never fails: what
// ErNation cannot hold becomes its plain text. References go through `refs`: a user mention takes
// the mapped user, a page or database mention stays only for a page ErNation has, a link to such a
// page becomes its ErNation address; each reference not kept, and each unsafe link, is passed to
// `refs.lost`. Plan 8's page bodies and comments (Task 9's transformRichText) and rich text cells
// (Task 8's values) are this one implementation.
import type { InlineContent, Mention, StyledText, Styles } from '../blocks/types';
import { BLOCK_COLORS } from '../blocks/spec';
import { instantOf } from '../database/dates';
import { utcMinute, zonedValue } from '../database/display';
import { isUnsafeLink } from '../io/split-markdown';
import { parseRef } from './ids';

export type RichTextRefs = {
  /** The ErNation user of a Notion user; null: not mapped (the mention keeps its text). */
  user(notionId: string): string | null;
  /** Whether ErNation has this page or database (a mention of it is kept, a link to it rewritten). */
  page(id: string): boolean;
  /** The ErNation page a kept page id stands for (a Notion linked database → the page holding it); default the id itself. */
  resolve?(id: string): string;
  /** The app's origin for links to pages ErNation has; null keeps every link as written. */
  origin: string | null;
  /** The workspace zone a date mention's wall time is read in. */
  tz: string;
  /**
   * A reference not kept: a user or a page (or Notion page link) by its Notion id; an unsafe link
   * (`kind: 'link'`) with id '' — its address is never passed on.
   */
  lost?(kind: 'user' | 'page' | 'link', id: string): void;
};

/** References kept as Notion wrote them (no people map, every page known): what a plain read gives. */
export const keepRefs = (tz: string): RichTextRefs => ({ user: (id) => id, page: () => true, origin: null, tz });

/** A rich text object as Notion reads it; anything may be missing in an object Notion adds later. */
export type NotionRichTextItem = {
  type?: string;
  plain_text?: string;
  href?: string | null;
  annotations?: Partial<Record<'bold' | 'italic' | 'strikethrough' | 'underline' | 'code', boolean>> & { color?: string };
  text?: { content?: string; link?: { url?: string } | null };
  mention?: { type?: string; [k: string]: unknown };
  equation?: { expression?: string };
};

const COLORS: ReadonlySet<string> = new Set(BLOCK_COLORS);
const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A Notion colour as text or background colour (`red`, `red_background`); anything else none. */
export function notionColor(color: unknown): { textColor?: string; backgroundColor?: string } {
  const c = str(color);
  if (COLORS.has(c)) return { textColor: c };
  if (c.endsWith('_background') && COLORS.has(c.slice(0, -11))) return { backgroundColor: c.slice(0, -11) };
  return {};
}

function stylesOf(a: NotionRichTextItem['annotations']): Styles {
  const s: Record<string, unknown> = {};
  if (a?.bold) s.bold = true;
  if (a?.italic) s.italic = true;
  if (a?.underline) s.underline = true;
  if (a?.strikethrough) s.strike = true;
  if (a?.code) s.code = true;
  Object.assign(s, notionColor(a?.color));
  return s as Styles;
}

/** Whether a link may be kept: not empty, and safe by Plan 6's import rule (shared `isUnsafeLink`). */
export function safeHref(url: string): boolean {
  return url.replace(/[\u0000-\u0020]/g, '') !== '' && !isUnsafeLink(url);
}

const dashed = (hex: string) => {
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
/** A Notion page link relative to notion.so (`/<title>-<32 hex>`, `/<32 hex>?pvs=4#<block>`). */
const NOTION_RELATIVE = /^\/(?:[^?#]*-)?([0-9a-f]{32})(?:[?#].*)?$/i;

/**
 * A link as ErNation keeps it: a link to a page ErNation has (notion.so, notion.site, a relative
 * Notion link, an ErNation /p/ link) → `${origin}/p/<id>` with its block anchor as `#b-<block>`; a
 * Notion link to a page ErNation lacks → its absolute notion.so address (`lost('page', id)`); an
 * unsafe address → null (`lost('link', '')`; an empty one is no link at all).
 */
export function mapNotionHref(url: string, refs: RichTextRefs): string | null {
  const href = url.trim();
  if (!safeHref(href)) {
    if (href !== '') refs.lost?.('link', '');
    return null;
  }
  const rel = NOTION_RELATIVE.exec(href);
  const ref = rel ? { kind: 'id' as const, id: dashed(rel[1]!) } : /^https?:\/\//i.test(href) ? parseRef(href) : null;
  if (ref?.kind !== 'id') return href;
  if (!refs.page(ref.id)) {
    refs.lost?.('page', ref.id);
    return rel ? `https://www.notion.so${href}` : href;
  }
  if (refs.origin === null) return href;
  const anchor = /#([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(href)?.[1];
  const block = anchor ? dashed(anchor.replace(/-/g, '')) : null;
  const page = refs.resolve?.(ref.id) ?? ref.id;
  return `${refs.origin.replace(/\/+$/, '')}/p/${page}${block && block !== ref.id ? `#b-${block}` : ''}`;
}

/**
 * A date mention's start as ErNation stores it: a day as written; a date-time whose offset is the
 * workspace zone's at that instant as its wall time (F33), else its UTC minute; null when it is not a date.
 */
export function mentionDate(start: string, tz: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(start)) return start;
  const wall = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})/.exec(start)?.[1];
  const ms = instantOf(start);
  if (wall === undefined || ms === null) return null;
  return zonedValue(ms, tz).start === wall ? wall : utcMinute(ms);
}

const run = (text: string, styles: Styles): StyledText => ({ type: 'text', text, styles });
const mentionOf = (kind: Mention['props']['kind'], id: string, date: string, label: string): Mention => ({ type: 'mention', props: { kind, id, date, label }, content: undefined });

function linkOrText(text: string, styles: Styles, url: string, refs: RichTextRefs): InlineContent[] {
  if (text === '') return [];
  const href = mapNotionHref(url, refs);
  return href === null ? [run(text, styles)] : [{ type: 'link', href, content: [run(text, styles)] }];
}

function mentionItem(item: NotionRichTextItem, styles: Styles, refs: RichTextRefs): InlineContent[] {
  const m = obj(item.mention);
  const plain = item.plain_text ?? '';
  const asText = (): InlineContent[] => (plain === '' ? [] : [run(plain, styles)]);
  const type = str(m.type);
  switch (type) {
    case 'user': {
      const notionId = str(obj(m.user).id);
      const id = notionId === '' ? null : refs.user(notionId);
      if (id) return [mentionOf('user', id, '', plain.replace(/^@/, ''))];
      refs.lost?.('user', notionId);
      return asText();
    }
    case 'page':
    case 'database': {
      const id = parseRef(str(obj(m[type]).id));
      if (id?.kind === 'id' && refs.page(id.id)) return [mentionOf('page', refs.resolve?.(id.id) ?? id.id, '', plain)];
      refs.lost?.('page', id?.kind === 'id' ? id.id : type);
      return asText();
    }
    case 'date': {
      const d = obj(m.date);
      const date = mentionDate(str(d.start), refs.tz);
      if (date === null) return asText();
      // An ErNation date mention holds one date: a range reads as two mentions with Notion's arrow between them.
      const end = d.end ? mentionDate(str(d.end), refs.tz) : null;
      return end === null ? [mentionOf('date', '', date, '')] : [mentionOf('date', '', date, ''), run(' → ', styles), mentionOf('date', '', end, '')];
    }
    case 'link_preview':
      return linkOrText(plain || str(obj(m.link_preview).url), styles, str(obj(m.link_preview).url), refs);
    case 'link_mention': {
      const lm = obj(m.link_mention);
      return linkOrText(plain || str(lm.title) || str(lm.href), styles, str(lm.href), refs);
    }
    default:
      // template_mention, custom_emoji and anything newer: the text Notion shows.
      return asText();
  }
}

/**
 * Notion rich text → inline content: annotations and colours kept; a user mention → the mapped
 * user (label without `@`); a page or database mention ErNation has → a page mention, else its
 * text; a date mention → a date mention (a range → start, ' → ', end); a link preview or link
 * mention → a link; links through
 * mapNotionHref; an inline equation → an inline equation; anything else its plain text. Never fails.
 */
export function readRichText(rt: unknown, refs: RichTextRefs): InlineContent[] {
  const out: InlineContent[] = [];
  for (const item of (Array.isArray(rt) ? rt : []) as NotionRichTextItem[]) {
    if (typeof item !== 'object' || item === null) continue;
    const styles = stylesOf(item.annotations);
    const type = item.type ?? (item.text ? 'text' : item.mention ? 'mention' : item.equation ? 'equation' : '');
    if (type === 'text') {
      const text = item.text?.content ?? item.plain_text ?? '';
      const url = item.text?.link?.url ?? item.href ?? null;
      if (text === '') continue;
      out.push(...(url ? linkOrText(text, styles, url, refs) : [run(text, styles)]));
    } else if (type === 'mention') {
      out.push(...mentionItem(item, styles, refs));
    } else if (type === 'equation') {
      const latex = item.equation?.expression ?? item.plain_text ?? '';
      if (latex !== '') out.push({ type: 'inlineEquation', props: { latex }, content: undefined });
    } else if (item.plain_text) {
      out.push(run(item.plain_text, styles));
    }
  }
  return out;
}

/** The plain text of rich text (captions, code, titles). */
export function plainRichText(rt: readonly NotionRichTextItem[] | undefined): string {
  return (rt ?? []).map((i) => i.plain_text ?? i.text?.content ?? '').join('');
}
