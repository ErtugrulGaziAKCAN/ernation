// @vitest-environment node
import { EDITOR_SCHEMA_ADDED, EDITOR_SCHEMA_VERSION, readBlocks, writeBlocks, type Block } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { addedSince, legacyVersionOf, mergeLegacyCopy } from '../src/editor/legacy-copy';

// A device copy an older editor wrote (P6-R79 A): its inserts are merged, but no deletion that touches
// a node or mark that editor did not know (a comment mark's text run, a button block) is ever applied.
// y-prosemirror deletes what it cannot show; an old tab that once loaded such content from a shared
// copy wrote that deletion into it.

const COMMENT = 'comment--AbCdEf12';
const text = (t: string) => ({ type: 'text', text: t, styles: {} });
const para = (id: string, t: string) => ({ id, type: 'paragraph', props: {}, content: [text(t)], children: [] }) as unknown as Block;
const button = { id: 'dugme', type: 'button', props: { name: 'Ekle', icon: '', position: 'below', blocks: '[]' }, content: undefined, children: [] } as unknown as Block;

/** The XmlText of block `id` in `doc`. */
function textOf(doc: Y.Doc, id: string): Y.XmlText {
  let found: Y.XmlText | null = null;
  const walk = (el: Y.XmlFragment | Y.XmlElement) => {
    for (const c of el.toArray()) {
      if (c instanceof Y.XmlElement) {
        if (c.nodeName === 'blockContainer' && c.getAttribute('id') === id) {
          const inner = c.toArray()[0] as Y.XmlElement;
          found = inner.toArray().find((x): x is Y.XmlText => x instanceof Y.XmlText) ?? null;
        }
        walk(c);
      }
    }
  };
  walk(doc.getXmlFragment('blocknote'));
  return found!;
}
function elementOf(doc: Y.Doc, name: string): Y.XmlElement | null {
  let found: Y.XmlElement | null = null;
  const walk = (el: Y.XmlFragment | Y.XmlElement) => {
    for (const c of el.toArray()) if (c instanceof Y.XmlElement) (c.nodeName === name ? (found ??= c) : null, walk(c));
  };
  walk(doc.getXmlFragment('blocknote'));
  return found;
}
const clone = (from: Y.Doc) => {
  const d = new Y.Doc();
  Y.applyUpdate(d, Y.encodeStateAsUpdate(from));
  return d;
};
const commented = (doc: Y.Doc) => JSON.stringify(textOf(doc, 'yorumlu')?.toDelta() ?? null);

/** The room: a commented paragraph, a plain one and a button block (what Plan 6 writes). */
function roomDoc(): Y.Doc {
  const room = new Y.Doc();
  writeBlocks(room, [para('yorumlu', 'Yorumlu metin'), para('duz', 'Düz metin'), button], 'replace');
  textOf(room, 'yorumlu').format(0, 7, { [COMMENT]: { threadId: 't1', orphan: false } });
  return room;
}

const deleteItem = (doc: Y.Doc, type: { _item: Y.Item | null }) => doc.transact((tr) => type._item!.delete(tr));
const ORIGIN = Symbol('legacy copy');

describe('a device copy an older editor wrote (P6-R79 A)', () => {
  it('an old-client copy that deleted a comment mark and a button never deletes them from the room; its own edits arrive', () => {
    const room = roomDoc();
    // The old tab once loaded the room's content from the shared copy; y-prosemirror then deleted the
    // text run with the unknown mark and the unknown block, and its user typed offline.
    const old = clone(room);
    deleteItem(old, textOf(old, 'yorumlu'));
    deleteItem(old, elementOf(old, 'button')!);
    writeBlocks(old, [para('yeni', 'Eski sekmeden yeni paragraf')], 'append');
    old.transact(() => textOf(old, 'duz').delete(0, 4));
    const copy = [Y.encodeStateAsUpdate(old)];
    // The probe works: sent as it is, the copy deletes the comment's text and the button.
    const naive = clone(room);
    Y.applyUpdate(naive, copy[0]!);
    expect(commented(naive)).toBe('null');
    expect(elementOf(naive, 'button')).toBeNull();

    // The new client, synced with the room, merges the copy.
    const client = clone(room);
    const sent: Uint8Array[] = [];
    client.on('update', (u: Uint8Array, origin: unknown) => origin === ORIGIN && sent.push(u));
    const r = mergeLegacyCopy(client, copy, 1, ORIGIN);
    // The text run and the button, with what they hold (Yjs deletes a type's content with it).
    expect(r.dropped).toBeGreaterThanOrEqual(2);
    expect(r.kept).toBeGreaterThan(0);
    // The room gets what the client sends.
    for (const u of sent) Y.applyUpdate(room, u);
    for (const d of [client, room]) {
      expect(commented(d)).toContain(COMMENT);
      expect(commented(d)).toContain('Yorumlu');
      expect(elementOf(d, 'button')).not.toBeNull();
      const blocks = JSON.stringify(readBlocks(d));
      expect(blocks).toContain('Eski sekmeden yeni paragraf');
      expect(blocks).toContain('"text":"metin"');
      expect(blocks).not.toContain('Düz metin');
    }
  });

  it('a deletion inside a commented run, or of a block holding a button, is dropped too; a copy with nothing of the kind merges whole', () => {
    const room = roomDoc();
    const old = clone(room);
    old.transact(() => textOf(old, 'yorumlu').delete(0, 3));
    // The block container around the button (a user deleting the whole block offline).
    const container = elementOf(old, 'button')!.parent as Y.XmlElement;
    deleteItem(old, container);
    const client = clone(room);
    const r = mergeLegacyCopy(client, [Y.encodeStateAsUpdate(old)], 1, ORIGIN);
    expect(r.dropped).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(readBlocks(client))).toContain('Yorumlu');
    expect(commented(client)).toContain('"insert":"Yorumlu"');
    expect(commented(client)).toContain(COMMENT);
    expect(elementOf(client, 'button')).not.toBeNull();

    // An old copy of a page with no comment and no button: every edit arrives, deletions included.
    const plain = new Y.Doc();
    writeBlocks(plain, [para('a', 'Birinci'), para('b', 'İkinci')], 'replace');
    const oldPlain = clone(plain);
    oldPlain.transact(() => textOf(oldPlain, 'b').delete(0, 6));
    const c2 = clone(plain);
    expect(mergeLegacyCopy(c2, [Y.encodeStateAsUpdate(oldPlain)], 1, ORIGIN).dropped).toBe(0);
    expect(JSON.stringify(readBlocks(c2))).not.toContain('İkinci');
  });

  it('knows which names each older version lacks, and the version a copy name was written by', () => {
    expect(addedSince(1)).toEqual({ nodes: new Set(['button']), marks: new Set(['comment']) });
    expect(addedSince(EDITOR_SCHEMA_VERSION)).toEqual({ nodes: new Set(), marks: new Set() });
    for (let v = 2; v <= EDITOR_SCHEMA_VERSION; v++) expect(EDITOR_SCHEMA_ADDED[v], `version ${v}`).toBeDefined();
    expect(legacyVersionOf('ern-page-u-p')).toBe(1);
    expect(legacyVersionOf('ern-v2-page-u-p')).toBe(2);
  });
});
