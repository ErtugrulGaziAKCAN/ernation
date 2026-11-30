import { createExtension } from '@blocknote/core';
import type { Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';
import { listMarker } from './blocks/logic';

// Numbered list markers by nesting depth (parity 2.6 "Numaralı liste", as in Notion): 1. at
// the top, then a., then i., repeating. BlockNote numbers the items itself (a `data-index`
// decoration, CSS `content: attr(data-index) "."`), but always in decimal; this plugin adds the
// marker as `data-marker` on each numbered item, and editor.css draws that instead. Nothing is
// stored: markers are recomputed from the document after each change.

const key = new PluginKey<DecorationSet>('ernListMarkers');

/** The numbered items' markers: an item's `start` wins, else the item before it plus one, else 1. */
export function markerDecorations(doc: PMNode): DecorationSet {
  const decorations: Decoration[] = [];
  const counters = new Map<PMNode, { lastIndex: number; lastWasNumbered: boolean }>();
  doc.descendants((node, pos, parent) => {
    if (node.type.name !== 'blockContainer' || !parent) return true;
    const content = node.firstChild;
    const counter = counters.get(parent) ?? { lastIndex: 0, lastWasNumbered: false };
    counters.set(parent, counter);
    if (!content || content.type.name !== 'numberedListItem') {
      counter.lastWasNumbered = false;
      return true;
    }
    const start = content.attrs.start;
    const index = typeof start === 'number' && Number.isFinite(start) ? start : counter.lastWasNumbered ? counter.lastIndex + 1 : 1;
    counter.lastIndex = index;
    counter.lastWasNumbered = true;
    const $pos = doc.resolve(pos);
    let depth = 0;
    for (let d = $pos.depth; d > 0; d--) if ($pos.node(d).type.name === 'blockContainer') depth++;
    const from = pos + 1;
    decorations.push(Decoration.node(from, from + content.nodeSize, { 'data-marker': listMarker(index, depth) }));
    return true;
  });
  return DecorationSet.create(doc, decorations);
}

export const listMarkers = createExtension({
  key: 'ernListMarkers',
  prosemirrorPlugins: [
    new Plugin<DecorationSet>({
      key,
      state: {
        init: (_config, state) => markerDecorations(state.doc),
        apply: (tr, old) => (tr.docChanged ? markerDecorations(tr.doc) : old),
      },
      props: { decorations: (state) => key.getState(state) },
    }),
  ],
});
