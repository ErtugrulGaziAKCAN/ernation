import { messages } from '../i18n';
import { toast } from './toast';

// Keys typed while something the user asked for opens: Home's "Yeni sayfa" (its title takes the
// focus once the page is made) or a database table's "Yeni" (its new row's title cell). The server
// answers in a few hundred milliseconds and people type on at once, as Notion lets them. Until the
// field opens, those keys must not reach what still has the focus: the button pressed (Enter would
// press it again) or the page body around an inline database (the letters would land in the page).
// (Plan 6 Task 13; fix round 1, P6-R71.)
//
// The keyboard goes to an off-screen textarea (the proxy), focused in the same handler as the
// press, so the browser itself writes into it: IME composition, dead keys, AltGr and Option
// characters, dictation, all as they would land in the field. When the field takes the focus the
// proxy's text (newlines out) is put there as typing would put it (its input events fire, so it is
// saved as typed); an Enter typed meanwhile is recorded instead of pressed, nothing after it is
// kept, and it is sent to the field after the text (a title then leaves for the body, a cell
// commits). There is one owner at a time: a second press while the first one waits takes over what
// was typed, so the text is handed over exactly once. A press on a button meanwhile leaves typing in
// the proxy; another field (a search, a dialog, a menu) taking the focus first gets nothing (the
// user moved on) and the text waits for the target. If the target never
// comes (the caller's stop, or STOP_AFTER_MS) the focus goes back where it was and a notice shows
// the text, so it is never lost silently; a failed request says so itself (`stop('failed')`).

export const STOP_AFTER_MS = 10_000;

export type TypeAhead = {
  /** Ends it, if it still owns the keyboard: the text is not handed over (a notice shows it unless `failed`). */
  stop(reason?: 'failed'): void;
};

type Owner = {
  target: (el: HTMLElement) => boolean;
  /** Text typed so far that left the proxy (another field took the focus meanwhile). */
  kept: string;
  /** An Enter was typed: it is sent to the target after the text. */
  enter: boolean;
  /** What had the focus before the first press (it gets it back when nothing is handed over). */
  previous: Element | null;
  timer: ReturnType<typeof setTimeout>;
};

let owner: Owner | null = null;
let proxy: HTMLTextAreaElement | null = null;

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
    el.setRangeText(text, at, el.selectionEnd ?? at, 'end');
  } else {
    el.append(document.createTextNode(text));
  }
  el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
}

const clean = (text: string) => text.replace(/[\r\n]+/g, '');

/** The proxy's text, taken out of it (it leaves the page). */
function takeProxy(): string {
  const p = proxy;
  proxy = null;
  if (!p) return '';
  p.removeEventListener('keydown', onProxyKey);
  p.remove();
  return p.value;
}

function makeProxy(): HTMLTextAreaElement {
  const p = document.createElement('textarea');
  p.className = 'type-ahead-proxy';
  p.setAttribute('aria-label', messages().typeAhead.label);
  p.setAttribute('autocomplete', 'off');
  p.setAttribute('autocapitalize', 'off');
  p.spellcheck = false;
  p.tabIndex = -1;
  // Off the visible page but focusable, and laid out (an IME places its candidates by it).
  Object.assign(p.style, { position: 'fixed', left: '0', bottom: '0', width: '1px', height: '1px', padding: '0', border: '0', opacity: '0', resize: 'none', pointerEvents: 'none', zIndex: '-1' });
  p.addEventListener('keydown', onProxyKey);
  document.body.append(p);
  return p;
}

function onProxyKey(e: KeyboardEvent) {
  const o = owner;
  const p = proxy;
  if (!o || !p || e.target !== p) return;
  if (e.key !== 'Enter' || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
  // Recorded, not pressed (it would press the button again or split the line); nothing after it is kept.
  e.preventDefault();
  o.enter = true;
  p.readOnly = true;
}

function onFocusIn(e: FocusEvent) {
  const o = owner;
  const el = e.target;
  if (!o || !(el instanceof HTMLElement) || el === proxy) return;
  if (o.target(el)) return handOver(o, el);
  if (!proxy) return;
  // A press on a button or row (the same "Yeni sayfa" again, a sidebar row): typing still goes on
  // into the proxy, which takes the focus back once that press is done.
  if (!isTextField(el) && !el.closest('[aria-modal="true"], [data-layer]')) {
    setTimeout(() => {
      if (owner === o && proxy && document.activeElement === el) proxy.focus({ preventScroll: true });
    });
    return;
  }
  // Another field (a search, a dialog, a menu) took the focus: the user moved on, and nothing goes
  // there. What was typed waits for the target.
  o.kept += takeProxy();
}

/** A field typing goes into: a text input, a textarea, a select, or editable content. */
function isTextField(el: HTMLElement): boolean {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true;
  if (el instanceof HTMLInputElement) return !['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'file', 'image'].includes(el.type);
  const editable = el.closest('[contenteditable]');
  return !!editable && editable.getAttribute('contenteditable') !== 'false';
}

function handOver(o: Owner, el: HTMLElement) {
  finish(o);
  // After the proxy's blur has committed any composition, and after the field's own focus handlers
  // (a cell puts its caret at the end).
  queueMicrotask(() => {
    const text = clean(o.kept + takeProxy());
    if (document.activeElement !== el) return;
    insertTyped(el, text);
    if (o.enter) el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
  });
}

function finish(o: Owner) {
  if (owner !== o) return;
  owner = null;
  clearTimeout(o.timer);
  window.removeEventListener('focusin', onFocusIn, true);
}

/**
 * Starts keeping what is typed until a field `target` accepts takes the focus. Called in the
 * handler of the press itself (the proxy takes the focus in that user gesture).
 */
export function startTypeAhead(opts: { target: (el: HTMLElement) => boolean }): TypeAhead {
  const before = owner;
  const me: Owner = {
    target: opts.target,
    kept: before?.kept ?? '',
    enter: before?.enter ?? false,
    previous: before ? before.previous : document.activeElement,
    timer: setTimeout(() => stop(), STOP_AFTER_MS),
  };
  if (before) finish(before);
  owner = me;
  window.addEventListener('focusin', onFocusIn, true);
  if (!proxy) proxy = makeProxy();
  if (me.enter) proxy.readOnly = true;
  if (document.activeElement !== proxy) proxy.focus({ preventScroll: true });

  function stop(reason?: 'failed') {
    if (owner !== me) return;
    finish(me);
    const hadFocus = !!proxy && document.activeElement === proxy;
    const text = clean(me.kept + takeProxy());
    const back = me.previous;
    if (hadFocus && back instanceof HTMLElement && back.isConnected && back !== document.body) back.focus({ preventScroll: true });
    if (text && reason !== 'failed') toast(messages().typeAhead.lost(text));
  }
  return { stop };
}
