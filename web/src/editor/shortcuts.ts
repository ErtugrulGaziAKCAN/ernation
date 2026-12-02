// The editor's own keyboard shortcuts (parity 2.7, 2.8), as a pure mapping from a key event to
// a command; editor-keys.ts runs the command on the live editor. Block types are ⌘⌥ + 0–9 on a
// Mac and Ctrl+Shift + 0–9 elsewhere (Notion's chords); the other commands use ⌘ on a Mac and
// Ctrl elsewhere. Digits and letters are read from the physical key (`code`) when the typed
// character is not the plain one, because ⌥ on a Mac keyboard types "¡" for 1. BlockNote keeps
// what it already does well: ⌘B/I/U/E, ⌘⇧S, Tab, Shift+Tab, ⌘⇧↑/↓, Shift+Enter, ⌘A, ⌘Z.

/** The parts of a keyboard event the mapping reads (Task 11's shell shortcuts take the same shape). */
export type KeyLike = { key: string; code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean };

export type Platform = 'mac' | 'other';

/** The block types of ⌘⌥0–9 / Ctrl+Shift+0–9, in digit order. */
export const BLOCK_TYPE_KEYS = ['paragraph', 'heading1', 'heading2', 'heading3', 'todo', 'bullet', 'numbered', 'toggle', 'code', 'page'] as const;
export type BlockTypeKey = (typeof BLOCK_TYPE_KEYS)[number];

export type EditorShortcut =
  | { kind: 'blockType'; block: BlockTypeKey }
  | { kind: 'duplicate' } // ⌘D (in a table cell selection: fill down)
  | { kind: 'fillRight' } // ⌘R in a table cell selection (web only: the desktop menu reloads on ⌘R)
  | { kind: 'blockMenu' } // ⌘/
  | { kind: 'toggleOrCheck' } // ⌘Enter
  | { kind: 'toggleAll' } // ⌘⌥T
  | { kind: 'reapplyColor' } // ⌘⇧H
  | { kind: 'inlineEquation' } // ⌘⇧E
  | { kind: 'copyBlockLink' } // ⌥⇧L
  | { kind: 'moveTo' } // ⌘⇧P
  | { kind: 'pastePlain' } // ⌘⇧V
  | { kind: 'link' } // ⌘K on selected text (else the shell's search, linkTakesKey)
  | { kind: 'comment' } // ⌘⇧M on text selected inside one block (Plan 6 Task 4)
  | { kind: 'selectBlock' }; // Esc

/** "mac" for Apple platforms (⌘ is the command key), else "other". */
export function platformOf(platform: string | undefined): Platform {
  return /mac|iphone|ipad|ipod/i.test(platform ?? '') ? 'mac' : 'other';
}

/** The digit of a digit key, from the physical key when a modifier changed the character. */
function digitOf(e: KeyLike): number | null {
  const m = /^Digit(\d)$/.exec(e.code);
  if (m) return Number(m[1]);
  return /^\d$/.test(e.key) ? Number(e.key) : null;
}

/** The lower-case letter of a letter key: the typed one when it is plain a–z, else the physical key. */
export function letterOf(e: KeyLike): string | null {
  if (/^[a-zA-Z]$/.test(e.key)) return e.key.toLowerCase();
  const m = /^Key([A-Z])$/.exec(e.code);
  return m ? m[1]!.toLowerCase() : null;
}

/** The editor command for a key event, or null when it is not one of ours. */
export function shortcutFor(e: KeyLike, platform: Platform): EditorShortcut | null {
  const mod = platform === 'mac' ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  const letter = letterOf(e);

  // Block types: ⌘⌥ + digit on a Mac, Ctrl+Shift + digit elsewhere.
  const digit = digitOf(e);
  if (digit !== null && mod) {
    const chord = platform === 'mac' ? e.altKey && !e.shiftKey : e.shiftKey && !e.altKey;
    if (chord) return { kind: 'blockType', block: BLOCK_TYPE_KEYS[digit]! };
  }

  if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) return { kind: 'selectBlock' };
  // ⌥⇧L (no ⌘/Ctrl) on every platform.
  if (letter === 'l' && e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey) return { kind: 'copyBlockLink' };
  if (!mod) return null;

  // ⌘/ (a Turkish keyboard types "/" with Shift+7, so Shift is allowed).
  if ((e.key === '/' || (e.code === 'Slash' && !e.shiftKey)) && !e.altKey) return { kind: 'blockMenu' };
  if (e.key === 'Enter' && !e.altKey && !e.shiftKey) return { kind: 'toggleOrCheck' };
  if (letter === 't' && e.altKey && !e.shiftKey) return { kind: 'toggleAll' };
  if (e.altKey) return null;
  if (e.shiftKey) {
    if (letter === 'h') return { kind: 'reapplyColor' };
    if (letter === 'e') return { kind: 'inlineEquation' };
    if (letter === 'p') return { kind: 'moveTo' };
    if (letter === 'v') return { kind: 'pastePlain' };
    if (letter === 'm') return { kind: 'comment' };
    return null;
  }
  if (letter === 'd') return { kind: 'duplicate' };
  if (letter === 'k') return { kind: 'link' };
  if (letter === 'r') return { kind: 'fillRight' };
  return null;
}

/**
 * True when ⌘K is the editor's link key: an editable page with a non-empty text selection (a block
 * selection is not text). The editor's listener runs first (capture, on the text) and then stops the
 * key, so the link box opens and the quick find does not; otherwise the key goes on to the shell,
 * where ⌘K opens the search (F38).
 */
export const linkTakesKey = (s: { editable: boolean; empty: boolean; blockSelection: boolean }): boolean => s.editable && !s.empty && !s.blockSelection;

/** A shortcut as shown in menus: "⌘D" on a Mac, "Ctrl+D" elsewhere. */
export function shortcutLabel(platform: Platform, keys: { mod?: boolean; alt?: boolean; shift?: boolean; key: string }): string {
  if (platform === 'mac') return `${keys.alt ? '⌥' : ''}${keys.shift ? '⇧' : ''}${keys.mod ? '⌘' : ''}${keys.key}`;
  return [keys.mod ? 'Ctrl' : null, keys.alt ? 'Alt' : null, keys.shift ? 'Shift' : null, keys.key].filter(Boolean).join('+');
}

/** This browser's platform, read the way ProseMirror and BlockNote read it (navigator.platform), so ⌘ means the same key everywhere. */
/**
 * True when a key repeat (the key held down) of `cmd` must do nothing (it is still kept from the
 * browser): ⌘D duplicates once per press (P4-R83 I3), as a subpage block's copy is a server write.
 */
export const ignoresHeldKey = (cmd: EditorShortcut, e: { repeat?: boolean }): boolean => !!e.repeat && cmd.kind === 'duplicate';

export const currentPlatform = (): Platform => platformOf(typeof navigator === 'undefined' ? undefined : navigator.platform);
