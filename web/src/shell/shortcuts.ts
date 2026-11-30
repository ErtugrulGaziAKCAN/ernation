import { letterOf, type KeyLike, type Platform } from '../editor/shortcuts';

// The shell's own keys (Plan 3 Task 11), as a pure mapping from a key event to an action;
// Shell.tsx runs the action. ⌘ on a Mac, Ctrl elsewhere, like the editor's keys (none of these
// is an editor key, web/test/shell-shortcuts.test.ts checks it). Zoom stays the browser's or the
// desktop View menu's; ⌘P and ⌘K belong to search (Plan 6). The desktop app's menu claims none
// of these keys (desktop/src/menu.js), so they reach the page there too; ⌘N reaches only the
// desktop app (the browser keeps it for a new window).

export type ShellAction =
  | 'copyLink' // ⌘L: the page's link to the clipboard
  | 'find' // ⌘F: find in page
  | 'back' // ⌘[
  | 'forward' // ⌘]
  | 'parent' // ⌘⇧U: the parent page
  | 'newPage' // ⌘N: a new private page at the top
  | 'toggleTheme'; // ⌘⇧L: light ↔ dark

/** The shell action of a key event, or null when it is not one of ours. */
export function shellShortcut(e: KeyLike, platform: Platform): ShellAction | null {
  const mod = platform === 'mac' ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!mod) return null;
  // "[" and "]": the typed character (⌥8 on a Turkish Mac keyboard), or the physical key under another layout.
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
  return null;
}
