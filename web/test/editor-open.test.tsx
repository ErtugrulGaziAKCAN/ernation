// @vitest-environment jsdom
// Opening a page must not rewrite it for everyone. The real editor (PageEditor's options:
// every block drawn by React and DOM node views, y-prosemirror bound to the room's document)
// is mounted in jsdom on a copy of a room document holding every block type, prop, style and
// inline type (ALL_BLOCKS). Whatever the editor writes while it opens and draws is sent to the
// "server" document, as the room would receive it: that document must stay byte for byte as
// it was. y-prosemirror deletes every element the editor cannot build, and an editor
// normalising a prop, a column or a table on open would write it back for everyone.
import './jsdom-editor-env';
import { BlockNoteView } from '@blocknote/mantine';
import { useCreateBlockNote } from '@blocknote/react';
import { FRAGMENT, readBlocks, writeBlocks, type Block } from '@ernation/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { ALL_BLOCKS, BLOCKNOTE_DEFAULT_BLOCKS } from '../../shared/test/fixtures/all-blocks';
import { EditorPageContext } from '../src/editor/blocks/page-ref';
import { editorOptions } from '../src/editor/options';

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

type LiveEditor = { updateBlock: (id: string, update: unknown) => unknown };
let current: LiveEditor | null = null;

function Editor({ doc }: { doc: Y.Doc }) {
  const editor = useCreateBlockNote(
    editorOptions({
      locale: 'tr',
      label: 'Sayfa içeriği',
      reducedMotion: true,
      provider: { awareness: new Awareness(doc) } as never,
      fragment: doc.getXmlFragment(FRAGMENT),
      user: { name: 'Deneme Kişi', color: 'blue' },
    }),
    [],
  );
  current = editor as unknown as LiveEditor;
  return (
    <EditorPageContext.Provider value="p-1">
      <BlockNoteView editor={editor} editable theme="light" className="ern-editor" />
    </EditorPageContext.Provider>
  );
}

/** Opens `blocks` in the editor as a person with write access; returns the server's state before and after, and the editor's DOM. */
async function openPage(blocks: Block[]) {
  const server = new Y.Doc();
  writeBlocks(server, blocks, 'replace');
  const before = Y.encodeStateAsUpdate(server);
  const client = new Y.Doc();
  Y.applyUpdate(client, before, 'room');
  // Everything the client writes goes to the room, as the provider would send it.
  client.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'room') Y.applyUpdate(server, update, 'client');
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Editor doc={client} />));
  // React node views, effects and appended transactions settle.
  await settle();
  return { before, after: Y.encodeStateAsUpdate(server), server, dom: host };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 20)));
};

describe('opening a page in the editor', () => {
  it.each([
    ['every block, prop, style and inline type (ALL_BLOCKS)', ALL_BLOCKS],
    ['BlockNote’s own blocks (BLOCKNOTE_DEFAULT_BLOCKS)', BLOCKNOTE_DEFAULT_BLOCKS],
  ])('leaves the room’s document byte for byte as it was: %s', async (_name, blocks) => {
    const { before, after, server } = await openPage(blocks);
    expect(readBlocks(server)).toEqual(blocks);
    expect(after.length).toBe(before.length);
    expect(after.every((byte, i) => byte === before[i])).toBe(true);
  });

  it('draws our blocks, not stand-ins', async () => {
    const { dom } = await openPage(ALL_BLOCKS);
    const q = (sel: string) => dom.querySelectorAll(sel).length;
    expect(q('.ern-callout')).toBe(3);
    expect(q('.ern-equation .katex, .ern-equation [data-testid="equation-error"]')).toBe(1);
    expect(q('.ern-inline-equation .katex')).toBe(1);
    expect(q('[data-testid="mermaid"]')).toBe(1);
    expect(q('.ern-toc-block')).toBe(1);
    expect(q('.ern-breadcrumb-block')).toBe(1);
    expect(q('[data-testid="page-link-block"]')).toBe(1);
    expect(q('[data-testid="subpage-block"]')).toBe(1);
    expect(q('[data-testid="mention"]')).toBe(3);
    expect(q('.ern-code-bar')).toBe(3);
    expect(q('.ern-placeholder')).toBe(2); // PDF and bookmark until Task 9
    // Nested numbered items take letters (depth 2 → roman numerals).
    const markers = [...dom.querySelectorAll('[data-content-type="numberedListItem"]')].map((e) => e.getAttribute('data-marker'));
    expect(markers).toEqual(['i', 'ii', '3', '4', '9']);
  });

  it('a prop changed in our blocks is redrawn in place and reaches the room as that one change', async () => {
    const { server, dom } = await openPage(ALL_BLOCKS);
    await act(async () => {
      current!.updateBlock('code1', { props: { caption: 'Yeni başlık', wrap: false, language: 'python' } });
      current!.updateBlock('eq', { props: { latex: 'x^2' } });
      current!.updateBlock('co2', { props: { icon: '🚀' } });
      current!.updateBlock('mm', { props: { source: 'graph LR\n  X --> Y' } });
    });
    await settle();
    const change: Record<string, Record<string, unknown>> = {
      code1: { caption: 'Yeni başlık', wrap: false, language: 'python' },
      eq: { latex: 'x^2' },
      co2: { icon: '🚀' },
      mm: { source: 'graph LR\n  X --> Y' },
    };
    const expected = ALL_BLOCKS.map((b) => (change[b.id] ? { ...b, props: { ...b.props, ...change[b.id] } } : b));
    expect(readBlocks(server)).toEqual(expected);
    // The code block's own element follows its props.
    const code = dom.querySelector('[data-id="code1"] > .bn-block-content')!;
    expect(code.getAttribute('data-content-type')).toBe('codeBlock');
    expect(code.getAttribute('data-language')).toBe('python');
    expect(code.querySelector('.ern-code-lang')?.textContent).toBe('Python');
    expect((code.querySelector('.ern-code-caption-input') as HTMLInputElement).value).toBe('Yeni başlık');
  });
});
