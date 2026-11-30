// @vitest-environment node
// Pins the DOM-free converters in shared/src/blocks to BlockNote 0.57.0's own conversions.
// Our model adds props to some default types (codeBlock wrap/caption, image alt/link, …), so
// each comparison is restricted to what BlockNote's schema declares. Task 6 runs these with the
// full editor schema, where nothing is left out.
import { BlockNoteSchema, defaultBlockSpecs } from '@blocknote/core';
import { ServerBlockNoteEditor } from '@blocknote/server-util';
import { multiColumnSchema } from '@blocknote/xl-multi-column';
import { blocksToPmDoc, FRAGMENT, markdownToBlocks, readBlocks, writeBlocks, type Block, type PmNode } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { BLOCKNOTE_DEFAULT_BLOCKS } from '../../shared/test/fixtures/all-blocks';
import { HOSTILE_MARKDOWN } from '../../shared/test/fixtures/hostile';

const schema = BlockNoteSchema.create({ blockSpecs: { ...defaultBlockSpecs, ...multiColumnSchema.blockSpecs } });
const editor = ServerBlockNoteEditor.create({ schema });
const pmSchema = editor.editor.pmSchema;
const blockSchema = editor.editor.schema.blockSchema as Record<string, { propSchema: Record<string, unknown> }>;

const json = <T>(v: T): T => JSON.parse(JSON.stringify(v));

/** Our PM JSON with each node's attrs cut to the attrs BlockNote's PM schema declares. */
function projectPm(node: PmNode): PmNode {
  const out: PmNode = { ...node };
  const declared = pmSchema.nodes[node.type]?.spec.attrs;
  if (node.attrs) out.attrs = Object.fromEntries(Object.entries(node.attrs).filter(([k]) => declared && k in declared));
  if (node.content) out.content = node.content.map(projectPm);
  return out;
}

/** Our blocks with props cut to the props BlockNote's block schema declares. */
function projectBlocks(blocks: Block[]): Block[] {
  return blocks.map((b) => {
    const declared = blockSchema[b.type]?.propSchema ?? {};
    return {
      ...b,
      props: Object.fromEntries(Object.entries(b.props).filter(([k]) => k in declared)),
      children: projectBlocks(b.children),
    };
  });
}

type YTree = { name: string; attrs: Record<string, unknown>; children: YTree[] } | { text: unknown[] };

/** A Yjs XML tree as plain data, with element attributes cut to what BlockNote's PM schema declares. */
function yTree(el: Y.XmlElement | Y.XmlText | Y.XmlHook): YTree {
  if (el instanceof Y.XmlText) return { text: el.toDelta() };
  if (!(el instanceof Y.XmlElement)) throw new Error('unexpected Yjs type');
  const declared = pmSchema.nodes[el.nodeName]?.spec.attrs ?? {};
  const attrs = Object.fromEntries(Object.entries(el.getAttributes()).filter(([k]) => k in declared));
  return { name: el.nodeName, attrs, children: el.toArray().map(yTree) };
}

let n = 0;
const newId = () => `h${++n}`;

describe('BlockNote 0.57.0 golden conversions', () => {
  it('blocksToPmDoc equals BlockNote\'s blockToNode JSON for default and column blocks', () => {
    const theirs = editor._blocksToProsemirrorNode(BLOCKNOTE_DEFAULT_BLOCKS as never).toJSON();
    expect(json(projectPm(blocksToPmDoc(BLOCKNOTE_DEFAULT_BLOCKS)))).toEqual(json(theirs));
  });

  it('a fragment written by writeBlocks reads back through BlockNote\'s yXmlFragmentToBlocks unchanged', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, BLOCKNOTE_DEFAULT_BLOCKS, 'replace');
    const theirs = editor.yXmlFragmentToBlocks(doc.getXmlFragment(FRAGMENT));
    expect(json(theirs)).toEqual(json(projectBlocks(BLOCKNOTE_DEFAULT_BLOCKS)));
  });

  it('a fragment written by BlockNote\'s blocksToYXmlFragment reads back through readBlocks unchanged', () => {
    const doc = new Y.Doc();
    editor.blocksToYXmlFragment(BLOCKNOTE_DEFAULT_BLOCKS as never, doc.getXmlFragment(FRAGMENT));
    expect(readBlocks(doc)).toEqual(BLOCKNOTE_DEFAULT_BLOCKS);
  });

  it('writeBlocks builds the same Yjs tree as BlockNote\'s blocksToYXmlFragment', () => {
    const ours = new Y.Doc();
    writeBlocks(ours, BLOCKNOTE_DEFAULT_BLOCKS, 'replace');
    const theirs = new Y.Doc();
    editor.blocksToYXmlFragment(BLOCKNOTE_DEFAULT_BLOCKS as never, theirs.getXmlFragment(FRAGMENT));
    expect(ours.getXmlFragment(FRAGMENT).toArray().map(yTree)).toEqual(theirs.getXmlFragment(FRAGMENT).toArray().map(yTree));
  });

  it('every block structure parsed from hostile markdown is a valid BlockNote document', () => {
    for (const md of HOSTILE_MARKDOWN) {
      const blocks = markdownToBlocks(md, newId);
      const label = md.slice(0, 60);
      if (blocks.length > 0) expect(() => pmSchema.nodeFromJSON(projectPm(blocksToPmDoc(blocks))).check(), label).not.toThrow();
      const doc = new Y.Doc();
      writeBlocks(doc, blocks, 'replace');
      const frag = doc.getXmlFragment(FRAGMENT);
      const read = editor.yXmlFragmentToBlocks(frag);
      expect(frag.length, label).toBe(1);
      expect(read.length, label).toBe(Math.max(1, blocks.length));
    }
  });
});
