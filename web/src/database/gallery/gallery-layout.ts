import type { CardSize } from '@ernation/shared';
import type { Item } from '../table/virtual-rows';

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

/** Cards per row in `width` px: as many cards of the size's least width as fit with their gaps, at least one. */
export function columnsFor(width: number, size: CardSize): number {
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

/**
 * Where a card dropped on the card at `over.index` of a section (`ids`: its cards in order) lands:
 * the left half of a card places before it, the right half after it; an index past the last card
 * (the empty places of the last row of `columns`) after the last. `dragged` is left out of the
 * neighbours, and its own place moves nothing (null). A sorted view refuses (null).
 */
export function gridDrop(
  ids: readonly string[],
  columns: number,
  over: { index: number; offsetX: number; width: number },
  sorted: boolean,
  dragged?: string,
): { after: string | null } | null {
  if (sorted || ids.length === 0) return null;
  const lastRowEnd = Math.ceil(ids.length / Math.max(1, columns)) * Math.max(1, columns);
  if (over.index < 0 || over.index >= Math.max(ids.length, lastRowEnd)) return null;
  // The card the drop goes after, as an index into `ids` (-1: first).
  const at = over.index >= ids.length ? ids.length - 1 : over.offsetX < over.width / 2 ? over.index - 1 : over.index;
  let after: string | null = null;
  for (let i = at; i >= 0; i--) {
    if (ids[i] !== dragged) {
      after = ids[i]!;
      break;
    }
  }
  if (dragged !== undefined) {
    const own = ids.indexOf(dragged);
    if (own >= 0 && (ids[own - 1] ?? null) === after) return null;
  }
  return { after };
}

/** The keyboard move of card `id` one place left (-1) or right (1) among `ids`; null at an edge. */
export function gridStep(ids: readonly string[], id: string, step: -1 | 1): { after: string | null } | null {
  const i = ids.indexOf(id);
  if (i < 0) return null;
  const to = i + step;
  if (to < 0 || to >= ids.length) return null;
  return { after: step < 0 ? (ids[to - 1] ?? null) : ids[to]! };
}
