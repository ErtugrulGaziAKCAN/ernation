// @vitest-environment node
// Pins the DOM-free converters in shared/src/blocks to BlockNote 0.57.0's own conversions, with
// the editor's full schema (web/src/editor/schema.ts: every block and inline type of the model,
// custom blocks included), so nothing is left out of the comparison: the blocks the editor
// draws produce exactly the ProseMirror JSON and Yjs XML the room, REST and MCP write.
import { ServerBlockNoteEditor } from '@blocknote/server-util';
import { stripRefTitles, blocksToPmDoc, FRAGMENT, markdownToBlocks, readBlocks, writeBlocks, type Block } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { ALL_BLOCKS as ALL_BLOCKS_WITH_TITLES, BLOCKNOTE_DEFAULT_BLOCKS } from '../../shared/test/fixtures/all-blocks';

// A page body names pages by id only (P5b-R45): what a room's document holds is the fixture without page titles.
const ALL_BLOCKS = stripRefTitles(ALL_BLOCKS_WITH_TITLES);
import { HOSTILE_MARKDOWN } from '../../shared/test/fixtures/hostile';
import { editorSchema } from '../src/editor/schema';

const editor = ServerBlockNoteEditor.create({ schema: editorSchema });
const pmSchema = editor.editor.pmSchema;

const json = <T>(v: T): T => JSON.parse(JSON.stringify(v));

type YTree = { name: string; attrs: Record<string, unknown>; children: YTree[] } | { text: unknown[] };

/** A Yjs XML tree as plain data. */
function yTree(el: Y.XmlElement | Y.XmlText | Y.XmlHook): YTree {
  if (el instanceof Y.XmlText) return { text: el.toDelta() };
  if (!(el instanceof Y.XmlElement)) throw new Error('unexpected Yjs type');
  return { name: el.nodeName, attrs: el.getAttributes(), children: el.toArray().map(yTree) };
}

let n = 0;
const newId = () => `h${++n}`;

const CASES: [string, Block[]][] = [
  ['ALL_BLOCKS', ALL_BLOCKS],
  ['BLOCKNOTE_DEFAULT_BLOCKS', BLOCKNOTE_DEFAULT_BLOCKS],
];

describe.each(CASES)('BlockNote 0.57.0 golden conversions with the editor schema (%s)', (_name, blocks) => {
  it('blocksToPmDoc equals BlockNote\'s blockToNode JSON', () => {
    const theirs = editor._blocksToProsemirrorNode(blocks as never).toJSON();
    expect(json(blocksToPmDoc(blocks))).toEqual(json(theirs));
  });

  it('a fragment written by writeBlocks reads back through BlockNote\'s yXmlFragmentToBlocks unchanged', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, blocks, 'replace');
    expect(json(editor.yXmlFragmentToBlocks(doc.getXmlFragment(FRAGMENT)))).toEqual(json(blocks));
  });

  it('a fragment written by BlockNote\'s blocksToYXmlFragment reads back through readBlocks unchanged', () => {
    const doc = new Y.Doc();
    editor.blocksToYXmlFragment(blocks as never, doc.getXmlFragment(FRAGMENT));
    expect(readBlocks(doc)).toEqual(blocks);
  });

  it('writeBlocks builds the same Yjs tree as BlockNote\'s blocksToYXmlFragment', () => {
    const ours = new Y.Doc();
    writeBlocks(ours, blocks, 'replace');
    const theirs = new Y.Doc();
    editor.blocksToYXmlFragment(blocks as never, theirs.getXmlFragment(FRAGMENT));
    expect(ours.getXmlFragment(FRAGMENT).toArray().map(yTree)).toEqual(theirs.getXmlFragment(FRAGMENT).toArray().map(yTree));
  });
});

describe('hostile markdown', () => {
  it('every block structure parsed from hostile markdown is a valid BlockNote document', () => {
    for (const md of HOSTILE_MARKDOWN) {
      const blocks = markdownToBlocks(md, newId);
      const label = md.slice(0, 60);
      if (blocks.length > 0) expect(() => pmSchema.nodeFromJSON(blocksToPmDoc(blocks)).check(), label).not.toThrow();
      const doc = new Y.Doc();
      writeBlocks(doc, blocks, 'replace');
      const frag = doc.getXmlFragment(FRAGMENT);
      const read = editor.yXmlFragmentToBlocks(frag);
      expect(frag.length, label).toBe(1);
      expect(read.length, label).toBe(Math.max(1, blocks.length));
    }
  });
});
