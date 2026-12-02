// Keys typed while something the user asked for opens: Home's "Yeni sayfa" (its title takes the
// focus once the page is made) or an inline database's "Yeni" (its new row's title cell). The
// server answers in a few hundred milliseconds, and people type on at once, as Notion lets them.
// Until the field opens, those keys must not reach what still has the focus: the button pressed
// (Enter would make a second page) or the page body around an inline database (the letters would
// land in the page). They are kept here and the field starts with them (Plan 6 Task 13).
//
// What is kept: printable keys (no ⌘/Ctrl/Alt chord: shortcuts go on), Backspace on what is kept,
// and text inserted without key events (dictation). Enter is swallowed. When the target takes the
// focus the text goes into it as typing would (its input events fire, so it is saved as typed);
// when another field takes the focus first, the user moved on and the text goes there. It ends
// by itself after STOP_AFTER_MS, so a request that never answers never holds the keyboard.

export const STOP_AFTER_MS = 10_000;

export type TypeAhead = {
  /** What is kept so far (not yet handed over). */
  text(): string;
  /** Ends it: keys go where the focus is again; what was kept is not handed to any field. */
  stop(): void;
};

/** A field typing goes into: a text input, a textarea, or editable content. */
export function isTextField(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el instanceof HTMLTextAreaElement) return !el.readOnly && !el.disabled;
  if (el instanceof HTMLInputElement) {
    const textLike = ['text', 'search', 'email', 'url', 'tel', 'number', 'password', ''].includes(el.type);
    return textLike && !el.readOnly && !el.disabled;
  }
  const editable = el.closest('[contenteditable]');
  const value = editable?.getAttribute('contenteditable');
  return !!editable && value !== 'false';
}

/** Puts `text` at the caret of `el` as typing would: input events fire, so its handlers save it. */
export function insertTyped(el: HTMLElement, text: string): void {
  if (!text) return;
  // The browser's own insert: undoable, fires beforeinput and input like typing.
  if (typeof document.execCommand === 'function' && document.activeElement === el) {
    try {
      if (document.execCommand('insertText', false, text)) return;
    } catch {
      // fall through
    }
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const at = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? at;
    el.setRangeText(text, at, end, 'end');
  } else {
    el.append(document.createTextNode(text));
  }
  el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
}

/**
 * Starts keeping what is typed until a field `target` accepts takes the focus (it then gets the
 * text), another text field takes it, `stop()` is called or STOP_AFTER_MS pass.
 */
export function startTypeAhead(opts: { target: (el: HTMLElement) => boolean }): TypeAhead {
  let kept = '';
  let done = false;
  const onKey = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.key === 'Process' || e.key === 'Dead') return;
    if (e.key === 'Backspace') kept = kept.slice(0, -1);
    else if (e.key === 'Enter') {
      // Swallowed: it would press the button again or split the line around the database.
    } else if (e.key.length === 1) kept += e.key;
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const onBeforeInput = (e: InputEvent) => {
    if (e.inputType !== 'insertText' || !e.data || e.isComposing) return;
    kept += e.data;
    e.preventDefault();
    e.stopPropagation();
  };
  const onFocus = (e: FocusEvent) => {
    const el = e.target;
    if (!(el instanceof HTMLElement)) return;
    const mine = opts.target(el);
    if (!mine && !isTextField(el)) return;
    const text = kept;
    kept = '';
    end();
    // After the field's own focus handlers (a cell puts its caret at the end).
    queueMicrotask(() => {
      if (document.activeElement === el) insertTyped(el, text);
    });
  };
  const timer = setTimeout(() => end(), STOP_AFTER_MS);
  function end() {
    if (done) return;
    done = true;
    clearTimeout(timer);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('beforeinput', onBeforeInput, true);
    window.removeEventListener('focusin', onFocus, true);
  }
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('beforeinput', onBeforeInput, true);
  window.addEventListener('focusin', onFocus, true);
  return {
    text: () => kept,
    stop: end,
  };
}
