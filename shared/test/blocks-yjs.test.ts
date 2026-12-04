import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { copyFragment, FRAGMENT, hasSubpageBlock, parseBlocks, readBlocks, structureProblem, removeSubpageBlocks, stripRefTitles, swapRefBlocks, writeBlocks, type Block } from '../src/blocks';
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
    // Page references by id only (P5b-R45): the document never holds a target's title.
    const stored = stripRefTitles(ALL_BLOCKS);
    expect(stored).not.toBe(ALL_BLOCKS);
    expect(readBlocks(doc)).toEqual(stored);
    expect(new TextDecoder().decode(Y.encodeStateAsUpdate(doc))).not.toContain('Bağlı');
    // Through an encoded update too, the way the room stores it.
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    expect(readBlocks(other)).toEqual(stored);
    // A second replace leaves only the new blocks.
    writeBlocks(doc, [para('r', 'Yeni')], 'replace');
    expect(readBlocks(doc)).toEqual([para('r', 'Yeni')]);
  });

  it("a button's blocks prop survives Yjs out and back", () => {
    const template = JSON.stringify([para('t1', 'Şablon'), { ...para('t2', 'Kod `x`'), children: [para('t3', 'iç')] }]);
    const button: Block = { id: 'btn', type: 'button', props: { name: 'Düğme', icon: '📝', position: 'above', blocks: template }, children: [] };
    const doc = new Y.Doc();
    writeBlocks(doc, [para('a', 'Bir'), button], 'replace');
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    expect(readBlocks(other)).toEqual([para('a', 'Bir'), button]);
  });

  it('a page holding a bad button position and name written straight into Yjs still loads (corrected on read, never refused)', () => {
    const live = new Y.Doc();
    writeBlocks(live, [para('a', 'Bir'), { id: 'btn', type: 'button', props: { name: 'Düğme', icon: '', position: 'below', blocks: '[]' }, children: [] }], 'replace');
    // A client's edit: attributes the room never validates.
    const find = (el: Y.XmlElement | Y.XmlFragment): Y.XmlElement | null => {
      for (const c of el.toArray()) {
        if (!(c instanceof Y.XmlElement)) continue;
        if (c.nodeName === 'button') return c;
        const f = find(c);
        if (f) return f;
      }
      return null;
    };
    const el = find(live.getXmlFragment(FRAGMENT))!;
    el.setAttribute('position', 'left');
    el.setAttribute('name', 'x'.repeat(500));
    // The room's saved copy is what readBlocks gives; a room starting from it parses it and writes it (page-room seed).
    const saved = JSON.parse(JSON.stringify(readBlocks(live)));
    const parsed = parseBlocks(saved);
    expect(parsed).not.toBeNull();
    expect(structureProblem(parsed!)).toBeNull();
    const fresh = new Y.Doc();
    expect(() => writeBlocks(fresh, parsed!, 'replace')).not.toThrow();
    expect(readBlocks(fresh)[1]!.props).toMatchObject({ position: 'below', name: 'x'.repeat(200) });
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
    expect(readBlocks(to)).toEqual(stripRefTitles(ALL_BLOCKS));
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

describe('database ref blocks (Plan 5 Task 10, F13: an inline database block is its database)', () => {
  const sub = (id: string, pageId: string): Block => ({ id, type: 'subpage', props: { pageId, label: 'Alt' }, children: [] });
  const db = (id: string, databaseId: string, linkId = ''): Block => ({ id, type: 'database', props: { databaseId, linkId }, children: [] });

  it('a database block with no link counts as the database\'s block; a linked one never does', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, [para('a', 'Bir'), db('l', 'd-1', 'link-1')], 'replace');
    expect(hasSubpageBlock(doc, 'd-1')).toBe(false);
    writeBlocks(doc, [{ ...para('a', 'Bir'), children: [db('r', 'd-1')] }, db('l', 'd-1', 'link-1')], 'replace');
    expect(hasSubpageBlock(doc, 'd-1')).toBe(true);
    expect(removeSubpageBlocks(doc, 'd-1')).toBe(1);
    expect(readBlocks(doc).map((b) => b.id)).toEqual(['a', 'l']);
  });

  it('swapRefBlocks turns every ref block of the child into the other type in one transaction, children kept, linked blocks left alone', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, [{ ...sub('s1', 'd-1'), children: [para('k', 'Çocuk')] }, { ...para('b', 'İki'), children: [sub('s2', 'd-1')] }, db('l', 'd-1', 'link-1'), sub('o', 'p-2')], 'replace');
    let tx = 0;
    doc.on('afterTransaction', () => tx++);
    expect(swapRefBlocks(doc, 'd-1', 'database', 'Görevler', 'origin')).toBe(2);
    expect(tx).toBe(1);
    const out = readBlocks(doc);
    expect(out[0]).toMatchObject({ id: 's1', type: 'database', props: { databaseId: 'd-1', linkId: '' } });
    expect(out[0]!.children.map((c) => c.id)).toEqual(['k']);
    expect(out[1]!.children[0]).toMatchObject({ id: 's2', type: 'database', props: { databaseId: 'd-1', linkId: '' } });
    expect(out[2]).toMatchObject({ id: 'l', type: 'database', props: { databaseId: 'd-1', linkId: 'link-1' } });
    expect(out[3]).toMatchObject({ id: 'o', type: 'subpage' });
    // And back: by id only, the title given is not stored (P5b-R45).
    expect(swapRefBlocks(doc, 'd-1', 'subpage', 'Görevler')).toBe(2);
    expect(readBlocks(doc)[0]).toMatchObject({ id: 's1', type: 'subpage', props: { pageId: 'd-1', label: '' } });
    expect(readBlocks(doc)[2]).toMatchObject({ id: 'l', type: 'database', props: { linkId: 'link-1' } });
  });

  it('swapRefBlocks with no ref block of the child appends one', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, [para('a', 'Bir')], 'replace');
    expect(swapRefBlocks(doc, 'd-1', 'database', 'Görevler')).toBe(1);
    expect(readBlocks(doc).map((b) => [b.type, b.props.databaseId ?? null])).toEqual([['paragraph', null], ['database', 'd-1']]);
  });
});
