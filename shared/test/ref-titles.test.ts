import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  blocksToMarkdown, fillMarkdownTitles, fillRefTitles, FRAGMENT, readBlocks, stripDocTitles, stripRefTitles, titledElements, writeBlocks, type Block,
} from '../src/blocks';

// P5b-R45: page references in a body are ids only; titles are filled per reader on the way out.

const SECRET = 'GIZLI hedef';
const para = (id: string, text: string, inline: unknown[] = []): Block =>
  ({ id, type: 'paragraph', props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' }, content: [{ type: 'text', text, styles: {} }, ...inline], children: [] }) as unknown as Block;
const pageMention = (id: string, label: string) => ({ type: 'mention', props: { kind: 'page', id, date: '', label }, content: undefined });
const userMention = { type: 'mention', props: { kind: 'user', id: 'u-1', date: '', label: 'Ayşe' }, content: undefined };
const ref = (type: 'subpage' | 'pageLink', id: string, pageId: string, label: string): Block => ({ id, type, props: { pageId, label }, children: [] });
const button = (template: Block[]): Block => ({ id: 'btn', type: 'button', props: { name: 'Düğme', icon: '', position: 'below', blocks: JSON.stringify(template) }, children: [] });

/** A document as a room stored it before P5b-R45: titles in reference elements, written element by element. */
function legacyDoc(): Y.Doc {
  const doc = new Y.Doc();
  const frag = doc.getXmlFragment(FRAGMENT);
  const group = new Y.XmlElement('blockGroup');
  const container = (content: Y.XmlElement) => {
    const c = new Y.XmlElement('blockContainer');
    c.setAttribute('id', crypto.randomUUID());
    c.insert(0, [content]);
    return c;
  };
  const sub = new Y.XmlElement('subpage');
  sub.setAttribute('pageId', 'p-1');
  sub.setAttribute('label', SECRET);
  const link = new Y.XmlElement('pageLink');
  link.setAttribute('pageId', 'p-2');
  link.setAttribute('label', `${SECRET} 2`);
  const p = new Y.XmlElement('paragraph');
  const mention = new Y.XmlElement('mention');
  mention.setAttribute('kind', 'page');
  mention.setAttribute('id', 'p-3');
  mention.setAttribute('label', `${SECRET} 3`);
  const person = new Y.XmlElement('mention');
  person.setAttribute('kind', 'user');
  person.setAttribute('id', 'u-1');
  person.setAttribute('label', 'Ayşe');
  p.insert(0, [new Y.XmlText('Bakınız '), mention, person]);
  const btn = new Y.XmlElement('button');
  btn.setAttribute('name', 'Düğme');
  btn.setAttribute('blocks', JSON.stringify([ref('pageLink', 't1', 'p-4', `${SECRET} 4`), para('t2', 'ş', [pageMention('p-5', `${SECRET} 5`)])]));
  group.insert(0, [container(sub), container(link), container(p), container(btn)]);
  frag.insert(0, [group]);
  const threads = doc.getMap('threads');
  const thread = new Y.Map<unknown>();
  const comments = new Y.Array<Y.Map<unknown>>();
  const comment = new Y.Map<unknown>();
  thread.set('comments', comments);
  threads.set('t-1', thread);
  comments.insert(0, [comment]);
  comment.set('body', [para('c1', 'yorum ', [pageMention('p-6', `${SECRET} 6`)])]);
  return doc;
}

const bytes = (doc: Y.Doc) => new TextDecoder().decode(Y.encodeStateAsUpdate(doc));

describe('page references by id only (P5b-R45)', () => {
  it('stripRefTitles empties sub-page, page link and page mention titles, in tables and button templates; people keep their names', () => {
    const blocks = [ref('subpage', 'a', 'p-1', SECRET), para('b', 'x', [pageMention('p-3', SECRET), userMention]), button([ref('pageLink', 't', 'p-4', SECRET)])];
    const out = stripRefTitles(blocks);
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(JSON.stringify(out)).toContain('Ayşe');
    expect(JSON.stringify(out)).toContain('p-1');
    expect(JSON.stringify(out)).toContain('p-4');
    // Nothing to strip: the same array.
    expect(stripRefTitles(out)).toBe(out);
  });

  it('writeBlocks stores ids only, whatever the blocks carry', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, [ref('subpage', 'a', 'p-1', SECRET), para('b', 'x', [pageMention('p-3', SECRET)]), button([ref('pageLink', 't', 'p-4', SECRET)])], 'replace');
    expect(bytes(doc)).not.toContain(SECRET);
    expect(bytes(doc)).toContain('p-4');
  });

  it('stripDocTitles removes the titles a legacy document holds (body, button template, comment bodies) once', () => {
    const doc = legacyDoc();
    expect(bytes(doc)).toContain(SECRET);
    // Reading a legacy document never gives its titles out.
    expect(JSON.stringify(readBlocks(doc))).not.toContain(SECRET);
    let n = 0;
    doc.transact(() => (n = stripDocTitles(doc)));
    expect(n).toBe(5);
    const encoded = bytes(doc);
    expect(encoded).not.toContain(SECRET);
    for (const id of ['p-1', 'p-2', 'p-3', 'p-4', 'p-6']) expect(encoded).toContain(id);
    expect(encoded).toContain('Ayşe');
    // A second pass changes nothing.
    doc.transact(() => (n = stripDocTitles(doc)));
    expect(n).toBe(0);
  });

  it('titledElements finds what a client update gave a title: a new block, a changed label, a button template', () => {
    const doc = new Y.Doc();
    writeBlocks(doc, [ref('subpage', 'a', 'p-1', ''), para('b', 'x')], 'replace');
    const found: string[][] = [];
    doc.on('afterTransaction', (tr: Y.Transaction) => found.push(titledElements(doc, tr).map((e) => e.nodeName)));
    const group = doc.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement;
    const sub = (group.get(0) as Y.XmlElement).get(0) as Y.XmlElement;
    doc.transact(() => sub.setAttribute('label', SECRET));
    doc.transact(() => {
      const c = new Y.XmlElement('blockContainer');
      const link = new Y.XmlElement('pageLink');
      link.setAttribute('pageId', 'p-2');
      link.setAttribute('label', SECRET);
      c.insert(0, [link]);
      group.insert(group.length, [c]);
    });
    doc.transact(() => ((group.get(1) as Y.XmlElement).get(0) as Y.XmlElement).insert(0, [new Y.XmlText('yazı')]));
    expect(found).toEqual([['subpage'], ['pageLink'], []]);
  });

  it('fillRefTitles and fillMarkdownTitles give a reader the titles of the pages they see, nothing else', () => {
    const blocks = [ref('subpage', 'a', 'p-1', ''), ref('pageLink', 'b', 'p-2', ''), para('c', 'x', [pageMention('p-3', '')])];
    const titles = new Map([['p-1', 'Bir [1]'], ['p-3', 'Üç']]);
    const filled = fillRefTitles(blocks, (id) => titles.get(id));
    expect(filled[0]!.props.label).toBe('Bir [1]');
    expect(filled[1]!.props.label).toBe('');
    expect(JSON.stringify(filled[2])).toContain('Üç');
    const md = blocksToMarkdown(blocks);
    const ids = new Map([['11111111-1111-4111-8111-111111111111', 'Bir [1]']]);
    const md2 = blocksToMarkdown([ref('subpage', 'a', '11111111-1111-4111-8111-111111111111', ''), ref('pageLink', 'b', '22222222-2222-4222-8222-222222222222', '')]);
    expect(fillMarkdownTitles(md2, (id) => ids.get(id))).toBe('<page id="11111111-1111-4111-8111-111111111111">Bir \\[1\\]</page>\n<page-link id="22222222-2222-4222-8222-222222222222"></page-link>');
    expect(fillMarkdownTitles(md, () => undefined)).toBe(md);
  });
});
