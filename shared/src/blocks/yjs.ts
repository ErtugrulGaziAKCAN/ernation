// Block JSON <-> the page's Yjs XML fragment, the way y-prosemirror 1.3.7 maps ProseMirror:
// an element per node (nodeName = type, attributes = attrs without nulls), one Y.XmlText per run
// of text nodes, marks as formatting attributes `{ [mark]: attrs ?? {} }`. No ProseMirror, no DOM.
import * as Y from 'yjs';
import { blocksToPmDoc, pmDocToBlocks } from './pm';
import { FRAGMENT } from './spec';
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

/** Replaces the page's blocks or appends to them, in one transaction. */
export function writeBlocks(doc: Y.Doc, blocks: Block[], mode: 'replace' | 'append', origin?: unknown): void {
  const frag = doc.getXmlFragment(FRAGMENT);
  const group = blocksToPmDoc(blocks).content![0]!;
  doc.transact(() => {
    const existing = mode === 'append' ? blockGroupOf(frag) : undefined;
    if (existing) {
      const items = (group.content ?? []).map(pmToY);
      if (items.length > 0) existing.insert(existing.length, items);
      return;
    }
    if (frag.length > 0) frag.delete(0, frag.length);
    frag.insert(0, [pmToY(group)]);
  }, origin);
}

export function readBlocks(doc: Y.Doc): Block[] {
  const group = blockGroupOf(doc.getXmlFragment(FRAGMENT));
  return group ? pmDocToBlocks({ type: 'doc', content: [yToPm(group)] }) : [];
}

/** Replaces `to`'s fragment with deep clones of `from`'s fragment children, in one transaction. */
export function copyFragment(from: Y.Doc, to: Y.Doc, origin?: unknown): void {
  const source = from.getXmlFragment(FRAGMENT).toArray();
  to.transact(() => {
    const frag = to.getXmlFragment(FRAGMENT);
    if (frag.length > 0) frag.delete(0, frag.length);
    frag.insert(0, source.map((c) => c.clone()) as (Y.XmlElement | Y.XmlText)[]);
  }, origin);
}
