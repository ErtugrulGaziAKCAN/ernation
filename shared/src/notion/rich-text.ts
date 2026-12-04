// Rich text in Notion's shape (Plan 7 Task 2) ↔ ErNation's inline content (Plan 3). A text object
// holds at most 2,000 characters (UTF-16 units, as Notion counts): reads split longer runs, writes
// over it are refused, never truncated.
//
// Hidden references (Plan 6 F1, P7-R12/F5, P7-R52). A mention of a page the reader cannot see reads
// as a text object holding only the inaccessible-page label; a link to such a page keeps only its
// text. Neither names the page. Each carries `"$hidden": n` (the n-th hidden reference of the
// value, from 0; a documented non-Notion field, as P7-R22's filter placeholders), so a read that is
// written back does not turn them into literal text: fromRichText marks them (HiddenRef) and
// mergeHiddenRefs puts the stored references back where their placeholders still stand, in the
// same order, or refuses the write when one was removed, moved or altered, or when the write adds
// a reference to a page the writer cannot see (as Notion refuses one). Only the marked form is a
// placeholder: the label typed as text is text. A `/p/<id>` link is a page of this workspace only
// when it is relative or on the workspace's own origin; on any other site it is an outside link.
import { BLOCK_COLORS } from '../blocks/spec';
import type { InlineContent, Link, Mention, StyledText, Styles } from '../blocks/types';
import type { FType } from '../database/result-types';
import { isObj } from '../database/schema';
import type { Schema } from '../database/types';
import { dateKind, isScriptUrl } from '../database/values';
import { instantOf, isoPoint } from '../database/dates';
import { utcMinute } from '../database/display';
import { ownAddress, ownPathOf, refsOfHref, unseenHref, uuidOf, workspaceHost } from './ids';
import { bad, Invalid } from './util';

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
  /** A hidden reference's placeholder (see the header). */
  $hidden?: number;
};

/**
 * What a Notion-shaped read knows of its reader. `visible(id)`: whether the reader can see page or
 * database `id`. `userName(id)`: a person's name when the reader may list them (P4-R65), else
 * null; without it no name is given. `formulaTypes`: formula property id → result type (the
 * Workspace DO's type env), the declared type of a formula whose result is an error. `schema` (the
 * row's own; toNotionPage sets it) and `schemaOf` (related databases the reader can see) give a
 * rollup's target property, which types its array items. `tz` is the reader's zone; values do not
 * convert to it: a floating date-time (zone null) reads as UTC, as the filters read it.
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
  schema?: Schema;
  schemaOf?(dbId: string): Schema | null;
  /**
   * The signed, hour-long address of an uploaded file (`/api/files/<page>/<file>`, P7-R76), as the
   * Worker signed it before building the object (worker/src/files/signed.ts `signFileUrls`); a file
   * it has none for (undefined) is given as its plain address; null: the server may give no file
   * address at all (a production host without FILE_URL_SECRET, P7-R89), so the file object is null
   * with `ernation_error: 'file_urls_unavailable'` and the rest of the answer stands (P7-R113).
   */
  signedFile?(path: string): { url: string; expiry_time: string } | null | undefined;
  /** A visible page's title (P5b-R45: a body's page mention keeps only the page's id). */
  titleOf?(id: string): string | undefined;
};

const PLAIN: NotionAnnotations = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' };
const LABELS: ReadonlySet<string> = new Set(Object.values(INACCESSIBLE_PAGE));
const isBlockColor = (c: unknown): c is (typeof BLOCK_COLORS)[number] => (BLOCK_COLORS as readonly unknown[]).includes(c);

/**
 * A Notion date object of a stored date point pair: days as written, wall times with their zone's
 * offset (P5-R75); a floating wall time (zone null) as UTC.
 */
export function notionDate(start: string, end: string | null, tz: string | null): NotionDate {
  return { start: isoPoint(start, tz), end: end === null ? null : isoPoint(end, tz), time_zone: null };
}

/** Notion holds one colour per run: a run with both a text and a background colour reads as its text colour. */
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

function textObjects(text: string, annotations: NotionAnnotations, url: string | null, hidden?: number): NotionRichText[] {
  // A hidden reference with no text still holds its place.
  if (text === '' && hidden === undefined) return [];
  return pieces(text).map((content) => ({
    type: 'text',
    text: { content, link: url === null ? null : { url } },
    annotations,
    plain_text: content,
    href: url,
    ...(hidden === undefined ? {} : { $hidden: hidden }),
  }));
}

/**
 * Whether a link's text names its own target: the address itself, the id of a page it names
 * (dashed or not, any case) or another address of one. A reader who cannot see the target never
 * reads such text: its placeholder shows the inaccessible-page label instead (P7-R65).
 */
export function revealsTarget(text: string, href: string, origin: string): boolean {
  const ids = refsOfHref(href, origin);
  const t = text.toLowerCase();
  if (href.trim() !== '' && t.includes(href.trim().toLowerCase())) return true;
  if (ids.some((id) => t.includes(id) || t.includes(id.replace(/-/g, '')))) return true;
  return t.split(/\s+/).some((tok) => tok !== '' && refsOfHref(tok, origin).some((id) => ids.includes(id)));
}

/** Inline content as Notion rich text, complete (long runs split, never cut short). */
export function toRichText(inline: InlineContent[], ctx: NotionCtx): NotionRichText[] {
  const origin = ctx.origin.replace(/\/+$/, '');
  const out: NotionRichText[] = [];
  let hidden = 0;
  for (const i of inline) {
    switch (i.type) {
      case 'text':
        out.push(...textObjects(i.text, annotationsOf(i.styles), null));
        break;
      case 'link': {
        // A page, a file of a page or a peeked row the reader cannot see: never named.
        if (unseenHref(i.href, origin, ctx.visible)) {
          // Only its text, never the page (Plan 6 F1); every run of it carries the same placeholder.
          // Text that names the page itself reads as the inaccessible-page label (P7-R65).
          const n = hidden++;
          if (revealsTarget(i.content.map((c) => c.text).join(''), i.href, origin)) {
            out.push(...textObjects(INACCESSIBLE_PAGE[ctx.lang], PLAIN, null, n));
            break;
          }
          const runs = i.content.length ? i.content : [{ type: 'text', text: '', styles: {} } as StyledText];
          for (const c of runs) out.push(...textObjects(c.text, annotationsOf(c.styles), null, n));
          break;
        }
        // A workspace address reads as its canonical absolute form; any other stays as written.
        const path = ownPathOf(i.href, origin);
        const own = path === null ? ownAddress(i.href, origin) : null;
        const url = path !== null ? origin + path : own ? `${origin}${own.pathname}${own.search}${own.hash}` : i.href;
        for (const c of i.content) out.push(...textObjects(c.text, annotationsOf(c.styles), url));
        break;
      }
      case 'mention': {
        const { kind, id, date, label } = i.props;
        if (kind === 'page') {
          if (!ctx.visible(id)) out.push(...textObjects(INACCESSIBLE_PAGE[ctx.lang], PLAIN, null, hidden++));
          else out.push({ type: 'mention', mention: { type: 'page', page: { id } }, annotations: PLAIN, plain_text: ctx.titleOf?.(id) ?? label, href: `${origin}/p/${id}` });
        } else if (kind === 'user') {
          out.push({ type: 'mention', mention: { type: 'user', user: { object: 'user', id } }, annotations: PLAIN, plain_text: `@${label}`, href: null });
        } else if (dateKind(date)) {
          out.push({ type: 'mention', mention: { type: 'date', date: notionDate(date, null, null) }, annotations: PLAIN, plain_text: label || date, href: null });
        } else {
          // A malformed date reads as its text.
          out.push(...textObjects(label || date, PLAIN, null));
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

/**
 * A hidden reference's placeholder as a write brings it back: `n` from its `$hidden` marker. Never
 * stored: mergeHiddenRefs resolves it (parseInline refuses the type).
 */
export type HiddenRef = { type: 'hidden'; n: number; text: StyledText };
export type RichInline = InlineContent | HiddenRef;

export type RichTextResult =
  | { ok: true; inline: RichInline[] }
  | { ok: false; code: 'text_too_long' | 'invalid_rich_text'; params?: { max: number } };

/** `lenient`: mention kinds ErNation cannot hold (link previews, templates, custom emoji) become their text or link instead of a refusal (Plan 8's import). */
export type RichTextOptions = { lenient?: boolean };

class TooLong extends Error {}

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

const MENTION_KINDS = ['user', 'page', 'database', 'date', 'link_mention', 'link_preview', 'template_mention', 'custom_emoji'] as const;

/** A link's address as a write gives it: a non-empty string that runs no script. */
const linkUrl = (url: unknown): string => (typeof url === 'string' && url.trim() !== '' && !isScriptUrl(url) ? url : bad());

function mention(m: unknown, plain: unknown, opts: RichTextOptions): InlineContent {
  if (!isObj(m)) return bad();
  const keys = MENTION_KINDS.filter((k) => m[k] !== undefined);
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
    default: {
      if (!opts.lenient) return bad();
      const inner = m[kind];
      const url = isObj(inner) && typeof inner.url === 'string' && !isScriptUrl(inner.url) ? inner.url : null;
      const run: StyledText = { type: 'text', text: label || url || '', styles: {} };
      return url ? { type: 'link', href: url, content: [run] } : run;
    }
  }
}

function item(raw: unknown, opts: RichTextOptions): RichInline {
  if (!isObj(raw)) return bad();
  const type = raw.type ?? (['text', 'mention', 'equation'] as const).find((k) => raw[k] !== undefined);
  switch (type) {
    case 'text': {
      const t = raw.text;
      if (!isObj(t) || typeof t.content !== 'string') return bad();
      if (t.content.length > MAX_TEXT_OBJECT_CHARS) throw new TooLong();
      const run: StyledText = { type: 'text', text: t.content, styles: stylesOf(raw.annotations) };
      const link = t.link;
      const marker = raw.$hidden;
      if (marker !== undefined) {
        // A placeholder carries no address: the stored one goes back in its place.
        if (!Number.isInteger(marker) || (marker as number) < 0 || (link !== undefined && link !== null)) return bad();
        return { type: 'hidden', n: marker as number, text: run };
      }
      if (link === undefined || link === null) return run;
      if (!isObj(link)) return bad();
      return { type: 'link', href: linkUrl(link.url), content: [run] } satisfies Link;
    }
    case 'mention':
      return mention(raw.mention, raw.plain_text, opts);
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
 * Notion rich text (a request's shape: `type` optional, annotations partial) → inline content, with
 * hidden-reference placeholders marked (HiddenRef; mergeHiddenRefs resolves them). A text object
 * over 2,000 characters is refused as Notion refuses it (`text_too_long`); more than 100 objects,
 * or one ErNation cannot hold, is `invalid_rich_text`.
 */
export function fromRichText(input: unknown, opts: RichTextOptions = {}): RichTextResult {
  if (!Array.isArray(input) || input.length > MAX_RICH_TEXT_ITEMS) return { ok: false, code: 'invalid_rich_text' };
  try {
    return { ok: true, inline: input.map((x) => item(x, opts)) };
  } catch (e) {
    if (e instanceof TooLong) return { ok: false, code: 'text_too_long', params: { max: MAX_TEXT_OBJECT_CHARS } };
    if (e instanceof Invalid) return { ok: false, code: 'invalid_rich_text' };
    throw e;
  }
}

/** A stored reference the writer cannot see: a page mention, or a link to a page, with the text the read showed of it (`labelled`: the inaccessible-page label). */
type StoredRef = { item: InlineContent; labelled: boolean; text: string };

/** Who writes: whether they see page `id`, and the workspace's origin (which `/p/` links are its pages). */
export type MergeCtx = { visible(id: string): boolean; origin: string };

function hiddenRefsOf(stored: unknown, ctx: MergeCtx): StoredRef[] {
  if (!Array.isArray(stored)) return [];
  const out: StoredRef[] = [];
  for (const i of stored as InlineContent[]) {
    if (!isObj(i)) continue;
    if (i.type === 'mention' && i.props?.kind === 'page' && !ctx.visible(i.props.id)) out.push({ item: i, labelled: true, text: '' });
    else if (i.type === 'link' && typeof i.href === 'string') {
      if (!unseenHref(i.href, ctx.origin, ctx.visible)) continue;
      const text = (i.content ?? []).map((c) => c.text).join('');
      out.push({ item: i, labelled: revealsTarget(text, i.href, ctx.origin), text });
    }
  }
  return out;
}

export type MergeResult = { ok: true; inline: InlineContent[] } | { ok: false; code: 'hidden_reference_changed' };

/**
 * The pages and rows inline content names by reference: page mentions (with an id) and the pages a
 * link of this workspace names (refsOfHref). What a reader must see for the reference to be shown.
 */
export function pageRefsOf(value: unknown, origin: string): string[] {
  if (!Array.isArray(value)) return [];
  const out = new Set<string>();
  for (const i of value as InlineContent[]) {
    if (!isObj(i)) continue;
    if (i.type === 'mention' && isObj(i.props) && i.props.kind === 'page' && typeof i.props.id === 'string' && i.props.id !== '') out.add(i.props.id);
    else if (i.type === 'link' && typeof i.href === 'string') for (const id of refsOfHref(i.href, origin)) out.add(id);
  }
  return [...out];
}

/**
 * Inline content as an agent reads it (MCP, P7-R72): a page mention of a page the reader cannot
 * see, or a link naming one, becomes an id-less page mention, `<mention-page>Label</mention-page>`
 * in markdown: a mention's label is the inaccessible label of `lang`, a link's its text. A hidden
 * page, a template and a missing page read alike. `agentMergeHiddenRefs` takes them back.
 */
export function maskAgentInline(value: InlineContent[], visible: (id: string) => boolean, origin: string, lang: 'tr' | 'en'): InlineContent[] {
  return value.map((i): InlineContent => {
    if (i.type === 'mention' && i.props.kind === 'page' && !visible(i.props.id)) {
      return { type: 'mention', props: { kind: 'page', id: '', date: '', label: INACCESSIBLE_PAGE[lang] }, content: undefined } as InlineContent;
    }
    if (i.type === 'link' && unseenHref(i.href, origin, visible)) {
      return { type: 'mention', props: { kind: 'page', id: '', date: '', label: i.content.map((c) => c.text).join('') }, content: undefined } as InlineContent;
    }
    return i;
  });
}

/**
 * An agent's written inline content (markdown, P7-R72) over the `stored` value: its id-less page
 * mentions are the placeholders `maskAgentInline` wrote, in order; mergeHiddenRefs puts the stored
 * hidden references back in their place and refuses any other change to them.
 */
export function agentMergeHiddenRefs(stored: unknown, incoming: readonly InlineContent[], ctx: MergeCtx): MergeResult {
  let n = 0;
  const marked: RichInline[] = incoming.map((i) =>
    i.type === 'mention' && i.props.kind === 'page' && i.props.id === '' ? ({ type: 'hidden', n: n++, text: { type: 'text', text: i.props.label, styles: {} } } satisfies HiddenRef) : i,
  );
  return mergeHiddenRefs(stored, marked, ctx);
}

/** Whether a written item is a new reference to a page or row the writer cannot see (a page mention, or a link naming one: refsOfHref). */
function unseenTarget(i: InlineContent, ctx: MergeCtx): boolean {
  if (i.type === 'mention') return i.props.kind === 'page' && !ctx.visible(i.props.id);
  if (i.type === 'link') return unseenHref(i.href, ctx.origin, ctx.visible);
  return false;
}

/**
 * A written rich text value (fromRichText's) over the `stored` one (P7-R52): each placeholder takes
 * back the stored hidden reference it stands for, in order (a mention's placeholder is the label;
 * a link's is its text, unchanged); text around them may change freely. A placeholder removed,
 * moved, edited or forged, or a new mention of or link to a page the writer cannot see, refuses
 * the write (`hidden_reference_changed`). `stored`: null when there is none (a new value).
 */
export function mergeHiddenRefs(stored: unknown, incoming: readonly RichInline[], ctx: MergeCtx): MergeResult {
  const refused: MergeResult = { ok: false, code: 'hidden_reference_changed' };
  // Fail closed: without a real workspace origin, its absolute addresses cannot be told apart.
  if (typeof ctx?.visible !== 'function' || workspaceHost(ctx.origin) === null) return refused;
  const refs = hiddenRefsOf(stored, ctx);
  const out: InlineContent[] = [];
  let next = 0;
  for (let at = 0; at < incoming.length; at++) {
    const i = incoming[at]!;
    if (i.type !== 'hidden') {
      // Stored hidden references come back only through their placeholders.
      if (unseenTarget(i, ctx)) return refused;
      out.push(i);
      continue;
    }
    // A marked placeholder: the next stored reference, all of its runs together.
    const ref = refs[i.n];
    if (i.n !== next || !ref) return refused;
    let text = i.text.text;
    while (at + 1 < incoming.length && (incoming[at + 1] as HiddenRef).type === 'hidden' && (incoming[at + 1] as HiddenRef).n === i.n) text += (incoming[++at] as HiddenRef).text.text;
    if (ref.labelled ? !LABELS.has(text) : text !== ref.text) return refused;
    out.push(ref.item);
    next++;
  }
  return next === refs.length ? { ok: true, inline: out } : refused;
}
