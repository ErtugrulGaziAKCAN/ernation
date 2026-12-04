// Blocks in Notion's shape (Plan 7 Task 5; P7-R46/F39, P7-R12/F5) ↔ BlockNote blocks (Plan 3).
//
// Read: every block is `{ object: 'block', id, parent, created_time, last_edited_time, created_by,
// last_edited_by, has_children, archived: false, in_trash: false, type, [type] }`; a block's times
// and authors are its page's (BlockNote keeps none of its own). A sub-page block is the page itself
// (`child_page`, its id the page's id; a full-page database's sub-page block `child_database`, Task 9c
// round 1), an inline database block the database (`child_database`);
// a table's rows are its children (`table_row`, ids derived from the table's). A linked database
// view and a button have no Notion shape (`unsupported`), nor has any other block type.
//
// Hidden references (P7-R12/F5): a sub-page, page link, inline database, file or bookmark block of
// a page the reader cannot see, and a missing one, read alike and name nothing: a sub-page or
// database block keeps its type with the inaccessible-page label as its title and no children, a
// page link or a media or bookmark block becomes a paragraph holding only the label (its own block
// id, never the page's). Rich text masks mentions and links as toRichText does, with `$hidden`
// markers a write may bring back (P7-R52; the page room merges them with mergeHiddenRefs).
//
// Write: Notion's request blocks (`{ type, [type]: { …, children? } }`) → BlockNote blocks with new
// ids. At most 100 blocks in a children array and two nesting levels per request (Notion's rules;
// a column list's columns do not count as a level), 1,000 blocks in all. Rich text may hold hidden
// placeholders (HiddenRef items, typed as inline content here): the room resolves or refuses them.
// A media block from an upload names it as `file_upload:<id>`, an address Task 7 resolves before
// any write (P7-R39/F32).
import { BLOCK_COLORS, BLOCK_SPECS } from '../blocks/spec';
import type { Block, BlockType, InlineContent, StyledText, TableCell, TableContent } from '../blocks';
import { refIdsOf } from '../blocks/markdown-edit';
import { isObj } from '../database/schema';
import { isScriptUrl } from '../database/values';
import { ownPathOf, refsOfHref, uuidOf } from './ids';
import { fromRichText, INACCESSIBLE_PAGE, toRichText, type NotionColor, type NotionCtx, type NotionRichText } from './rich-text';
import { OWN_FILE } from './util';
import { notionFileField } from './values';

/** Blocks in one children array of a request (Notion's limit): more is `too_many_blocks`. */
export const MAX_BLOCKS_PER_REQUEST = 100;
/** Blocks in one request, every level counted (Notion's limit). */
export const MAX_BLOCKS_IN_REQUEST = 1000;
/** Nesting levels one request may create (Notion's: a block and its children). */
export const MAX_REQUEST_LEVELS = 2;

export type NotionBlock = {
  object: 'block';
  id: string;
  parent: Record<string, unknown>;
  created_time: string;
  last_edited_time: string;
  created_by: { object: 'user'; id: string };
  last_edited_by: { object: 'user'; id: string };
  has_children: boolean;
  archived: boolean;
  in_trash: boolean;
  type: string;
  [type: string]: unknown;
};

/** The page whose body a block is in: its times and authors are every block's. */
export type BlockTimes = { created_at: number; edited_at: number; created_by: string; edited_by: string };

/**
 * What a block read knows: the reader's Notion context, the page, the block holding these blocks
 * (`parentId`; null or absent: the page itself), the page's times, and `ref(id)`: the title and kind
 * of a page or database the reader can see (sub-page, page link and inline database blocks show
 * the current title, and a sub-page shows children when its page has a body, `has_body`, as GET
 * /v1/blocks/<page id> says; without it, the block's own label and children shown).
 */
export type BlockCtx = NotionCtx & {
  pageId: string;
  parentId?: string | null;
  times: BlockTimes;
  ref?(id: string): { title: string; kind: string; has_body?: boolean } | null | undefined;
  /**
   * How deep these blocks are nested (`childrenDepth`): the blocks around them, a column list and a
   * column not counted (the editor's own nesting); 0 or absent at the top. A numbered item's
   * `list_format` follows it (Task 9c round 1).
   */
  depth?: number;
};

export type FromNotionBlocksResult =
  /** `listFormats`: the `list_format` each numbered item asked for, by its new id (checked against its place by `listFormatRefused`). */
  | { ok: true; blocks: Block[]; listFormats?: Record<string, ListFormat> }
  | { ok: false; code: 'invalid_block' | 'too_many_blocks' | 'text_too_long'; params?: { max: number } };

export type BlockUpdateResult =
  | { ok: true; props: Block['props']; content?: InlineContent[]; color?: string; table?: { headerRows: number; headerCols: number }; listFormat?: ListFormat }
  | { ok: false; code: 'invalid_block' | 'text_too_long'; params?: { max: number } };

const iso = (ms: number) => new Date(ms).toISOString();
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const isBlockColor = (c: unknown): c is (typeof BLOCK_COLORS)[number] => (BLOCK_COLORS as readonly unknown[]).includes(c);
/** An emoji icon (pictographs, flags, keycaps), not a word or a Lucide icon name. */
const EMOJI = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]️?⃣)/u;

/** BlockNote type → Notion type, for the types with a fixed one (the rest depend on props or the reader). */
const TEXT_TYPES: Partial<Record<BlockType, string>> = {
  paragraph: 'paragraph',
  bulletListItem: 'bulleted_list_item',
  numberedListItem: 'numbered_list_item',
  checkListItem: 'to_do',
  toggleListItem: 'toggle',
  quote: 'quote',
  callout: 'callout',
  codeBlock: 'code',
};
const MEDIA: ReadonlySet<string> = new Set(['image', 'file', 'video', 'audio', 'pdf']);

/** The id of a table's n-th row (Notion's table_row blocks; BlockNote rows have none): the table's id with the row number in its last 12 digits. */
export function tableRowId(tableId: string, n: number): string {
  return `${tableId.slice(0, 24)}${n.toString(16).padStart(12, '0')}`;
}

/** A block's Notion colour: its text colour, else its background colour (`<colour>_background`). */
function colorOf(props: Block['props']): NotionColor {
  if (isBlockColor(props.textColor)) return props.textColor;
  if (isBlockColor(props.backgroundColor)) return `${props.backgroundColor}_background`;
  return 'default';
}

/**
 * A table's cells at their real columns (P7-R98 F4): Notion has no merged cells, so a cell spanning
 * columns or rows sits at its first position and every position it covers is empty (null), as
 * BlockNote places them (util/table.ts's occupancy grid). `width` is the grid's.
 */
function tableGrid(tc: TableContent | undefined): { width: number; rows: (TableCell | null)[][] } {
  const rows = tc && !Array.isArray(tc) ? tc.rows : [];
  const span = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 1 ? Math.min(v, 1000) : 1);
  const taken: boolean[][] = rows.map(() => []);
  const out: (TableCell | null)[][] = rows.map(() => []);
  let width = 0;
  rows.forEach((r, ri) => {
    let col = 0;
    for (const c of r.cells) {
      while (taken[ri]![col]) col++;
      const cs = span(c.props?.colspan);
      const rs = Math.min(span(c.props?.rowspan), rows.length - ri);
      for (let a = ri; a < ri + rs; a++) for (let e = col; e < col + cs; e++) taken[a]![e] = true;
      out[ri]![col] = c;
      col += cs;
      width = Math.max(width, col);
    }
  });
  for (const r of taken) width = Math.max(width, r.length);
  return { width, rows: out.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? null)) };
}

/** Whether a table has a cell spanning more than one column or row (a write to it is refused: P7-R98 F4). */
export function tableHasMergedCells(b: Block): boolean {
  const tc = b.content as TableContent | undefined;
  if (!tc || Array.isArray(tc)) return false;
  return tc.rows.some((r) => r.cells.some((c) => (c.props?.colspan ?? 1) > 1 || (c.props?.rowspan ?? 1) > 1));
}

/**
 * The Notion type a block reads as when every page it names is visible (an update must name it).
 * `ref` (the reader's, as BlockCtx's): a full-page database's sub-page block reads `child_database`;
 * without it (or for a page `ref` does not know) a sub-page block is `child_page`.
 */
export function notionBlockType(b: Block, ref?: BlockCtx['ref']): string {
  if (b.type === 'subpage' && ref?.(str(b.props.pageId))?.kind === 'database') return 'child_database';
  const fixed = TEXT_TYPES[b.type];
  if (fixed) return fixed;
  switch (b.type) {
    case 'heading':
      return `heading_${Math.min(3, Math.max(1, Number(b.props.level) || 1))}`;
    case 'divider':
    case 'table':
    case 'bookmark':
    case 'equation':
      return b.type;
    case 'columnList':
      return 'column_list';
    case 'column':
      return 'column';
    case 'subpage':
      return 'child_page';
    case 'pageLink':
      return 'link_to_page';
    case 'database':
      return b.props.linkId ? 'unsupported' : 'child_database';
    default:
      return MEDIA.has(b.type) ? b.type : 'unsupported';
  }
}

/** Whether `b`'s block names a page, database or row the reader cannot see (or one that is missing). */
function blockHidden(b: Block, ctx: NotionCtx): boolean {
  return refIdsOf([{ ...b, content: undefined, children: [] } as Block], ctx.origin).some((id) => !ctx.visible(id));
}

const rich = (inline: unknown, ctx: NotionCtx): NotionRichText[] => (Array.isArray(inline) ? toRichText(inline as InlineContent[], ctx) : []);
const textOf = (s: unknown, ctx: NotionCtx) => (str(s) === '' ? [] : toRichText([{ type: 'text', text: str(s), styles: {} }], ctx));
const label = (ctx: NotionCtx) => INACCESSIBLE_PAGE[ctx.lang];

/** Where a block's file or link points, in Notion's shape: an uploaded file of this workspace (absolute, valid an hour), else external. */
function fileValue(url: string, ctx: NotionCtx): Record<string, unknown> {
  const path = url === '' ? null : ownPathOf(url, ctx.origin);
  if (path !== null && OWN_FILE.test(path)) return { type: 'file', ...notionFileField(path, ctx) };
  return { type: 'external', external: { url } };
}

/** The type and value of block `b` (never its envelope), and whether it shows children. */
function body(b: Block, ctx: BlockCtx): { id: string; type: string; value: Record<string, unknown>; children: boolean } {
  const kids = b.children.length > 0;
  const own = (type: string, value: Record<string, unknown>, children = kids) => ({ id: b.id, type, value, children });
  // A page, database or file the reader cannot see: named by nothing but the label.
  const hiddenParagraph = () => own('paragraph', { rich_text: textOf(label(ctx), ctx), color: 'default' });
  const text = TEXT_TYPES[b.type];
  if (text) {
    const value: Record<string, unknown> = { rich_text: rich(b.content, ctx) };
    if (b.type === 'checkListItem') value.checked = b.props.checked === true;
    if (b.type === 'numberedListItem') value.list_format = listFormat(ctx.depth ?? 0);
    if (b.type === 'codeBlock') {
      const lang = str(b.props.language);
      return own('code', { caption: textOf(b.props.caption, ctx), rich_text: value.rich_text, language: lang === 'text' || lang === '' ? 'plain text' : lang });
    }
    if (b.type === 'callout') {
      const icon = str(b.props.icon);
      value.icon = icon !== '' && !icon.includes(':') && EMOJI.test(icon) ? { type: 'emoji', emoji: icon } : null;
    }
    value.color = colorOf(b.props);
    return own(text, value);
  }
  switch (b.type) {
    case 'heading':
      return own(notionBlockType(b), { rich_text: rich(b.content, ctx), is_toggleable: b.props.isToggleable === true, color: colorOf(b.props) });
    case 'divider':
      return own('divider', {});
    case 'equation':
      return own('equation', { expression: str(b.props.latex) });
    case 'table': {
      const tc = b.content as TableContent | undefined;
      const grid = tableGrid(tc);
      return own('table', { table_width: grid.width, has_column_header: (tc?.headerRows ?? 0) > 0, has_row_header: (tc?.headerCols ?? 0) > 0 }, grid.rows.length > 0);
    }
    case 'columnList':
      return own('column_list', {});
    case 'column':
      return own('column', {});
    case 'subpage': {
      const page = str(b.props.pageId);
      if (blockHidden(b, ctx)) return own('child_page', { title: label(ctx) }, false);
      // The page itself: its id, its current title, its body as children. A full-page database's
      // block is Notion's child_database (no children: its rows are read through its data source).
      const ref = ctx.ref?.(page);
      if (ref?.kind === 'database') return { id: page, type: 'child_database', value: { title: ref.title }, children: false };
      return { id: page, type: 'child_page', value: { title: ref?.title ?? str(b.props.label) }, children: ref?.has_body ?? true };
    }
    case 'database': {
      // A linked view: no Notion shape for it is known (parity note, spec §8).
      if (b.props.linkId) return own('unsupported', {}, kids);
      if (blockHidden(b, ctx)) return own('child_database', { title: label(ctx) }, false);
      const db = str(b.props.databaseId);
      return { id: db, type: 'child_database', value: { title: ctx.ref?.(db)?.title ?? '' }, children: false };
    }
    case 'pageLink': {
      if (blockHidden(b, ctx)) return hiddenParagraph();
      const target = str(b.props.pageId);
      const kind = ctx.ref?.(target)?.kind;
      return own('link_to_page', kind === 'database' ? { type: 'database_id', database_id: target } : { type: 'page_id', page_id: target });
    }
    case 'bookmark':
      if (blockHidden(b, ctx)) return hiddenParagraph();
      return own('bookmark', { caption: [], url: str(b.props.url) });
    default:
      if (MEDIA.has(b.type)) {
        if (blockHidden(b, ctx)) return hiddenParagraph();
        const value: Record<string, unknown> = { caption: textOf(b.props.caption, ctx), ...fileValue(str(b.props.url), ctx) };
        if (b.type === 'file') value.name = str(b.props.name);
        return own(b.type, value);
      }
      // A button, mermaid, toc, breadcrumb, or a type this build does not know.
      return own('unsupported', {});
  }
}

function envelope(id: string, parentId: string | null | undefined, ctx: BlockCtx, children: boolean, type: string, value: unknown): NotionBlock {
  const t = ctx.times;
  return {
    object: 'block',
    id,
    parent: parentId ? { type: 'block_id', block_id: parentId } : { type: 'page_id', page_id: ctx.pageId },
    created_time: iso(t.created_at),
    last_edited_time: iso(t.edited_at),
    created_by: { object: 'user', id: t.created_by },
    last_edited_by: { object: 'user', id: t.edited_by },
    has_children: children,
    archived: false,
    in_trash: false,
    type,
    [type]: value,
  };
}

/** Blocks that lay out others without nesting them (the editor's column list and column: no blockContainer). */
const LAYOUT: ReadonlySet<string> = new Set(['columnList', 'column']);
export const LIST_FORMATS = ['numbers', 'letters', 'roman'] as const;
export type ListFormat = (typeof LIST_FORMATS)[number];
/** A numbered item's marker style at `depth`, as the editor draws it (web list-markers.ts: 1., a., i., then again). */
export const listFormat = (depth: number): ListFormat => LIST_FORMATS[((depth % 3) + 3) % 3]!;

/**
 * The nesting depth of each asked parent's children in `blocks` (BlockCtx `depth`), in one walk of the
 * body: 0 at the top (null), else the parent's own depth plus one, a column list or column adding
 * none. An id not found is 0. A request computes it once, never once per block it answers.
 */
export function childrenDepths(blocks: Block[], parentIds: readonly (string | null)[]): Map<string | null, number> {
  const out = new Map<string | null, number>();
  const want = new Set<string>();
  for (const id of parentIds) {
    if (id === null) out.set(null, 0);
    else want.add(id);
  }
  if (want.size > 0) {
    const stack: [Block[], number][] = [[blocks, 0]];
    let guard = 0;
    while (stack.length > 0 && want.size > out.size - (out.has(null) ? 1 : 0) && guard++ < 1_000_000) {
      const [list, depth] = stack.pop()!;
      for (const b of list) {
        if (!b || typeof b !== 'object') continue;
        const inner = depth + (LAYOUT.has(b.type) ? 0 : 1);
        if (want.has(b.id)) out.set(b.id, inner);
        if (Array.isArray(b.children) && b.children.length > 0) stack.push([b.children, inner]);
      }
    }
  }
  for (const id of want) if (!out.has(id)) out.set(id, 0);
  return out;
}

/** The nesting depth of `parentId`'s children (`childrenDepths` for one parent). */
export const childrenDepth = (blocks: Block[], parentId: string | null): number => childrenDepths(blocks, [parentId]).get(parentId) ?? 0;

/**
 * Whether new blocks placed at depth `base` (`childrenDepth` of their parent) ask a `list_format`
 * (`formats`, by block id: fromNotionBlocks' `listFormats`) other than the one their place draws.
 * ErNation draws a numbered list by nesting depth, so another format cannot be applied: the write is
 * refused (400 `list_format_by_depth`), never silently changed.
 */
export function listFormatRefused(blocks: Block[], base: number, formats: Record<string, string>): boolean {
  if (Object.keys(formats).length === 0) return false;
  const stack: [Block[], number][] = [[blocks, base]];
  while (stack.length > 0) {
    const [list, depth] = stack.pop()!;
    for (const b of list) {
      const asked = formats[b.id];
      if (asked !== undefined && b.type === 'numberedListItem' && asked !== listFormat(depth)) return true;
      if (b.children?.length) stack.push([b.children, depth + (LAYOUT.has(b.type) ? 0 : 1)]);
    }
  }
  return false;
}

/** Block `b` (in `ctx.parentId`, or at the top of page `ctx.pageId`) as Notion's block object. */
export function toNotionBlock(b: Block, ctx: BlockCtx): NotionBlock {
  const { id, type, value, children } = body(b, ctx);
  return envelope(id, ctx.parentId, ctx, children, type, value);
}

/**
 * The children of block `b` as Notion's block objects: a table's rows (`table_row`), or its child
 * blocks. Empty when `b` shows none (a hidden sub-page, a database block).
 */
export function notionChildren(b: Block, ctx: BlockCtx): NotionBlock[] {
  const own = body(b, ctx);
  if (!own.children || own.id !== b.id) return [];
  const inner = { ...ctx, parentId: b.id, depth: (ctx.depth ?? 0) + (LAYOUT.has(b.type) ? 0 : 1) };
  if (b.type === 'table') {
    const grid = tableGrid(b.content as TableContent | undefined);
    return grid.rows.map((cells, i) => envelope(tableRowId(b.id, i), b.id, inner, false, 'table_row', { cells: cells.map((c) => (c ? rich(c.content, ctx) : [])) }));
  }
  return b.children.map((c) => toNotionBlock(c, inner));
}

/** The number of children `notionChildren` lists for `b` (without building them). */
export function notionChildCount(b: Block): number {
  if (b.type === 'table') {
    const tc = b.content as TableContent | undefined;
    return tc && !Array.isArray(tc) ? tc.rows.length : 0;
  }
  return b.children.length;
}

/**
 * The blocks whose id a Notion client may ask for children (`has_children` with their own id): every
 * block with child blocks, every table, column list and column; never a sub-page or database block
 * (they are their page), nor the blocks of a button's template. Sorted: the page room keeps the
 * list its last D1 copy wrote and writes only the difference (block_index, migration 0030).
 */
export function containerIds(blocks: Block[]): string[] {
  const out: string[] = [];
  const stack = blocks.filter((b) => b && typeof b === 'object');
  while (stack.length > 0) {
    const b = stack.pop()!;
    // A sub-page block, or an inline database's, is its page (its id is the page's).
    const isPage = b.type === 'subpage' || (b.type === 'database' && !b.props.linkId);
    // A body written by another reader may lack `children` (parseBlocks reads that as none).
    const kids = Array.isArray(b.children) ? b.children : [];
    if (!isPage && (kids.length > 0 || b.type === 'table' || b.type === 'columnList' || b.type === 'column')) out.push(b.id);
    for (const c of kids) if (c && typeof c === 'object') stack.push(c);
  }
  return out.sort();
}

/**
 * The pages and databases whose own block (a `subpage` block, an inline `database` block without a
 * link) sits inside another block, with that block's id: `[page or database id, holding block id]`,
 * sorted by id. Notion names that block as such a database's parent (`database_parent.block_id`,
 * Plan 7 Task 9c). The first own block of an id in document order decides: one at the top of the
 * body is none. Never the blocks of a button's template.
 */
export function nestedOwnBlocks(blocks: Block[]): [string, string][] {
  const seen = new Set<string>();
  const out: [string, string][] = [];
  // Depth first in document order: [block, the block holding it (null at the top)].
  const stack: [Block, string | null][] = [];
  const push = (list: unknown, parent: string | null) => {
    const kids = Array.isArray(list) ? (list as Block[]).filter((b) => b && typeof b === 'object') : [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i]!, parent]);
  };
  push(blocks, null);
  while (stack.length > 0) {
    const [b, parent] = stack.pop()!;
    const props = (b.props ?? {}) as Record<string, unknown>;
    const own = b.type === 'subpage' ? props.pageId : b.type === 'database' && !props.linkId ? props.databaseId : undefined;
    if (typeof own === 'string' && own !== '' && !seen.has(own)) {
      seen.add(own);
      if (parent !== null) out.push([own, parent]);
    }
    push(b.children, b.id);
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

// ---------- Notion's inputs ----------

class Refused extends Error {
  constructor(readonly code: 'invalid_block' | 'too_many_blocks' | 'text_too_long', readonly params?: { max: number }) {
    super(code);
  }
}
const invalid = (): never => {
  throw new Refused('invalid_block');
};

/** Notion types a write may create, and the BlockNote type each becomes. */
const FROM_NOTION: Record<string, BlockType> = {
  paragraph: 'paragraph',
  heading_1: 'heading',
  heading_2: 'heading',
  heading_3: 'heading',
  heading_4: 'heading',
  bulleted_list_item: 'bulletListItem',
  numbered_list_item: 'numberedListItem',
  to_do: 'checkListItem',
  toggle: 'toggleListItem',
  quote: 'quote',
  callout: 'callout',
  code: 'codeBlock',
  divider: 'divider',
  table: 'table',
  column_list: 'columnList',
  column: 'column',
  image: 'image',
  file: 'file',
  video: 'video',
  audio: 'audio',
  pdf: 'pdf',
  bookmark: 'bookmark',
  equation: 'equation',
  link_to_page: 'pageLink',
};
/** Notion types that hold children in a request. */
const NESTS: ReadonlySet<string> = new Set([
  'paragraph', 'heading_1', 'heading_2', 'heading_3', 'heading_4', 'bulleted_list_item', 'numbered_list_item', 'to_do', 'toggle', 'quote', 'callout',
  'column_list', 'column', 'table',
]);

/** Rich text of an input (absent: empty); placeholders stay as HiddenRef items for the room. */
function richIn(v: unknown): InlineContent[] {
  if (v === undefined || v === null) return [];
  const r = fromRichText(v);
  if (!r.ok) throw r.code === 'text_too_long' ? new Refused('text_too_long', r.params) : new Refused('invalid_block');
  return r.inline as InlineContent[];
}
/** A code block's text: plain (BlockNote's code holds no styles, mentions or links): their text, styles dropped. */
function plainRich(v: unknown): InlineContent[] {
  const text = plainIn(v);
  return text === '' ? [] : [{ type: 'text', text, styles: {} }];
}
const plainIn = (v: unknown): string =>
  richIn(v).map((i) => (i.type === 'text' ? i.text : i.type === 'link' ? i.content.map((c) => c.text).join('') : i.type === 'mention' ? i.props.label : i.type === 'inlineEquation' ? i.props.latex : '')).join('');

/**
 * A colour update over a block's stored colours (P7-R98 F5): `<c>` sets the text colour only and
 * `<c>_background` the background only, so a write of the colour a block reads keeps the kind it
 * does not show; `default` clears the one it shows (its text colour, else its background). A callout
 * has only a background.
 */
export function colorUpdate(props: Block['props'], color: string, type: BlockType): Block['props'] {
  if (type === 'callout') {
    if (color === 'default') return { ...props, backgroundColor: 'default' };
    const c = color.endsWith('_background') ? color.slice(0, -11) : color;
    return { ...props, backgroundColor: c };
  }
  if (color === 'default') return isBlockColor(props.textColor) ? { ...props, textColor: 'default' } : { ...props, backgroundColor: 'default' };
  if (color.endsWith('_background')) return { ...props, backgroundColor: color.slice(0, -11) };
  return { ...props, textColor: color };
}

/** A Notion colour a request names, checked (`default`, a colour, or `<colour>_background`). */
function colorName(v: unknown): string {
  if (v === 'default') return v;
  if (typeof v !== 'string') return invalid();
  const c = v.endsWith('_background') ? v.slice(0, -11) : v;
  return isBlockColor(c) ? v : invalid();
}

/** A Notion colour → the block's text and background colours (a callout has only a background): a new block's. */
function colorIn(v: unknown, type: BlockType): Block['props'] {
  if (v === undefined || v === null || v === 'default') return type === 'callout' ? {} : { textColor: 'default', backgroundColor: 'default' };
  if (typeof v !== 'string') return invalid();
  const bg = v.endsWith('_background') ? v.slice(0, -11) : null;
  const c = bg ?? v;
  if (!isBlockColor(c)) return invalid();
  if (type === 'callout') return { backgroundColor: c };
  return bg ? { textColor: 'default', backgroundColor: c } : { textColor: c, backgroundColor: 'default' };
}

const bool = (v: unknown, d = false): boolean => (v === undefined || v === null ? d : typeof v === 'boolean' ? v : invalid());
const LANGUAGE = /^[a-z0-9 +#.\-_/]{1,40}$/i;
const languageIn = (v: unknown): string => {
  if (v === undefined || v === null || v === 'plain text') return 'text';
  return typeof v === 'string' && LANGUAGE.test(v) ? v.toLowerCase() : invalid();
};
const httpUrl = (v: unknown): string => (typeof v === 'string' && /^https?:\/\/\S+$/i.test(v.trim()) && !isScriptUrl(v) && v.length <= 2000 ? v.trim() : invalid());

/** A media object's address: external (http/https), an uploaded file of this workspace, or an upload Task 7 resolves (`file_upload:<id>`). */
function mediaUrl(v: Record<string, unknown>, origin: string | undefined): string {
  const type = v.type ?? (['external', 'file', 'file_upload'] as const).find((k) => v[k] !== undefined);
  const inner = typeof type === 'string' ? v[type] : undefined;
  if (!isObj(inner)) return invalid();
  if (type === 'external') return httpUrl(inner.url);
  if (type === 'file') {
    const path = typeof inner.url === 'string' && origin ? ownPathOf(inner.url, origin) : null;
    return path !== null && OWN_FILE.test(path) ? path : invalid();
  }
  if (type === 'file_upload') {
    const id = uuidOf(inner.id);
    return id ? `file_upload:${id}` : invalid();
  }
  return invalid();
}

function tableIn(v: Record<string, unknown>, rows: unknown): TableContent {
  const width = v.table_width;
  if (typeof width !== 'number' || !Number.isInteger(width) || width < 1 || width > 100) return invalid();
  if (!Array.isArray(rows) || rows.length === 0) return invalid();
  const cell = (c: unknown): TableCell => ({ type: 'tableCell', props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left', colspan: 1, rowspan: 1 }, content: richIn(c) });
  const out: TableContent = {
    type: 'tableContent',
    columnWidths: Array<null>(width).fill(null),
    rows: rows.map((raw) => {
      if (!isObj(raw)) return invalid();
      const type = raw.type ?? (raw.table_row !== undefined ? 'table_row' : undefined);
      const row = raw.table_row;
      if (type !== 'table_row' || !isObj(row) || !Array.isArray(row.cells) || row.cells.length !== width) return invalid();
      return { cells: row.cells.map(cell) };
    }),
  };
  if (bool(v.has_column_header)) out.headerRows = 1;
  if (bool(v.has_row_header)) out.headerCols = 1;
  return out;
}

type Walk = { count: number; newId: () => string; origin?: string; listFormats: Record<string, ListFormat> };
const isListFormat = (v: unknown): v is ListFormat => (LIST_FORMATS as readonly unknown[]).includes(v);

/** One request block (and its children) → a BlockNote block. `level`: 1 at the top; `inColumns`: a column list's child. */
function blockIn(raw: unknown, level: number, w: Walk, inColumns: boolean): Block {
  if (!isObj(raw)) return invalid();
  if (raw.object !== undefined && raw.object !== 'block') return invalid();
  const keys = Object.keys(FROM_NOTION).filter((k) => raw[k] !== undefined);
  const type = typeof raw.type === 'string' ? raw.type : keys.length === 1 ? keys[0]! : invalid();
  const bn = Object.hasOwn(FROM_NOTION, type) ? FROM_NOTION[type]! : invalid();
  // A column only in a column list, and a column list holds only columns.
  if ((type === 'column') !== inColumns) return invalid();
  const v = raw[type];
  if (!isObj(v)) return invalid();
  const props: Block['props'] = { ...BLOCK_SPECS[bn].props };
  let content: Block['content'];
  const kidsRaw = v.children ?? raw.children;
  if (kidsRaw !== undefined && kidsRaw !== null && (!NESTS.has(type) || !Array.isArray(kidsRaw))) return invalid();
  let kids = Array.isArray(kidsRaw) ? kidsRaw : [];
  switch (type) {
    case 'table':
      content = tableIn(v, kids);
      kids = [];
      break;
    case 'column_list':
    case 'column':
      break;
    case 'divider':
      break;
    case 'equation':
      if (typeof v.expression !== 'string') return invalid();
      props.latex = v.expression;
      break;
    case 'bookmark':
      props.url = httpUrl(v.url);
      break;
    case 'link_to_page': {
      const target = uuidOf(v.page_id ?? v.database_id);
      if (!target) return invalid();
      props.pageId = target;
      break;
    }
    default:
      if (MEDIA.has(type)) {
        props.url = mediaUrl(v, w.origin);
        props.caption = plainIn(v.caption);
        if (type === 'file' && typeof v.name === 'string') props.name = v.name.slice(0, 255);
        break;
      }
      content = type === 'code' ? plainRich(v.rich_text) : richIn(v.rich_text);
      if (type === 'code') {
        props.language = languageIn(v.language);
        props.caption = plainIn(v.caption);
        break;
      }
      Object.assign(props, colorIn(v.color, bn));
      if (type.startsWith('heading_')) {
        props.level = Number(type.slice(8));
        props.isToggleable = bool(v.is_toggleable);
      } else if (type === 'to_do') props.checked = bool(v.checked);
      else if (type === 'callout') {
        const icon = v.icon;
        // Only an emoji icon has an ErNation shape; another keeps the default.
        if (isObj(icon) && (icon.type === 'emoji' || icon.emoji !== undefined) && typeof icon.emoji === 'string' && EMOJI.test(icon.emoji)) props.icon = icon.emoji;
      }
  }
  if (kids.length > MAX_BLOCKS_PER_REQUEST) throw new Refused('too_many_blocks', { max: MAX_BLOCKS_PER_REQUEST });
  // A column list's columns are layout, not a level: their blocks sit one level below the list.
  const next = type === 'column_list' ? level : level + 1;
  if (kids.length > 0 && type !== 'column_list' && next > MAX_REQUEST_LEVELS) return invalid();
  w.count += kids.length;
  if (w.count > MAX_BLOCKS_IN_REQUEST) throw new Refused('too_many_blocks', { max: MAX_BLOCKS_IN_REQUEST });
  const children = kids.map((k) => blockIn(k, next, w, type === 'column_list'));
  // BlockNote's layout: two columns or more, none empty (structureProblem's rule, refused here as Notion input).
  if (type === 'column_list' && children.length < 2) return invalid();
  if (type === 'column' && children.length === 0) return invalid();
  const out: Block = { id: w.newId(), type: bn, props, children };
  if (content !== undefined) out.content = content;
  // A numbered item's list_format is checked against its place (listFormatRefused), never ignored.
  if (type === 'numbered_list_item' && v.list_format !== undefined) {
    if (!isListFormat(v.list_format)) return invalid();
    w.listFormats[out.id] = v.list_format;
  }
  return out;
}

/**
 * A request's `children` (Notion's block objects) → BlockNote blocks with ids from `newId`, or the
 * refusal: `too_many_blocks` (`{max}`: 100 in one children array, 1,000 in all), `text_too_long`
 * (`{max: 2000}`), or `invalid_block` (anything else: an unknown type, a type a write cannot
 * create, three nesting levels, a broken column layout or table, an address ErNation does not
 * take). `opts.origin`: the workspace's origin (a `file` block's address must be one of its files).
 */
export function fromNotionBlocks(input: unknown, newId: () => string, opts: { origin?: string } = {}): FromNotionBlocksResult {
  if (!Array.isArray(input)) return { ok: false, code: 'invalid_block' };
  if (input.length > MAX_BLOCKS_PER_REQUEST) return { ok: false, code: 'too_many_blocks', params: { max: MAX_BLOCKS_PER_REQUEST } };
  const w: Walk = { count: input.length, newId, ...(opts.origin ? { origin: opts.origin } : {}), listFormats: {} };
  try {
    const blocks = input.map((b) => blockIn(b, 1, w, false));
    return { ok: true, blocks, ...(Object.keys(w.listFormats).length ? { listFormats: w.listFormats } : {}) };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, code: e.code, ...(e.params ? { params: e.params } : {}) };
    throw e;
  }
}

/** Notion types an update may change, and the fields it takes for each. */
const UPDATABLE: Record<string, readonly string[]> = {
  paragraph: ['rich_text', 'color'],
  heading_1: ['rich_text', 'color', 'is_toggleable'],
  heading_2: ['rich_text', 'color', 'is_toggleable'],
  heading_3: ['rich_text', 'color', 'is_toggleable'],
  bulleted_list_item: ['rich_text', 'color'],
  // `list_format` is checked against the item's depth by the room (the format it reads is accepted, another refused).
  numbered_list_item: ['rich_text', 'color', 'list_format'],
  to_do: ['rich_text', 'color', 'checked'],
  toggle: ['rich_text', 'color'],
  quote: ['rich_text', 'color'],
  callout: ['rich_text', 'color', 'icon'],
  code: ['rich_text', 'language', 'caption'],
  table: ['has_column_header', 'has_row_header'],
  column_list: [],
  column: [],
};

/**
 * PATCH /v1/blocks/:id's `{ [type]: { … } }` → the props and content to change (only those given;
 * rich text with its placeholders, for the room to merge; the colour as named, applied over the
 * stored colours with `colorUpdate`). `children` is not an update (Notion
 * appends through the children endpoint). A type ErNation cannot update this way, or a field it
 * does not take, is `invalid_block`.
 */
export function fromNotionBlockUpdate(type: string, fields: unknown): BlockUpdateResult {
  if (!Object.hasOwn(UPDATABLE, type) || !isObj(fields)) return { ok: false, code: 'invalid_block' };
  const allowed = UPDATABLE[type]!;
  const bn = FROM_NOTION[type]!;
  try {
    const props: Block['props'] = {};
    let content: InlineContent[] | undefined;
    let color: string | undefined;
    let table: { headerRows: number; headerCols: number } | undefined;
    let listFormat: ListFormat | undefined;
    for (const [k, v] of Object.entries(fields)) {
      if (!allowed.includes(k)) return invalid();
      if (k === 'list_format') {
        if (!isListFormat(v)) return invalid();
        listFormat = v;
        continue;
      }
      if (k === 'rich_text') content = type === 'code' ? plainRich(v) : richIn(v);
      else if (k === 'color') color = colorName(v);
      else if (k === 'checked') props.checked = bool(v);
      else if (k === 'is_toggleable') props.isToggleable = bool(v);
      else if (k === 'language') props.language = languageIn(v);
      else if (k === 'caption') props.caption = plainIn(v);
      else if (k === 'icon') {
        // An emoji icon is written; any other icon Notion allows (null as read, external, file,
        // an upload, a custom emoji) has no ErNation shape and keeps the stored one (P7-R98 F8).
        if (v !== null && !isObj(v)) return invalid();
        if (isObj(v) && typeof v.emoji === 'string' && EMOJI.test(v.emoji)) props.icon = v.emoji;
      }
    }
    if (type === 'table' && (fields.has_column_header !== undefined || fields.has_row_header !== undefined)) {
      table = { headerRows: bool(fields.has_column_header) ? 1 : 0, headerCols: bool(fields.has_row_header) ? 1 : 0 };
    }
    return { ok: true, props, ...(content !== undefined ? { content } : {}), ...(color !== undefined ? { color } : {}), ...(table ? { table } : {}), ...(listFormat ? { listFormat } : {}) };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, code: e.code === 'text_too_long' ? 'text_too_long' : 'invalid_block', ...(e.params ? { params: e.params } : {}) };
    throw e;
  }
}

/** Every block of a tree with its parent (null at the top) and its place in the parent's list: what the page room's block ops look up. */
export type BlockPlace = { block: Block; parent: Block | null; list: Block[]; index: number };

/** Block `id` in `blocks` (any depth; never inside a button's template), or null. */
export function findBlock(blocks: Block[], id: string): BlockPlace | null {
  const stack: [Block[], Block | null][] = [[blocks, null]];
  let depth = 0;
  while (stack.length > 0 && depth++ < 1_000_000) {
    const [list, parent] = stack.pop()!;
    for (let i = 0; i < list.length; i++) {
      const b = list[i]!;
      if (b.id === id) return { block: b, parent, list, index: i };
      if (b.children.length > 0) stack.push([b.children, b]);
    }
  }
  return null;
}

// ---------- text updates in place (P7-R98 F3) ----------

type Unit = { key: string; text?: string; styles?: StyledText['styles']; href?: string; node?: InlineContent };

/** Inline content as positions (a character or an inline node each, as the block's Y.XmlText counts them), each with what makes it equal. */
function unitsOf(items: readonly InlineContent[]): Unit[] {
  const out: Unit[] = [];
  const run = (st: StyledText, href?: string) => {
    const key = `${JSON.stringify(st.styles ?? {})}|${href ?? ''}`;
    // UTF-16 units, as the block's Y.XmlText counts positions.
    for (let k = 0; k < st.text.length; k++) out.push({ key: `t${st.text[k]}${key}`, text: st.text[k]!, styles: st.styles ?? {}, ...(href !== undefined ? { href } : {}) });
  };
  for (const i of items) {
    if (i.type === 'text') run(i);
    else if (i.type === 'link') for (const c of i.content) run(c, i.href);
    else out.push({ key: `n${JSON.stringify(i)}`, node: i });
  }
  return out;
}

/** Positions back to inline content: runs of one style (and link) joined. */
function inlineOf(units: Unit[]): InlineContent[] {
  const out: InlineContent[] = [];
  for (const u of units) {
    if (u.node) {
      out.push(u.node);
      continue;
    }
    const last = out.at(-1);
    const same = (st: StyledText) => JSON.stringify(st.styles) === JSON.stringify(u.styles);
    if (u.href !== undefined) {
      const tail = last?.type === 'link' && last.href === u.href ? last.content.at(-1) : undefined;
      if (last?.type === 'link' && last.href === u.href) {
        if (tail && same(tail)) tail.text += u.text!;
        else last.content.push({ type: 'text', text: u.text!, styles: u.styles! });
      } else out.push({ type: 'link', href: u.href, content: [{ type: 'text', text: u.text!, styles: u.styles! }] });
    } else if (last?.type === 'text' && same(last)) last.text += u.text!;
    else out.push({ type: 'text', text: u.text!, styles: u.styles! });
  }
  return out;
}

/**
 * The one range a text update replaces (P7-R98 F3): positions `from..to` of the stored inline
 * content (a character or an inline node each) give way to `inline`, found from the longest common
 * start and end (a style or link change counts as a change of those characters). Null when nothing
 * changes. Spliced into the block's Y.XmlText, comment marks outside the range and other people's
 * typing elsewhere in the block stay (Task 4's splice).
 */
export function inlineSplice(stored: readonly InlineContent[], next: readonly InlineContent[]): { from: number; to: number; inline: InlineContent[] } | null {
  const a = unitsOf(stored);
  const b = unitsOf(next);
  let start = 0;
  while (start < a.length && start < b.length && a[start]!.key === b[start]!.key) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end]!.key === b[b.length - 1 - end]!.key) end++;
  if (start === a.length && start === b.length) return null;
  return { from: start, to: a.length - end, inline: inlineOf(b.slice(start, b.length - end)) };
}
