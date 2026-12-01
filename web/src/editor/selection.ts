import { createExtension } from '@blocknote/core';
import type { Node as PMNode } from 'prosemirror-model';
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection, type EditorState } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import { OPEN_SOURCE } from './blocks/source-popup';

// Block selection (parity 2.8 "Seçim modeli"): Esc selects the block the caret is in, Shift+↑/↓
// and Shift+click extend the selection over sibling blocks, ↑/↓ move it, Enter goes back to
// editing, Delete or Backspace removes the selected blocks, and a drag that starts in the page
// margin selects the blocks it crosses. A selection of whole blocks is BlockNote's own
// "multiple-node" selection (the one its block drag uses, so copy, cut and drag work on it),
// always made from the first block to the last; each selected block is drawn with
// `ern-block-selected`.

const SELECTED = 'ern-block-selected';

/** True for a selection of whole blocks (BlockNote's MultipleNodeSelection, or a block NodeSelection). */
export function isBlockSelection(sel: Selection): boolean {
  if (sel instanceof NodeSelection) return sel.node.type.name === 'blockContainer';
  return (sel.toJSON() as { type?: string }).type === 'multiple-node';
}

/** A selection of the sibling blocks between two block boundaries (in either order). */
export function blockSelection(doc: PMNode, a: number, b: number): Selection {
  return Selection.fromJSON(doc, { type: 'multiple-node', anchor: Math.min(a, b), head: Math.max(a, b) });
}

/** The selected block containers with their positions. */
export function selectedBlocks(state: EditorState): { node: PMNode; pos: number }[] {
  const sel = state.selection;
  if (!isBlockSelection(sel)) return [];
  if (sel instanceof NodeSelection) return [{ node: sel.node, pos: sel.from }];
  const out: { node: PMNode; pos: number }[] = [];
  const $from = state.doc.resolve(sel.from);
  let pos = $from.start();
  $from.parent.forEach((child) => {
    if (child.type.name === 'blockContainer' && pos >= sel.from && pos + child.nodeSize <= sel.to) out.push({ node: child, pos });
    pos += child.nodeSize;
  });
  return out;
}

/** The block container the caret (or the selection head) is in. */
function containerAt(state: EditorState): { pos: number; node: PMNode } | null {
  const $pos = state.selection.$head;
  for (let d = $pos.depth; d > 0; d--) {
    const node = $pos.node(d);
    if (node.type.name === 'blockContainer') return { pos: $pos.before(d), node };
  }
  return null;
}

/** Where a block selection was started (its first block's start), so Shift+↑/↓ grow away from it. */
const anchors = new WeakMap<EditorView, number>();

/** Esc: the block the caret is in becomes the selection. */
export function selectCurrentBlock(view: EditorView): boolean {
  const c = containerAt(view.state);
  if (!c) return false;
  anchors.set(view, c.pos);
  view.dispatch(view.state.tr.setSelection(blockSelection(view.state.doc, c.pos, c.pos + c.node.nodeSize)));
  return true;
}

/** The start positions of the selection's sibling blocks, and the selected index range. */
function siblings(state: EditorState) {
  const sel = state.selection;
  const $from = state.doc.resolve(sel.from);
  const starts: number[] = [];
  const ends: number[] = [];
  let pos = $from.start();
  $from.parent.forEach((child) => {
    starts.push(pos);
    pos += child.nodeSize;
    ends.push(pos);
  });
  const first = starts.indexOf(sel.from);
  const last = ends.indexOf(sel.to);
  return { starts, ends, first, last };
}

/** ↑/↓ moves a block selection by one sibling; with Shift it grows or shrinks away from its anchor. */
function stepBlockSelection(view: EditorView, dir: -1 | 1, extend: boolean): boolean {
  const { starts, ends, first, last } = siblings(view.state);
  if (first < 0 || last < 0) return true;
  const doc = view.state.doc;
  if (!extend) {
    const i = dir < 0 ? first - 1 : last + 1;
    if (i < 0 || i >= starts.length) return true;
    anchors.set(view, starts[i]!);
    view.dispatch(view.state.tr.setSelection(blockSelection(doc, starts[i]!, ends[i]!)).scrollIntoView());
    return true;
  }
  const anchorStart = anchors.get(view);
  let anchor = anchorStart !== undefined ? starts.indexOf(anchorStart) : -1;
  if (anchor < first || anchor > last) anchor = dir > 0 ? first : last;
  // The end that moves is the one away from the anchor.
  let head = anchor === first && (last > first || dir > 0) ? last : first;
  head = Math.max(0, Math.min(starts.length - 1, head + dir));
  anchors.set(view, starts[anchor]!);
  const from = Math.min(anchor, head);
  const to = Math.max(anchor, head);
  view.dispatch(view.state.tr.setSelection(blockSelection(doc, starts[from]!, ends[to]!)).scrollIntoView());
  return true;
}

/** Enter on a block selection: back to editing (an equation or diagram opens its source). */
function editSelectedBlock(view: EditorView): boolean {
  const first = selectedBlocks(view.state)[0];
  if (!first) return false;
  const content = first.node.firstChild;
  if (content && (content.type.name === 'equation' || content.type.name === 'mermaid')) {
    const dom = view.nodeDOM(first.pos);
    const el = dom instanceof Element ? dom.querySelector('[data-source-preview]') : null;
    el?.dispatchEvent(new CustomEvent(OPEN_SOURCE));
    return true;
  }
  const sel = content?.inlineContent
    ? TextSelection.create(view.state.doc, first.pos + 1 + content.nodeSize - 1)
    : Selection.near(view.state.doc.resolve(first.pos + 1));
  view.dispatch(view.state.tr.setSelection(sel).scrollIntoView());
  return true;
}

/**
 * Delete / Backspace on a block selection: the blocks go; the caret goes to the block before.
 * Every child of a nested block: the child group goes with them. Every block of the page: one
 * empty paragraph stays, so the page keeps a line to type in.
 */
export function deleteSelectedBlocks(view: EditorView): boolean {
  const blocks = selectedBlocks(view.state);
  if (!blocks.length) return false;
  const from = blocks[0]!.pos;
  const last = blocks[blocks.length - 1]!;
  const to = last.pos + last.node.nodeSize;
  const { schema } = view.state;
  const tr = view.state.tr;
  const $from = view.state.doc.resolve(from);
  const all = $from.parent.childCount === blocks.length;
  if (all && $from.parent.type.name === 'blockGroup' && $from.depth > 1) {
    const before = $from.before();
    tr.delete(before, $from.after());
    tr.setSelection(Selection.near(tr.doc.resolve(Math.min(before, tr.doc.content.size)), -1));
  } else if (all) {
    // The page's own group (or a column) keeps one block: an empty paragraph takes their place.
    tr.replaceWith(from, to, schema.nodes.blockContainer!.create(null, schema.nodes.paragraph!.create()));
    tr.setSelection(TextSelection.create(tr.doc, from + 2));
  } else {
    tr.delete(from, to);
    tr.setSelection(Selection.near(tr.doc.resolve(Math.min(from, tr.doc.content.size)), -1));
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** Shift+click on a block while blocks are selected: the selection runs to that block (at the same level). */
function extendToClick(view: EditorView, event: MouseEvent): boolean {
  const sel = view.state.selection;
  if (!event.shiftKey || event.button !== 0 || !isBlockSelection(sel)) return false;
  const target = event.target instanceof Element ? event.target.closest('.bn-block-outer') : null;
  if (!target) return false;
  const parent = view.state.doc.resolve(sel.from).parent;
  let pos = view.state.doc.resolve(sel.from).start();
  let hit: { pos: number; size: number } | null = null;
  parent.forEach((child) => {
    const dom = view.nodeDOM(pos);
    if (!hit && dom instanceof Node && (dom === target || dom.contains(target))) hit = { pos, size: child.nodeSize };
    pos += child.nodeSize;
  });
  if (!hit) return false;
  const { pos: at, size } = hit as { pos: number; size: number };
  view.dispatch(view.state.tr.setSelection(blockSelection(view.state.doc, Math.min(sel.from, at), Math.max(sel.to, at + size))));
  event.preventDefault();
  return true;
}

/** The plugin: draws the selected blocks and owns the block selection's keys and Shift+click. */
const blockSelectionPlugin = new Plugin({
  key: new PluginKey('ernBlockSelection'),
  props: {
    decorations(state) {
      const blocks = selectedBlocks(state);
      if (!blocks.length) return null;
      return DecorationSet.create(
        state.doc,
        blocks.map((b) => Decoration.node(b.pos, b.pos + b.node.nodeSize, { class: SELECTED })),
      );
    },
    handleKeyDown(view, event) {
      if (!isBlockSelection(view.state.selection) || !view.editable) return false;
      if (event.metaKey || event.ctrlKey || event.altKey) return false;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        return stepBlockSelection(view, event.key === 'ArrowDown' ? 1 : -1, event.shiftKey);
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        return editSelectedBlock(view);
      }
      if (event.key === 'Backspace' || event.key === 'Delete') {
        event.preventDefault();
        return deleteSelectedBlocks(view);
      }
      // Typing over selected blocks would write text between blocks: ignored.
      if (event.key.length === 1) {
        event.preventDefault();
        return true;
      }
      return false;
    },
    handleDOMEvents: {
      mousedown: (view, event) => extendToClick(view, event),
    },
  },
});

/**
 * A drag that starts in the page's margin (beside the blocks, not on a control) selects the
 * top-level blocks its band crosses.
 */
function marginSelection(view: EditorView, signal: AbortSignal) {
  const scroller = view.dom.closest('.page-scroll');
  if (!scroller) return;
  const onDown = (down: Event) => {
    const e = down as PointerEvent;
    if (e.button !== 0 || !view.editable) return;
    const target = e.target as Element | null;
    if (!target || target.closest('button, a, input, textarea, select, .bn-side-menu, .page-header, .page-cover, .bn-block-content')) return;
    // A press in a layer over the page (a menu, a window) is not the margin; the layer holding this editor (a peek, Plan 5 Task 9) is its page.
    const layer = target.closest('[data-layer]');
    if (layer && !layer.contains(view.dom)) return;
    const group = view.dom.querySelector(':scope > .bn-block-group');
    if (!(group instanceof HTMLElement)) return;
    const box = group.getBoundingClientRect();
    const inMargin = (e.clientX < box.left || e.clientX > box.right) && e.clientY >= box.top - 4 && e.clientY <= box.bottom + 4;
    if (!inMargin) return;
    // A plain click stays a click: the band (and the block selection) start once the pointer
    // moved a few pixels; until then nothing is prevented but a text selection starting here.
    const x0 = e.clientX;
    const y0 = e.clientY;
    let band: HTMLDivElement | null = null;
    const noSelect = (ev: Event) => ev.preventDefault();
    const update = (x: number, y: number) => {
      if (!band) {
        if (Math.hypot(x - x0, y - y0) < 4) return;
        band = document.createElement('div');
        band.className = 'ern-box-select';
        band.setAttribute('aria-hidden', 'true');
        document.body.append(band);
      }
      const top = Math.min(y0, y);
      const bottom = Math.max(y0, y);
      Object.assign(band.style, { left: `${Math.min(x0, x)}px`, top: `${top}px`, width: `${Math.abs(x - x0)}px`, height: `${bottom - top}px` });
      const root = view.state.doc.firstChild;
      if (!root) return;
      let pos = 1;
      let from = -1;
      let to = -1;
      root.forEach((child) => {
        const dom = view.nodeDOM(pos);
        const r = dom instanceof HTMLElement ? dom.getBoundingClientRect() : null;
        if (r && r.bottom > top && r.top < bottom) {
          if (from < 0) from = pos;
          to = pos + child.nodeSize;
        }
        pos += child.nodeSize;
      });
      if (from >= 0) {
        anchors.set(view, from);
        view.dispatch(view.state.tr.setSelection(blockSelection(view.state.doc, from, to)));
      }
    };
    const move = (ev: PointerEvent) => {
      update(ev.clientX, ev.clientY);
      if (band) ev.preventDefault();
    };
    const up = () => {
      const dragged = !!band;
      band?.remove();
      document.removeEventListener('pointermove', move, true);
      document.removeEventListener('pointerup', up, true);
      document.removeEventListener('selectstart', noSelect, true);
      if (dragged) view.focus();
    };
    document.addEventListener('pointermove', move, true);
    document.addEventListener('pointerup', up, true);
    document.addEventListener('selectstart', noSelect, true);
  };
  scroller.addEventListener('pointerdown', onDown, { signal });
}

/**
 * A press in the top or bottom padding band of an atom block's own `.bn-block-content`: the
 * caret goes to the end of the line above or the start of the line below. True when handled.
 */
function edgeOfAtom(view: EditorView, event: MouseEvent, target: Element): boolean {
  if (!(target instanceof HTMLElement) || !target.classList.contains('bn-block-content')) return false;
  let at: number;
  try {
    at = view.posAtDOM(target, 0);
  } catch {
    return false;
  }
  const doc = view.state.doc;
  const nodePos = [at, at - 1].find((p) => {
    const n = p >= 0 && p < doc.content.size ? doc.nodeAt(p) : null;
    const dom = n && n.isAtom && n.type.isInGroup('blockContent') ? view.nodeDOM(p) : null;
    // A React block's node view wraps its `.bn-block-content`.
    return dom instanceof HTMLElement && (dom === target || dom.contains(target));
  });
  if (nodePos === undefined) return false;
  const node = doc.nodeAt(nodePos)!;
  const r = target.getBoundingClientRect();
  const style = getComputedStyle(target);
  const dir = event.clientY < r.top + parseFloat(style.paddingTop) ? -1 : event.clientY >= r.bottom - parseFloat(style.paddingBottom) ? 1 : 0;
  if (!dir) return false;
  const $edge = doc.resolve(dir < 0 ? nodePos : nodePos + node.nodeSize);
  const sel = Selection.findFrom($edge, dir, true) ?? Selection.findFrom($edge, dir < 0 ? 1 : -1, true);
  if (!sel) return false;
  event.preventDefault();
  view.focus();
  view.dispatch(view.state.tr.setSelection(sel));
  return true;
}

/** True when `node` at `nodePos` is an atom block that is the selected node now (the click is directly on it). */
function keepSelectedAtom(sel: Selection, node: PMNode, nodePos: number, direct: boolean): boolean {
  return direct && node.isAtom && node.type.isInGroup('blockContent') && sel instanceof NodeSelection && sel.from === nodePos;
}

/**
 * A click in the top or bottom padding of a block without text (subpage, divider, image, …)
 * is a click beside the text line next to it, not on that block: the caret goes to the end of
 * the line above (top padding) or the start of the line below (bottom padding). Before, a click
 * in the last pixels under a line selected the block below it, and BlockNote then dropped the
 * letters typed next (Task 7 carry). A click on the block's own content still selects it.
 */
export const atomEdgeClickPlugin = new Plugin({
  props: {
    // A click (or a second, or third) on an atom block that is selected already keeps it
    // selected, with its toolbar; ProseMirror would otherwise turn it into a caret beside it.
    handleClickOn: (view, _pos, node, nodePos, _event, direct) => keepSelectedAtom(view.state.selection, node, nodePos, direct),
    handleDoubleClickOn: (view, _pos, node, nodePos, _event, direct) => keepSelectedAtom(view.state.selection, node, nodePos, direct),
    handleTripleClickOn: (view, _pos, node, nodePos, _event, direct) => keepSelectedAtom(view.state.selection, node, nodePos, direct),
    handleDOMEvents: {
      // On mousedown: in that padding ProseMirror finds no position and leaves the press to the
      // browser, which selects the whole non-editable block.
      mousedown(view, event) {
        if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || !view.editable) return false;
        const target = event.target;
        if (!(target instanceof Element) || !view.dom.contains(target)) return false;
        // First the padding band of an atom block (selected or not): the caret beside it.
        if (edgeOfAtom(view, event, target)) return true;
        // A press on the selected atom block itself: ProseMirror lets the browser handle a press
        // on a selected node (it may become a drag), and the browser puts a caret beside it; the
        // block stays selected instead. A button, field, frame or player inside it, or a link
        // (a file's "İndir", a PDF's "Aç", a bookmark card, which opens on a click as in Notion),
        // keeps its press; a linked image is the block itself (⌘/Ctrl-click follows its link).
        const current = view.state.selection;
        if (current instanceof NodeSelection && current.node.isAtom && current.node.type.isInGroup('blockContent')) {
          const dom = view.nodeDOM(current.from);
          const link = target.closest('a[href]');
          const control = target.closest('button, input, textarea, select, iframe, video, audio') || (link && !link.matches('.ern-media-link'));
          if (dom instanceof HTMLElement && dom.contains(target) && !control) {
            event.preventDefault();
            // The focus may be on a toolbar button; the editor takes it back, so the toolbar shows.
            if (!view.hasFocus()) view.focus();
            return true;
          }
        }
        return false;
      },
    },
  },
});

export const blockSelectionExtension = createExtension(({ editor }: { editor: { prosemirrorView?: EditorView } }) => ({
  key: 'ernBlockSelection',
  prosemirrorPlugins: [blockSelectionPlugin, atomEdgeClickPlugin],
  mount({ signal }: { signal: AbortSignal }) {
    const view = editor.prosemirrorView;
    if (view) marginSelection(view, signal);
  },
}));

/** A block opened by its link (`#b-<id>`) flashes once: a decoration, so a redraw keeps it. */
const flashKey = new PluginKey<string | null>('ernBlockFlash');
const blockFlashPlugin = new Plugin<string | null>({
  key: flashKey,
  state: {
    init: () => null,
    apply: (tr, value) => {
      const meta = tr.getMeta(flashKey) as string | null | undefined;
      return meta === undefined ? value : meta;
    },
  },
  props: {
    decorations(state) {
      const id = flashKey.getState(state);
      if (!id) return null;
      let found: Decoration | null = null;
      state.doc.descendants((node, pos) => {
        if (found) return false;
        if (node.type.name === 'blockContainer' && node.attrs.id === id) found = Decoration.node(pos, pos + node.nodeSize, { class: 'ern-flash' });
        return !found;
      });
      return found ? DecorationSet.create(state.doc, [found]) : null;
    },
  },
});

/** The position of block `id`, or null. */
function blockPos(doc: PMNode, id: string): number | null {
  let at: number | null = null;
  doc.descendants((node, pos) => {
    if (at !== null) return false;
    if (node.type.name === 'blockContainer' && node.attrs.id === id) at = pos;
    return at === null;
  });
  return at;
}

/**
 * Scrolls to block `id` and flashes it for 2 s; waits up to 5 s for the block to arrive (the
 * room's content may land after the sync message). False when it never did.
 */
export function flashBlock(view: EditorView, id: string, smooth: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (view.isDestroyed) return resolve(false);
      const pos = blockPos(view.state.doc, id);
      if (pos === null) {
        if (Date.now() - started > 5000) return resolve(false);
        setTimeout(tick, 100);
        return;
      }
      view.dispatch(view.state.tr.setMeta(flashKey, id).setMeta('addToHistory', false));
      const dom = view.nodeDOM(pos);
      if (dom instanceof HTMLElement) dom.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
      setTimeout(() => {
        if (!view.isDestroyed && flashKey.getState(view.state) === id) view.dispatch(view.state.tr.setMeta(flashKey, null).setMeta('addToHistory', false));
      }, 2000);
      resolve(true);
    };
    tick();
  });
}

export const blockFlashExtension = createExtension({ key: 'ernBlockFlash', prosemirrorPlugins: [blockFlashPlugin] });
