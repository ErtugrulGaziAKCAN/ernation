// Floating layers (popovers, modals) stack in the order they open: each is a
// portal at the end of <body> marked data-layer. Escape and an outside press
// belong to the topmost one, so a level menu opened from the share menu or a
// teamspace settings window closes alone.

const handled = new WeakSet<Event>();

/**
 * Claims a key event for one layer. Every layer listens on `document`, where `stopPropagation`
 * does not stop the other listeners, and a layer that just closed may still be in the DOM or
 * already gone depending on when React commits: so the first layer to act claims the event and
 * every other layer skips it (one Escape closes one layer).
 */
export function claim(e: Event): boolean {
  if (handled.has(e)) return false;
  handled.add(e);
  return true;
}

/** True when `el` is the last open layer. */
export function isTopLayer(el: HTMLElement): boolean {
  const layers = document.querySelectorAll('[data-layer]');
  return layers[layers.length - 1] === el;
}

/** True when `target` sits in a layer opened after `el` (one of its menus). */
export function inLaterLayer(el: HTMLElement, target: EventTarget | null): boolean {
  const layer = target instanceof Element ? target.closest('[data-layer]') : null;
  return !!layer && layer !== el && !!(el.compareDocumentPosition(layer) & Node.DOCUMENT_POSITION_FOLLOWING);
}

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** True when nothing from `el` up to `root` hides it (`hidden`, `inert`, display:none, visibility hidden). */
function shown(el: HTMLElement, root: HTMLElement): boolean {
  for (let e: HTMLElement | null = el; e && e !== root.parentElement; e = e.parentElement) {
    if (e.hidden || e.inert) return false;
    const cs = getComputedStyle(e);
    if (cs.display === 'none' || (e === el && cs.visibility === 'hidden')) return false;
  }
  return true;
}

/**
 * The controls Tab reaches inside a layer, in order (a focus trap's list, Modal and Popover): a
 * control hidden by CSS or an attribute is left out, so the wrap never aims at one (P4-R81 N5).
 */
export function tabbables(root: HTMLElement): HTMLElement[] {
  const list = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((c) => c.tabIndex >= 0 && shown(c, root));
  // The focused control stays in the cycle even when it is out of the tab order (a roving item at
  // tabindex -1 just focused with the arrows), so Tab goes on from it, not back to the first (N6).
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== root && root.contains(active) && !list.includes(active) && shown(active, root)) {
    const at = list.findIndex((c) => active.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING);
    list.splice(at < 0 ? list.length : at, 0, active);
  }
  return list;
}
