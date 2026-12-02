// Notion rich text as the REST API reads it (Notion-Version 2025-09-03) → ErNation inline content
// (Plan 8 Task 9). Unlike Plan 7's fromRichText (a /v1 request, refused whole when one item is
// wrong) a read never fails: what ErNation cannot hold becomes plain text, and every lost
// reference is reported. Ids of migrated pages are kept; user ids go through the people map.
import { isUnsafeLink, parseRef, utcMinute, type InlineContent, type Mention, type StyledText, type Styles } from '@ernation/shared';

/**
 * The report keys these transforms emit, each with its report kind. Every key is one of Task 8's
 * REPORT_KEYS (F32): api_unavailable and phase2 keys are `unsupported`, dropped keys `dropped`,
 * mapped keys `mapped`; a Notion button is `manual` (the user rebuilds it, F49). The keys after
 * `linked_view:cut` are new in Task 9's fix rounds (review I1, I2, M4, M9; re-review R1-I1): Task 8's REPORT_KEYS
 * gains them with the class written here.
 */
export const REPORT_KINDS = {
  'block:button': 'manual',
  'block:ai': 'unsupported',
  'block:unsupported': 'unsupported',
  'block:meeting_notes': 'unsupported',
  'block:transcription': 'unsupported',
  'block:tab': 'unsupported',
  'block:form': 'unsupported',
  'block:embed': 'unsupported',
  'block:link_preview': 'unsupported',
  'block:synced_link': 'unsupported',
  'block:template': 'unsupported',
  'code:language': 'unsupported',
  'icon:notion': 'unsupported',
  'icon:custom_emoji': 'unsupported',
  'cover:notion_gallery': 'unsupported',
  'icon:emoji_fallback': 'mapped',
  'block:empty_media': 'dropped',
  'mention:unmigrated': 'dropped',
  'icon:insecure_url': 'dropped',
  'comment:cut': 'dropped',
  'linked_view:cut': 'dropped',
  'block:synced_missing': 'dropped',
  'link:unsafe': 'dropped',
  'comment:anchor_table': 'mapped',
  'comment:anchor_parent': 'mapped',
  'comment:anchor_column': 'mapped',
  'comment:anchor_page': 'dropped',
  'comment:time_invalid': 'mapped',
} as const;
export type ReportKey = keyof typeof REPORT_KINDS;

/** Task 8's ReportItem: `object` is a Notion id, `detail` holds ids or type names only, never content. */
export type ReportItem = { kind: 'unsupported' | 'dropped' | 'mapped' | 'manual'; object: string; what: ReportKey; detail?: string };

/**
 * The part of Task 8's TransformCtx these transforms read (a TransformCtx is one): people (Notion
 * user → ErNation user), the page, database and row ids in the extract, the app's origin, the
 * workspace time zone and the report sink. `pageId`: the page whose body, icon or comments are
 * transformed (the `object` of reports that have no block of their own).
 */
export type TransformBase = {
  people: ReadonlyMap<string, string>;
  migrated: ReadonlySet<string>;
  origin: string;
  tz: string;
  report: { add(item: ReportItem): void };
};
export type RichTextCtx = TransformBase & { pageId: string };

export function report(ctx: { report: TransformBase['report'] }, what: ReportKey, object: string, detail?: string): void {
  ctx.report.add({ kind: REPORT_KINDS[what], object, what, ...(detail === undefined ? {} : { detail }) });
}

/** A rich text item as Notion reads it; anything may be missing in an object Notion adds later. */
export type NotionRichTextItem = {
  type?: string;
  plain_text?: string;
  href?: string | null;
  annotations?: Partial<Record<'bold' | 'italic' | 'strikethrough' | 'underline' | 'code', boolean>> & { color?: string };
  text?: { content?: string; link?: { url?: string } | null };
  mention?: { type?: string; [k: string]: unknown };
  equation?: { expression?: string };
};

const COLORS = new Set(['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red']);
const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A Notion colour as a block's or a run's colours: `red` → text, `red_background` → background, anything else none. */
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

/** The plain text of rich text (captions, code, titles). */
export function plainText(rt: readonly NotionRichTextItem[] | undefined): string {
  return (rt ?? []).map((i) => i.plain_text ?? i.text?.content ?? '').join('');
}

/**
 * Whether a link address may be kept: not empty, and safe by Plan 6 Task 10's import rule
 * (shared `isUnsafeLink`: read as a browser reads it, only http, https, mailto, tel and addresses
 * without a scheme pass).
 */
export function safeHref(url: string): boolean {
  return url.replace(/[\u0000-\u0020]/g, '') !== '' && !isUnsafeLink(url);
}

const dashed = (hex: string) => {
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

/** A Notion page link written relative to notion.so (`/<title>-<32 hex>`, `/<32 hex>?pvs=4#<block>`). */
const NOTION_RELATIVE = /^\/(?:[^?#]*-)?([0-9a-f]{32})(?:[?#].*)?$/i;

/**
 * A link address as ErNation keeps it: a link to a page in the migration (a notion.so or
 * notion.site link, a relative Notion link, an ErNation /p/ link) → `${origin}/p/<id>`, its block
 * anchor as ErNation's `#b-<block id>`; a Notion link to a page outside it → its absolute
 * notion.so address, reported `mention:unmigrated`; an unsafe address → null, reported
 * `link:unsafe` (the address is not written into the report).
 */
export function mapHref(url: string, ctx: RichTextCtx, object = ctx.pageId): string | null {
  const href = url.trim();
  if (!safeHref(href)) {
    if (href !== '') report(ctx, 'link:unsafe', object);
    return null;
  }
  const rel = NOTION_RELATIVE.exec(href);
  const ref = rel ? { kind: 'id' as const, id: dashed(rel[1]!) } : /^https?:\/\//i.test(href) ? parseRef(href) : null;
  if (ref?.kind !== 'id') return href;
  if (!ctx.migrated.has(ref.id)) {
    report(ctx, 'mention:unmigrated', ctx.pageId, ref.id);
    return rel ? `https://www.notion.so${href}` : href;
  }
  const anchor = /#([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(href)?.[1];
  const block = anchor ? dashed(anchor.replace(/-/g, '')) : null;
  return `${ctx.origin.replace(/\/+$/, '')}/p/${ref.id}${block && block !== ref.id ? `#b-${block}` : ''}`;
}

/** The wall time `YYYY-MM-DDTHH:mm` of instant `ms` in `tz`. */
function wallTime(ms: number, tz: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/**
 * A date mention's start as ErNation stores a mention date: a day as written; a date-time whose
 * offset is the workspace zone's at that instant as its wall time (F33), else its UTC minute (as
 * Plan 7's fromRichText); null when it is not a date.
 */
export function mentionDate(start: string, tz: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(start)) return start;
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(start);
  const ms = m ? Date.parse(start) : NaN;
  if (!m || Number.isNaN(ms)) return null;
  return wallTime(ms, tz) === m[1] ? m[1]! : utcMinute(ms);
}

const run = (text: string, styles: Styles): StyledText => ({ type: 'text', text, styles });
const mentionOf = (kind: Mention['props']['kind'], id: string, date: string, label: string): Mention => ({ type: 'mention', props: { kind, id, date, label }, content: undefined });

function linkOrText(text: string, styles: Styles, url: string, ctx: RichTextCtx): InlineContent[] {
  if (text === '') return [];
  const href = mapHref(url, ctx);
  return href === null ? [run(text, styles)] : [{ type: 'link', href, content: [run(text, styles)] }];
}

function mentionItem(item: NotionRichTextItem, styles: Styles, ctx: RichTextCtx): InlineContent[] {
  const m = obj(item.mention);
  const plain = item.plain_text ?? '';
  const asText = (): InlineContent[] => (plain === '' ? [] : [run(plain, styles)]);
  const type = str(m.type);
  switch (type) {
    case 'user': {
      const notionId = str(obj(m.user).id);
      const id = ctx.people.get(notionId);
      if (id) return [mentionOf('user', id, '', plain.replace(/^@/, ''))];
      report(ctx, 'mention:unmigrated', ctx.pageId, notionId);
      return asText();
    }
    case 'page':
    case 'database': {
      const id = parseRef(str(obj(m[type]).id));
      if (id?.kind === 'id' && ctx.migrated.has(id.id)) return [mentionOf('page', id.id, '', plain)];
      report(ctx, 'mention:unmigrated', ctx.pageId, id?.kind === 'id' ? id.id : type);
      return asText();
    }
    case 'date': {
      const d = obj(m.date);
      const date = mentionDate(str(d.start), ctx.tz);
      if (date === null) return asText();
      // An ErNation date mention holds one date: a range reads as two mentions with Notion's arrow between them.
      const end = d.end ? mentionDate(str(d.end), ctx.tz) : null;
      return end === null ? [mentionOf('date', '', date, '')] : [mentionOf('date', '', date, ''), run(' → ', styles), mentionOf('date', '', end, '')];
    }
    case 'link_preview':
      return linkOrText(plain || str(obj(m.link_preview).url), styles, str(obj(m.link_preview).url), ctx);
    case 'link_mention': {
      const lm = obj(m.link_mention);
      return linkOrText(plain || str(lm.title) || str(lm.href), styles, str(lm.href), ctx);
    }
    default:
      // template_mention, custom_emoji and anything newer: the text Notion shows.
      return asText();
  }
}

/**
 * Notion rich text → inline content: annotations and colours kept; a user mention → the mapped
 * user (label without `@`); a page or database mention in the migration → a page mention with the
 * same id, else its text + `mention:unmigrated`; a date mention → a date mention; a link preview
 * or link mention → a link; a link to a migrated page → `${origin}/p/<id>`; an inline equation →
 * an inline equation. Unsafe links keep their text only.
 */
export function transformRichText(rt: readonly NotionRichTextItem[] | undefined, ctx: RichTextCtx): InlineContent[] {
  const out: InlineContent[] = [];
  for (const item of rt ?? []) {
    const styles = stylesOf(item.annotations);
    const type = item.type ?? (item.text ? 'text' : item.mention ? 'mention' : item.equation ? 'equation' : '');
    if (type === 'text') {
      const text = item.text?.content ?? item.plain_text ?? '';
      const url = item.text?.link?.url ?? item.href ?? null;
      if (text === '') continue;
      out.push(...(url ? linkOrText(text, styles, url, ctx) : [run(text, styles)]));
    } else if (type === 'mention') {
      out.push(...mentionItem(item, styles, ctx));
    } else if (type === 'equation') {
      const latex = item.equation?.expression ?? item.plain_text ?? '';
      if (latex !== '') out.push({ type: 'inlineEquation', props: { latex }, content: undefined });
    } else if (item.plain_text) {
      out.push(run(item.plain_text, styles));
    }
  }
  return out;
}
