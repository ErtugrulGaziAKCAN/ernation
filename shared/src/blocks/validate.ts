// Untrusted block JSON (REST, MCP) -> Block[]: unknown props are dropped, missing ones get their
// defaults; an unknown type or a value of the wrong shape refuses the whole input (null).
import {
  BLOCK_SPECS,
  BOOLEAN_STYLES,
  INLINE_SPECS,
  isBlockType,
  LAYOUT_BLOCKS,
  MAX_BUTTON_BLOCKS_BYTES,
  MAX_BUTTON_NAME,
  MAX_DEPTH,
  MAX_TABLE_SPAN,
  MENTION_KINDS,
  OPTIONAL_PROPS,
  STRING_STYLES,
  type BlockType,
} from './spec';
import type { Block, InlineContent, StyledText, Styles, TableCell, TableContent } from './types';

class Bad extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function obj(v: unknown): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) throw new Bad();
  return v;
}

function arr(v: unknown): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Bad();
  return v;
}

function strOr(v: unknown, d: string): string {
  if (v === undefined || v === null) return d;
  if (typeof v !== 'string') throw new Bad();
  return v;
}

function styles(v: unknown): Styles {
  const s = obj(v);
  const out: Record<string, unknown> = {};
  for (const k of BOOLEAN_STYLES) {
    if (s[k] === undefined || s[k] === false) continue;
    if (s[k] !== true) throw new Bad();
    out[k] = true;
  }
  for (const k of STRING_STYLES) {
    if (s[k] === undefined) continue;
    if (typeof s[k] !== 'string') throw new Bad();
    out[k] = s[k];
  }
  return out as Styles;
}

function styledText(v: unknown): StyledText {
  const t = obj(v);
  if (t.type !== 'text' || typeof t.text !== 'string') throw new Bad();
  return { type: 'text', text: t.text, styles: styles(t.styles) };
}

function inline(v: unknown): InlineContent[] {
  return arr(v).map((raw): InlineContent => {
    const i = obj(raw);
    switch (i.type) {
      case 'text':
        return styledText(i);
      case 'link':
        if (typeof i.href !== 'string') throw new Bad();
        return { type: 'link', href: i.href, content: arr(i.content).map(styledText) };
      case 'mention': {
        const p = obj(i.props);
        const d = INLINE_SPECS.mention;
        const kind = p.kind ?? d.kind;
        if (!(MENTION_KINDS as readonly unknown[]).includes(kind)) throw new Bad();
        return {
          type: 'mention',
          props: { kind: kind as (typeof MENTION_KINDS)[number], id: strOr(p.id, d.id), date: strOr(p.date, d.date), label: strOr(p.label, d.label) },
          content: undefined,
        };
      }
      case 'inlineEquation':
        return { type: 'inlineEquation', props: { latex: strOr(obj(i.props).latex, '') }, content: undefined };
      default:
        throw new Bad();
    }
  });
}

function numOr(v: unknown, d: number): number {
  if (v === undefined || v === null) return d;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Bad();
  return v;
}

/** A header row or column count: a whole number from 0; refused otherwise. */
function count(v: unknown): number {
  if (v === undefined || v === null) return 0;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new Bad();
  return v;
}

/** A colspan/rowspan: a whole number from 1; refused otherwise. */
function wholeSpan(v: unknown): number {
  if (v === undefined || v === null) return 1;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new Bad();
  return v;
}

function table(v: unknown): TableContent {
  const t = obj(v);
  if (t.type !== 'tableContent') throw new Bad();
  const tc: TableContent = {
    type: 'tableContent',
    columnWidths: arr(t.columnWidths).map((w) => (w === null || w === undefined ? null : numOr(w, 0))),
    rows: arr(t.rows).map((r) => ({
      cells: arr(obj(r).cells).map((rawCell): TableCell => {
        const c = obj(rawCell);
        if (c.type !== 'tableCell') throw new Bad();
        const p = obj(c.props);
        return {
          type: 'tableCell',
          props: {
            backgroundColor: strOr(p.backgroundColor, 'default'),
            textColor: strOr(p.textColor, 'default'),
            textAlignment: strOr(p.textAlignment, 'left'),
            colspan: wholeSpan(p.colspan),
            rowspan: wholeSpan(p.rowspan),
          },
          content: inline(c.content),
        };
      }),
    })),
  };
  // BlockNote needs at least one row and one cell per row.
  if (tc.rows.length === 0 || tc.rows.some((r) => r.cells.length === 0)) throw new Bad();
  const cols = tc.rows.reduce((m, r) => Math.max(m, r.cells.length), tc.columnWidths.length);
  tc.rows.forEach((r, ri) =>
    r.cells.forEach((c) => {
      c.props.colspan = Math.min(c.props.colspan, cols, MAX_TABLE_SPAN);
      c.props.rowspan = Math.min(c.props.rowspan, tc.rows.length - ri, MAX_TABLE_SPAN);
    }),
  );
  const headerRows = count(t.headerRows);
  const headerCols = count(t.headerCols);
  if (headerRows > 0) tc.headerRows = headerRows;
  if (headerCols > 0) tc.headerCols = headerCols;
  return tc;
}

/** Ids: missing, empty and repeated ones get a new random id. */
function idOf(v: unknown, seen: Set<string>): string {
  if (v !== undefined && typeof v !== 'string') throw new Bad();
  const id = v === undefined || v === '' || seen.has(v) ? crypto.randomUUID() : v;
  seen.add(id);
  return id;
}

/** `parent` is the type of the block that holds this one (null at the top); top-level blocks are level 1. */
function block(v: unknown, parent: BlockType | null, level: number, seen: Set<string>): Block {
  if (level > MAX_DEPTH) throw new Bad();
  const b = obj(v);
  if (!isBlockType(b.type)) throw new Bad();
  const type = b.type;
  // BlockNote's layout: columnList > column (2 or more) > blocks, and nothing else in either.
  if ((type === 'column') !== (parent === 'columnList')) throw new Bad();
  if (parent === 'column' && LAYOUT_BLOCKS.has(type)) throw new Bad();
  const spec = BLOCK_SPECS[type];
  const given = obj(b.props);
  const props: Block['props'] = {};
  for (const [k, d] of Object.entries(spec.props)) {
    const val = given[k];
    if (val === undefined || val === null) props[k] = d;
    else if (typeof val !== typeof d || (typeof val === 'number' && !Number.isFinite(val))) throw new Bad();
    else props[k] = val as string | number | boolean;
  }
  // A button's position and name are corrected, not refused: a room seeds from its saved copy through here, and a
  // value a client wrote straight into Yjs must never freeze the page (or its duplicates) read-only.
  if (type === 'button') {
    props.position = props.position === 'above' ? 'above' : 'below';
    if (typeof props.name === 'string' && props.name.length > MAX_BUTTON_NAME) props.name = props.name.slice(0, MAX_BUTTON_NAME);
  }
  for (const k of Object.keys(OPTIONAL_PROPS[type] ?? {})) {
    const val = given[k];
    if (val === undefined || val === null) continue;
    props[k] = numOr(val, 0);
  }
  const out: Block = { id: idOf(b.id, seen), type, props, children: [] };
  if (spec.content === 'inline') out.content = inline(b.content);
  else if (spec.content === 'table') out.content = table(b.content);
  else if (b.content !== undefined && b.content !== null) throw new Bad();
  out.children = arr(b.children).map((c) => block(c, type, level + 1, seen));
  if (type === 'columnList' && out.children.length < 2) throw new Bad();
  if (type === 'column' && out.children.length === 0) throw new Bad();
  return out;
}

/** Block types a button's template may not hold: their ids or links would be copied with the blocks. */
export const NOT_IN_TEMPLATE: ReadonlySet<BlockType> = new Set<BlockType>(['button', 'subpage', 'database', 'columnList', 'column']);

/** Why a button's template (`blocks` prop) is not acceptable, or null; `room` is how many levels it may
 * have below the button, so an inserted copy never gets deeper than MAX_DEPTH. */
function templateProblem(json: unknown, room: number): string | null {
  if (typeof json !== 'string') return 'a button without blocks';
  if (json === '') return null;
  if (json.length > MAX_BUTTON_BLOCKS_BYTES || new TextEncoder().encode(json).length > MAX_BUTTON_BLOCKS_BYTES) return `a button's blocks are over ${MAX_BUTTON_BLOCKS_BYTES} bytes`;
  let template: Block[] | null;
  try {
    template = parseBlocks(JSON.parse(json));
  } catch {
    template = null;
  }
  if (template === null) return "a button's blocks are not valid blocks";
  const stack = [template];
  while (stack.length > 0) {
    for (const b of stack.pop()!) {
      if (NOT_IN_TEMPLATE.has(b.type)) return `a ${b.type} block inside a button`;
      if (b.children.length > 0) stack.push(b.children);
    }
  }
  return structureProblem(template, room);
}

/** Why BlockNote could not hold these blocks, or null: nesting deeper than MAX_DEPTH, a column
 * outside a column list, a column list with fewer than two columns or anything but columns, an
 * empty column, a layout block inside a column, a table without rows or cells, and a button whose
 * template is not valid (too big, a button, sub-page, database or column in it, too deep to insert
 * where the button is). Checked without recursion, the same rules parseBlocks applies. */
export function structureProblem(blocks: Block[], maxDepth = MAX_DEPTH): string | null {
  const stack: [Block[], BlockType | null, number][] = [[blocks, null, 1]];
  while (stack.length > 0) {
    const [list, parent, level] = stack.pop()!;
    for (const b of list) {
      if (level > maxDepth) return `blocks are nested deeper than ${maxDepth} levels`;
      if ((b.type === 'column') !== (parent === 'columnList')) return b.type === 'column' ? 'a column outside a column list' : 'a column list holds something other than columns';
      if (parent === 'column' && LAYOUT_BLOCKS.has(b.type)) return 'a column list inside a column';
      if (b.type === 'columnList' && b.children.length < 2) return 'a column list with fewer than two columns';
      if (b.type === 'column' && b.children.length === 0) return 'an empty column';
      if (b.type === 'table') {
        const tc = b.content;
        if (!tc || Array.isArray(tc) || tc.rows.length === 0 || tc.rows.some((r) => r.cells.length === 0)) return 'a table without rows or cells';
      }
      if (b.type === 'button') {
        if (b.props.position !== 'below' && b.props.position !== 'above') return "a button's position is neither below nor above";
        if (typeof b.props.name === 'string' && b.props.name.length > MAX_BUTTON_NAME) return `a button's name is over ${MAX_BUTTON_NAME} characters`;
        const problem = templateProblem(b.props.blocks, maxDepth - level + 1);
        if (problem !== null) return problem;
      }
      if (b.children.length > 0) stack.push([b.children, b.type, level + 1]);
    }
  }
  return null;
}

/** Untrusted JSON -> Block[], or null. Also refuses layouts BlockNote cannot hold (a column outside
 * a column list, a column list with fewer than two columns, an empty column, a table without rows
 * or cells), cell spans that are not whole numbers from 1, and nesting deeper than MAX_DEPTH. */
export function parseBlocks(json: unknown): Block[] | null {
  if (!Array.isArray(json)) return null;
  const seen = new Set<string>();
  try {
    return json.map((b) => block(b, null, 1, seen));
  } catch (e) {
    if (e instanceof Bad || e instanceof RangeError) return null;
    throw e;
  }
}

/** Untrusted JSON -> InlineContent[] (a rich_text property value), or null; the same rules as a
 * block's inline content. */
export function parseInline(json: unknown): InlineContent[] | null {
  if (!Array.isArray(json)) return null;
  try {
    return inline(json);
  } catch (e) {
    if (e instanceof Bad) return null;
    throw e;
  }
}
