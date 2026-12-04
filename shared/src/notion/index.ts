// The Notion object model (Plan 7 Task 2): pure code that turns ErNation's pages, schemas, values,
// rich text, filters and sorts into the objects of Notion's API (Notion-Version 2025-09-03) and
// Notion's inputs back into ErNation's. The Workspace DO, the /v1 routes and Plan 8's import share
// it; it never imports Worker code (P7-R15/F8).
export { fileUploadAddress, filePageOfHref, ownAddress, ownPathOf, pageOfHref, refsOfHref, unseenHref, parseRef, uploadOfAddress, uuidOf, workspaceHost, type ParsedRef } from './ids';
export {
  agentMergeHiddenRefs,
  fromRichText,
  INACCESSIBLE_PAGE,
  maskAgentInline,
  MAX_RICH_TEXT_ITEMS,
  MAX_TEXT_OBJECT_CHARS,
  mergeHiddenRefs,
  NOTION_COLORS,
  notionDate,
  pageRefsOf,
  revealsTarget,
  toRichText,
  type HiddenRef,
  type MergeCtx,
  type MergeResult,
  type NotionAnnotations,
  type NotionColor,
  type NotionCtx,
  type NotionDate,
  type NotionMention,
  type NotionRichText,
  type NotionUser,
  type RichInline,
  type RichTextOptions,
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
export { fromNotionValue, MAX_INLINE_REFS, notionFile, notionUser, toNotionValue, type NotionValueResult, type NotionWriteCtx } from './values';
export { rowValue, toNotionPage, type NotionRowInput, type PageMeta } from './page';
export { sqlRows, sqlTable, type SqlColumn, type SqlTable } from './sql';
export {
  fromNotionFilter,
  fromNotionSorts,
  MAX_NOTION_FILTER_DEPTH,
  toNotionFilter,
  toNotionSorts,
  type NotionFilterResult,
  type NotionSortsResult,
  type ToNotionFilterOptions,
} from './filters';
export { fromNotionPageValue, WORKSPACE_TZ, type PageValueResult, type ReadFile } from './page-values';
export { keepRefs, mapNotionHref, mentionDate, notionColor, plainRichText, readRichText, safeHref, type NotionRichTextItem, type RichTextRefs } from './read-rich-text';
export {
  colorUpdate,
  containerIds,
  findBlock,
  fromNotionBlocks,
  fromNotionBlockUpdate,
  inlineSplice,
  MAX_BLOCKS_IN_REQUEST,
  MAX_BLOCKS_PER_REQUEST,
  MAX_REQUEST_LEVELS,
  notionBlockType,
  notionChildCount,
  notionChildren,
  tableHasMergedCells,
  tableRowId,
  toNotionBlock,
  type BlockCtx,
  type BlockPlace,
  type BlockTimes,
  type BlockUpdateResult,
  type FromNotionBlocksResult,
  type NotionBlock,
} from './blocks';
