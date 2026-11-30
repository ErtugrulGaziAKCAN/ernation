import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { copyFragment, FRAGMENT, hasSubpageBlock, readBlocks, removeSubpageBlocks, writeBlocks, type Block } from '../src/blocks';
import { ALL_BLOCKS } from './fixtures/all-blocks';

const para = (id: string, text: string): Block => ({
  id,
  type: 'paragraph',
  props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' },
  content: [{ type: 'text', text, styles: {} }],
  children: [],
});

describe('Yjs block fragment', () => {
  it('writeBlocks then readBlocks returns the same blocks', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, ALL_BLOCKS, 'replace');
    expect(readBlocks(doc)).toEqual(ALL_BLOCKS);
    // Through an encoded update too, the way the room stores it.
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    expect(readBlocks(other)).toEqual(ALL_BLOCKS);
    // A second replace leaves only the new blocks.
    writeBlocks(doc, [para('r', 'Yeni')], 'replace');
    expect(readBlocks(doc)).toEqual([para('r', 'Yeni')]);
  });

  it('reads an empty document as no blocks', () => {
    expect(readBlocks(new Y.Doc())).toEqual([]);
  });

  it('replacing with no blocks leaves one empty paragraph, so the fragment stays a valid document', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, [para('a', 'Bir')], 'replace');
    writeBlocks(doc, [], 'replace');
    const out = readBlocks(doc);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'paragraph', content: [], children: [] });
    expect(out[0]!.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('append keeps existing blocks first', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, [para('a', 'Bir'), para('b', 'İki')], 'replace');
    writeBlocks(doc, [para('c', 'Üç')], 'append');
    expect(readBlocks(doc)).toEqual([para('a', 'Bir'), para('b', 'İki'), para('c', 'Üç')]);
    const fresh = new Y.Doc();
    writeBlocks(fresh, [para('d', 'Dört')], 'append');
    expect(readBlocks(fresh)).toEqual([para('d', 'Dört')]);
  });

  it('writeBlocks is one transaction', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, [para('a', 'Bir')], 'replace');
    const origins: unknown[] = [];
    doc.on('update', (_u: Uint8Array, origin: unknown) => origins.push(origin));
    const origin = { uid: 'u-1' };
    writeBlocks(doc, ALL_BLOCKS, 'replace', origin);
    expect(origins).toEqual([origin]);
    writeBlocks(doc, [para('z', 'Son')], 'append', origin);
    expect(origins).toHaveLength(2);
  });

  it('copyFragment makes the target read equal to the source', () => {
    const from = new Y.Doc();
    const to = new Y.Doc();
    writeBlocks(from, ALL_BLOCKS, 'replace');
    writeBlocks(to, [para('old', 'Eski')], 'replace');
    const origins: unknown[] = [];
    to.on('update', (_u: Uint8Array, origin: unknown) => origins.push(origin));
    copyFragment(from, to, 'restore');
    expect(readBlocks(to)).toEqual(ALL_BLOCKS);
    expect(origins).toEqual(['restore']);
    expect(to.getXmlFragment(FRAGMENT).length).toBe(from.getXmlFragment(FRAGMENT).length);
  });
});

describe('subpage blocks in the fragment (F7: a moved page moves its block)', () => {
  const sub = (id: string, pageId: string, children: Block[] = []): Block => ({ id, type: 'subpage', props: { pageId, label: 'Alt' }, children });

  it('hasSubpageBlock finds a subpage block of a page at any depth', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, [para('a', 'Bir'), { ...para('b', 'İki'), children: [sub('s', 'p-1')] }], 'replace');
    expect(hasSubpageBlock(doc, 'p-1')).toBe(true);
    expect(hasSubpageBlock(doc, 'p-2')).toBe(false);
  });

  it('removeSubpageBlocks deletes every block of that page in one transaction and keeps the rest', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, [para('a', 'Bir'), sub('s1', 'p-1'), { ...para('b', 'İki'), children: [sub('s2', 'p-1'), sub('s3', 'p-2')] }], 'replace');
    let tx = 0;
    doc.on('afterTransaction', () => tx++);
    expect(removeSubpageBlocks(doc, 'p-1', 'origin')).toBe(2);
    expect(tx).toBe(1);
    expect(readBlocks(doc).map((b) => b.id)).toEqual(['a', 'b']);
    expect(readBlocks(doc)[1]!.children.map((b) => b.id)).toEqual(['s3']);
    expect(removeSubpageBlocks(doc, 'p-9')).toBe(0);
  });

  it('a nested group left empty goes with the block', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, [{ ...para('b', 'İki'), children: [sub('s', 'p-1')] }, para('c', 'Üç')], 'replace');
    expect(removeSubpageBlocks(doc, 'p-1')).toBe(1);
    expect(readBlocks(doc).map((b) => [b.id, b.children.length])).toEqual([['b', 0], ['c', 0]]);
    const b = (doc.getXmlFragment(FRAGMENT).toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlElement;
    expect(b.toArray().map((n) => (n as Y.XmlElement).nodeName)).toEqual(['paragraph']);
  });

  it('a page left without blocks gets one empty paragraph (a valid BlockNote document)', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, [sub('s', 'p-1')], 'replace');
    expect(removeSubpageBlocks(doc, 'p-1')).toBe(1);
    const blocks = readBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: 'paragraph', content: [] });
  });
});
