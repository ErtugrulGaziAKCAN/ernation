// Block JSON <-> the page's Yjs XML fragment, the way y-prosemirror 1.3.7 maps ProseMirror:
// an element per node (nodeName = type, attributes = attrs without nulls), one Y.XmlText per run
// of text nodes, marks as formatting attributes `{ [mark]: attrs ?? {} }`. No ProseMirror, no DOM.
import * as Y from 'yjs';
import { blocksToPmDoc, pmDocToBlocks } from './pm';
import { BLOCK_SPECS, FRAGMENT } from './spec';
import { structureProblem } from './validate';
import type { Block, PmNode } from './types';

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
