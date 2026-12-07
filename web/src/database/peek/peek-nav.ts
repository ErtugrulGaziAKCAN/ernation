import { useCallback, useSyncExternalStore } from 'react';
import type { Platform } from '../../editor/shortcuts';
import { navigate } from '../../router';
import { afterSettled, overlayDepth } from '../../ui/overlay-history';
import type { DbStore } from '../db-store';

// How the peek (Peek.tsx, Plan 5 Task 9) moves: the previous and next row in the order the view
// shows them (groups flattened, a row in several groups counted at its first place), the shortcuts
// (Notion's reported ones: ⌘⇧K / ⌘⇧J on a Mac and in the desktop app; Ctrl+Shift+K / J elsewhere,
// F28; each with a second chord no browser or system keeps, for when the browser takes the first:
// ⌃⇧K / J on a Mac (Chrome's ⌘⇧J is Downloads, Firefox's the Browser Console), Alt+K / J on Windows
// and Linux, never Alt+Shift, which is Windows' keyboard layout switch, P5-R83 M5), the views that
// hold the rows (a database view registers its store while it shows), and the address:
// `?peek=<row>` is pushed when a row opens (Back closes the peek), replaced when it moves.

export type Mode = 'side' | 'center';

/** How a row opens: a phone always opens it as a full-screen center layer, whatever the view's `open_in` says (mobile web plan R4). */
export function peekMode(open: string, phone: boolean): Mode {
  return phone || open === 'center' ? 'center' : 'side';
}

/** Row ids in the order shown, each once (its first place: a row of a multi-value grouping shows in several groups, P5-R63). */
export function peekOrder(items: Iterable<{ id: string } | { row: { id: string } }>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const it of items) {
    const id = 'row' in it ? it.row.id : it.id;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * The order a view draws its rows in when it is not the store's (a calendar: day by day as its grid
 * reads, then "Tarihsiz"; review M4), kept per store while that view shows.
 */
const drawnOrders = new WeakMap<DbStore, readonly string[]>();
export function setDrawnOrder(store: DbStore, ids: readonly string[] | null): void {
  if (ids) drawnOrders.set(store, ids);
  else drawnOrders.delete(store);
}
/** The rows a peek walks for `store`: the order its view draws them in, else the store's. */
export function rowOrder(store: Pick<DbStore, 'getState'>): string[] {
  const drawn = drawnOrders.get(store as DbStore);
  return drawn ? [...drawn] : peekOrder(store.getState().rows);
}

/** The rows before and after `current` in `order` (null at an end, or when `current` is not in it). */
export function neighbours(order: string[], current: string): { prev: string | null; next: string | null } {
  const i = order.indexOf(current);
  if (i < 0) return { prev: null, next: null };
  return { prev: order[i - 1] ?? null, next: order[i + 1] ?? null };
}

type KeyLike = { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean };

/**
 * The peek's step for a key: -1 previous (K), 1 next (J), 0 none. On a Mac ⌘⇧ or ⌃⇧; elsewhere
 * Ctrl+Shift or Alt alone (Alt+Shift switches the keyboard layout on Windows, P5-R83 M5). The
 * letter is the key's own (its layout's label), except with Alt, which types another character on
 * some layouts: then it is read from `code` (review m4).
 */
export function peekStep(e: KeyLike, platform: Platform): -1 | 0 | 1 {
  const letter = (e.altKey && e.code && /^Key[A-Z]$/.test(e.code) ? e.code.slice(3) : e.key).toUpperCase();
  if (letter !== 'J' && letter !== 'K') return 0;
  const ok =
    platform === 'mac'
      ? e.shiftKey && !e.altKey && e.metaKey !== e.ctrlKey
      : !e.metaKey && ((e.ctrlKey && e.shiftKey && !e.altKey) || (e.altKey && !e.ctrlKey && !e.shiftKey));
  if (!ok) return 0;
  return letter === 'J' ? 1 : -1;
}

/** Whether no layer (a menu, a window, the quick find) opened after `el` (the peek's own frame is one: it covers the page on purpose). */
export const peekOnTop = (el: HTMLElement): boolean =>
  ![...el.ownerDocument.querySelectorAll('[data-layer]')].some((l) => l !== el && el.compareDocumentPosition(l) & Node.DOCUMENT_POSITION_FOLLOWING);

/**
 * The step of a key for the peek whose layer is `el`: 0 unless the peek is the top layer, so the
 * row behind a window opened over it (the quick find, a menu) never moves (fix round 2, N2).
 */
export const peekStepOver = (e: KeyLike, platform: Platform, el: HTMLElement | null): -1 | 0 | 1 => (el && peekOnTop(el) ? peekStep(e, platform) : 0);

/** The chords shown in the buttons' tooltips, joined by `or` (`aria-keyshortcuts` names the same). */
export function peekKeys(platform: Platform, step: -1 | 1, or = '/'): { shown: string; aria: string } {
  const l = step < 0 ? 'K' : 'J';
  if (platform === 'mac') return { shown: `⌘⇧${l} ${or} ⌃⇧${l}`, aria: `Meta+Shift+${l} Control+Shift+${l}` };
  return { shown: `Ctrl+Shift+${l} ${or} Alt+${l}`, aria: `Control+Shift+${l} Alt+${l}` };
}

/**
 * After a click on an arrow (`from`: the row shown then), what a render does with focus (review m9,
 * re-review N1). Focus lost (on the page, or on the arrow now disabled) goes to the panel, and the
 * watch ends. Focus kept on a working control ends the watch only once the row changed: while the
 * next page loads (`loadMore`) the row is the same and the arrow may still turn disabled.
 */
export function focusAfterArrow(from: string | null, rowId: string, focus: 'lost' | 'kept'): { panel: boolean; watching: boolean } {
  if (from === null) return { panel: false, watching: false };
  if (focus === 'lost') return { panel: true, watching: false };
  return { panel: false, watching: from === rowId };
}

// --- the views a peek moves through ----------------------------------------------------------------

/** A database view while it shows: its store (rows in the order shown, `loadMore`) and where its rows open. */
export type PeekSource = {
  store: DbStore;
  mode(): Mode | 'full';
  /** The view's own element: a closed peek gives focus back to a row control inside it (two blocks of one database on a page, re-review N4). */
  root?(): HTMLElement | null;
};

const sources = new Set<PeekSource>();
const listeners = new Set<() => void>();
let version = 0;
const emit = () => {
  version++;
  for (const l of [...listeners]) l();
};

/** A view shows: a peek of one of its rows moves through it. Returns the unregistration. */
export function registerPeekSource(source: PeekSource): () => void {
  sources.add(source);
  emit();
  return () => {
    sources.delete(source);
    // The opener goes with its view: its store is not kept alive past it (review M8).
    if (opener === source) opener = null;
    emit();
  };
}

/** The view a row was opened from (Plan 5 Task 10, N3): its own rows are walked first, so two blocks of one database on a page each walk their own. */
let opener: PeekSource | null = null;

/** The view a row is opened from: the peek moves through its rows while it holds the row. */
export function setPeekOpener(source: PeekSource | null): void {
  opener = source;
  emit();
}

/** The view that holds `rowId`: the one it was opened from, else the last registered, else null. */
export function sourceOf(rowId: string): PeekSource | null {
  if (opener && sources.has(opener) && opener.store.hasRow(rowId)) return opener;
  const list = [...sources].reverse();
  return list.find((s) => s.store.hasRow(rowId)) ?? null;
}

/** Re-renders the caller when a view starts or stops showing. */
export function usePeekSources(): number {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => version,
    () => version,
  );
}

/** The view holding `rowId`, kept current as views start, stop and load rows. */
export function usePeekSource(rowId: string): PeekSource | null {
  const v = usePeekSources();
  const subscribe = useCallback(
    (l: () => void) => {
      const offs = [...sources].map((s) => s.store.subscribe(l));
      return () => offs.forEach((off) => off());
    },
    // A view started or stopped: every view's store again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [v],
  );
  return useSyncExternalStore(subscribe, () => sourceOf(rowId), () => null);
}

/** A view's control that opens row `id` (a table's "Aç", a card, a list line, a calendar event), when drawn: focus goes back to it when a peek closes (review M6). */
export function rowControl(id: string, root: ParentNode = document): HTMLElement | null {
  const q = CSS.escape(id);
  return root.querySelector<HTMLElement>(
    [
      `tr[data-row="${q}"] [data-testid="db-open-row"]`,
      `.board-card[data-row="${q}"] .board-card-title`,
      `[data-card="${q}"]`,
      `li[data-row="${q}"] .db-list-open`,
      `[data-cal-event][data-row="${q}"]`,
      `[data-testid="cal-no-date-row"][data-row="${q}"]`,
    ].join(', '),
  );
}

/** Resolves once `store` loads no page (at once when it loads none). */
export function loaded(store: Pick<DbStore, 'getState' | 'subscribe'>): Promise<void> {
  if (!store.getState().loadingMore) return Promise.resolve();
  return new Promise((done) => {
    const off = store.subscribe(() => {
      if (store.getState().loadingMore) return;
      off();
      done();
    });
  });
}

/** How many times `nextRow` asks for the next page when the store drops its answer. */
export const NEXT_PAGE_TRIES = 3;

/**
 * The row after `rowId` in the order the peek walks (null at the view's end). At the end of the rows
 * held the next page loads first: one the table under the peek is loading already is waited for
 * (`loadMore` returns at once then). A page whose answer the store dropped because a re-read
 * replaced its rows meanwhile (the live socket's first `open` re-reads the first page right after
 * the view loads; a notice does too: db-store's `loadMore` drops it, "the next one reads again") is
 * asked for again, a few times at most, so a step pressed then still moves.
 */
export async function nextRow(store: Pick<DbStore, 'getState' | 'subscribe' | 'loadMore'>, rowId: string, tries = NEXT_PAGE_TRIES): Promise<string | null> {
  const next = () => neighbours(rowOrder(store), rowId).next;
  let to = next();
  for (let i = 0; !to && i < tries && store.getState().hasMore && rowOrder(store).includes(rowId); i++) {
    await store.loadMore();
    await loaded(store);
    to = next();
  }
  return to;
}

// --- the address ---------------------------------------------------------------------------------

/** The address of `pageId` with the view `view` and the peek of `row` (none when null). */
export function peekPath(pageId: string, view: string | null, row: string | null): string {
  const q = new URLSearchParams();
  if (view) q.set('v', view);
  if (row) q.set('peek', row);
  const s = q.toString();
  return `/p/${pageId}${s ? `?${s}` : ''}`;
}

const MARK = 'ernPeek';
const marked = () => (history.state as Record<string, unknown> | null)?.[MARK] === true;
/** Marks the history entry shown as one a peek opened (closing it goes back). */
const mark = () => history.replaceState({ ...(history.state as object | null), [MARK]: true }, '');

/** Opens `row` in a peek over `pageId`'s view: a new history entry, so Back closes it. */
export function openPeek(pageId: string, view: string | null, row: string): void {
  const path = peekPath(pageId, view, row);
  if (location.pathname + location.search === path) return;
  afterSettled(() => {
    navigate(path);
    mark();
  });
}

/** Shows another row in the open peek (the entry is replaced: Back still closes the peek). */
export function movePeek(pageId: string, view: string | null, row: string): void {
  afterSettled(() => {
    const was = marked();
    navigate(peekPath(pageId, view, row), { replace: true });
    if (was) mark();
  });
}

/** Closes the peek: back to the entry it opened from when it opened here, else the address without it. */
export function closePeek(pageId: string, view: string | null): void {
  // Phone overlays opened over the peek pushed entries of their own (copies of its state): back past them too.
  if (marked()) history.go(-(1 + overlayDepth()));
  else navigate(peekPath(pageId, view, null), { replace: true });
}

// --- the side panel's width ----------------------------------------------------------------------

const WIDTH_KEY = 'ern:peek-width';
/** The side peek's least width (parity §3.3, "tahmin"). */
export const MIN_PEEK = 480;

/** The side peek's width kept in this browser (null: half the window). */
export function savedPeekWidth(): number | null {
  try {
    const n = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(n) && n >= MIN_PEEK ? n : null;
  } catch {
    return null;
  }
}

export function savePeekWidth(px: number): void {
  try {
    localStorage.setItem(WIDTH_KEY, String(Math.round(px)));
  } catch {
    // Private mode: the width lasts for this page only.
  }
}

/** The side peek's width in a window `width` wide: the kept one (or half), at least MIN_PEEK, and leaving 240 px of the page. */
export function peekWidth(saved: number | null, width: number): number {
  const want = saved ?? width / 2;
  return Math.round(Math.max(Math.min(MIN_PEEK, width), Math.min(want, width - 240)));
}

/**
 * A side peek with the comments panel beside it (Plan 6 Task 5, review round 1): the peek gives up
 * the panel's width when both would not fit in the page area (`area`), so the panel never starts
 * off the left edge; when even then less than MIN_PEEK would be left, the panel goes inside the peek
 * instead (over its right side, as in the center peek). Closed: the peek as it is.
 */
export function sidePeekBeside(width: number, area: number, open: boolean, panel: number): { width: number; inside: boolean } {
  if (!open || width + panel <= area) return { width, inside: false };
  if (area - panel < MIN_PEEK) return { width, inside: true };
  return { width: area - panel, inside: false };
}
