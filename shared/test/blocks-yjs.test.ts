import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { copyFragment, FRAGMENT, readBlocks, writeBlocks, type Block } from '../src/blocks';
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
