// Block JSON <-> ProseMirror JSON, mirroring @blocknote/core 0.57.0 api/nodeConversions
// (blockToNode.ts, nodeToBlock.ts) and util/table.ts without ProseMirror or a DOM.
// Shape: doc > blockGroup > blockContainer(id) > [<type> node with the props as attrs, blockGroup?];
// layout blocks: columnList(id) > column(id, width) > blockContainer…
import {
  BLOCK_SPECS,
  BOOLEAN_STYLES,
  INLINE_SPECS,
  isBlockType,
  LAYOUT_BLOCKS,
  MAX_TABLE_SPAN,
  MENTION_KINDS,
  OPTIONAL_PROPS,
  PLAIN_TEXT_BLOCKS,
  STRING_STYLES,
  STYLE_ORDER,
  type BlockType,
} from './spec';
import { propsWithoutTitles } from './ref-titles';
import type { Block, InlineContent, Link, PmNode, StyledText, Styles, TableCell, TableContent } from './types';

type Mark = NonNullable<PmNode['marks']>[number];

// ---------- blocks -> ProseMirror ----------

export function blocksToPmDoc(blocks: Block[]): PmNode {
  const group: PmNode = { type: 'blockGroup' };
  if (blocks.length > 0) group.content = blocks.map(blockToNode);
  return { type: 'doc', content: [group] };
}

function propsToAttrs(type: BlockType, stored: Block['props']): Record<string, unknown> {
  // A page reference goes into the document by id only (P5b-R45, ref-titles.ts).
  const props = propsWithoutTitles(type, stored) as Block['props'];
  const attrs: Record<string, unknown> = {};
  for (const [k, d] of Object.entries(BLOCK_SPECS[type].props)) attrs[k] = props[k] ?? d;
  for (const k of Object.keys(OPTIONAL_PROPS[type] ?? {})) attrs[k] = props[k];
  return attrs;
}

function node(type: string, attrs: Record<string, unknown> | undefined, content: PmNode[] = []): PmNode {
  const n: PmNode = { type };
  if (attrs && Object.keys(attrs).length > 0) n.attrs = attrs;
  if (content.length > 0) n.content = content;
  return n;
}

function blockToNode(b: Block): PmNode {
  if (LAYOUT_BLOCKS.has(b.type)) return node(b.type, { id: b.id, ...propsToAttrs(b.type, b.props) }, b.children.map(blockToNode));
  const spec = BLOCK_SPECS[b.type];
  let inner: PmNode[] = [];
  if (spec.content === 'inline' && Array.isArray(b.content)) inner = inlineToNodes(b.content, PLAIN_TEXT_BLOCKS.has(b.type));
  else if (spec.content === 'table' && b.content && !Array.isArray(b.content)) inner = tableToNodes(b.content);
  const container = [node(b.type, propsToAttrs(b.type, b.props), inner)];
  if (b.children.length > 0) container.push(node('blockGroup', undefined, b.children.map(blockToNode)));
  return node('blockContainer', { id: b.id }, container);
}

function styleMarks(styles: Styles): Mark[] {
  const marks: Mark[] = [];
  for (const s of BOOLEAN_STYLES) if (styles[s]) marks.push({ type: s });
  for (const s of STRING_STYLES) if (styles[s]) marks.push({ type: s, attrs: { stringValue: styles[s] } });
  return marks;
}

function textNode(text: string, marks: Mark[]): PmNode {
  return marks.length > 0 ? { type: 'text', marks, text } : { type: 'text', text };
}

function styledTextToNodes(st: StyledText, plain: boolean, extra: Mark[] = []): PmNode[] {
  if (plain) return st.text.length > 0 ? [textNode(st.text, [])] : [];
  const marks = [...styleMarks(st.styles), ...extra];
  return st.text
    .split(/(\n)/g)
    .filter((s) => s.length > 0)
    .map((s) => (s === '\n' ? { type: 'hardBreak' } : textNode(s, marks)));
}

function sameMarks(a: Mark[] | undefined, b: Mark[] | undefined): boolean {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

/** Fragment.fromArray: adjacent text nodes with the same marks become one. */
function joinText(nodes: PmNode[]): PmNode[] {
  const out: PmNode[] = [];
  for (const n of nodes) {
    const last = out.at(-1);
    if (last && last.type === 'text' && n.type === 'text' && sameMarks(last.marks, n.marks)) {
      out[out.length - 1] = { ...last, text: (last.text ?? '') + (n.text ?? '') };
    } else out.push(n);
  }
  return out;
}

export function inlineToNodes(items: InlineContent[], plain = false): PmNode[] {
  const nodes: PmNode[] = [];
  for (const item of items) {
    if (item.type === 'text') nodes.push(...styledTextToNodes(item, plain));
    else if (item.type === 'link') {
      const link: Mark = { type: 'link', attrs: { href: item.href } };
      for (const st of item.content) nodes.push(...styledTextToNodes(st, plain, [link]));
    } else nodes.push(node(item.type, { ...INLINE_SPECS[item.type], ...(propsWithoutTitles(item.type, item.props) as typeof item.props) }));
  }
  return joinText(nodes);
}

/** A colspan/rowspan as BlockNote can build it: a whole number from 1 to MAX_TABLE_SPAN. */
export function span(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? Math.min(v, MAX_TABLE_SPAN) : 1;
}

/** Above this many grid cells the absolute column falls back to the cell index (only widths depend on it). */
const MAX_GRID_CELLS = 1_000_000;

/** util/table.ts getAbsoluteTableCells: (row, cell index) -> absolute column, through the occupancy grid. */
function cellColumns(tc: TableContent): (row: number, cell: number) => number {
  const height = tc.rows.length;
  const width = tc.rows.reduce((m, r) => Math.max(m, r.cells.reduce((n, c) => n + span(c.props?.colspan), 0)), 0);
  const fallback = (_row: number, cell: number) => cell;
  if (height * width > MAX_GRID_CELLS) return fallback;
  const grid: ({ row: number; col: number } | null)[][] = Array.from({ length: height }, () => Array<null>(width).fill(null));
  tc.rows.forEach((r, ri) =>
    r.cells.forEach((c, ci) => {
      let at: { row: number; col: number } | undefined;
      for (let a = ri; a < height && !at; a++) for (let e = ci; e < width; e++) if (!grid[a]![e]) { at = { row: a, col: e }; break; }
      if (!at) return;
      for (let a = at.row; a < at.row + span(c.props?.rowspan) && a < height; a++)
        for (let e = at.col; e < at.col + span(c.props?.colspan) && e < width; e++) grid[a]![e] = { row: ri, col: ci };
    }),
  );
  const first: number[][] = [];
  grid.forEach((cols) =>
    cols.forEach((g, col) => {
      if (!g) return;
      const row = (first[g.row] ??= []);
      row[g.col] ??= col;
    }),
  );
  return (row, cell) => first[row]?.[cell] ?? cell;
}

function tableToNodes(tc: TableContent): PmNode[] {
  const headerRows = tc.headerRows ?? 0;
  const headerCols = tc.headerCols ?? 0;
  const widths = tc.columnWidths ?? [];
  const col = cellColumns(tc);
  return tc.rows.map((row, ri) =>
    node(
      'tableRow',
      undefined,
      row.cells.map((cell, ci) => {
        const p = col(ri, ci);
        const colspan = span(cell.props?.colspan);
        // BlockNote: `o[p + t] ?? undefined` for merged cells, `o[p] ? [o[p]] : null` otherwise.
        const colwidth = colspan > 1 ? Array.from({ length: colspan }, (_, k) => widths[p + k] ?? undefined) : widths[p] ? [widths[p]] : null;
        const attrs = {
          textColor: cell.props?.textColor ?? 'default',
          backgroundColor: cell.props?.backgroundColor ?? 'default',
          textAlignment: cell.props?.textAlignment ?? 'left',
          colspan,
          rowspan: span(cell.props?.rowspan),
          colwidth,
        };
        const header = ri < headerRows || ci < headerCols;
        return node(header ? 'tableHeader' : 'tableCell', attrs, [node('tableParagraph', undefined, inlineToNodes(cell.content ?? []))]);
      }),
    ),
  );
}

// ---------- ProseMirror -> blocks ----------

export function pmDocToBlocks(doc: PmNode): Block[] {
  const group = doc.content?.find((n) => n.type === 'blockGroup');
  return group ? nodesToBlocks(group.content ?? []) : [];
}

function nodesToBlocks(nodes: PmNode[]): Block[] {
  const out: Block[] = [];
  for (const n of nodes) {
    const b = nodeToBlock(n);
    if (b) out.push(b);
  }
  return out;
}

const sameType = (v: unknown, d: unknown) => v !== null && v !== undefined && typeof v === typeof d;

function attrsToProps(type: BlockType, attrs: Record<string, unknown>): Block['props'] {
  const props: Block['props'] = {};
  for (const [k, d] of Object.entries(BLOCK_SPECS[type].props)) props[k] = sameType(attrs[k], d) ? (attrs[k] as string | number | boolean) : d;
  for (const [k, t] of Object.entries(OPTIONAL_PROPS[type] ?? {})) if (typeof attrs[k] === t) props[k] = attrs[k] as number;
  // A document stored before P5b-R45 may still hold titles: they never leave it.
  return propsWithoutTitles(type, props) as Block['props'];
}

function nodeToBlock(n: PmNode): Block | null {
  if (n.type !== 'blockContainer') {
    if (!isBlockType(n.type) || !LAYOUT_BLOCKS.has(n.type)) return null;
    const attrs = n.attrs ?? {};
    return { id: String(attrs.id ?? ''), type: n.type, props: attrsToProps(n.type, attrs), children: nodesToBlocks(n.content ?? []) };
  }
  const [content, group] = n.content ?? [];
  if (!content || !isBlockType(content.type) || LAYOUT_BLOCKS.has(content.type)) return null;
  const type = content.type;
  const block: Block = {
    id: String(n.attrs?.id ?? ''),
    type,
    props: attrsToProps(type, { ...n.attrs, ...content.attrs }),
    children: group?.type === 'blockGroup' ? nodesToBlocks(group.content ?? []) : [],
  };
  const kind = BLOCK_SPECS[type].content;
  if (kind === 'inline') {
    if (PLAIN_TEXT_BLOCKS.has(type)) {
      const text = (content.content ?? []).map((c) => c.text ?? '').join('');
      block.content = text.length > 0 ? [{ type: 'text', text, styles: {} }] : [];
    } else block.content = nodesToInline(content.content ?? []);
  } else if (kind === 'table') block.content = nodeToTable(content);
  return { id: block.id, type: block.type, props: block.props, ...(block.content !== undefined && { content: block.content }), children: block.children };
}

function marksToStyles(marks: Mark[]): { styles: Styles; href: string | undefined } {
  const found: Record<string, unknown> = {};
  let href: string | undefined;
  for (const m of marks) {
    if (m.type === 'link') href = String(m.attrs?.href ?? '');
    else if ((BOOLEAN_STYLES as readonly string[]).includes(m.type)) found[m.type] = true;
    else if ((STRING_STYLES as readonly string[]).includes(m.type) && typeof m.attrs?.stringValue === 'string') found[m.type] = m.attrs.stringValue;
  }
  const styles: Record<string, unknown> = {};
  for (const s of STYLE_ORDER) if (s in found) styles[s] = found[s];
  return { styles: styles as Styles, href };
}

export function sameStyles(a: Styles, b: Styles): boolean {
  return STYLE_ORDER.every((s) => a[s] === b[s]);
}

/** nodeToBlock.ts contentNodeToInlineContent: merges runs with equal styles; a hard break joins the run before it. */
function nodesToInline(nodes: PmNode[]): InlineContent[] {
  const out: InlineContent[] = [];
  let cur: StyledText | Link | undefined;
  for (const n of nodes) {
    if (n.type === 'hardBreak') {
      if (!cur) cur = { type: 'text', text: '\n', styles: {} };
      else if (cur.type === 'text') cur.text += '\n';
      else {
        const last = cur.content.at(-1);
        if (last) last.text += '\n';
      }
      continue;
    }
    if (n.type !== 'text') {
      const custom = customInline(n);
      if (custom) {
        if (cur) out.push(cur);
        cur = undefined;
        out.push(custom);
      }
      continue;
    }
    const text = n.text ?? '';
    const { styles, href } = marksToStyles(n.marks ?? []);
    const run: StyledText = { type: 'text', text, styles };
    if (!cur) cur = href !== undefined ? { type: 'link', href, content: [run] } : run;
    else if (cur.type === 'text') {
      if (href !== undefined) {
        out.push(cur);
        cur = { type: 'link', href, content: [run] };
      } else if (sameStyles(cur.styles, styles)) cur.text += text;
      else {
        out.push(cur);
        cur = run;
      }
    } else if (href !== undefined && href === cur.href) {
      const last = cur.content.at(-1);
      if (last && sameStyles(last.styles, styles)) last.text += text;
      else cur.content.push(run);
    } else {
      out.push(cur);
      cur = href !== undefined ? { type: 'link', href, content: [run] } : run;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function customInline(n: PmNode): InlineContent | null {
  const attrs = n.attrs ?? {};
  if (n.type === 'mention') {
    const d = INLINE_SPECS.mention;
    const kind = (MENTION_KINDS as readonly unknown[]).includes(attrs.kind) ? (attrs.kind as (typeof MENTION_KINDS)[number]) : d.kind;
    const str = (k: 'id' | 'date' | 'label') => (typeof attrs[k] === 'string' ? (attrs[k] as string) : d[k]);
    return { type: 'mention', props: { kind, id: str('id'), date: str('date'), label: kind === 'page' ? '' : str('label') }, content: undefined };
  }
  if (n.type === 'inlineEquation') {
    return { type: 'inlineEquation', props: { latex: typeof attrs.latex === 'string' ? attrs.latex : '' }, content: undefined };
  }
  return null;
}

/** nodeToBlock.ts contentNodeToTableContent. */
function nodeToTable(n: PmNode): TableContent {
  const tc: TableContent = { type: 'tableContent', columnWidths: [], rows: [] };
  const header: boolean[][] = [];
  (n.content ?? []).forEach((row, ri) => {
    const cells = row.content ?? [];
    if (ri === 0) {
      for (const c of cells) {
        const w = c.attrs?.colwidth;
        if (Array.isArray(w)) for (const x of w.slice(0, MAX_TABLE_SPAN)) tc.columnWidths.push(typeof x === 'number' ? x : null);
        else for (let k = span(c.attrs?.colspan); k > 0; k--) tc.columnWidths.push(null);
      }
    }
    header[ri] = cells.map((c) => c.type === 'tableHeader');
    tc.rows.push({
      cells: cells.map((c): TableCell => ({
        type: 'tableCell',
        content: (c.content ?? [])
          .map((p) => nodesToInline(p.content ?? []))
          .reduce<InlineContent[]>((acc, next) => {
            const last = acc.at(-1);
            const first = next[0];
            if (last && first && last.type === 'text' && first.type === 'text' && sameStyles(last.styles, first.styles)) {
              last.text += '\n' + first.text;
              acc.push(...next.slice(1));
            } else acc.push(...next);
            return acc;
          }, []),
        props: {
          colspan: span(c.attrs?.colspan),
          rowspan: span(c.attrs?.rowspan),
          backgroundColor: str(c.attrs?.backgroundColor, 'default'),
          textColor: str(c.attrs?.textColor, 'default'),
          textAlignment: str(c.attrs?.textAlignment, 'left'),
        },
      })),
    });
  });
  let headerRows = 0;
  for (const r of header) if (r.every(Boolean)) headerRows++;
  let headerCols = 0;
  for (let e = 0; e < (header[0]?.length ?? 0); e++) if (header.every((r) => r[e])) headerCols++;
  if (headerRows > 0) tc.headerRows = headerRows;
  if (headerCols > 0) tc.headerCols = headerCols;
  return tc;
}

const str = (v: unknown, d: string) => (typeof v === 'string' ? v : d);
