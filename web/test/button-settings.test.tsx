// @vitest-environment jsdom
// Closing a button's settings with nothing changed writes nothing, even when a collaborator saved the
// button meanwhile (Plan 6 Task 11, review I1): two real editors on two Yjs docs that sync both ways.
import './jsdom-editor-env';
import { BlockNoteView } from '@blocknote/mantine';
import { useCreateBlockNote } from '@blocknote/react';
import { FRAGMENT, writeBlocks, type Block } from '@ernation/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { setEditorHost, type AnyEditor } from '../src/editor/actions';
import { openButtonSettings } from '../src/editor/blocks/button';
import { EditorPageContext } from '../src/editor/blocks/page-ref';
import { editorOptions } from '../src/editor/options';

const roots: { root: Root; host: HTMLElement }[] = [];
afterEach(async () => {
  for (const { root, host } of roots.splice(0)) {
    await act(async () => root.unmount());
    host.remove();
  }
});

const settle = async () => {
  for (let i = 0; i < 6; i++) await act(async () => new Promise((r) => setTimeout(r, 20)));
};

const COLORS = { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' } as const;
const button: Block = { id: 'btn', type: 'button', props: { name: 'Eski ad', icon: '📝', position: 'below', blocks: '[]' }, children: [] };
const para: Block = { id: 'p', type: 'paragraph', props: { ...COLORS }, content: [{ type: 'text', text: 'Satır', styles: {} }], children: [] };

let handle: AnyEditor | null = null;
function Live({ doc, onEditor }: { doc: Y.Doc; onEditor: (e: AnyEditor) => void }) {
  const editor = useCreateBlockNote(
    editorOptions({
      locale: 'tr',
      label: 'Sayfa içeriği',
      reducedMotion: true,
      provider: { awareness: new Awareness(doc) } as never,
      fragment: doc.getXmlFragment(FRAGMENT),
      user: { name: 'Kişi', color: 'blue' },
    }),
    [],
  );
  onEditor(editor as unknown as AnyEditor);
  return (
    <EditorPageContext.Provider value="p-1">
      <BlockNoteView editor={editor} editable theme="light" className="ern-editor" />
    </EditorPageContext.Provider>
  );
}

async function mount(doc: Y.Doc): Promise<AnyEditor> {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push({ root, host });
  await act(async () => root.render(<Live doc={doc} onEditor={(e) => (handle = e)} />));
  await settle();
  return handle!;
}

describe('the settings of a button block', () => {
  it('closing with nothing changed writes nothing, even when a collaborator saved the button meanwhile', async () => {
    const server = new Y.Doc();
    writeBlocks(server, [para, button], 'replace');
    const a = new Y.Doc();
    const b = new Y.Doc();
    Y.applyUpdate(a, Y.encodeStateAsUpdate(server));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(server));
    // The two clients see each other's writes, as the room would carry them.
    a.on('update', (u: Uint8Array, origin: unknown) => origin !== 'peer' && Y.applyUpdate(b, u, 'peer'));
    b.on('update', (u: Uint8Array, origin: unknown) => origin !== 'peer' && Y.applyUpdate(a, u, 'peer'));
    const editorA = await mount(a);
    const editorB = await mount(b);
    setEditorHost(editorA, { pageId: 'p-1' } as never);

    openButtonSettings(editorA, 'btn');
    await settle();
    const settings = document.querySelector('[data-testid="button-settings"]');
    expect(settings).not.toBeNull();

    // B saves a new name, icon and position while A's settings are open.
    await act(async () => editorB.updateBlock('btn', { props: { name: 'B adı', icon: '🚀', position: 'above' } } as never));
    await settle();
    expect(editorA.getBlock('btn')?.props).toMatchObject({ name: 'B adı', icon: '🚀', position: 'above' });

    const before = Y.encodeStateAsUpdate(a);
    // A closes without a change ("Bitti").
    await act(async () => (document.querySelector('[data-testid="button-done"]') as HTMLElement).click());
    await settle();
    expect(document.querySelector('[data-testid="button-settings"]')).toBeNull();
    for (const editor of [editorA, editorB]) expect(editor.getBlock('btn')?.props).toMatchObject({ name: 'B adı', icon: '🚀', position: 'above' });
    // Nothing was written to A's document.
    expect(Y.encodeStateAsUpdate(a)).toEqual(before);
  });

  it('a change made in the settings is written (name typed, "Bitti") and the icon and position stay', async () => {
    const doc = new Y.Doc();
    writeBlocks(doc, [para, button], 'replace');
    const editor = await mount(doc);
    setEditorHost(editor, { pageId: 'p-1' } as never);
    openButtonSettings(editor, 'btn');
    await settle();
    const input = document.querySelector('[data-testid="button-settings"] input.text-input') as HTMLInputElement;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      set.call(input, 'Yeni ad');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => (document.querySelector('[data-testid="button-done"]') as HTMLElement).click());
    await settle();
    expect(editor.getBlock('btn')?.props).toMatchObject({ name: 'Yeni ad', icon: '📝', position: 'below' });
  });
});
