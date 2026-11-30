import { createExtension, defaultBlockSpecs } from '@blocknote/core';
import { Plugin, PluginKey } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

// Markdown shortcuts as you type (parity 2.7, 2.8), where Notion's differ from BlockNote's:
// - at the start of a line, `>` + space makes a toggle list (BlockNote: a quote) and `"` +
//   space a quote (straight or typographic double quotes only); `a.` and `i.` + space start a
//   numbered list like `1.` (the marker style follows depth, list-markers.ts), no other letter;
// - in the text, `~x~` strikes through (BlockNote has only `~~x~~`) and `$$x$$` becomes an
//   inline equation.
// BlockNote keeps `*`/`-`/`+`, `[]`, `1.`, `#`–`###`, `---`, `**x**`, `*x*` and `` `x` ``.

/** `a.` or `i.` + space at a line's start (the brief's letters; digits are BlockNote's own `1.` rule). */
export const LETTER_LIST = /^\s?[ai]\.\s$/;
/** `"` (straight or typographic double quote) + space at a line's start. */
export const QUOTE_MARK = /^["\u201C\u201D]\s$/;

/** The quote block without BlockNote's `>` rule (that one makes a toggle here); `"` + space stays a quote. */
export function notionQuote(): typeof defaultBlockSpecs.quote {
  return {
    ...defaultBlockSpecs.quote,
    extensions: [
      createExtension({
        key: 'quote-block-shortcuts',
        inputRules: [{ find: QUOTE_MARK, replace: () => ({ type: 'quote', props: {} }) }],
      }),
    ],
  };
}

const lineRules = createExtension({
  key: 'ernLineShortcuts',
  inputRules: [
    { find: /^>\s$/, replace: () => ({ type: 'toggleListItem', props: {} }) },
    {
      find: LETTER_LIST,
      replace: ({ editor }) => {
        // Not inside a heading (the same exception BlockNote makes for "1.").
        if (editor.getTextCursorPosition().block.type === 'heading') return undefined;
        return { type: 'numberedListItem', props: {} };
      },
    },
  ],
});

/** `~x~` → strikethrough; `$$x$$` → inline equation. Typed text only, never in code. */
function inlineRule(view: EditorView, from: number, to: number, text: string): boolean {
  const { state } = view;
  const $from = state.doc.resolve(from);
  if ($from.parent.type.spec.code || !$from.parent.inlineContent) return false;
  const before = $from.parent.textBetween(Math.max(0, $from.parentOffset - 500), $from.parentOffset, undefined, '￼') + text;
  const { schema } = state;
  if (text === '~' && schema.marks.strike) {
    const m = /(^|\s)~([^~\s](?:[^~]*[^~\s])?)~$/.exec(before);
    if (!m) return false;
    const start = from - (m[0].length - m[1]!.length - text.length);
    const tr = state.tr.replaceWith(start, to, schema.text(m[2]!, [...$from.marks(), schema.marks.strike.create()]));
    view.dispatch(tr.removeStoredMark(schema.marks.strike));
    return true;
  }
  if (text === '$' && schema.nodes.inlineEquation) {
    const m = /\$\$([^$]+)\$\$$/.exec(before);
    if (!m) return false;
    const start = from - (m[0].length - text.length);
    view.dispatch(state.tr.replaceWith(start, to, schema.nodes.inlineEquation.create({ latex: m[1]!.trim() })));
    return true;
  }
  return false;
}

const inlineRules = createExtension({
  key: 'ernInlineShortcuts',
  prosemirrorPlugins: [new Plugin({ key: new PluginKey('ernInlineShortcuts'), props: { handleTextInput: inlineRule } })],
});

export const markdownShortcuts = [lineRules, inlineRules];
