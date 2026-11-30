import { createExtension } from '@blocknote/core';
import { NodeSelection } from 'prosemirror-state';
import { OPEN_SOURCE } from './blocks/source-popup';

// Enter on a selected equation, inline equation or Mermaid block opens its source popup, so
// these are edited from the keyboard alone (WCAG 2.1.1): arrow onto the block, Enter, type,
// ⌘/Ctrl+Enter. The popup belongs to the block's preview; this sends it OPEN_SOURCE.

const SOURCE_TYPES = new Set(['equation', 'mermaid', 'inlineEquation']);

export const sourceKeys = createExtension({
  key: 'ernSourceKeys',
  keyboardShortcuts: {
    Enter: ({ editor }) => {
      if (!editor.isEditable) return false;
      const view = editor.prosemirrorView;
      const sel = view?.state.selection;
      if (!view || !(sel instanceof NodeSelection)) return false;
      // The block itself (its container) or its content node, or an inline equation.
      const at = sel.node.type.name === 'blockContainer' ? sel.from + 1 : sel.from;
      const node = view.state.doc.nodeAt(at);
      if (!node || !SOURCE_TYPES.has(node.type.name)) return false;
      const dom = view.nodeDOM(at);
      const el = dom instanceof Element ? (dom.matches('[data-source-preview]') ? dom : dom.querySelector('[data-source-preview]')) : null;
      if (!el) return false;
      el.dispatchEvent(new CustomEvent(OPEN_SOURCE));
      return true;
    },
  },
});
