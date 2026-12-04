// @vitest-environment jsdom
import './jsdom-editor-env';
import { BlockNoteView } from '@blocknote/mantine';
import { useCreateBlockNote } from '@blocknote/react';
import { FRAGMENT, writeBlocks } from '@ernation/shared';
import { TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { setEditorHost } from '../src/editor/actions';
import { editorOptions } from '../src/editor/options';
import { linkTakesKey, shortcutFor, type KeyLike } from '../src/editor/shortcuts';
import { peekStepOver } from '../src/database/peek/peek-nav';
import { ignoresRepeat, modalBlocks, modalOpen, searchBlocked, shellShortcut, type ShellAction } from '../src/shell/shortcuts';

// The shell's own keys (Plan 3 Task 11): copy the page link, find in page, back and forward,
// the parent page, a new private page and the light/dark switch. ⌘ on a Mac, Ctrl elsewhere.
// Zoom stays the browser's (or the desktop View menu's); ⌘P and ⌘K open search (Plan 6 Task 2, F38).

const key = (k: Partial<KeyLike> & { key: string }): KeyLike => ({ code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...k });
const onMac = (k: Partial<KeyLike> & { key: string }) => key({ ...k, metaKey: true });
const onOther = (k: Partial<KeyLike> & { key: string }) => key({ ...k, ctrlKey: true });

const MAPPINGS: [string, Partial<KeyLike> & { key: string }, ShellAction][] = [
  ['⌘L', { key: 'l', code: 'KeyL' }, 'copyLink'],
  ['⌘F', { key: 'f', code: 'KeyF' }, 'find'],
  ['⌘[', { key: '[', code: 'BracketLeft' }, 'back'],
  ['⌘]', { key: ']', code: 'BracketRight' }, 'forward'],
  ['⌘⇧U', { key: 'U', code: 'KeyU', shiftKey: true }, 'parent'],
  ['⌘N', { key: 'n', code: 'KeyN' }, 'newPage'],
  ['⌘⇧L', { key: 'L', code: 'KeyL', shiftKey: true }, 'toggleTheme'],
];

describe('shell shortcuts', () => {
  it.each(MAPPINGS)('%s on mac (⌘) and on other platforms (Ctrl)', (_name, k, action) => {
    expect(shellShortcut(onMac(k), 'mac')).toBe(action);
    expect(shellShortcut(onOther(k), 'other')).toBe(action);
    // The other platform's modifier is not the command key.
    expect(shellShortcut(onOther(k), 'mac')).toBeNull();
    expect(shellShortcut(onMac(k), 'other')).toBeNull();
    // Without the command key the keys are typing.
    expect(shellShortcut(key(k), 'mac')).toBeNull();
    expect(shellShortcut(key(k), 'other')).toBeNull();
  });

  it('reads letters from the physical key when a layout changes the character', () => {
    // A Turkish Mac keyboard types "ğ" and "ü" on the keys of "[" and "]".
    expect(shellShortcut(onMac({ key: 'ğ', code: 'BracketLeft' }), 'mac')).toBe('back');
    expect(shellShortcut(onMac({ key: 'ü', code: 'BracketRight' }), 'mac')).toBe('forward');
    // "[" typed with ⌥8 there.
    expect(shellShortcut(onMac({ key: '[', code: 'Digit8', altKey: true }), 'mac')).toBe('back');
    // Caps Lock or another script: the physical key still says L.
    expect(shellShortcut(onMac({ key: 'L', code: 'KeyL' }), 'mac')).toBe('copyLink');
    expect(shellShortcut(onOther({ key: 'д', code: 'KeyL' }), 'other')).toBe('copyLink');
  });

  it('extra modifiers make other chords, not these', () => {
    expect(shellShortcut(onMac({ key: 'l', code: 'KeyL', altKey: true }), 'mac')).toBeNull();
    expect(shellShortcut(onMac({ key: 'f', code: 'KeyF', shiftKey: true }), 'mac')).toBeNull();
    expect(shellShortcut(onMac({ key: 'u', code: 'KeyU' }), 'mac')).toBeNull(); // ⌘U is underline
    expect(shellShortcut(onMac({ key: 'N', code: 'KeyN', shiftKey: true }), 'mac')).toBeNull();
    expect(shellShortcut(onMac({ key: 'l', code: 'KeyL', ctrlKey: true }), 'mac')).toBeNull();
  });

  it('⌘P and ⌘K map to search', () => {
    for (const k of [{ key: 'p', code: 'KeyP' }, { key: 'k', code: 'KeyK' }, { key: 'K', code: 'KeyK' }, { key: 'л', code: 'KeyK' }]) {
      expect(shellShortcut(onMac(k), 'mac'), k.key).toBe('search');
      expect(shellShortcut(onOther(k), 'other'), k.key).toBe('search');
      expect(shellShortcut(onOther(k), 'mac')).toBeNull();
      expect(shellShortcut(onMac(k), 'other')).toBeNull();
      expect(shellShortcut(key(k), 'mac')).toBeNull();
    }
    // ⌘⇧P stays the editor's "Taşı"; ⌘⇧K and ⌘⇧J are the peek's (Plan 5); ⌥ and AltGr chords type.
    expect(shellShortcut(onMac({ key: 'P', code: 'KeyP', shiftKey: true }), 'mac')).toBeNull();
    expect(shortcutFor(onMac({ key: 'P', code: 'KeyP', shiftKey: true }), 'mac')).toEqual({ kind: 'moveTo' });
    expect(shellShortcut(onMac({ key: 'K', code: 'KeyK', shiftKey: true }), 'mac')).toBeNull();
    expect(shellShortcut(onMac({ key: 'k', code: 'KeyK', altKey: true }), 'mac')).toBeNull();
    expect(shellShortcut(key({ key: 'k', code: 'KeyK', ctrlKey: true, altKey: true }), 'other')).toBeNull();
    // ⌘P is no editor key; a held ⌘K toggles the search once.
    expect(shortcutFor(onMac({ key: 'p', code: 'KeyP' }), 'mac')).toBeNull();
    expect(ignoresRepeat('search', { repeat: true })).toBe(true);
  });

  it('⌘K is not a shell key when the editor’s link takes it', () => {
    const k = { key: 'k', code: 'KeyK' };
    // The same key is the editor's link and the shell's search: which one runs is the editor's to say.
    expect(shortcutFor(onMac(k), 'mac')).toEqual({ kind: 'link' });
    expect(shellShortcut(onMac(k), 'mac')).toBe('search');
    expect(linkTakesKey({ editable: true, empty: false, blockSelection: false })).toBe(true);
    for (const s of [
      { editable: true, empty: true, blockSelection: false }, // a caret
      { editable: true, empty: false, blockSelection: true }, // selected blocks
      { editable: false, empty: false, blockSelection: false }, // a page the reader cannot edit
    ]) expect(linkTakesKey(s), JSON.stringify(s)).toBe(false);

  });

  it('a modal on screen turns the shell keys off; ⌘P / ⌘K open the search only over the peek, Ayarlar and the teamspace windows (fix round 1 I2, fix round 2 N1)', () => {
    const modal = (label: string, searchOver: boolean) =>
      `<div data-layer=""><div role="dialog" aria-modal="true" aria-label="${label}"${searchOver ? ' data-search-over=""' : ''}></div></div>`;
    // Ayarlar, a teamspace window, the center peek: the search opens over them; every other key is off.
    for (const label of ['Ayarlar', 'Teamspace ayarları', 'Önizleme']) {
      document.body.innerHTML = modal(label, true);
      for (const action of ['copyLink', 'find', 'back', 'forward', 'parent', 'newPage', 'toggleTheme'] as const) expect(modalBlocks(action, document), action).toBe(true);
      expect(modalBlocks('search', document), label).toBe(false);
      expect(searchBlocked(document)).toBe(false);
    }
    // A confirmation, the formula or row-layout editor, the image viewer: nothing opens (their work would be dropped).
    for (const label of ['Kalıcı olarak silinsin mi?', 'Formül', 'Satır düzeni', 'Görsel']) {
      document.body.innerHTML = modal(label, false);
      expect(modalBlocks('search', document), label).toBe(true);
    }
    // Also one opened inside an allowed window (Ayarlar' own confirmations).
    document.body.innerHTML = modal('Ayarlar', true) + modal('Davet', false);
    expect(modalBlocks('search', document)).toBe(true);
    // The version history is no modal, but it holds the search off too.
    document.body.innerHTML = '<aside data-search-blocks="" aria-label="Sürüm geçmişi"></aside>';
    expect(modalBlocks('search', document)).toBe(true);
    expect(modalBlocks('copyLink', document)).toBe(false);
    document.body.replaceChildren();
    expect(modalBlocks('copyLink', document)).toBe(false);
    expect(modalBlocks('search', document)).toBe(false);
  });

  it('the peek’s ⌘⇧J / ⌘⇧K step only while no later layer (the search, a menu) is over it (fix round 2, N2)', () => {
    const peekLayer = document.createElement('div');
    peekLayer.setAttribute('data-layer', '');
    document.body.replaceChildren(peekLayer);
    const next = { key: 'J', code: 'KeyJ', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };
    expect(peekStepOver(next, 'mac', peekLayer)).toBe(1);
    expect(peekStepOver({ ...next, key: 'K', code: 'KeyK' }, 'mac', peekLayer)).toBe(-1);
    // The quick find (a later layer) over it: the row behind stays.
    const search = document.createElement('div');
    search.setAttribute('data-layer', '');
    document.body.append(search);
    expect(peekStepOver(next, 'mac', peekLayer)).toBe(0);
    search.remove();
    expect(peekStepOver(next, 'mac', peekLayer)).toBe(1);
    expect(peekStepOver(next, 'mac', null)).toBe(0);
    document.body.replaceChildren();
  });
});

/** The real page editor (editorOptions, so editor-keys.ts's listener) on one paragraph, with a host that records the link box. */
function Editor({ onEditor }: { onEditor: (editor: unknown) => void }) {
  const doc = new Y.Doc();
  writeBlocks(doc, [{ id: 'b1', type: 'paragraph', props: {}, content: [{ type: 'text', text: 'bütçe kararı burada', styles: {} }], children: [] }] as never, 'replace');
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
  onEditor(editor);
  return <BlockNoteView editor={editor} theme="light" />;
}

describe('⌘K in the editor (editor-keys.ts)', () => {
  it('⌘K is not a shell key when the editor’s link takes it', async () => {
    const host = document.createElement('div');
    document.body.replaceChildren(host);
    const root = createRoot(host);
    let editor: { prosemirrorView: EditorView } | null = null;
    await act(async () => root.render(<Editor onEditor={(e) => void (editor = e as typeof editor)} />));
    for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 20)));
    const view = editor!.prosemirrorView;
    const linkBox = vi.fn();
    setEditorHost(editor as never, { openToolbarMenu: linkBox } as never);
    const seen: (ShellAction | null)[] = [];
    // The shell listens on the window, as Shell.tsx does; jsdom is not a Mac, so Ctrl is the command key.
    const shell = (e: KeyboardEvent) => void seen.push(shellShortcut(e, 'other'));
    window.addEventListener('keydown', shell);
    const press = () => view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true, cancelable: true }));
    // Text selected: the editor opens its link box and stops the key there.
    const text = view.state.doc.textContent;
    const at = (needle: string) => {
      let pos = -1;
      view.state.doc.descendants((n, p) => {
        if (pos < 0 && n.isText && n.text!.includes(needle)) pos = p + n.text!.indexOf(needle);
      });
      return pos;
    };
    expect(text).toContain('kararı');
    act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at('kararı'), at('kararı') + 'kararı'.length))));
    press();
    expect(linkBox).toHaveBeenCalledTimes(1);
    expect(linkBox.mock.calls[0]![0]).toMatchObject({ kind: 'link' });
    expect(seen).toEqual([]);
    // A caret (no text selected): the key goes on to the shell's search.
    act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at('burada')))));
    press();
    expect(linkBox).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(['search']);
    window.removeEventListener('keydown', shell);
    setEditorHost(editor as never, null);
    await act(async () => root.unmount());
    host.remove();
  });
});

describe('shell shortcuts, the rest', () => {
  it('leaves zoom and the editor’s own keys alone', () => {
    for (const k of [
      { key: '=', code: 'Equal' },
      { key: '-', code: 'Minus' },
      { key: '0', code: 'Digit0' },
      { key: 'E', code: 'KeyE', shiftKey: true }, // inline equation
      { key: 'd', code: 'KeyD' },
      { key: '/', code: 'Slash' },
    ]) {
      expect(shellShortcut(onMac(k), 'mac'), k.code).toBeNull();
      expect(shellShortcut(onOther(k), 'other'), k.code).toBeNull();
    }
  });

  it('no shell key is also an editor key', () => {
    for (const [name, k] of MAPPINGS) {
      expect(shortcutFor(onMac(k), 'mac'), name).toBeNull();
      expect(shortcutFor(onOther(k), 'other'), name).toBeNull();
    }
    // ⌥⇧L (no ⌘) stays the editor's "copy link to block".
    expect(shellShortcut(key({ key: 'L', code: 'KeyL', altKey: true, shiftKey: true }), 'mac')).toBeNull();
  });

  it('⌘L inside a code block is still copyLink', () => {
    // The key event as the shell's window listener receives it from the caret in a code block.
    const code = document.createElement('code');
    code.textContent = 'const x = 1;';
    const pre = document.createElement('pre');
    pre.append(code);
    document.body.replaceChildren(pre);
    let seen: ShellAction | null = null;
    const listener = (e: KeyboardEvent) => void (seen = shellShortcut(e, 'mac'));
    window.addEventListener('keydown', listener);
    code.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', metaKey: true, bubbles: true }));
    window.removeEventListener('keydown', listener);
    expect(seen).toBe('copyLink');
    expect(shellShortcut(onOther({ key: 'l', code: 'KeyL' }), 'other')).toBe('copyLink');
  });

  it('AltGr (Ctrl+Alt on Windows and Linux) types "[" and "]": never back or forward (fix round 1, 1)', () => {
    // Turkish-Q and German Windows layouts: AltGr+8 is "[", AltGr+9 is "]".
    const altGr = (k: Partial<KeyLike> & { key: string }) => key({ ...k, ctrlKey: true, altKey: true });
    expect(shellShortcut(altGr({ key: '[', code: 'Digit8' }), 'other')).toBeNull();
    expect(shellShortcut(altGr({ key: ']', code: 'Digit9' }), 'other')).toBeNull();
    expect(shellShortcut(altGr({ key: '[', code: 'BracketLeft' }), 'other')).toBeNull();
    expect(shellShortcut(altGr({ key: ']', code: 'BracketRight' }), 'other')).toBeNull();
    // Nor any other shell key with AltGr held (AltGr+L, AltGr+F type characters on some layouts).
    for (const [, k] of MAPPINGS) expect(shellShortcut(altGr(k), 'other')).toBeNull();
    // On a Mac ⌘⌥8 ("[" on a Turkish Mac keyboard) still goes back.
    expect(shellShortcut(onMac({ key: '[', code: 'Digit8', altKey: true }), 'mac')).toBe('back');
  });

  it('a held key does not repeat ⌘N or the navigation keys (fix round 1, 15)', () => {
    for (const action of ['newPage', 'back', 'forward', 'parent', 'search'] as const) {
      expect(ignoresRepeat(action, { repeat: true })).toBe(true);
      expect(ignoresRepeat(action, { repeat: false })).toBe(false);
    }
    for (const action of ['copyLink', 'find', 'toggleTheme'] as const) expect(ignoresRepeat(action, { repeat: true })).toBe(false);
  });

  it('a modal dialog on screen turns the shell keys off (fix round 1, 2)', () => {
    document.body.replaceChildren();
    expect(modalOpen(document)).toBe(false);
    // A popover menu is no modal.
    const menu = document.createElement('div');
    menu.setAttribute('data-layer', '');
    menu.innerHTML = '<div role="menu"></div>';
    document.body.append(menu);
    expect(modalOpen(document)).toBe(false);
    const layer = document.createElement('div');
    layer.setAttribute('data-layer', '');
    layer.innerHTML = '<div role="dialog" aria-modal="true" aria-label="Ayarlar"></div>';
    document.body.append(layer);
    expect(modalOpen(document)).toBe(true);
    document.body.replaceChildren();
  });
});
