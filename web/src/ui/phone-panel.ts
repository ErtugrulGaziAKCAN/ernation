import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { tabbables } from './layers';
import { tabWrap } from './menu-keys';

// A panel that is a page-side column on a desktop window and fills the screen on a phone (comments, version
// history): there it is a modal dialog layer (data-layer: the sweep and Escape/outside-press rules treat it
// as one), a <div> because an <aside> may not take role="dialog", and Tab wraps inside it.

/** The attributes of a panel when it is the phone's full-screen dialog; none otherwise. */
export const phonePanelAttrs = (phone: boolean) => (phone ? { 'data-layer': '', role: 'dialog', 'aria-modal': true } : {});

/** The element a panel is drawn as: a div on a phone (it is a dialog there), else an aside. */
export const panelTag = (phone: boolean) => (phone ? 'div' : 'aside') as 'aside';

/** Tab wraps inside `el` (a phone panel); a layer opened from it handles its own keys. */
export function wrapTab(e: ReactKeyboardEvent<HTMLElement>, el: HTMLElement | null): void {
  if (e.key !== 'Tab' || e.defaultPrevented || !el || !el.contains(e.target as Node)) return;
  const controls = tabbables(el);
  const to = tabWrap(e.shiftKey, controls.indexOf(document.activeElement as HTMLElement), controls.length);
  if (to === null) return;
  e.preventDefault();
  (to < 0 ? el : controls[to]!).focus();
}
