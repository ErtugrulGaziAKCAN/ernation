import type { Locale } from '../i18n';

// Find in page (Plan 3 Task 11): the matches of a query in the page's text as DOM ranges. The
// text nodes are read with a TreeWalker and grouped by the block they sit in, so a word split by
// inline marks (bold, a link) is one match and nothing matches across blocks. Case is folded the
// language's way (Turkish İ/i and I/ı). Nothing here changes the DOM: the editor's DOM belongs to
// ProseMirror, so the matches are painted with the CSS Custom Highlight API (`ern-find`, the
// current one `ern-find-current`), never wrapped in elements.

export const FIND_HIGHLIGHT = 'ern-find';
export const FIND_CURRENT_HIGHLIGHT = 'ern-find-current';

/** Inline elements: their text belongs to the block around them. */
const INLINE = new Set(['A', 'ABBR', 'B', 'BDI', 'BDO', 'CODE', 'DEL', 'EM', 'I', 'INS', 'KBD', 'LABEL', 'MARK', 'Q', 'S', 'SAMP', 'SMALL', 'SPAN', 'STRIKE', 'STRONG', 'SUB', 'SUP', 'TIME', 'U', 'VAR']);

/**
 * Text that is not the page's: other people's cursor labels (drawn inside the editor), the hidden
 * MathML copy of an equation, anything hidden from readers, and style or script text.
 */
const SKIP = '.bn-collaboration-cursor__base, .katex-mathml, [aria-hidden="true"], style, script, noscript, template';

/** The nearest ancestor of `node` (inside `root`) that is not inline: the block its text belongs to. */
function blockOf(node: Node, root: HTMLElement): Element {
  let el = node.parentElement;
  while (el && el !== root && INLINE.has(el.tagName)) el = el.parentElement;
  return el ?? root;
}

/** `text` folded for matching, and for each unit of it the index of the source unit it came from. */
function fold(text: string, tag: string): { folded: string; from: number[] } {
  let folded = '';
  const from: number[] = [];
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const lower = ch.toLocaleLowerCase(tag);
    folded += lower;
    for (let k = 0; k < lower.length; k++) from.push(i);
    i += ch.length;
  }
  return { folded, from };
}

/** The matches of `query` in the text under `root`, in document order; none for an empty query. */
export function findRanges(root: HTMLElement, query: string, locale: Locale): Range[] {
  if (!query.trim()) return [];
  const tag = locale === 'tr' ? 'tr-TR' : 'en-US';
  const needle = query.toLocaleLowerCase(tag);
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => {
      const skipped = n.parentElement?.closest(SKIP);
      return skipped && root.contains(skipped) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    },
  });
  const ranges: Range[] = [];
  let group: Text[] = [];
  let groupBlock: Element | null = null;
  const flush = () => {
    if (group.length > 0) ranges.push(...matchIn(group, needle, tag, doc));
    group = [];
  };
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = n as Text;
    if (!text.data) continue;
    const block = blockOf(text, root);
    if (block !== groupBlock) {
      flush();
      groupBlock = block;
    }
    group.push(text);
  }
  flush();
  return ranges;
}

/** The matches in one block's text nodes, read as one string. */
function matchIn(nodes: Text[], needle: string, tag: string, doc: Document): Range[] {
  // Each folded unit's source: the node and the offset in it.
  let folded = '';
  const node: number[] = [];
  const offset: number[] = [];
  nodes.forEach((t, k) => {
    const f = fold(t.data, tag);
    folded += f.folded;
    for (const i of f.from) {
      node.push(k);
      offset.push(i);
    }
  });
  const out: Range[] = [];
  for (let at = folded.indexOf(needle); at >= 0; at = folded.indexOf(needle, at + needle.length)) {
    const last = at + needle.length - 1;
    const endNode = nodes[node[last]!]!;
    const endStart = offset[last]!;
    // The end is after the whole source character of the last folded unit (a surrogate pair stays whole).
    const endChar = String.fromCodePoint(endNode.data.codePointAt(endStart)!);
    const range = doc.createRange();
    range.setStart(nodes[node[at]!]!, offset[at]!);
    range.setEnd(endNode, endStart + endChar.length);
    out.push(range);
  }
  return out;
}
