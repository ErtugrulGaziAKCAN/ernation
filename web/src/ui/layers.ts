// Floating layers (popovers, modals) stack in the order they open: each is a
// portal at the end of <body> marked data-layer. Escape and an outside press
// belong to the topmost one, so a level menu opened from the share menu or a
// teamspace settings window closes alone.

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
