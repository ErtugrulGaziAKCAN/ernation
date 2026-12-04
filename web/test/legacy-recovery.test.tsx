// @vitest-environment jsdom
// Old device copies (P6-R80): a copy Plan 5's editor wrote is never merged into the room. When its
// page is marked unsynced it is kept, read-only, for recovery: a notice on the page opens a view that
// renders it from its own Y.Doc (never connected to the room), with selectable text, and "Sil" deletes
// it with the mark. Here the old copy holds what an old tab does to content it saw before the copies had
// versions: the parent of a commented block deleted, and a commented paragraph turned into a heading.
// The room, opened afterwards in the real editor (with comments, as PageEditor opens it), keeps the
// comments and the button.
import './jsdom-editor-env';
import { BlockNoteView } from '@blocknote/mantine';
import { useCreateBlockNote } from '@blocknote/react';
import { COMMENT_MARK_ATTRS, commentMarkKey, FRAGMENT, readBlocks, writeBlocks, type Block } from '@ernation/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { ErnThreadStore, ErnThreadStoreAuth } from '../src/comments/thread-store';
import { EditorPageContext } from '../src/editor/blocks/page-ref';
import { LegacyCopyView } from '../src/editor/LegacyCopyView';
import { checkLegacyCopies, setLegacyCopyIo, type LegacyCopyIo } from '../src/editor/live-rooms';
import { editorOptions } from '../src/editor/options';
import { recoveryCopyOf, setUnsyncedOwner } from '../src/page/unsynced';

const UID = 'u-eski';
const PAGE = 'p-eski';
const LEGACY = `ern-page-${UID}-${PAGE}`;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  setLegacyCopyIo(null);
});
beforeEach(() => {
  localStorage.clear();
  setUnsyncedOwner(UID);
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 20)));
};
const text = (t: string) => ({ type: 'text', text: t, styles: {} });
const block = (id: string, type: string, t: string, children: Block[] = [], props: Record<string, unknown> = {}) =>
  ({ id, type, props, content: [text(t)], children }) as unknown as Block;
const button = { id: 'dugme', type: 'button', props: { name: 'Ekle', icon: '', position: 'below', blocks: '[]' }, children: [] } as unknown as Block;

function container(doc: Y.Doc, id: string): Y.XmlElement {
  let found: Y.XmlElement | null = null;
  const walk = (el: Y.XmlFragment | Y.XmlElement) => {
    for (const c of el.toArray()) {
      if (!(c instanceof Y.XmlElement)) continue;
      if (c.nodeName === 'blockContainer' && c.getAttribute('id') === id) found = c;
      walk(c);
    }
  };
  walk(doc.getXmlFragment(FRAGMENT));
  return found!;
}
const textIn = (el: Y.XmlElement) => (el.toArray()[0] as Y.XmlElement).toArray().find((x): x is Y.XmlText => x instanceof Y.XmlText)!;
/** The comment keys on the text of block `id`. */
const commentsOn = (doc: Y.Doc, id: string) =>
  (textIn(container(doc, id)).toDelta() as { attributes?: Record<string, unknown> }[]).flatMap((d) => Object.keys(d.attributes ?? {})).filter((k) => k.startsWith('comment--'));
const clone = (from: Y.Doc) => {
  const d = new Y.Doc();
  Y.applyUpdate(d, Y.encodeStateAsUpdate(from));
  return d;
};

/** The room after the deploy: a parent with a commented child, a commented paragraph, a button. */
function roomDoc(): Y.Doc {
  const room = new Y.Doc();
  writeBlocks(room, [block('ebeveyn', 'paragraph', 'Ebeveyn', [block('cocuk', 'paragraph', 'Çocuk metni')]), block('z', 'paragraph', 'Z cümlesi'), button], 'replace');
  textIn(container(room, 'cocuk')).format(0, 5, { [commentMarkKey('t1')]: COMMENT_MARK_ATTRS('t1') });
  textIn(container(room, 'z')).format(0, 1, { [commentMarkKey('t2')]: COMMENT_MARK_ATTRS('t2') });
  return room;
}

/** What an old tab leaves in its copy: the parent block deleted, Z turned into a heading, a line typed. */
function oldCopy(room: Y.Doc): Uint8Array[] {
  const old = clone(room);
  const parent = container(old, 'ebeveyn');
  old.transact((tr) => parent._item!.delete(tr));
  const z = container(old, 'z');
  old.transact(() => {
    const heading = new Y.XmlElement('heading');
    heading.setAttribute('level', 2 as never);
    const t = new Y.XmlText();
    t.insert(0, 'Z cümlesi');
    heading.insert(0, [t]);
    z.delete(0, 1);
    z.insert(0, [heading]);
  });
  writeBlocks(old, [block('yeni', 'paragraph', 'Eski sekmeden satır')], 'append');
  return [Y.encodeStateAsUpdate(old)];
}

function fakeIo(copies: Record<string, Uint8Array[]>) {
  const calls = { read: [] as string[], removed: [] as string[] };
  const io: LegacyCopyIo = {
    existing: async (names) => names.filter((n) => n in copies),
    read: async (name) => (calls.read.push(name), copies[name] ?? []),
    remove: async (name) => void (calls.removed.push(name), delete copies[name]),
    exclusive: async (_n, fn) => (await fn(), true),
  };
  setLegacyCopyIo(io);
  return calls;
}

const noApi = new Proxy({}, { get: () => async () => ({}) }) as never;

function Editor({ doc }: { doc: Y.Doc }) {
  const threadStore = new ErnThreadStore(PAGE, doc.getMap('threads'), new ErnThreadStoreAuth('u1', 'editor'), noApi);
  const editor = useCreateBlockNote(
    editorOptions({
      locale: 'tr',
      label: 'Sayfa içeriği',
      reducedMotion: true,
      provider: { awareness: new Awareness(doc) } as never,
      fragment: doc.getXmlFragment(FRAGMENT),
      user: { name: 'Deneme Kişi', color: 'blue' },
      comments: { threadStore, resolveUsers: async () => [] },
    }),
    [],
  );
  return (
    <EditorPageContext.Provider value={PAGE}>
      <BlockNoteView editor={editor} editable theme="light" className="ern-editor" />
    </EditorPageContext.Provider>
  );
}

/** Opens the room's document in the real editor; whatever the editor writes reaches the room. */
async function openInEditor(room: Y.Doc) {
  const client = new Y.Doc();
  Y.applyUpdate(client, Y.encodeStateAsUpdate(room), 'room');
  client.on('update', (u: Uint8Array, origin: unknown) => {
    if (origin !== 'room') Y.applyUpdate(room, u, 'client');
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Editor doc={client} />));
  await settle();
  return host;
}

describe('old device copies are kept for recovery, never merged (P6-R80)', () => {
  it('a marked page with an old copy that deleted a commented block and turned a commented paragraph into a heading: the room and the real editor keep the comments and the button', async () => {
    const room = roomDoc();
    const before = Y.encodeStateAsUpdate(room);
    const copy = oldCopy(room);
    // The probe works: merged as it is, the copy breaks the commented blocks.
    const naive = clone(room);
    Y.applyUpdate(naive, copy[0]!);
    expect(JSON.stringify(readBlocks(naive))).not.toContain('Çocuk metni');

    localStorage.setItem(`ern.unsynced.${UID}`, JSON.stringify([PAGE]));
    const calls = fakeIo({ [LEGACY]: copy });
    await checkLegacyCopies(UID, PAGE, true);
    expect(calls.read).toEqual([]);
    expect(calls.removed).toEqual([]);
    expect(recoveryCopyOf(PAGE)).toBe(LEGACY);
    // The room is untouched, byte for byte.
    expect([...Y.encodeStateAsUpdate(room)]).toEqual([...before]);

    // The real editor opens the room's document: nothing it writes deletes a comment or the button.
    const dom = await openInEditor(room);
    expect(dom.querySelector('[data-content-type="button"]')).not.toBeNull();
    const blocks = JSON.stringify(readBlocks(room));
    for (const t of ['Ebeveyn', 'Çocuk metni', 'Z cümlesi']) expect(blocks).toContain(t);
    expect(blocks).toContain('"type":"button"');
    expect(blocks).not.toContain('Eski sekmeden satır');
    expect(commentsOn(room, 'cocuk')).toHaveLength(1);
    expect(commentsOn(room, 'z')).toHaveLength(1);
  });

  it('the recovery view shows the old copy\'s text, selectable, from its own document; "Sil" deletes the copy and the mark', async () => {
    const room = roomDoc();
    const roomBefore = Y.encodeStateAsUpdate(room);
    localStorage.setItem(`ern.unsynced.${UID}`, JSON.stringify([PAGE]));
    const calls = fakeIo({ [LEGACY]: oldCopy(room) });
    await checkLegacyCopies(UID, PAGE, true);
    let closed = false;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<LegacyCopyView pageId={PAGE} name={LEGACY} onClose={() => (closed = true)} />));
    await settle();
    const view = document.querySelector<HTMLElement>('[data-testid="legacy-copy-text"]')!;
    expect(view).not.toBeNull();
    expect(view.textContent).toContain('Eski sekmeden satır');
    expect(view.textContent).toContain('Z cümlesi');
    expect(getComputedStyle(view).userSelect).not.toBe('none');
    expect(calls.read).toEqual([LEGACY]);
    // Reading it changed nothing in the room.
    expect([...Y.encodeStateAsUpdate(room)]).toEqual([...roomBefore]);
    const del = document.querySelector<HTMLButtonElement>('[data-testid="legacy-copy-delete"]')!;
    expect(['Sil', 'Delete']).toContain(del.textContent);
    await act(async () => del.click());
    await settle();
    expect(calls.removed).toEqual([LEGACY]);
    expect(recoveryCopyOf(PAGE)).toBeNull();
    expect(JSON.parse(localStorage.getItem(`ern.unsynced.${UID}`) ?? '[]')).not.toContain(PAGE);
    expect(closed).toBe(true);
  });
});
