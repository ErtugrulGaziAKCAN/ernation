import { letterOf, type KeyLike, type Platform } from '../editor/shortcuts';

// The shell's own keys (Plan 3 Task 11), as a pure mapping from a key event to an action;
// Shell.tsx runs the action. ⌘ on a Mac, Ctrl elsewhere, like the editor's keys (none of these
// is an editor key, web/test/shell-shortcuts.test.ts checks it, except ⌘K: the editor's link key
// takes it first while text is selected and stops it there, F38). Zoom stays the browser's or the
// desktop View menu's. The desktop app's menu claims none of these keys (desktop/src/menu.js), so
// they reach the page there too; ⌘N reaches only the desktop app (the browser keeps it for a new
// window). ⌘P and ⌘K are kept from the browser (print, its own search box).

export type ShellAction =
  | 'copyLink' // ⌘L: the page's link to the clipboard
  | 'find' // ⌘F: find in page
  | 'back' // ⌘[
  | 'forward' // ⌘]
  | 'parent' // ⌘⇧U: the parent page
  | 'newPage' // ⌘N: a new private page at the top
  | 'toggleTheme' // ⌘⇧L: light ↔ dark
  | 'search'; // ⌘P and ⌘K: opens or closes the quick find (Plan 6 Task 2)

/** The shell action of a key event, or null when it is not one of ours. */
export function shellShortcut(e: KeyLike, platform: Platform): ShellAction | null {
  const mod = platform === 'mac' ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!mod) return null;
  // "[" and "]": the typed character, or the physical key under another layout. ⌥ only counts on a
  // Mac (⌘⌥8 types "[" on a Turkish Mac keyboard). Elsewhere Ctrl+Alt is AltGr, which types "[" and
  // "]" on Turkish-Q, German and many other layouts: that is typing, never a shortcut.
  if (e.altKey && platform !== 'mac') return null;
  if (!e.shiftKey && (e.key === '[' || (e.code === 'BracketLeft' && !e.altKey))) return 'back';
  if (!e.shiftKey && (e.key === ']' || (e.code === 'BracketRight' && !e.altKey))) return 'forward';
  if (e.altKey) return null;
  const letter = letterOf(e);
  if (e.shiftKey) {
    if (letter === 'u') return 'parent';
    if (letter === 'l') return 'toggleTheme';
    return null;
  }
  if (letter === 'l') return 'copyLink';
  if (letter === 'f') return 'find';
  if (letter === 'n') return 'newPage';
  if (letter === 'p' || letter === 'k') return 'search';
  return null;
}

/** Actions a held key does not repeat: one page per press of ⌘N, one step per ⌘[ / ⌘] / ⌘⇧U, one toggle of the search per ⌘K. */
const ONCE = new Set<ShellAction>(['newPage', 'back', 'forward', 'parent', 'search']);

/** True when a key repeat of `action` (the key held down) must do nothing (it is still kept from the browser). */
export const ignoresRepeat = (action: ShellAction, e: { repeat?: boolean }): boolean => !!e.repeat && ONCE.has(action);

/**
 * True while a modal dialog (Ayarlar, a teamspace window, a confirmation) is open: the shell's keys
 * then do nothing and are left to the browser, so the page behind the dialog neither navigates nor
 * takes the focus out of it.
 */
export const modalOpen = (doc: Document): boolean => !!doc.querySelector('[aria-modal="true"]');

/**
 * True when the quick find may not open now (fix round 2, N1): a modal is on screen that does not
 * allow it (`data-search-over`: the center peek, Ayarlar, the teamspace windows and the search
 * itself), such as a confirmation, the formula or row-layout editor or the image viewer, or the
 * version history is open (`data-search-blocks`). A pick would leave the page and drop their work.
 */
export const searchBlocked = (doc: Document): boolean => !!doc.querySelector('[aria-modal="true"]:not([data-search-over]), [data-search-blocks]');

/**
 * True when a modal dialog keeps `action` from running. ⌘P / ⌘K open the quick find over the page,
 * the center peek, Ayarlar and the teamspace windows (a later layer, so one Escape closes it alone)
 * and nowhere else (searchBlocked); Shell keeps them from the browser either way (F38).
 */
export const modalBlocks = (action: ShellAction, doc: Document): boolean => (action === 'search' ? searchBlocked(doc) : modalOpen(doc));
