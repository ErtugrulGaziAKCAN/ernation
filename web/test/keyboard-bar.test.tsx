// @vitest-environment jsdom
import './jsdom-editor-env';
import { BlockNoteEditor } from '@blocknote/core';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { TextSelection } from 'prosemirror-state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../src/i18n';
import { stubMedia } from './media-stub';

// The formatting bar above the on-screen keyboard (Plan "mobile web", Task 2.2): the same actions
// as the selection toolbar, but always at hand while the text has the focus, and never taking the
// focus (pointerdown is cancelled so the keyboard stays up).

vi.mock('../src/api', () => ({ api: {} }));
vi.mock('../src/ui/toast', () => ({ toast: vi.fn() }));
const { KeyboardBar } = await import('../src/editor/KeyboardBar');
const { editorSchema } = await import('../src/editor/schema');
const { setEditorHost } = await import('../src/editor/actions');

let restore: ReturnType<typeof stubMedia>;
let root: Root;
let host: HTMLElement;
let editorHost: HTMLElement;
let editor: BlockNoteEditor<any, any, any>;

const para = (id: string, text: string) => ({ id, type: 'paragraph', content: [{ type: 'text', text, styles: {} }] });

function mount(opts: { comments?: boolean } = {}) {
  editor = BlockNoteEditor.create({ schema: editorSchema });
  editorHost = document.body.appendChild(document.createElement('div'));
  editor.mount(editorHost);
  editor.replaceBlocks(editor.document, [para('a', 'ilk'), para('b', 'ikinci')] as never);
  const noop = () => {};
  setEditorHost(editor as never, {
    pageId: 'p',
    openMove: noop,
    openPageLink: noop,
    openLinkedView: noop,
    openBlockMenu: noop,
    openDatePicker: noop,
    openToolbarMenu: noop,
    openPastedUrl: noop,
    ...(opts.comments ? { comments: { can: () => true, onSelection: vi.fn(), onBlock: noop, react: noop } } : {}),
  } as never);
  act(() => root.render(<KeyboardBar editor={editor as never} />));
}

/** Puts the focus "in the text" the way the browser reports it. */
const focusText = () => act(() => void editor.domElement!.dispatchEvent(new FocusEvent('focusin', { bubbles: true })));
/** Selects the text of `word` (a range inside one block), as a drag over it would. */
function selectText(word: string) {
  const view = editor.prosemirrorView!;
  let from = -1;
  view.state.doc.descendants((node, pos) => {
    const i = node.isText ? node.text!.indexOf(word) : -1;
    if (i >= 0 && from < 0) from = pos + i;
  });
  act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, from + word.length))));
}
const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);

beforeEach(() => {
  setLocale('tr');
  restore = stubMedia({ phone: true, touch: true });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  editor?.unmount();
  editor?._tiptapEditor.destroy();
  editorHost?.remove();
  restore();
});

describe('KeyboardBar', () => {
  it('shows while the text has the focus and Bitti hides it', () => {
    mount();
    expect(host.querySelector('[role="toolbar"]')).toBeNull();
    focusText();
    expect(host.querySelector('[role="toolbar"]')).not.toBeNull();
    const blur = vi.spyOn(document.activeElement as HTMLElement, 'blur');
    act(() => button('Bitti')!.click());
    expect(blur).toHaveBeenCalled();
    act(() => void editor.domElement!.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null })));
    expect(host.querySelector('[role="toolbar"]')).toBeNull();
  });

  it('Bold toggles the style on the selection and keeps focus in the editor', () => {
    mount();
    focusText();
    selectText('ilk');
    const bold = button('Kalın')!;
    // Pointer down is cancelled: a tap on the bar does not take the focus (and the keyboard) from the text.
    const down = new MouseEvent('pointerdown', { bubbles: true, cancelable: true });
    bold.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    act(() => bold.click());
    expect(editor.getActiveStyles().bold).toBe(true);
    expect(button('Kalın')!.getAttribute('aria-pressed')).toBe('true');
    act(() => button('Kalın')!.click());
    expect(editor.getActiveStyles().bold).toBeFalsy();
  });

  it('Indent is disabled on the first block and works on the second', () => {
    mount();
    focusText();
    act(() => editor.setTextCursorPosition('a'));
    expect(button('Girintile')!.disabled).toBe(true);
    expect(button('Girintiyi azalt')!.disabled).toBe(true);
    act(() => editor.setTextCursorPosition('b'));
    expect(button('Girintile')!.disabled).toBe(false);
    act(() => button('Girintile')!.click());
    expect(editor.document[0]!.children.map((c) => c.id)).toEqual(['b']);
    expect(button('Girintiyi azalt')!.disabled).toBe(false);
  });

  it('Comment is absent for a reader who cannot comment, present when a text range is selected', () => {
    mount();
    focusText();
    selectText('ilk');
    expect(button('Yorum')).toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    editor.unmount();
    editor._tiptapEditor.destroy();
    editorHost.remove();
    mount({ comments: true });
    focusText();
    selectText('ilk');
    expect(button('Yorum')).not.toBeNull();
  });

  it('nothing renders at desktop width', () => {
    restore.set({ phone: false, touch: false });
    mount();
    focusText();
    expect(host.innerHTML).toBe('');
  });
});
