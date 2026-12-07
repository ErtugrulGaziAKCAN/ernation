import type { CardSize } from '@ernation/shared';
import type { Item, ListRow } from '../table/virtual-rows';

// The gallery's grid (Plan 5 Task 12): how many cards fit side by side for a card size, the rows
// of cards the virtual list draws (Task 5's items: a group header takes a row of its own, cards and
// placeholders fill rows of `columns`), and where a dragged card lands. Sizes are theme.css tokens
// (--gallery-card-min-*, --gallery-gap).

/** A card's least width in px by size (theme.css --gallery-card-min-small/medium/large). */
export const CARD_MIN: Record<CardSize, number> = { small: 180, medium: 260, large: 320 };
/** The gap between cards (theme.css --gallery-gap). */
export const GALLERY_GAP = 16;
/** The preview's height over the card's width (theme.css --gallery-preview-ratio). */
export const PREVIEW_RATIO = 0.6;

/**
 * Cards per row in `width` px: as many cards of the size's least width as fit with their gaps, at
 * least one. On a phone the least widths are ignored: small cards go two to a row, medium and large
 * ones one.
 */
export function columnsFor(width: number, size: CardSize, phone = false): number {
  if (phone) return size === 'small' ? 2 : 1;
  const min = CARD_MIN[size];
  return Math.max(1, Math.floor((width + GALLERY_GAP) / (min + GALLERY_GAP)));
}

/**
 * The rows of the grid: a group header (and a group's end) on a row of its own; cards and
 * placeholders of the same group in rows of `columns`, a new row at each group.
 */
export function cardRows(items: readonly Item[], columns: number): Item[][] {
  const out: Item[][] = [];
  let cur: Item[] = [];
  let curPath: string | null | undefined;
  const flush = () => {
    if (cur.length) out.push(cur);
    cur = [];
  };
  for (const it of items) {
    if (it.kind === 'group' || it.kind === 'end') {
      flush();
      out.push([it]);
      continue;
    }
    if (cur.length && (cur.length >= columns || it.path !== curPath)) flush();
    curPath = it.path;
    cur.push(it);
  }
  flush();
  return out;
}

/** Where a card lands in database order: right after a card, or right before one (first of its section, P5-R81). */
export type GridPlace = { after: string } | { before: string };

/**
 * Where a card dropped on the card at `over.index` of a section (`ids`: its cards in order) lands:
 * the left half of a card places before it (after the card before it, or, first in the section,
 * `before` that card: the server never works out which rows are in a group, P5-R81), the right half
 * after it; an index past the last card (the empty places of the last row of `columns`) after the
 * last. `dragged` is left out of the neighbours, and its own place moves nothing (null). A sorted
 * view refuses (null).
 */
export function gridDrop(
  ids: readonly string[],
  columns: number,
  over: { index: number; offsetX: number; width: number },
  sorted: boolean,
  dragged?: string,
): GridPlace | null {
  if (sorted || ids.length === 0) return null;
  const cols = Math.max(1, columns);
  const lastRowEnd = Math.ceil(ids.length / cols) * cols;
  if (over.index < 0 || over.index >= Math.max(ids.length, lastRowEnd)) return null;
  const others = ids.filter((id) => id !== dragged);
  let place: GridPlace | null;
  if (over.index >= ids.length) place = others.length ? { after: others.at(-1)! } : null;
  else {
    const target = ids[over.index]!;
    if (target === dragged) return null;
    const at = others.indexOf(target);
    place = over.offsetX < over.width / 2 ? (at > 0 ? { after: others[at - 1]! } : { before: target }) : { after: target };
  }
  return place && !samePlace(ids, dragged, place) ? place : null;
}

/** `place` is where `dragged` already is among `ids`. */
function samePlace(ids: readonly string[], dragged: string | undefined, place: GridPlace): boolean {
  if (dragged === undefined) return false;
  const own = ids.indexOf(dragged);
  if (own < 0) return false;
  return 'after' in place ? ids[own - 1] === place.after : ids[own + 1] === place.before;
}

/** The keyboard move of card `id` one place left (-1) or right (1) among `ids`; null at an edge. Into first place it goes before the first card (P5-R81). */
export function gridStep(ids: readonly string[], id: string, step: -1 | 1): GridPlace | null {
  const i = ids.indexOf(id);
  if (i < 0) return null;
  const to = i + step;
  if (to < 0 || to >= ids.length) return null;
  if (step > 0) return { after: ids[to]! };
  return to === 0 ? { before: ids[0]! } : { after: ids[to - 1]! };
}

/**
 * "First in section `key`" for the dragged row `id` (a drop on the section's heading, P5-R81): before
 * the section's first card as this reader sees it; no anchor ({}) when the section has no row (only
 * the value changes); null when its first rows are not loaded yet (no known neighbour, Task 5's I4)
 * or the card is first already. A collapsed section draws no items: its first loaded entry
 * (`loaded`, the store's list) names its first row; `count` is the section's row count.
 */
export function sectionFirst(items: readonly Item[], key: string, id: string, loaded: readonly Pick<ListRow, 'id' | 'group'>[], count: number): { before: string } | Record<string, never> | null {
  const head = items.findIndex((i) => i.kind === 'group' && i.group.key === key);
  const next = head >= 0 ? items[head + 1] : undefined;
  if (next?.kind === 'placeholder' && next.path === key) return null;
  if (next?.kind === 'row' && next.path === key) return next.row.id === id ? null : { before: next.row.id };
  const first = loaded.find((r) => (r.group ?? '') === key)?.id;
  if (first !== undefined) return first === id ? null : { before: first };
  return count > 0 ? null : {};
}
