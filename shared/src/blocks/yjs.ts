// Block JSON <-> the page's Yjs XML fragment, the way y-prosemirror 1.3.7 maps ProseMirror:
// an element per node (nodeName = type, attributes = attrs without nulls), one Y.XmlText per run
// of text nodes, marks as formatting attributes `{ [mark]: attrs ?? {} }`. No ProseMirror, no DOM.
import * as Y from 'yjs';
import type { BlockEditOp } from './markdown-edit';
import { blocksToPmDoc, inlineToNodes, pmDocToBlocks } from './pm';
import { BLOCK_SPECS, FRAGMENT, PLAIN_TEXT_BLOCKS } from './spec';
import { structureProblem } from './validate';
import type { Block, InlineContent, PmNode } from './types';

type Mark = NonNullable<PmNode['marks']>[number];

/** y-prosemirror hashes the names of marks that may overlap (`name--hash`). */
const HASHED_MARK = /(.*)(--[a-zA-Z0-9+/=]{8})$/;

function marksToAttributes(marks: Mark[] | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const m of marks ?? []) out[m.type] = m.attrs ?? {};
  return out;
}

function pmToY(n: PmNode): Y.XmlElement {
  const el = new Y.XmlElement(n.type);
  for (const [k, v] of Object.entries(n.attrs ?? {})) if (v !== null && k !== 'ychange') el.setAttribute(k, v as never);
  const children: (Y.XmlElement | Y.XmlText)[] = [];
  let run: PmNode[] = [];
  const flush = () => {
    if (run.length === 0) return;
    const text = new Y.XmlText();
    text.applyDelta(run.map((t) => ({ insert: t.text ?? '', attributes: marksToAttributes(t.marks) })));
    children.push(text);
    run = [];
  };
  for (const c of n.content ?? []) {
    if (c.type === 'text') run.push(c);
    else {
      flush();
      children.push(pmToY(c));
    }
  }
  flush();
  if (children.length > 0) el.insert(0, children);
  return el;
}

function yToPm(el: Y.XmlElement): PmNode {
  const n: PmNode = { type: el.nodeName };
  const attrs = el.getAttributes() as Record<string, unknown>;
  if (Object.keys(attrs).length > 0) n.attrs = attrs;
  const content: PmNode[] = [];
  for (const c of el.toArray()) {
    if (c instanceof Y.XmlElement) content.push(yToPm(c));
    else if (c instanceof Y.XmlText) {
      for (const d of c.toDelta() as { insert: unknown; attributes?: Record<string, Record<string, unknown>> }[]) {
        if (typeof d.insert !== 'string' || d.insert.length === 0) continue;
        const marks = Object.entries(d.attributes ?? {}).map(([name, a]): Mark => {
          const type = HASHED_MARK.exec(name)?.[1] ?? name;
          return a && Object.keys(a).length > 0 ? { type, attrs: a } : { type };
        });
        content.push(marks.length > 0 ? { type: 'text', marks, text: d.insert } : { type: 'text', text: d.insert });
      }
    }
  }
  if (content.length > 0) n.content = content;
  return n;
}

function blockGroupOf(frag: Y.XmlFragment): Y.XmlElement | undefined {
  return frag.toArray().find((c): c is Y.XmlElement => c instanceof Y.XmlElement && c.nodeName === 'blockGroup');
}

/** Replaces the page's blocks or appends to them, in one transaction. Blocks BlockNote could not
 * hold (structureProblem: too deep, broken columns, empty tables) are refused before the document is touched; every element is built before the
 * transaction, and the new content goes in before the old comes out. Replacing with no blocks
 * leaves one empty paragraph, so the fragment stays a valid BlockNote document. */
export function writeBlocks(doc: Y.Doc, blocks: Block[], mode: 'replace' | 'append', origin?: unknown): void {
  const problem = structureProblem(blocks);
  if (problem) throw new Error(`writeBlocks: ${problem}`);
  if (mode === 'append' && blocks.length === 0) return;
  const frag = doc.getXmlFragment(FRAGMENT);
  const existing = mode === 'append' ? blockGroupOf(frag) : undefined;
  const list = blocks.length > 0 ? blocks : [emptyParagraph()];
  const group = blocksToPmDoc(list).content![0]!;
  const items = existing ? (group.content ?? []).map(pmToY) : [pmToY(group)];
  doc.transact(() => {
    if (existing) {
      existing.insert(existing.length, items);
      return;
    }
    const old = frag.length;
    frag.insert(old, items);
    if (old > 0) frag.delete(0, old);
  }, origin);
}

function emptyParagraph(): Block {
  return { id: crypto.randomUUID(), type: 'paragraph', props: { ...BLOCK_SPECS.paragraph.props }, content: [], children: [] };
}

export function readBlocks(doc: Y.Doc): Block[] {
  const group = blockGroupOf(doc.getXmlFragment(FRAGMENT));
  return group ? pmDocToBlocks({ type: 'doc', content: [yToPm(group)] }) : [];
}

/** Replaces `to`'s fragment with deep clones of `from`'s fragment children, in one transaction. */
export function copyFragment(from: Y.Doc, to: Y.Doc, origin?: unknown): void {
  const copies = from.getXmlFragment(FRAGMENT).toArray().map((c) => c.clone()) as (Y.XmlElement | Y.XmlText)[];
  to.transact(() => {
    const frag = to.getXmlFragment(FRAGMENT);
    const old = frag.length;
    frag.insert(old, copies);
    if (old > 0) frag.delete(0, old);
  }, origin);
}

/**
 * Whether a block's content element is page `pageId`'s own block in its parent's body: a `subpage`
 * block of it, or a `database` block of it with no `linkId` (an inline database; Plan 5 Task 10,
 * F13). A linked view block (`linkId` set) only shows the database and never counts.
 */
function isRefElement(content: Y.XmlElement, pageId: string): boolean {
  if (content.nodeName === 'subpage') return content.getAttribute('pageId') === pageId;
  if (content.nodeName === 'database') return content.getAttribute('databaseId') === pageId && !content.getAttribute('linkId');
  return false;
}

/** Every `blockContainer` element whose block is page `pageId`'s ref block (`isRefElement`), at any depth. */
function subpageContainers(doc: Y.Doc, pageId: string): Y.XmlElement[] {
  const found: Y.XmlElement[] = [];
  const walk = (el: Y.XmlElement | Y.XmlFragment) => {
    for (const c of el.toArray()) {
      if (!(c instanceof Y.XmlElement)) continue;
      if (c.nodeName === 'blockContainer') {
        const content = c.toArray()[0];
        if (content instanceof Y.XmlElement && isRefElement(content, pageId)) {
          found.push(c);
          continue;
        }
      }
      walk(c);
    }
  };
  walk(doc.getXmlFragment(FRAGMENT));
  return found;
}

/** Whether the document holds page `pageId`'s ref block (a subpage block, or an inline database's block), at any depth. */
export function hasSubpageBlock(doc: Y.Doc, pageId: string): boolean {
  return subpageContainers(doc, pageId).length > 0;
}

/** The content element of a one-block document (blockGroup › blockContainer › content). */
function contentElement(block: Block): Y.XmlElement {
  return pmToY(blocksToPmDoc([block]).content![0]!.content![0]!.content![0]!);
}

/**
 * `writeContent` mode `swap_ref` (Plan 5 Task 10, F13): every ref block of page `childId` (top
 * level or nested; never a linked view block) becomes the other type in one transaction, keeping
 * its block id and its children: `to: 'database'` an inline database block, `to: 'subpage'` a
 * subpage block labelled `label`. With none, the new block is appended. The number written.
 */
export function swapRefBlocks(doc: Y.Doc, childId: string, to: 'subpage' | 'database', label: string, origin?: unknown): number {
  const block = (id: string): Block =>
    to === 'database'
      ? { id, type: 'database', props: { databaseId: childId, linkId: '' }, children: [] }
      : { id, type: 'subpage', props: { pageId: childId, label }, children: [] };
  const found = subpageContainers(doc, childId);
  if (found.length === 0) {
    writeBlocks(doc, [block(crypto.randomUUID())], 'append', origin);
    return 1;
  }
  const swaps = found.map((c) => [c, contentElement(block(String(c.getAttribute('id') ?? '')))] as const);
  doc.transact(() => {
    for (const [container, el] of swaps) {
      container.delete(0, 1);
      container.insert(0, [el]);
    }
  }, origin);
  return found.length;
}

/**
 * Deletes every ref block of page `pageId` (`isRefElement`; a page moved to another parent: its block leaves
 * the old one, as in Notion), in one transaction; the number removed. A page left without blocks
 * gets one empty paragraph, so the fragment stays a valid BlockNote document.
 */
export function removeSubpageBlocks(doc: Y.Doc, pageId: string, origin?: unknown): number {
  const found = subpageContainers(doc, pageId);
  if (found.length === 0) return 0;
  const filler = pmToY(blocksToPmDoc([emptyParagraph()]).content![0]!.content![0]!);
  doc.transact(() => {
    const top = blockGroupOf(doc.getXmlFragment(FRAGMENT));
    for (const c of found) {
      const parent = c.parent as Y.XmlElement;
      const at = parent.toArray().indexOf(c);
      if (at >= 0) parent.delete(at, 1);
      // A nested group left empty goes too (BlockNote's schema wants one block or more in a group).
      if (parent !== top && parent.length === 0 && parent.parent instanceof Y.XmlElement) {
        const owner = parent.parent;
        const i = owner.toArray().indexOf(parent);
        if (i >= 0) owner.delete(i, 1);
      }
    }
    const group = top;
    if (group && group.length === 0) group.insert(0, [filler]);
  }, origin);
  return found.length;
}

// ---------- edits in place (Plan 7 Task 4, P7-R24/F17) ----------

type Delta = { insert: unknown; attributes?: Record<string, unknown> }[];

/** Every block element (`blockContainer`, or a layout block) by its id, at any depth. */
function blockElements(frag: Y.XmlFragment): Map<string, Y.XmlElement> {
  const out = new Map<string, Y.XmlElement>();
  const stack: (Y.XmlElement | Y.XmlFragment)[] = [frag];
  while (stack.length > 0) {
    for (const c of stack.pop()!.toArray()) {
      if (!(c instanceof Y.XmlElement)) continue;
      const id = c.getAttribute('id');
      if (typeof id === 'string' && !out.has(id)) out.set(id, c);
      stack.push(c);
    }
  }
  return out;
}

const lengthOf = (c: Y.XmlElement | Y.XmlText | Y.XmlHook) => (c instanceof Y.XmlText ? c.length : 1);

/** The runs of `delta` from position `from` on (text runs cut, embeds whole). */
function deltaFrom(delta: Delta, from: number): Delta {
  const out: Delta = [];
  let at = 0;
  for (const d of delta) {
    const len = typeof d.insert === 'string' ? d.insert.length : 1;
    if (at + len > from) {
      const cut = Math.max(0, from - at);
      out.push(typeof d.insert === 'string' ? { ...d, insert: d.insert.slice(cut) } : d);
    }
    at += len;
  }
  return out;
}

/** A new, not yet inserted text holding `delta`. */
function textOf(delta: Delta): Y.XmlText {
  const t = new Y.XmlText();
  t.applyDelta(delta);
  return t;
}

/** Empty texts go; two texts next to each other become one (y-prosemirror keeps one text per run of text nodes). */
function tidyTexts(el: Y.XmlElement): void {
  for (let i = el.length - 1; i >= 0; i--) {
    const c = el.get(i);
    if (!(c instanceof Y.XmlText)) continue;
    if (c.length === 0) {
      el.delete(i, 1);
      continue;
    }
    const prev = i > 0 ? el.get(i - 1) : null;
    if (prev instanceof Y.XmlText) {
      // The later text's runs, with their marks (comment marks too), move to the end of the earlier one.
      const delta = c.toDelta() as Delta;
      prev.applyDelta([{ retain: prev.length }, ...delta] as never);
      el.delete(i, 1);
    }
  }
}

/** Deletes positions `from..to` of an inline content element (a text character or an inline node each count 1). */
function deleteRange(el: Y.XmlElement, from: number, to: number): void {
  if (to <= from) return;
  let at = 0;
  const texts: [Y.XmlText, number, number][] = [];
  const nodes: number[] = [];
  el.toArray().forEach((c, i) => {
    const len = lengthOf(c);
    const a = Math.max(from, at);
    const b = Math.min(to, at + len);
    if (b > a) {
      if (c instanceof Y.XmlText) texts.push([c, a - at, b - a]);
      else nodes.push(i);
    }
    at += len;
  });
  for (const [t, a, n] of texts) t.delete(a, n);
  for (const i of nodes.reverse()) el.delete(i, 1);
}

/** Inserts text with exactly the marks `attributes` at position `pos` (into the text there, or a new one). */
function insertText(el: Y.XmlElement, pos: number, text: string, attributes: Record<string, unknown>): void {
  let at = 0;
  const kids = el.toArray();
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i]!;
    const len = lengthOf(c);
    // The text that holds `pos`, or ends at it, takes the new characters: Yjs gives them exactly
    // `attributes` (marks around them, comment marks included, are not extended over them).
    if (c instanceof Y.XmlText && pos >= at && pos <= at + len) {
      c.insert(pos - at, text, attributes);
      return;
    }
    if (pos <= at) {
      el.insert(i, [textOf([{ insert: text, attributes }])]);
      return;
    }
    at += len;
  }
  el.insert(el.length, [textOf([{ insert: text, attributes }])]);
}

/** Inserts an inline node at position `pos`, splitting the text there if it falls inside one. */
function insertNode(el: Y.XmlElement, pos: number, node: Y.XmlElement): void {
  let at = 0;
  const kids = el.toArray();
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i]!;
    const len = lengthOf(c);
    if (pos <= at) {
      el.insert(i, [node]);
      return;
    }
    if (pos < at + len && c instanceof Y.XmlText) {
      const local = pos - at;
      const tail = deltaFrom(c.toDelta() as Delta, local);
      c.delete(local, len - local);
      el.insert(i + 1, [node, textOf(tail)]);
      return;
    }
    at += len;
  }
  el.insert(el.length, [node]);
}

/**
 * Applies `ops` (markdown-edit.ts) to the page in one transaction. `insert` puts new top-level
 * blocks after block `after` (null: first) and never touches existing ones. `splice` edits a
 * block's inline content in place: positions `from..to` (a character or an inline node each
 * count 1) are deleted and `inline` goes in with exactly its own marks, so the block keeps its
 * id, marks outside the range stay, and a mark overlapping the range (a comment's included)
 * shrinks to what is left of it, as typing over a selection does. Every block an op names is
 * found before the transaction: an unknown one throws and nothing is written.
 */
export function applyBlockEdits(doc: Y.Doc, ops: BlockEditOp[], origin?: unknown): void {
  const frag = doc.getXmlFragment(FRAGMENT);
  const group = blockGroupOf(frag);
  const byId = blockElements(frag);
  const work = ops.map((op) => {
    if (op.op === 'insert') {
      if (!group) throw new Error('applyBlockEdits: the page has no blocks');
      if (op.after !== null && !byId.has(op.after)) throw new Error('applyBlockEdits: unknown block');
      const problem = structureProblem(op.blocks);
      if (problem) throw new Error(`applyBlockEdits: ${problem}`);
      return { op, items: op.blocks.length ? (blocksToPmDoc(op.blocks).content![0]!.content ?? []).map(pmToY) : [] };
    }
    const content = byId.get(op.id)?.toArray()[0];
    if (op.op === 'source') {
      if (!(content instanceof Y.XmlElement) || content.nodeName !== 'mermaid') throw new Error('applyBlockEdits: no diagram');
      return { op, content };
    }
    if (!(content instanceof Y.XmlElement) || BLOCK_SPECS[content.nodeName as keyof typeof BLOCK_SPECS]?.content !== 'inline') throw new Error('applyBlockEdits: no inline block');
    return { op, content, nodes: inlineToNodes(op.inline, PLAIN_TEXT_BLOCKS.has(content.nodeName as never)) };
  });
  doc.transact(() => {
    for (const w of work) {
      if (w.op.op === 'insert') {
        if (w.items!.length === 0) continue;
        const kids = group!.toArray();
        const at = w.op.after === null ? 0 : kids.indexOf(byId.get(w.op.after)!) + 1;
        group!.insert(at, w.items!);
        continue;
      }
      const el = w.content!;
      if (w.op.op === 'source') {
        // A diagram's source is one attribute (BlockNote's `mermaid` prop): set whole.
        if (el.getAttribute('source') !== w.op.source) el.setAttribute('source', w.op.source);
        continue;
      }
      const { from, to } = w.op;
      deleteRange(el, from, to);
      let pos = from;
      for (const n of w.nodes!) {
        if (n.type === 'text') {
          const text = n.text ?? '';
          if (text === '') continue;
          insertText(el, pos, text, marksToAttributes(n.marks));
          pos += text.length;
        } else {
          insertNode(el, pos, pmToY(n));
          pos += 1;
        }
      }
      tidyTexts(el);
    }
  }, origin);
}

// ---------- block operations (Plan 7 Task 5: /v1/blocks writes) ----------

/**
 * One block write (the page room's `blockOps`, already checked): `append` puts new blocks into the
 * page (`parent` null) or a block (a block's child group, opened when it has none, or a column), after
 * child `after` (null: at the end); `update` gives block `id` the props of `block` as attributes of
 * its content node, splices `splice` into its text (positions `from..to` replaced by `inline`, as
 * `applyBlockEdits` does: comment marks outside the range and other people's typing stay), and with
 * `headers` makes a table's cells header cells or not, their content cloned with its marks; the block
 * keeps its id, node and children (P7-R98 F3); `delete` removes block `id` and its children.
 */
export type YBlockOp =
  | { op: 'append'; parent: string | null; after: string | null; blocks: Block[] }
  | { op: 'update'; id: string; block: Block; splice?: { from: number; to: number; inline: InlineContent[] } | null; headers?: { headerRows: number; headerCols: number } }
  | { op: 'delete'; id: string };

const isGroup = (c: unknown): c is Y.XmlElement => c instanceof Y.XmlElement && c.nodeName === 'blockGroup';

/** The content node's attributes of `block` as pmToY writes them (props with their defaults; no nulls). */
function contentAttrs(block: Block): Record<string, unknown> {
  const node = blocksToPmDoc([{ ...block, children: [] }]).content![0]!.content![0]!;
  const content = node.type === 'blockContainer' ? node.content![0]! : node;
  return Object.fromEntries(Object.entries(content.attrs ?? {}).filter(([, v]) => v !== null && v !== undefined));
}

/**
 * Applies `ops` in one transaction (origin `origin`). Every block an op names is found, and every new
 * element built, before the transaction: an unknown block, an `after` that is not a child of the
 * parent, a column list as a parent, or blocks BlockNote cannot hold throw and nothing is written.
 * A nested group left empty goes (BlockNote's schema wants a block or more in a group); a page left
 * without blocks gets one empty paragraph. The caller checks the result's layout (structureProblem).
 */
export function applyBlockOps(doc: Y.Doc, ops: YBlockOp[], origin?: unknown): void {
  const frag = doc.getXmlFragment(FRAGMENT);
  const top = blockGroupOf(frag);
  const byId = blockElements(frag);
  const known = (id: string) => byId.get(id) ?? (() => {
    throw new Error('applyBlockOps: unknown block');
  })();
  const work = ops.map((op) => {
    if (op.op === 'append') {
      const problem = structureProblem(op.blocks);
      if (problem) throw new Error(`applyBlockOps: ${problem}`);
      const items = op.blocks.length ? (blocksToPmDoc(op.blocks).content![0]!.content ?? []).map(pmToY) : [];
      let group: Y.XmlElement | null;
      let owner: Y.XmlElement | null = null;
      if (op.parent === null) {
        if (!top) throw new Error('applyBlockOps: the page has no blocks');
        group = top;
      } else {
        const el = known(op.parent);
        if (el.nodeName === 'column') group = el;
        else if (el.nodeName === 'blockContainer') {
          group = el.toArray().find(isGroup) ?? null;
          owner = el;
        } else throw new Error('applyBlockOps: not a parent');
      }
      if (op.after !== null && (!group || known(op.after).parent !== group)) throw new Error('applyBlockOps: after is not a child');
      return { op, items, group, owner };
    }
    const el = known(op.id);
    if (op.op === 'delete') return { op, el };
    if (el.nodeName !== 'blockContainer') return { op, el, attrs: {} as Record<string, unknown>, nodes: null };
    const content = el.get(0);
    if (op.splice && !(content instanceof Y.XmlElement && BLOCK_SPECS[content.nodeName as keyof typeof BLOCK_SPECS]?.content === 'inline')) throw new Error('applyBlockOps: no inline block');
    const nodes = op.splice ? inlineToNodes(op.splice.inline, PLAIN_TEXT_BLOCKS.has((content as Y.XmlElement).nodeName as never)) : null;
    return { op, el, attrs: contentAttrs(op.block), nodes };
  });
  const filler = () => pmToY(blocksToPmDoc([emptyParagraph()]).content![0]!.content![0]!);
  doc.transact(() => {
    for (const w of work) {
      if (w.op.op === 'append') {
        const { items, owner } = w as { items: Y.XmlElement[]; owner: Y.XmlElement | null };
        let group = (w as { group: Y.XmlElement | null }).group;
        if (items.length === 0) continue;
        if (!group) {
          // A block without children opens its group after its content node.
          group = new Y.XmlElement('blockGroup');
          group.insert(0, items);
          owner!.insert(owner!.length, [group]);
          continue;
        }
        const at = w.op.after === null ? group.length : group.toArray().indexOf(byId.get(w.op.after)!) + 1;
        group.insert(at, items);
        continue;
      }
      const el = (w as { el: Y.XmlElement }).el;
      if (w.op.op === 'delete') {
        const parent = el.parent as Y.XmlElement | null;
        if (!parent) continue;
        const i = parent.toArray().indexOf(el);
        if (i >= 0) parent.delete(i, 1);
        if (parent !== top && isGroup(parent) && parent.length === 0 && parent.parent instanceof Y.XmlElement) {
          const holder = parent.parent;
          const j = holder.toArray().indexOf(parent);
          if (j >= 0) holder.delete(j, 1);
        }
        if (top && top.length === 0) top.insert(0, [filler()]);
        continue;
      }
      const { attrs, nodes } = w as { attrs: Record<string, unknown>; nodes: PmNode[] | null };
      const content = el.get(0);
      if (!(content instanceof Y.XmlElement)) continue;
      for (const [k, v] of Object.entries(attrs)) if (content.getAttribute(k) !== v) content.setAttribute(k, v as never);
      const op = w.op as Extract<YBlockOp, { op: 'update' }>;
      if (op.splice && nodes) {
        deleteRange(content, op.splice.from, op.splice.to);
        let pos = op.splice.from;
        for (const n of nodes) {
          if (n.type === 'text') {
            const text = n.text ?? '';
            if (text === '') continue;
            insertText(content, pos, text, marksToAttributes(n.marks));
            pos += text.length;
          } else {
            insertNode(content, pos, pmToY(n));
            pos += 1;
          }
        }
        tidyTexts(content);
      }
      if (op.headers && content.nodeName === 'table') retypeCells(content, op.headers);
    }
  }, origin);
}

/**
 * A table's cells made header cells (`tableHeader`) or plain ones (`tableCell`) for `headers` rows
 * and columns, as tableToNodes builds them; a cell that changes kind is rebuilt with the same
 * attributes and a clone of its content (its text and marks, comments included).
 */
function retypeCells(table: Y.XmlElement, headers: { headerRows: number; headerCols: number }): void {
  table.toArray().forEach((row, ri) => {
    if (!(row instanceof Y.XmlElement)) return;
    row.toArray().forEach((cell, ci) => {
      if (!(cell instanceof Y.XmlElement)) return;
      const want = ri < headers.headerRows || ci < headers.headerCols ? 'tableHeader' : 'tableCell';
      if (cell.nodeName === want) return;
      const next = new Y.XmlElement(want);
      for (const [k, v] of Object.entries(cell.getAttributes())) next.setAttribute(k, v as never);
      next.insert(0, cell.toArray().map((c) => c.clone()) as (Y.XmlElement | Y.XmlText)[]);
      row.delete(ci, 1);
      row.insert(ci, [next]);
    });
  });
}
