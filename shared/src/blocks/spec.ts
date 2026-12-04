// The block model: every block type, its content kind and its props with their defaults.
// For BlockNote's own types the props are a superset of BlockNote 0.57's prop schema with the
// same defaults (web/test/blocks-golden.test.ts pins this); the editor schema (Task 6) declares
// exactly these props.

export type BlockType =
  | 'paragraph'
  | 'heading'
  | 'bulletListItem'
  | 'numberedListItem'
  | 'checkListItem'
  | 'toggleListItem'
  | 'quote'
  | 'codeBlock'
  | 'divider'
  | 'table'
  | 'image'
  | 'video'
  | 'audio'
  | 'file'
  | 'pdf'
  | 'bookmark'
  | 'columnList'
  | 'column'
  | 'callout'
  | 'equation'
  | 'mermaid'
  | 'toc'
  | 'breadcrumb'
  | 'pageLink'
  | 'subpage'
  | 'database'
  | 'button';

export type BlockSpec = { content: 'inline' | 'none' | 'table'; props: Record<string, string | number | boolean> };

const COLORS = { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' } as const;
const MEDIA = { backgroundColor: 'default', url: '', name: '', caption: '', textAlignment: 'left', showPreview: true } as const;

export const BLOCK_SPECS: Record<BlockType, BlockSpec> = {
  paragraph: { content: 'inline', props: { ...COLORS } },
  heading: { content: 'inline', props: { ...COLORS, level: 1, isToggleable: false } },
  bulletListItem: { content: 'inline', props: { ...COLORS } },
  numberedListItem: { content: 'inline', props: { ...COLORS } },
  checkListItem: { content: 'inline', props: { ...COLORS, checked: false } },
  toggleListItem: { content: 'inline', props: { ...COLORS } },
  quote: { content: 'inline', props: { backgroundColor: 'default', textColor: 'default' } },
  codeBlock: { content: 'inline', props: { language: 'text', wrap: false, caption: '' } },
  divider: { content: 'none', props: {} },
  table: { content: 'table', props: { textColor: 'default' } },
  image: { content: 'none', props: { ...MEDIA, previewWidth: 0, alt: '', link: '' } },
  video: { content: 'none', props: { ...MEDIA, previewWidth: 0 } },
  audio: { content: 'none', props: { ...MEDIA } },
  file: { content: 'none', props: { ...MEDIA } },
  pdf: { content: 'none', props: { ...MEDIA, previewWidth: 0 } },
  bookmark: { content: 'none', props: { url: '', title: '', description: '', image: '', icon: '' } },
  columnList: { content: 'none', props: {} },
  column: { content: 'none', props: { width: 1 } },
  callout: { content: 'inline', props: { icon: '💡', backgroundColor: 'gray' } },
  equation: { content: 'none', props: { latex: '' } },
  mermaid: { content: 'none', props: { source: '' } },
  toc: { content: 'none', props: {} },
  breadcrumb: { content: 'none', props: {} },
  pageLink: { content: 'none', props: { pageId: '', label: '' } },
  subpage: { content: 'none', props: { pageId: '', label: '' } },
  // A database inside the page (Plan 5 Task 10): empty `linkId` = the database's own (ref) block,
  // which is the database as a subpage block is its page; with `linkId`, a linked view of it.
  database: { content: 'none', props: { databaseId: '', linkId: '' } },
  // A button that inserts template blocks (Plan 6 Task 11): `blocks` is the JSON text of the template
  // Block[]; `position` is 'below' | 'above' (where the copies go, next to the button).
  button: { content: 'none', props: { name: '', icon: '', position: 'below', blocks: '[]' } },
};

export const BLOCK_TYPES = Object.keys(BLOCK_SPECS) as BlockType[];

export function isBlockType(v: unknown): v is BlockType {
  return typeof v === 'string' && Object.hasOwn(BLOCK_SPECS, v);
}

/** Props without a default: present only when set (BlockNote: `start: { type: 'number' }`).
 * A numbered item without `start` continues the numbering of the item before it. */
export const OPTIONAL_PROPS: Partial<Record<BlockType, Record<string, 'number'>>> = {
  numberedListItem: { start: 'number' },
};

/** Inline-content blocks whose text is plain (BlockNote content `plain`: no styles, `\n` kept). */
export const PLAIN_TEXT_BLOCKS: ReadonlySet<BlockType> = new Set<BlockType>(['codeBlock']);

/** Blocks that hold other blocks and have no content node (BlockNote `bnBlock` layout nodes). */
export const LAYOUT_BLOCKS: ReadonlySet<BlockType> = new Set<BlockType>(['columnList', 'column']);

/** Custom inline content and its prop defaults. */
export const INLINE_SPECS = {
  mention: { kind: 'user', id: '', date: '', label: '' },
  inlineEquation: { latex: '' },
} as const;

export const MENTION_KINDS = ['user', 'page', 'date'] as const;

/** Style marks in ProseMirror rank order (link comes after them). */
export const BOOLEAN_STYLES = ['bold', 'italic', 'underline', 'strike', 'code'] as const;
export const STRING_STYLES = ['textColor', 'backgroundColor'] as const;
export const STYLE_ORDER = [...BOOLEAN_STYLES, ...STRING_STYLES] as const;

export const BLOCK_COLORS = ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'] as const;
export type BlockColor = (typeof BLOCK_COLORS)[number];

/** The Yjs XML fragment that holds a page (one per page). */
export const FRAGMENT = 'blocknote';

/**
 * The editor schema version (P6-R77): the web editor sends it when it joins a page room
 * (`?schema=`, EDITOR_SCHEMA_PARAM), and a room refuses any client below it (close 4426, the client
 * reloads for the new bundle). An editor that meets a node or mark its schema lacks deletes it from
 * the shared document (y-prosemirror), and that deletion syncs to everyone; so raise this whenever the
 * editor schema gains or changes a node or mark (AGENTS.md). 1: up to Plan 5 (sent nothing);
 * 2: Plan 6 (the `comment` mark, the `button` block).
 */
export const EDITOR_SCHEMA_VERSION = 2;
/** The room URL's query parameter that carries EDITOR_SCHEMA_VERSION. */
export const EDITOR_SCHEMA_PARAM = 'schema';

/**
 * What each editor schema version added (P6-R79): the node and mark names an older editor does not
 * know. A device copy an older editor wrote (web/src/editor/legacy-copy.ts) is sent without any
 * deletion that touches these, since that editor deletes what it cannot show. Every version from 2 to
 * EDITOR_SCHEMA_VERSION has an entry (web/test/editor-schema.test.ts checks it).
 */
export const EDITOR_SCHEMA_ADDED: Readonly<Record<number, { nodes: readonly string[]; marks: readonly string[] }>> = {
  2: { nodes: ['button'], marks: ['comment'] },
};

/** Block nesting levels (top-level blocks are level 1). Deeper markdown is flattened to this level;
 * parseBlocks and writeBlocks refuse deeper blocks. */
export const MAX_DEPTH = 64;
/** Largest colspan/rowspan a table cell keeps (also never more than the table has). */
export const MAX_TABLE_SPAN = 1000;

export const MAX_CONTENT_JSON_BYTES = 1_800_000;
export const MAX_MARKDOWN_CHARS = 200_000;
export const MAX_SEARCH_BODY = 100_000;
/** Largest JSON text of a button's template (`blocks` prop). */
export const MAX_BUTTON_BLOCKS_BYTES = 262_144;
/** Longest name of a button block, in characters. */
export const MAX_BUTTON_NAME = 200;
