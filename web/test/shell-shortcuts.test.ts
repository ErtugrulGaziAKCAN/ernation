// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { shortcutFor, type KeyLike } from '../src/editor/shortcuts';
import { ignoresRepeat, modalOpen, shellShortcut, type ShellAction } from '../src/shell/shortcuts';

// The shell's own keys (Plan 3 Task 11): copy the page link, find in page, back and forward,
// the parent page, a new private page and the light/dark switch. ⌘ on a Mac, Ctrl elsewhere.
// Zoom stays the browser's (or the desktop View menu's); ⌘P and ⌘K belong to search (Plan 6).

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

  it('leaves zoom, search and the editor’s own keys alone', () => {
    for (const k of [
      { key: '=', code: 'Equal' },
      { key: '-', code: 'Minus' },
      { key: '0', code: 'Digit0' },
      { key: 'p', code: 'KeyP' },
      { key: 'k', code: 'KeyK' },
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
    for (const action of ['newPage', 'back', 'forward', 'parent'] as const) {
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
