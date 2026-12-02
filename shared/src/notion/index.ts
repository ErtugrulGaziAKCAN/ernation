// The Notion object model (Plan 7 Task 2): pure code that turns ErNation's pages, schemas, values,
// rich text, filters and sorts into the objects of Notion's API (Notion-Version 2025-09-03) and
// Notion's inputs back into ErNation's. The Workspace DO, the /v1 routes and Plan 8's import share
// it; it never imports Worker code (P7-R15/F8).
export { parseRef, uuidOf, type ParsedRef } from './ids';
export {
  fromRichText,
  INACCESSIBLE_PAGE,
  MAX_RICH_TEXT_ITEMS,
  MAX_TEXT_OBJECT_CHARS,
  NOTION_COLORS,
  notionDate,
  toRichText,
  type NotionAnnotations,
  type NotionColor,
  type NotionCtx,
  type NotionDate,
  type NotionMention,
  type NotionRichText,
  type NotionUser,
  type RichTextResult,
} from './rich-text';
export {
  fromNotionPropertyInput,
  fromNotionPropertySchema,
  notionType,
  STATUS_GROUP_NAMES,
  toNotionProperty,
  typeFromNotion,
  type NotionPropertyCtx,
  type NotionPropertyInputCtx,
  type NotionPropertyType,
  type PropertyInput,
  type PropertyInputResult,
  type PropertySchemaResult,
} from './properties';
export { fromNotionValue, MAX_INLINE_REFS, notionFile, notionUser, toNotionValue, type NotionValueResult } from './values';
export { toNotionPage, type NotionRowInput, type PageMeta } from './page';
export { fromNotionFilter, fromNotionSorts, MAX_NOTION_FILTER_DEPTH, toNotionFilter, toNotionSorts, type NotionFilterResult, type NotionSortsResult } from './filters';
export { fromNotionPageValue, WORKSPACE_TZ, type PageValueResult, type ReadFile } from './page-values';
export { keepRefs, mapNotionHref, mentionDate, notionColor, plainRichText, readRichText, safeHref, type NotionRichTextItem, type RichTextRefs } from './read-rich-text';
