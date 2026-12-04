// Notion rich text as the REST API reads it (Notion-Version 2025-09-03) → ErNation inline content
// (Plan 8 Task 9). The reading itself is shared `readRichText` (shared/src/notion/read-rich-text.ts),
// the one implementation for page bodies, comments and rich text cells (P8-R64): a read never
// fails, what ErNation cannot hold becomes plain text. This file turns the references it does not
// keep into reports: users and pages `mention:unmigrated`, unsafe links `link:unsafe`.
import {
  mapNotionHref,
  mentionDate,
  notionColor,
  plainRichText,
  readRichText,
  safeHref,
  type InlineContent,
  type NotionRichTextItem,
  type RichTextRefs,
} from '@ernation/shared';

export { mentionDate, notionColor, safeHref, type NotionRichTextItem };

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
  'block:embed': 'mapped',
  'block:link_preview': 'mapped',
  'block:synced_link': 'unsupported',
  'block:template': 'unsupported',
  'code:language': 'unsupported',
  'icon:notion': 'unsupported',
  'icon:custom_emoji': 'unsupported',
  'cover:notion_gallery': 'unsupported',
  'icon:emoji_fallback': 'mapped',
  'block:empty_media': 'mapped',
  'block:drive': 'mapped',
  'block:media_unknown': 'dropped',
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
  /** A linked database's id → the page holding its linked view. */
  aliases?: ReadonlyMap<string, string>;
  origin: string;
  tz: string;
  report: { add(item: ReportItem): void };
};
export type RichTextCtx = TransformBase & { pageId: string };

export function report(ctx: { report: TransformBase['report'] }, what: ReportKey, object: string, detail?: string): void {
  ctx.report.add({ kind: REPORT_KINDS[what], object, what, ...(detail === undefined ? {} : { detail }) });
}

/** The plain text of rich text (captions, code, titles). */
export const plainText = (rt: readonly NotionRichTextItem[] | undefined): string => plainRichText(rt);

/**
 * How a read reaches the people map, the extract and the report: users through `ctx.people`, pages
 * through `ctx.migrated` (`mention:unmigrated` on the page), unsafe links `link:unsafe` on `object`
 * (the address is not written into the report).
 */
export function richTextRefs(ctx: RichTextCtx, object = ctx.pageId): RichTextRefs {
  return {
    user: (id) => ctx.people.get(id) ?? null,
    page: (id) => ctx.migrated.has(id),
    resolve: (id) => ctx.aliases?.get(id) ?? id,
    origin: ctx.origin,
    tz: ctx.tz,
    lost: (kind, id) => (kind === 'link' ? report(ctx, 'link:unsafe', object) : report(ctx, 'mention:unmigrated', ctx.pageId, id)),
  };
}

/**
 * A link address as ErNation keeps it: a link to a page in the migration (a notion.so or
 * notion.site link, a relative Notion link, an ErNation /p/ link) → `${origin}/p/<id>`, its block
 * anchor as ErNation's `#b-<block id>`; a Notion link to a page outside it → its absolute
 * notion.so address, reported `mention:unmigrated`; an unsafe address → null, reported
 * `link:unsafe` (the address is not written into the report).
 */
export function mapHref(url: string, ctx: RichTextCtx, object = ctx.pageId): string | null {
  return mapNotionHref(url, richTextRefs(ctx, object));
}

/**
 * Notion rich text → inline content (shared readRichText): annotations and colours kept; a user
 * mention → the mapped user (label without `@`); a page or database mention in the migration → a
 * page mention with the same id, else its text + `mention:unmigrated`; a date mention → a date
 * mention (a range → start, ' → ', end); a link preview or link mention → a link; a link to a
 * migrated page → `${origin}/p/<id>`; an inline equation → an inline equation. Unsafe links keep
 * their text only and are reported `link:unsafe`.
 */
export function transformRichText(rt: readonly NotionRichTextItem[] | undefined, ctx: RichTextCtx): InlineContent[] {
  return readRichText(rt ?? [], richTextRefs(ctx));
}
