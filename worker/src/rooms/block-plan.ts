import {
  BLOCK_SPECS, childrenDepth, colorUpdate, hasHiddenRefs, inlineSplice, listFormat, listFormatRefused, mergeHiddenRefs, notionBlockType, refIdsOf, structureProblem, tableHasMergedCells,
  type Block, type InlineContent, type RefView, type RichInline, type TableContent, type YBlockOp,
} from '@ernation/shared';
import { freshIds } from './edit-plan';
import { copyFits } from './flush';

// The page room's plan of a /v1/blocks write (Plan 7 Task 5): pure, so the bench runs exactly what
// the room runs (worker/bench/room-cpu.mjs), and `PageRoom.blockOps` applies it in one Yjs
// transaction. Hidden references (P7-R12/F5, P7-R52): a write never deletes or overwrites a
// reference its writer cannot see. An update's rich text takes the stored references back where
// their `$hidden` placeholders stand (mergeHiddenRefs); deleting a block that holds one, a
// placeholder anywhere else, or a new reference to a page the writer cannot see (or a missing one)
// refuses the write with 409 `hidden_reference_changed` and nothing is written.

/**
 * One block write. `append`: new blocks into the page (`parent` null) or a block, after its child
 * `after` (absent: at the end); `update`: block `id`, which must read as Notion type `type`, takes
 * the props, colour (over the stored colours: colorUpdate) and rich text given (its children stay),
 * and for a table without merged cells its header flags; `delete`:
 * block `id` and everything in it. Blocks and rich text may hold placeholders (`HiddenRef` items).
 */
export type BlockOp =
  | { op: 'append'; parent: string | null; after?: string; blocks: Block[]; listFormats?: Record<string, string> }
  | { op: 'update'; id: string; type: string; block: { props?: Block['props']; content?: InlineContent[] }; color?: string; table?: { headerRows: number; headerCols: number }; listFormat?: string }
  | { op: 'delete'; id: string };

export type BlockRefusal = { ok: false; status: number; code: string; params?: Record<string, string | number> };

/** What each op did, for the answer: the blocks it added, changed or removed and the block holding them (null: the page). */
export type BlockTouched = { op: 'append' | 'update' | 'delete'; parent: string | null; blocks: Block[] };

export type BlockPlan = { ok: true; ops: YBlockOp[]; result: Block[]; touched: BlockTouched[] } | BlockRefusal;

const refuse = (status: number, code: string, params?: Record<string, string | number>): BlockRefusal => ({ ok: false, status, code, ...(params ? { params } : {}) });
const hiddenChanged = (b: Block): BlockRefusal => refuse(409, 'hidden_reference_changed', { property: notionBlockType(b) });

/** Where block `id` is: the chain of lists and indexes from the top (never inside a button's template). */
type Path = { lists: Block[][]; at: number[]; parents: (Block | null)[] };
function pathTo(blocks: Block[], id: string): Path | null {
  const walk = (list: Block[], parent: Block | null, path: Path): Path | null => {
    for (let i = 0; i < list.length; i++) {
      const b = list[i]!;
      const here: Path = { lists: [...path.lists, list], at: [...path.at, i], parents: [...path.parents, parent] };
      if (b.id === id) return here;
      if (b.children.length > 0) {
        const found = walk(b.children, b, here);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(blocks, null, { lists: [], at: [], parents: [] });
}
const blockAt = (p: Path) => p.lists.at(-1)![p.at.at(-1)!]!;

/** `blocks` with the list holding the end of `path` replaced by `fn(list)`; only the lists on the path are copied. */
function rewrite(blocks: Block[], path: Path, depth: number, fn: (list: Block[]) => Block[]): Block[] {
  if (depth === path.at.length - 1) return fn(blocks);
  const i = path.at[depth]!;
  const b = blocks[i]!;
  const out = [...blocks];
  out[i] = { ...b, children: rewrite(b.children, path, depth + 1, fn) };
  return out;
}
/** `blocks` with the children of the block at `path` replaced by `fn(children)`. */
function rewriteChildren(blocks: Block[], path: Path, fn: (list: Block[]) => Block[]): Block[] {
  return rewrite(blocks, path, 0, (list) => {
    const out = [...list];
    const i = path.at.at(-1)!;
    out[i] = { ...out[i]!, children: fn(out[i]!.children) };
    return out;
  });
}

/** Inline arrays of a block (its text, or its table's cells). */
function inlineArrays(b: Block): InlineContent[][] {
  if (Array.isArray(b.content)) return [b.content];
  const tc = b.content as TableContent | undefined;
  return tc?.type === 'tableContent' ? tc.rows.flatMap((r) => r.cells.map((c) => c.content)) : [];
}

/** New blocks hold no placeholder and no reference the writer cannot see: the same rule a new rich text value follows (mergeHiddenRefs over nothing). */
export function newBlocksRefused(blocks: Block[], view: RefView): Block | null {
  const stack = [...blocks];
  while (stack.length > 0) {
    const b = stack.pop()!;
    if (refIdsOf([{ ...b, content: undefined, children: [] } as Block], view.origin).some((id) => !view.visible(id))) return b;
    for (const list of inlineArrays(b)) if (!mergeHiddenRefs(null, list as RichInline[], view).ok) return b;
    stack.push(...b.children);
  }
  return null;
}

/** Page-link labels a write leaves empty take the target's title (what the app shows until it reads the page). */
function labelled(blocks: Block[], titleOf: (id: string) => string | undefined): Block[] {
  return blocks.map((b) => ({
    ...b,
    props: b.type === 'pageLink' && !b.props.label ? { ...b.props, label: titleOf(String(b.props.pageId)) ?? '' } : b.props,
    children: labelled(b.children, titleOf),
  }));
}

/** The id a children list shows for a block: a sub-page or inline database block is its page. */
const listedId = (b: Block): string =>
  b.type === 'subpage' ? String(b.props.pageId) : b.type === 'database' && !b.props.linkId ? String(b.props.databaseId) : b.id;

const paragraph = (): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: { ...BLOCK_SPECS.paragraph.props }, content: [], children: [] });

/**
 * The plan of `ops` over the room's `current` blocks, as `view` (the writer) may write them: the Yjs
 * ops, the body afterwards and what each op touched; or the refusal: 404 `block_not_found` (a block
 * the page does not hold), 400 `invalid_block` (a type that is not the block's, a parent that cannot
 * hold blocks, a layout BlockNote cannot hold), 400 `table_has_merged_cells`, 400 `invalid_request`
 * (`after` not a child of the parent), 409 `hidden_reference_changed`, 413 `page_content_full` (the D1 copy would not fit).
 */
export function planBlockOps(current: Block[], ops: BlockOp[], view: RefView, titleOf: (id: string) => string | undefined = () => undefined): BlockPlan {
  let blocks = current;
  const out: YBlockOp[] = [];
  const touched: BlockTouched[] = [];
  for (const op of ops) {
    if (op.op === 'append') {
      let path: Path | null = null;
      if (op.parent !== null) {
        path = pathTo(blocks, op.parent);
        if (!path) return refuse(404, 'block_not_found');
        const parent = blockAt(path);
        // A table's rows, a column list's columns and a page's own block hold no blocks one can append.
        if (parent.type === 'table' || parent.type === 'columnList' || parent.type === 'subpage' || parent.type === 'database' || parent.type === 'button') return refuse(400, 'invalid_block');
      }
      const siblings = path ? blockAt(path).children : blocks;
      // `after` names a sibling as the list shows it: a sub-page or inline database block by its page's id (P7-R98 F10),
      // only when the writer sees that page; a hidden one is listed under its own block id, so its page's id
      // is refused exactly as a missing one (hidden == missing, Task 9c review round 2).
      const afterBlock = op.after === undefined ? undefined : siblings.find((b) => b.id === op.after || (listedId(b) === op.after && listedId(b) !== b.id && view.visible(op.after)));
      if (op.after !== undefined && !afterBlock) return refuse(400, 'invalid_request');
      // A numbered item's list_format must be the one its place draws (Task 9c review round 2).
      if (op.listFormats && listFormatRefused(op.blocks, childrenDepth(blocks, op.parent), op.listFormats)) return refuse(400, 'list_format_by_depth');
      const bad = newBlocksRefused(op.blocks, view);
      if (bad) return hiddenChanged(bad);
      const added = labelled(freshIds(op.blocks, blocks), titleOf);
      const insert = (list: Block[]) => {
        const at = afterBlock === undefined ? list.length : list.findIndex((b) => b.id === afterBlock.id) + 1;
        return [...list.slice(0, at), ...added, ...list.slice(at)];
      };
      blocks = path ? rewriteChildren(blocks, path, insert) : insert(blocks);
      out.push({ op: 'append', parent: op.parent, after: afterBlock?.id ?? null, blocks: added });
      touched.push({ op: 'append', parent: op.parent, blocks: added });
      continue;
    }
    const path = pathTo(blocks, op.id);
    if (!path) return refuse(404, 'block_not_found');
    const target = blockAt(path);
    const parentId = path.parents.at(-1)?.id ?? null;
    if (op.op === 'delete') {
      // Everything in it goes: a reference the writer cannot see would go unseen.
      if (hasHiddenRefs([target], view)) return hiddenChanged(target);
      blocks = rewrite(blocks, path, 0, (list) => list.filter((_, i) => i !== path.at.at(-1)));
      if (blocks.length === 0) blocks = [paragraph()];
      out.push({ op: 'delete', id: op.id });
      touched.push({ op: 'delete', parent: parentId, blocks: [target] });
      continue;
    }
    // An update names the block's own type (Notion refuses another), and only a block that reads as itself.
    if (notionBlockType(target) !== op.type || hasHiddenRefs([{ ...target, content: undefined, children: [] } as Block], view)) return refuse(400, 'invalid_block');
    // list_format: only the one the block's depth draws (ErNation stores none; Task 9c review round 2).
    if (op.listFormat !== undefined && (target.type !== 'numberedListItem' || op.listFormat !== listFormat(childrenDepth(blocks, parentId)))) return refuse(400, 'list_format_by_depth');
    // A merged table has no Notion shape to write through (its cells read at their real columns): refused (P7-R98 F4).
    if (target.type === 'table' && tableHasMergedCells(target)) return refuse(400, 'table_has_merged_cells');
    let content = target.content;
    let splice: { from: number; to: number; inline: InlineContent[] } | null = null;
    if (op.block.content !== undefined) {
      const merged = mergeHiddenRefs(target.content, op.block.content as RichInline[], view);
      if (!merged.ok) return hiddenChanged(target);
      // Only the changed range goes into the block's text (P7-R98 F3).
      splice = inlineSplice(Array.isArray(target.content) ? target.content : [], merged.inline);
      content = merged.inline;
    }
    let headers: { headerRows: number; headerCols: number } | undefined;
    if (op.table && target.content && !Array.isArray(target.content)) {
      const tc: TableContent = { ...target.content };
      delete tc.headerRows;
      delete tc.headerCols;
      if (op.table.headerRows > 0) tc.headerRows = op.table.headerRows;
      if (op.table.headerCols > 0) tc.headerCols = op.table.headerCols;
      if ((tc.headerRows ?? 0) !== (target.content.headerRows ?? 0) || (tc.headerCols ?? 0) !== (target.content.headerCols ?? 0)) headers = op.table;
      content = tc;
    }
    // A colour names one kind (text or background); the other stays as stored (P7-R98 F5).
    const props = op.color === undefined ? { ...target.props, ...(op.block.props ?? {}) } : colorUpdate({ ...target.props, ...(op.block.props ?? {}) }, op.color, target.type);
    const updated: Block = { ...target, props, ...(content !== undefined ? { content } : {}) };
    blocks = rewrite(blocks, path, 0, (list) => list.map((b, i) => (i === path.at.at(-1) ? updated : b)));
    out.push({ op: 'update', id: op.id, block: updated, splice, ...(headers ? { headers } : {}) });
    touched.push({ op: 'update', parent: parentId, blocks: [updated] });
  }
  if (structureProblem(blocks) !== null) return refuse(400, 'invalid_block');
  if (!copyFits(blocks)) return refuse(413, 'page_content_full');
  return { ok: true, ops: out, result: blocks, touched };
}
