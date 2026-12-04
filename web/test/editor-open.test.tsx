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
import { stripRefTitles, FRAGMENT, readBlocks, writeBlocks, type Block } from '@ernation/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NodeSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { afterEach, describe, expect, it } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { ALL_BLOCKS as ALL_BLOCKS_WITH_TITLES, BLOCKNOTE_DEFAULT_BLOCKS } from '../../shared/test/fixtures/all-blocks';

// A page body names pages by id only (P5b-R45): what a room's document holds is the fixture without page titles.
const ALL_BLOCKS = stripRefTitles(ALL_BLOCKS_WITH_TITLES);
import { drawMermaid } from '../src/editor/blocks/mermaid';
import { messages } from '../src/i18n';
import { EditorPageContext } from '../src/editor/blocks/page-ref';
import { fitTableToPage, setHeaderColumn, setHeaderRow } from '../src/editor/blocks/table-ops';
import { editorOptions } from '../src/editor/options';
import { BlockMenu } from '../src/editor/BlockMenu';
import { blockSelection, deleteSelectedBlocks } from '../src/editor/selection';

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

type LiveEditor = {
  updateBlock: (id: string, update: unknown) => unknown;
  removeBlocks: (ids: string[]) => unknown;
  undo: () => boolean;
  getBlock: (id: string) => Block | undefined;
  prosemirrorView: EditorView;
};
let current: LiveEditor | null = null;

function Editor({ doc, editable }: { doc: Y.Doc; editable: boolean }) {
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
      <BlockNoteView editor={editor} editable={editable} theme="light" className="ern-editor" />
    </EditorPageContext.Provider>
  );
}

/** Opens `blocks` in the editor as a person with write access; returns the server's state before and after, and the editor's DOM. */
async function openPage(blocks: Block[], { editable = true }: { editable?: boolean } = {}) {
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
  await act(async () => root!.render(<Editor doc={client} editable={editable} />));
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
    for (const type of ['image', 'video', 'audio', 'file', 'pdf']) expect(q(`[data-testid="media-${type}"]`), type).toBe(1);
    // The fixture's PDF is on another site: a link card, not a frame (only this app's files are framed).
    expect(q('.ern-pdf-frame')).toBe(0);
    expect(q('[data-testid="pdf-link"]')).toBe(1);
    expect(q('[data-testid="bookmark-card"]')).toBe(1);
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

// ---- editing (review fixes) ----

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

/** The position of a block's node (its blockContainer) in the editor's document. */
function blockPos(view: EditorView, id: string): number {
  let found = -1;
  view.state.doc.descendants((node, pos) => {
    if (found >= 0) return false;
    if (node.type.name === 'blockContainer' && node.attrs.id === id) found = pos;
    return found < 0;
  });
  if (found < 0) throw new Error(`no block ${id}`);
  return found;
}

/** Types `text` at the start of the first textblock under `pos` whose text starts with `starts`, as a person would. */
async function typeAt(view: EditorView, id: string, starts: string, text: string) {
  const at = blockPos(view, id);
  const container = view.state.doc.nodeAt(at)!;
  let target = -1;
  container.descendants((node, pos) => {
    if (target >= 0) return false;
    if (node.isTextblock && node.textContent.startsWith(starts)) target = at + 1 + pos + 1;
    return true;
  });
  if (target < 0) throw new Error(`no text "${starts}" in ${id}`);
  await act(async () => view.dispatch(view.state.tr.insertText(text, target)));
}

/** In a block list (deep), prepends `text` to the first text run of the matching inline content. */
function prepend(blocks: Block[], id: string, starts: string, text: string): Block[] {
  const visit = (content: unknown): boolean => {
    if (!Array.isArray(content)) return false;
    const run = content.find((c: { type: string }) => c.type === 'text') as { text: string } | undefined;
    if (run && run.text.startsWith(starts)) {
      run.text = text + run.text;
      return true;
    }
    return false;
  };
  const walk = (list: Block[]): boolean =>
    list.some((b) => {
      if (b.id === id) {
        if (b.content && !Array.isArray(b.content)) return b.content.rows.some((r) => r.cells.some((c) => visit(c.content)));
        if (visit(b.content)) return true;
      }
      return walk(b.children);
    });
  const out = clone(blocks);
  if (!walk(out)) throw new Error(`fixture has no "${starts}" in ${id}`);
  return out;
}

const JS_CODE: Block = { id: 'codejs', type: 'codeBlock', props: { language: 'js', wrap: false, caption: '' }, content: [{ type: 'text', text: 'let a = 1;', styles: {} }], children: [] };

describe('undo (Task 7)', () => {
  it('⌘Z undoes this person’s edit once the editor is mounted, and leaves another person’s edit', async () => {
    const blocks = [
      { id: 'a', type: 'paragraph', props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' }, content: [{ type: 'text', text: 'Bir', styles: {} }], children: [] },
      { id: 'b', type: 'paragraph', props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' }, content: [{ type: 'text', text: 'İki', styles: {} }], children: [] },
    ] as unknown as Block[];
    const { server } = await openPage(blocks, { editable: false });
    // Editable once the room synced (PageEditor): the view is set up again.
    const doc = (current!.prosemirrorView.state.plugins.find((p) => (p as unknown as { key: string }).key.startsWith('y-sync'))!.getState(current!.prosemirrorView.state) as { doc: Y.Doc }).doc;
    await act(async () => root!.render(<Editor doc={doc} editable />));
    await settle();
    await act(async () => void current!.updateBlock('a', { content: 'Bir yazdım' }));
    await settle();
    // Another person types meanwhile (an update from the room).
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(server));
    other.on('update', (u: Uint8Array) => Y.applyUpdate(server, u));
    const client = (current!.prosemirrorView.state.plugins.find((p) => (p as unknown as { key: string }).key.startsWith('y-sync'))!.getState(current!.prosemirrorView.state) as { doc: Y.Doc }).doc;
    server.on('update', (u: Uint8Array, origin: unknown) => origin !== 'client' && Y.applyUpdate(client, u, 'room'));
    other.transact(() => writeBlocks(other, [blocks[0]!, { ...blocks[1]!, content: [{ type: 'text', text: 'İki o yazdı', styles: {} }] } as Block].slice(1), 'append'));
    await settle();
    let undone = false;
    await act(async () => void (undone = current!.undo()));
    await settle();
    expect(undone).toBe(true);
    const texts = readBlocks(server).map((b) => (b.content as { text: string }[] | undefined)?.map((c) => c.text).join('') ?? '');
    expect(texts[0]).toBe('Bir');
    expect(texts).toContain('İki o yazdı');
  });
});

describe('undo after a reconfigure (Task 7 fix round 1)', () => {
  it('⌘Z still works after the plugin list changed at run time (plugin views recreated)', async () => {
    const blocks = [
      { id: 'a', type: 'paragraph', props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' }, content: [{ type: 'text', text: 'Bir', styles: {} }], children: [] },
    ] as unknown as Block[];
    const { server } = await openPage(blocks);
    const view = current!.prosemirrorView;
    // A new plugin array: ProseMirror destroys and recreates every plugin view.
    await act(async () => view.updateState(view.state.reconfigure({ plugins: [...view.state.plugins] })));
    await settle();
    await act(async () => void current!.updateBlock('a', { content: 'Bir yazdım' }));
    await settle();
    let undone = false;
    await act(async () => void (undone = current!.undo()));
    await settle();
    expect(undone).toBe(true);
    expect((readBlocks(server)[0]!.content as { text: string }[]).map((c) => c.text).join('')).toBe('Bir');
  });
});

describe('block menu (Task 7 fix round 1)', () => {
  it('a block deleted while its menu is open (a collaborator) leaves the menu empty, not a crash', async () => {
    const blocks = [
      { id: 'a', type: 'paragraph', props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' }, content: [{ type: 'text', text: 'Bir', styles: {} }], children: [] },
      { id: 'b', type: 'paragraph', props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' }, content: [{ type: 'text', text: 'İki', styles: {} }], children: [] },
    ] as unknown as Block[];
    await openPage(blocks);
    const menuHost = document.createElement('div');
    document.body.append(menuHost);
    const menuRoot = createRoot(menuHost);
    const draw = (tick: number) => (
      <BlockMenu key="m" editor={current as never} blockId="a" anchor={new DOMRect(10, 10 + tick, 0, 0)} onClose={() => {}} />
    );
    await act(async () => menuRoot.render(draw(0)));
    expect(document.querySelector('.ern-block-menu')).not.toBeNull();
    await act(async () => void current!.removeBlocks(['a']));
    await act(async () => menuRoot.render(draw(1)));
    expect(document.querySelector('.ern-block-menu')).toBeNull();
    await act(async () => menuRoot.unmount());
    menuHost.remove();
  });
});

describe('block selection delete (Task 7 fix round 1)', () => {
  const p = (id: string, text: string, children: Block[] = []) =>
    ({ id, type: 'paragraph', props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' }, content: [{ type: 'text', text, styles: {} }], children }) as unknown as Block;

  /** The positions just before and after the block containers with these ids. */
  function span(view: EditorView, ids: string[]): [number, number] {
    let from = -1;
    let to = -1;
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === 'blockContainer' && ids.includes(node.attrs.id as string)) {
        if (from < 0) from = pos;
        to = pos + node.nodeSize;
      }
    });
    return [from, to];
  }

  it('deleting every child of a nested block removes its child group, no empty line is left', async () => {
    const { server } = await openPage([p('parent', 'Üst', [p('c1', 'Bir'), p('c2', 'İki')]), p('next', 'Sonraki')]);
    const view = current!.prosemirrorView;
    const [from, to] = span(view, ['c1', 'c2']);
    await act(async () => {
      view.dispatch(view.state.tr.setSelection(blockSelection(view.state.doc, from, to)));
      deleteSelectedBlocks(view);
    });
    await settle();
    const after = readBlocks(server);
    expect(after.map((b) => b.id)).toEqual(['parent', 'next']);
    expect(after[0]!.children).toEqual([]);
  });

  it('deleting every block of the page leaves one empty line', async () => {
    const { server } = await openPage([p('a', 'Bir'), p('b', 'İki')]);
    const view = current!.prosemirrorView;
    const [from, to] = span(view, ['a', 'b']);
    await act(async () => {
      view.dispatch(view.state.tr.setSelection(blockSelection(view.state.doc, from, to)));
      deleteSelectedBlocks(view);
    });
    await settle();
    const after = readBlocks(server);
    expect(after).toHaveLength(1);
    expect(after[0]!.type).toBe('paragraph');
    expect(after[0]!.content ?? []).toEqual([]);
  });
});

describe('editing our blocks', () => {
  it.each([
    ['inline text of a callout', 'co1', 'Dikkat'],
    ['a block nested in a callout', 'co1c', 'Ayrıntı'],
    ['a cell spanning two columns', 'tbl-rich', 'Birleşik'],
    ['a cell spanning two rows', 'tbl-rich', 'Uzun'],
    ['a block in a column', 'col2p', 'Sağ'],
    ['a toggle heading', 'h3', 'Açılır'],
    ['a block inside a toggle heading', 'h3c', 'Gizli'],
    ['a numbered item with a start', 'n1', 'Üçten'],
    ['a numbered item continuing after a start', 'n2', 'Dört'],
    ['a code block in a language the picker does not list (js)', 'codejs', 'let'],
  ])('typing in %s changes that text only (props, spans and cells stay)', async (_name, id, starts) => {
    const blocks = [...ALL_BLOCKS, JS_CODE];
    const { server } = await openPage(blocks);
    await typeAt(current!.prosemirrorView, id, starts, 'Yeni ');
    await settle();
    expect(readBlocks(server)).toEqual(prepend(blocks, id, starts, 'Yeni '));
  });

  it('table header and width changes leave a cell edit made meanwhile in place', async () => {
    const { server } = await openPage(ALL_BLOCKS);
    const view = current!.prosemirrorView;
    // Someone types in a cell after the menu read the table.
    const stale = current!.getBlock('tbl-rich');
    await typeAt(view, 'tbl-rich', 'Uzun', 'Arada ');
    await act(async () => {
      fitTableToPage(current as never, 'tbl-rich');
      setHeaderRow(current as never, 'tbl-rich', false);
      setHeaderColumn(current as never, 'tbl-rich', false);
    });
    await settle();
    expect(stale).toBeDefined();
    const expected = prepend(ALL_BLOCKS, 'tbl-rich', 'Uzun', 'Arada ');
    const table = expected.find((b) => b.id === 'tbl-rich')!;
    table.content = { ...(table.content as object), columnWidths: [null, null, null], headerRows: undefined, headerCols: undefined } as Block['content'];
    expect(clone(readBlocks(server))).toEqual(clone(expected));
    // And back on.
    await act(async () => {
      setHeaderRow(current as never, 'tbl-rich', true);
      setHeaderColumn(current as never, 'tbl-rich', true);
    });
    await settle();
    const on = readBlocks(server).find((b) => b.id === 'tbl-rich')!.content as { headerRows?: number; headerCols?: number };
    expect([on.headerRows, on.headerCols]).toEqual([1, 1]);
  });

  it('Enter on a selected equation opens its source; the keyboard alone edits it', async () => {
    const { server, dom } = await openPage(ALL_BLOCKS);
    const view = current!.prosemirrorView;
    await act(async () => view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, blockPos(view, 'eq') + 1))));
    await act(async () => {
      view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    const source = document.querySelector<HTMLTextAreaElement>('.ern-source-popup textarea');
    expect(source?.value).toBe('\\int_0^1 x^2\\,dx\n= \\frac{1}{3}');
    // Enter opened the popup and did nothing else to the page.
    expect(readBlocks(server)).toEqual(ALL_BLOCKS);
    // The preview itself is in the tab order and opens with Enter or Space too, named with its math.
    const preview = dom.querySelector<HTMLElement>('[data-testid="equation"]')!;
    expect(preview.tabIndex).toBe(0);
    expect(preview.getAttribute('role')).toBe('button');
    expect(preview.getAttribute('aria-label')).toBe(`${messages().editor.equationEdit}: \\int_0^1 x^2\\,dx\n= \\frac{1}{3}`);
    expect(dom.querySelector('[data-testid="mermaid"]')!.getAttribute('tabindex')).toBe('0');
  });

  it('the inline equation’s preview follows the source while typing; the page changes when the popup closes', async () => {
    const { server, dom } = await openPage(ALL_BLOCKS);
    const inline = dom.querySelector<HTMLElement>('[data-testid="inline-equation"]')!;
    await act(async () => inline.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    const source = document.querySelector<HTMLTextAreaElement>('.ern-source-popup textarea')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(source, '\\frac{1}{');
      source.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(dom.querySelector('[data-testid="inline-equation"] [data-testid="equation-error"]')?.textContent).toContain('\\frac{1}{');
    expect(readBlocks(server)).toEqual(ALL_BLOCKS);
    await act(async () => source.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })));
    await settle();
    const p = readBlocks(server).find((b) => b.id === 'p-styles')!;
    expect((p.content as { type: string; props?: { latex: string } }[]).find((c) => c.type === 'inlineEquation')?.props).toEqual({ latex: '\\frac{1}{' });
  });

  it('read-only: an equation is no button and opens nothing; the code block’s "copied" is announced politely', async () => {
    const { dom } = await openPage(ALL_BLOCKS, { editable: false });
    const preview = dom.querySelector<HTMLElement>('[data-testid="equation"]')!;
    expect(preview.getAttribute('role')).toBeNull();
    expect(preview.hasAttribute('tabindex')).toBe(false);
    await act(async () => preview.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(document.querySelector('.ern-source-popup')).toBeNull();
    expect(dom.querySelector('.ern-code-bar [aria-live="polite"]')).not.toBeNull();
  });

  it('a diagram render that a newer source replaced is skipped', async () => {
    expect(await drawMermaid('graph TD\n  A --> B', 'light', () => false)).toEqual({ skipped: true });
  });

  it.each([
    ['equation', '[data-testid="equation"]'],
    ['diagram', '[data-testid="mermaid"]'],
    ['inline equation', '[data-testid="inline-equation"]'],
  ])('"Tamam" closes the %s source popup (its click does not reopen it)', async (_name, selector) => {
    const { dom } = await openPage(ALL_BLOCKS);
    const preview = dom.querySelector<HTMLElement>(selector)!;
    await act(async () => preview.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    const done = document.querySelector<HTMLButtonElement>('.ern-source-popup .ern-source-done');
    expect(done).not.toBeNull();
    await act(async () => done!.click());
    await settle();
    expect(document.querySelector('.ern-source-popup')).toBeNull();
    expect(preview.hasAttribute('data-open')).toBe(false);
  });
});

