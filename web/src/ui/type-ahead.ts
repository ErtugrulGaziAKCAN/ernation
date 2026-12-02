import { messages } from '../i18n';
import { toast } from './toast';

// Keys typed while something the user asked for opens: Home's "Yeni sayfa" (its title takes the
// focus once the page is made) or a database table's "Yeni" (its new row's title cell). The server
// answers in a few hundred milliseconds and people type on at once, as Notion lets them. Until the
// field opens, those keys must not reach what still has the focus: the button pressed (Enter would
// press it again) or the page body around an inline database (the letters would land in the page).
// (Plan 6 Task 13; fix rounds 1 and 2, P6-R71 and its re-review.)
//
// The keyboard goes to an invisible textarea (the proxy) at the pressed control, 16 px type (no iOS
// zoom), focused in the same handler as the press, so the browser itself writes into it: IME
// composition (its candidates show by the control), dead keys, AltGr and Option characters,
// dictation, all as they would land in the field. When the field takes the focus the proxy's text
// (newlines out) is put there as typing would put it (its input events fire, so it is saved as
// typed); an Enter typed meanwhile is recorded instead of pressed and sent to the field after the
// text (a title then leaves for the body, a cell commits). There is one owner at a time, the press
// made last: it takes over what was typed, so the text is handed over exactly once, to the field
// that press opens. A pointer press on a button meanwhile leaves typing in the proxy; the keyboard
// moving on (Tab) or another field taking the focus (a search, a dialog, a menu) leaves the focus
// there, nothing goes there, and the text waits for the target. Nothing typed is lost silently: text
// the target cannot take (typed after the Enter, or the target gone before the hand-over), or a
// target that never comes (the caller's stop, or STOP_AFTER_MS), shows a notice with it, and the
// focus goes back where it was; a failed request says so itself (`stop('failed')`).

export const STOP_AFTER_MS = 10_000;
/** A focus this soon after a pointer press came from it (a click), not from the keyboard. */
const POINTER_MS = 800;

export type TypeAhead = {
  /** Ends it, if it still owns the keyboard: the text is not handed over (a notice shows it unless `failed`). */
  stop(reason?: 'failed'): void;
};

type Owner = {
  target: (el: HTMLElement) => boolean;
  /** Text typed so far that left the proxy (another field took the focus meanwhile). */
  kept: string;
  /** An Enter was typed after this many characters: it is sent to the target after them. */
  enterAt: number | null;
  /** What had the focus before the first press (it gets it back when nothing is handed over). */
  previous: Element | null;
  timer: ReturnType<typeof setTimeout>;
};

let owner: Owner | null = null;
let proxy: HTMLTextAreaElement | null = null;
/** The last pointer press (where, on what, when): the proxy goes there, and a focus on what it pressed right after it is a click's. */
let press: { x: number; y: number; on: EventTarget | null; at: number } | null = null;
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', (e) => void (press = { x: e.clientX, y: e.clientY, on: e.target, at: Date.now() }), { capture: true, passive: true });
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
    el.setRangeText(text, at, el.selectionEnd ?? at, 'end');
  } else {
    el.append(document.createTextNode(text));
  }
  el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
}

const clean = (text: string) => text.replace(/[\r\n]+/g, '');
const lost = (text: string) => {
  const t = clean(text);
  if (t) toast(messages().typeAhead.lost(t));
};

/** The proxy's text, taken out of it (it leaves the page). */
function takeProxy(): string {
  const p = proxy;
  proxy = null;
  if (!p) return '';
  p.removeEventListener('keydown', onProxyKey);
  p.remove();
  return p.value;
}

/** Where the proxy goes: the pointer press that started it, else the focused control, else a corner. */
function placeOf(): { left: string; top: string } {
  if (press && Date.now() - press.at < POINTER_MS) return { left: `${Math.round(press.x)}px`, top: `${Math.round(press.y)}px` };
  const el = document.activeElement;
  if (el instanceof HTMLElement && el !== document.body) {
    const r = el.getBoundingClientRect();
    return { left: `${Math.round(r.left)}px`, top: `${Math.round(r.bottom)}px` };
  }
  return { left: '0px', top: `${Math.max(0, innerHeight - 24)}px` };
}

function makeProxy(): HTMLTextAreaElement {
  const p = document.createElement('textarea');
  p.className = 'type-ahead-proxy';
  p.setAttribute('aria-label', messages().typeAhead.label);
  p.setAttribute('autocomplete', 'off');
  p.setAttribute('autocapitalize', 'off');
  p.spellcheck = false;
  p.tabIndex = -1;
  // Invisible but focusable and laid out where the press was (an IME places its candidates by it);
  // 16 px type, so iOS does not zoom the page when it takes the focus.
  Object.assign(p.style, {
    position: 'fixed', ...placeOf(), width: '1px', height: '1px', padding: '0', border: '0', margin: '0',
    fontSize: '16px', lineHeight: '1', opacity: '0', resize: 'none', overflow: 'hidden', pointerEvents: 'none', zIndex: '-1',
  });
  p.addEventListener('keydown', onProxyKey);
  document.body.append(p);
  return p;
}

function onProxyKey(e: KeyboardEvent) {
  const o = owner;
  const p = proxy;
  if (!o || !p || e.target !== p) return;
  if (e.key !== 'Enter' || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
  // Recorded, not pressed (it would press the button again or split the line).
  e.preventDefault();
  if (o.enterAt === null) o.enterAt = o.kept.length + p.value.length;
}

function onFocusIn(e: FocusEvent) {
  const o = owner;
  const el = e.target;
  if (!o || !(el instanceof HTMLElement) || el === proxy) return;
  if (o.target(el)) return handOver(o, el);
  if (!proxy) return;
  // A pointer press on a button or row (the same "Yeni sayfa" again, a "Yeni" in a database block):
  // typing goes on into the proxy, which takes the focus back once that press is done.
  // Only a focus on what was pressed (or holds it, an icon in a button) is the click's; a Tab soon
  // after a press elsewhere is still the keyboard (P6-R71 re-review 2, R1).
  const clicked = !!press && Date.now() - press.at < POINTER_MS && press.on instanceof Node && (el === press.on || el.contains(press.on));
  if (clicked && !isTextField(el) && !el.closest('[aria-modal="true"], [data-layer]')) {
    setTimeout(() => {
      if (owner === o && proxy && document.activeElement === el) proxy.focus({ preventScroll: true });
    });
    return;
  }
  // The keyboard moved on (Tab), or another field (a search, a dialog, a menu) took the focus: the
  // focus stays there and nothing goes there. What was typed waits for the target.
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
    const all = o.kept + takeProxy();
    const at = o.enterAt ?? all.length;
    const text = all.slice(0, at);
    const after = all.slice(at);
    // The field lost the focus before it got the text (another field, a closed view): say so.
    if (document.activeElement !== el) return lost(all);
    insertTyped(el, clean(text));
    if (o.enterAt !== null) el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    // What followed the Enter has no field to go to (the title or cell has finished): it is shown.
    lost(after);
  });
}

/**
 * A mouse press on a control (the same "Yeni sayfa" again, a "Yeni" in a database block) while the
 * proxy has the focus: the press still clicks, but the focus stays in the proxy, so no key typed
 * right after it reaches the control. (The focus-back in onFocusIn covers browsers where it moved.)
 */
function onMouseDown(e: MouseEvent) {
  const el = e.target;
  if (!owner || !proxy || document.activeElement !== proxy || !(el instanceof Element)) return;
  const control = el.closest('button, [role="button"], [role="treeitem"], [role="tab"], a[href]');
  if (!(control instanceof HTMLElement) || isTextField(control) || control.closest('[aria-modal="true"], [data-layer]')) return;
  e.preventDefault();
}

function finish(o: Owner) {
  if (owner !== o) return;
  owner = null;
  clearTimeout(o.timer);
  window.removeEventListener('focusin', onFocusIn, true);
  window.removeEventListener('mousedown', onMouseDown, true);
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
    enterAt: before?.enterAt ?? null,
    previous: before ? before.previous : document.activeElement,
    timer: setTimeout(() => stop(), STOP_AFTER_MS),
  };
  if (before) finish(before);
  owner = me;
  window.addEventListener('focusin', onFocusIn, true);
  window.addEventListener('mousedown', onMouseDown, true);
  if (!proxy) proxy = makeProxy();
  if (document.activeElement !== proxy) proxy.focus({ preventScroll: true });

  function stop(reason?: 'failed') {
    if (owner !== me) return;
    finish(me);
    const hadFocus = !!proxy && document.activeElement === proxy;
    const text = me.kept + takeProxy();
    const back = me.previous;
    if (hadFocus && back instanceof HTMLElement && back.isConnected && back !== document.body) back.focus({ preventScroll: true });
    if (reason !== 'failed') lost(text);
  }
  return { stop };
}
