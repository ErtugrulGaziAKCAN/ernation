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

const TR = 'tr-TR';
/** I or İ (U+0130), where the Turkish and English foldings part. */
const DOTTED_OR_I = /[I\u0130]/;

/** One character folded, remembered per locale (only met where folding changes a text's length). */
const folds: Record<string, Map<string, string>> = {};
function foldChar(ch: string, tag: string): string {
  const cache = (folds[tag] ??= new Map());
  let lower = cache.get(ch);
  if (lower === undefined) cache.set(ch, (lower = ch.toLocaleLowerCase(tag)));
  return lower;
}

/**
 * `text` folded once as a whole string. Lower-casing only ever keeps a character's length or grows
 * it (English folds "İ" to "i" + a combining dot, a few other scripts grow too), so a folded text of
 * the same length lines up unit for unit with its source and needs no map. Otherwise `from` gives,
 * for each folded unit, the index of the source unit it came from (each character folded alone).
 */
export function foldText(text: string, tag: string): { folded: string; from: number[] | null } {
  const whole = text.toLocaleLowerCase(tag);
  if (whole.length === text.length) return { folded: whole, from: null };
  const parts: string[] = [];
  const from: number[] = [];
  for (let i = 0; i < text.length; ) {
    const ch = String.fromCodePoint(text.codePointAt(i)!);
    const lower = foldChar(ch, tag);
    parts.push(lower);
    for (let k = 0; k < lower.length; k++) from.push(i);
    i += ch.length;
  }
  return { folded: parts.join(''), from };
}

/** The (start, end) source offsets of `needle` in folded text `f`. */
function spans(text: string, f: { folded: string; from: number[] | null }, needle: string, out: [number, number][]) {
  for (let at = f.folded.indexOf(needle); at >= 0; at = f.folded.indexOf(needle, at + needle.length)) {
    const last = at + needle.length - 1;
    if (!f.from) {
      out.push([at, last + 1]);
      continue;
    }
    const end = f.from[last]!;
    // The end is after the whole source character of the last folded unit (a surrogate pair stays whole).
    out.push([f.from[at]!, end + String.fromCodePoint(text.codePointAt(end)!).length]);
  }
}

/**
 * The matches of `query` in `text` as source offsets [start, end), in order and not overlapping.
 * A match under either the Turkish or the English case folding counts, so "info" finds "INFO" in
 * the Turkish interface (Turkish folds it to "ınfo") and "istanbul" finds "İstanbul" in the English
 * one: the interface language (`_locale`) no longer changes the result. The two foldings differ only
 * for I and İ; both are done with the Turkish folding, which keeps the text's length (İ → i,
 * I → ı), the English one by turning I into i first (its İ → i + combining dot only adds a mark
 * nobody types), so neither needs an offset map.
 */
export function matchText(text: string, query: string, _locale: Locale): [number, number][] {
  if (!query.trim() || !text) return [];
  const found: [number, number][] = [];
  spans(text, foldText(text, TR), query.toLocaleLowerCase(TR), found);
  if (DOTTED_OR_I.test(text) || DOTTED_OR_I.test(query)) {
    spans(text, foldText(text.replace(/I/g, 'i'), TR), query.replace(/I/g, 'i').toLocaleLowerCase(TR), found);
    found.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  }
  const out: [number, number][] = [];
  for (const m of found) if (out.length === 0 || m[0] >= out[out.length - 1]![1]) out.push(m);
  return out;
}

/** The matches of `query` in the text under `root`, in document order; none for an empty query. */
export function findRanges(root: HTMLElement, query: string, locale: Locale): Range[] {
  if (!query.trim()) return [];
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
    if (group.length > 0) ranges.push(...matchIn(group, query, locale, doc));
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
function matchIn(nodes: Text[], query: string, locale: Locale, doc: Document): Range[] {
  // Where each node starts in the block's text.
  const starts: number[] = [];
  let text = '';
  for (const t of nodes) {
    starts.push(text.length);
    text += t.data;
  }
  /** The node holding source unit `i`, and the offset in it. */
  const at = (i: number): [Text, number] => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= i) lo = mid;
      else hi = mid - 1;
    }
    return [nodes[lo]!, i - starts[lo]!];
  };
  return matchText(text, query, locale).map(([start, end]) => {
    const range = doc.createRange();
    const [startNode, startOffset] = at(start);
    const [endNode, lastOffset] = at(end - 1);
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, lastOffset + 1);
    return range;
  });
}
