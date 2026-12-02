// Rich text in Notion's shape (Plan 7 Task 2) ↔ ErNation's inline content (Plan 3). A text object
// holds at most 2,000 characters (UTF-16 units, as Notion counts): reads split longer runs, writes
// over it are refused, never truncated. A reference to a page the reader cannot see reads as the
// inaccessible-page label, with no id and no href (Plan 6 F1, P7-R12/F5).
import { BLOCK_COLORS } from '../blocks/spec';
import type { InlineContent, Link, Mention, StyledText, Styles } from '../blocks/types';
import type { FType } from '../database/result-types';
import { isObj } from '../database/schema';
import { dateKind, isScriptUrl } from '../database/values';
import { instantOf, isoPoint } from '../database/dates';
import { utcMinute } from '../database/display';
import { uuidOf } from './ids';

export const MAX_TEXT_OBJECT_CHARS = 2000;
export const MAX_RICH_TEXT_ITEMS = 100;

/** Plan 6's label for a page the reader cannot see, in the request's language. */
export const INACCESSIBLE_PAGE = { tr: 'Erişilemeyen sayfa', en: 'Inaccessible page' } as const;

export const NOTION_COLORS = ['default', ...BLOCK_COLORS, ...BLOCK_COLORS.map((c) => `${c}_background` as const)] as const;
export type NotionColor = (typeof NOTION_COLORS)[number];

export type NotionAnnotations = { bold: boolean; italic: boolean; strikethrough: boolean; underline: boolean; code: boolean; color: NotionColor };
export type NotionDate = { start: string; end: string | null; time_zone: string | null };
export type NotionUser = { object: 'user'; id: string; name?: string };
export type NotionMention =
  | { type: 'user'; user: NotionUser }
  | { type: 'page'; page: { id: string } }
  | { type: 'date'; date: NotionDate };

export type NotionRichText = {
  type: 'text' | 'mention' | 'equation';
  plain_text: string;
  href: string | null;
  annotations: NotionAnnotations;
  text?: { content: string; link: { url: string } | null };
  mention?: NotionMention;
  equation?: { expression: string };
};

/**
 * What a Notion-shaped read knows of its reader. `visible(id)`: whether the reader can see page or
 * database `id`. `userName(id)`: a person's name when the reader may list them (P4-R65), else
 * null; without it no name is given. `formulaTypes`: formula property id → result type (the
 * Workspace DO's type env), the declared type of a formula whose result is an error.
 */
export type NotionCtx = {
  origin: string;
  now: number;
  tz: string;
  lang: 'tr' | 'en';
  dataSourceOf(dbId: string): string;
  visible(id: string): boolean;
  userName?(id: string): string | null;
  formulaTypes?: ReadonlyMap<string, FType>;
};

const PLAIN: NotionAnnotations = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' };
const UUID_PART = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** `/p/<id>`, here or on any origin. */
const PAGE_HREF = new RegExp(`^(?:https?://[^/]+)?/p/(${UUID_PART})(?:[?#].*)?$`, 'i');
const isBlockColor = (c: unknown): c is (typeof BLOCK_COLORS)[number] => (BLOCK_COLORS as readonly unknown[]).includes(c);

/** A Notion date object of a stored date point pair: days as written, wall times with their zone's offset (P5-R75). */
export function notionDate(start: string, end: string | null, tz: string | null): NotionDate {
  return { start: isoPoint(start, tz), end: end === null ? null : isoPoint(end, tz), time_zone: null };
}

function annotationsOf(s: Styles): NotionAnnotations {
  const color: NotionColor = isBlockColor(s.textColor) ? s.textColor : isBlockColor(s.backgroundColor) ? `${s.backgroundColor}_background` : 'default';
  return { bold: !!s.bold, italic: !!s.italic, strikethrough: !!s.strike, underline: !!s.underline, code: !!s.code, color };
}

/** `text` in pieces of at most MAX_TEXT_OBJECT_CHARS UTF-16 units, never between the halves of a surrogate pair. */
function pieces(text: string): string[] {
  const out: string[] = [];
  let at = 0;
  while (text.length - at > MAX_TEXT_OBJECT_CHARS) {
    let end = at + MAX_TEXT_OBJECT_CHARS;
    const c = text.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end--;
    out.push(text.slice(at, end));
    at = end;
  }
  out.push(text.slice(at));
  return out;
}

function textObjects(text: string, annotations: NotionAnnotations, url: string | null): NotionRichText[] {
  if (text === '') return [];
  return pieces(text).map((content) => ({ type: 'text', text: { content, link: url === null ? null : { url } }, annotations, plain_text: content, href: url }));
}

/** Inline content as Notion rich text, complete (long runs split, never cut short). */
export function toRichText(inline: InlineContent[], ctx: NotionCtx): NotionRichText[] {
  const origin = ctx.origin.replace(/\/+$/, '');
  const out: NotionRichText[] = [];
  for (const i of inline) {
    switch (i.type) {
      case 'text':
        out.push(...textObjects(i.text, annotationsOf(i.styles), null));
        break;
      case 'link': {
        const page = PAGE_HREF.exec(i.href)?.[1]?.toLowerCase();
        // A link to a page the reader cannot see keeps only its text (Plan 6 F1).
        const url = page ? (ctx.visible(page) ? `${origin}/p/${page}` : null) : i.href.startsWith('/') ? origin + i.href : i.href;
        for (const c of i.content) out.push(...textObjects(c.text, annotationsOf(c.styles), url));
        break;
      }
      case 'mention': {
        const { kind, id, date, label } = i.props;
        if (kind === 'page') {
          if (!ctx.visible(id)) out.push(...textObjects(INACCESSIBLE_PAGE[ctx.lang], PLAIN, null));
          else out.push({ type: 'mention', mention: { type: 'page', page: { id } }, annotations: PLAIN, plain_text: label, href: `${origin}/p/${id}` });
        } else if (kind === 'user') {
          out.push({ type: 'mention', mention: { type: 'user', user: { object: 'user', id } }, annotations: PLAIN, plain_text: `@${label}`, href: null });
        } else {
          // A malformed date reads as its text.
          if (dateKind(date)) out.push({ type: 'mention', mention: { type: 'date', date: notionDate(date, null, null) }, annotations: PLAIN, plain_text: label || date, href: null });
          else out.push(...textObjects(label || date, PLAIN, null));
        }
        break;
      }
      case 'inlineEquation':
        out.push({ type: 'equation', equation: { expression: i.props.latex }, annotations: PLAIN, plain_text: i.props.latex, href: null });
        break;
    }
  }
  return out;
}

export type RichTextResult =
  | { ok: true; inline: InlineContent[] }
  | { ok: false; code: 'text_too_long' | 'invalid_rich_text'; params?: { max: number } };

class Invalid extends Error {}
class TooLong extends Error {}
const bad = (): never => {
  throw new Invalid();
};

function stylesOf(a: unknown): Styles {
  if (a === undefined || a === null) return {};
  if (!isObj(a)) return bad();
  const out: Record<string, unknown> = {};
  const flags = { bold: 'bold', italic: 'italic', strikethrough: 'strike', underline: 'underline', code: 'code' } as const;
  for (const [k, style] of Object.entries(flags)) {
    const v = a[k];
    if (v === undefined || v === false) continue;
    if (v !== true) bad();
    out[style] = true;
  }
  const color = a.color;
  if (color !== undefined && color !== 'default') {
    if (typeof color !== 'string') bad();
    const c = color as string;
    if (isBlockColor(c)) out.textColor = c;
    else if (c.endsWith('_background') && isBlockColor(c.slice(0, -11))) out.backgroundColor = c.slice(0, -11);
    else bad();
  }
  return out as Styles;
}

/** A mention's date `start` as ErNation stores it: a day, a floating `YYYY-MM-DDTHH:mm`, or an instant's UTC minute. */
function mentionDate(v: unknown): string {
  if (!isObj(v) || typeof v.start !== 'string') return bad();
  if (dateKind(v.start)) return v.start;
  const ms = instantOf(v.start);
  return ms === null ? bad() : utcMinute(ms);
}

function mention(m: unknown, plain: unknown): Mention {
  if (!isObj(m)) return bad();
  const keys = ['user', 'page', 'database', 'date'].filter((k) => m[k] !== undefined);
  const kind = typeof m.type === 'string' ? m.type : keys.length === 1 ? keys[0]! : bad();
  const label = typeof plain === 'string' ? plain : '';
  const props = (k: Mention['props']['kind'], id: string, date = '', text = label): Mention => ({ type: 'mention', props: { kind: k, id, date, label: text }, content: undefined });
  switch (kind) {
    case 'user':
      return props('user', (isObj(m.user) && uuidOf(m.user.id)) || bad(), '', label.replace(/^@/, ''));
    case 'page':
    case 'database': {
      const ref = m[kind];
      return props('page', (isObj(ref) && uuidOf(ref.id)) || bad());
    }
    case 'date':
      // Notion's plain_text of a date is its English rendering: the app draws the date itself.
      return props('date', '', mentionDate(m.date), '');
    default:
      return bad();
  }
}

function item(raw: unknown): InlineContent {
  if (!isObj(raw)) return bad();
  const type = raw.type ?? (['text', 'mention', 'equation'] as const).find((k) => raw[k] !== undefined);
  switch (type) {
    case 'text': {
      const t = raw.text;
      if (!isObj(t) || typeof t.content !== 'string') return bad();
      if (t.content.length > MAX_TEXT_OBJECT_CHARS) throw new TooLong();
      const run: StyledText = { type: 'text', text: t.content, styles: stylesOf(raw.annotations) };
      const link = t.link;
      if (link === undefined || link === null) return run;
      if (!isObj(link) || typeof link.url !== 'string' || link.url.trim() === '' || isScriptUrl(link.url)) return bad();
      return { type: 'link', href: link.url, content: [run] } satisfies Link;
    }
    case 'mention':
      return mention(raw.mention, raw.plain_text);
    case 'equation': {
      const e = raw.equation;
      if (!isObj(e) || typeof e.expression !== 'string') return bad();
      return { type: 'inlineEquation', props: { latex: e.expression }, content: undefined };
    }
    default:
      return bad();
  }
}

/**
 * Notion rich text (a request's shape: `type` optional, annotations partial) → inline content. A
 * text object over 2,000 characters is refused as Notion refuses it (`text_too_long`); more than
 * 100 objects, or one ErNation cannot hold, is `invalid_rich_text`.
 */
export function fromRichText(input: unknown): RichTextResult {
  if (!Array.isArray(input) || input.length > MAX_RICH_TEXT_ITEMS) return { ok: false, code: 'invalid_rich_text' };
  try {
    return { ok: true, inline: input.map(item) };
  } catch (e) {
    if (e instanceof TooLong) return { ok: false, code: 'text_too_long', params: { max: MAX_TEXT_OBJECT_CHARS } };
    if (e instanceof Invalid) return { ok: false, code: 'invalid_rich_text' };
    throw e;
  }
}
