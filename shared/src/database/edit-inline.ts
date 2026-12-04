import type { InlineContent, Styles, StyledText } from '../blocks/types';
import { inlineText } from './display';

// Rich text edited as plain text (P7-R92 F4): a description and a rich_text cell are typed in a
// plain field. The change between the old text and the typed one (common prefix and suffix) is
// applied to the inline content: runs keep their styles and links their address outside the edited
// range, a mention or an equation survives unless the edit touches its text (then it goes whole),
// and typed text joins the run before it. A placeholder of a page the writer cannot see (an
// id-less mention) therefore stays until its own label is edited, and the server takes it back.

type Piece = { kind: 'run'; text: string; styles: Styles; href: string | null } | { kind: 'atom'; item: InlineContent; text: string };

function pieces(items: readonly InlineContent[]): Piece[] {
  const out: Piece[] = [];
  for (const i of items) {
    if (i.type === 'text') out.push({ kind: 'run', text: i.text, styles: i.styles ?? {}, href: null });
    else if (i.type === 'link') for (const c of i.content) out.push({ kind: 'run', text: c.text, styles: c.styles ?? {}, href: i.href });
    else out.push({ kind: 'atom', item: i, text: inlineText([i]) });
  }
  return out;
}

const sameStyles = (a: Styles, b: Styles) => JSON.stringify(a) === JSON.stringify(b);
const high = (s: string, at: number) => at > 0 && at <= s.length && s.charCodeAt(at - 1) >= 0xd800 && s.charCodeAt(at - 1) <= 0xdbff;

/** `before` with its text changed to `text`, everything the edit does not touch kept. */
export function editInline(before: readonly InlineContent[], text: string): InlineContent[] {
  const old = inlineText(before as InlineContent[]);
  if (old === text) return [...before];
  const max = Math.min(old.length, text.length);
  let p = 0;
  while (p < max && old.charCodeAt(p) === text.charCodeAt(p)) p++;
  if (high(old, p)) p--;
  let s = 0;
  while (s < max - p && old.charCodeAt(old.length - 1 - s) === text.charCodeAt(text.length - 1 - s)) s++;
  // A suffix starting inside a surrogate pair gives the pair back to the edited range.
  if (s > 0 && high(old, old.length - s)) s--;
  let from = p;
  let end = old.length - s;
  // A mention or an equation is edited whole: a range touching its text takes all of it, so the
  // result's text is the typed text (the typed text replaces it).
  const list = pieces(before);
  for (let grew = true; grew; ) {
    grew = false;
    let at = 0;
    for (const piece of list) {
      const a = at;
      const b = (at += piece.text.length);
      if (piece.kind !== 'atom' || b === a) continue;
      if (a < end && b > from && (a < from || b > end)) {
        from = Math.min(from, a);
        end = Math.max(end, b);
        grew = true;
      }
    }
  }
  const inserted = text.slice(from, text.length - (old.length - end));

  const out: Piece[] = [];
  let placed = inserted === '';
  const place = (styles: Styles, href: string | null) => {
    if (!placed) out.push({ kind: 'run', text: inserted, styles, href });
    placed = true;
  };
  let at = 0;
  for (const piece of list) {
    const a = at;
    const b = (at += piece.text.length);
    if (piece.kind === 'atom') {
      // Inside the range (or a label-less one strictly within it): replaced by the typed text.
      if ((a < end && b > from) || (a === b && from < a && a < end)) continue;
      if (a >= from) place({}, null);
      out.push(piece);
      continue;
    }
    const head = piece.text.slice(0, Math.max(0, Math.min(from, b) - a));
    const tail = b > end ? piece.text.slice(Math.max(0, end - a)) : '';
    if (head) out.push({ ...piece, text: head });
    // The typed text joins the run the edit starts in (or ends at).
    if (from >= a && from <= b && (from > a || a === 0 || b > a)) place(piece.styles, piece.href);
    if (tail) out.push({ ...piece, text: tail });
  }
  place({}, null);

  // Back into inline content: neighbouring runs of the same style and link join.
  const items: InlineContent[] = [];
  for (const piece of out) {
    if (piece.kind === 'atom') {
      items.push(piece.item);
      continue;
    }
    if (piece.text === '') continue;
    const run: StyledText = { type: 'text', text: piece.text, styles: piece.styles };
    const last = items[items.length - 1];
    if (piece.href === null) {
      if (last?.type === 'text' && sameStyles(last.styles, run.styles)) items[items.length - 1] = { ...last, text: last.text + run.text };
      else items.push(run);
    } else if (last?.type === 'link' && last.href === piece.href) {
      const tail = last.content[last.content.length - 1];
      const content = tail && sameStyles(tail.styles, run.styles) ? [...last.content.slice(0, -1), { ...tail, text: tail.text + run.text }] : [...last.content, run];
      items[items.length - 1] = { ...last, content };
    } else {
      items.push({ type: 'link', href: piece.href, content: [run] });
    }
  }
  return items;
}
