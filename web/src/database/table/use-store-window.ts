import { useEffect, useRef } from 'react';
import { PAGE_SIZE, type DbState, type DbStore } from '../db-store';
import { loadAction, type Item } from './virtual-rows';

// The store's side of a virtual list (Plan 5 Task 5, F4; shared by the table, the gallery and the
// board, Task 12 review I5): the items drawn (`items[start, end)`) tell the store their list
// indexes (`setWindow`, rows and placeholders only; a group's header or end has none), and near
// the rows not loaded yet the next page loads (`loadAction`): the next page, the last page alone
// (`jumpToEnd`), the page at a placeholder far from the rows held (`loadAt`: a scrollbar dragged to
// the middle is one read, P5-R83) or, in a grouped list with stale rows held, a group's own entries. With a load
// limit nothing loads here ("Daha fazla yükle" does), and rows held but stale after a notice are
// no rows to load (Task 3 re-review, Task 5 review I1).

/** Rows of the view not held yet: the gap's, else those past the rows held. */
export const unloadedOf = (state: Pick<DbState, 'gap' | 'total' | 'rows'> & { listed?: number }) => Math.max(0, (state.listed ?? state.total) - state.rows.length);

export function useStoreWindow(store: DbStore, state: DbState, items: readonly Item[], start: number, end: number, limit: number | null): void {
  const reported = useRef('');
  useEffect(() => {
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = start; i < end; i++) {
      const it = items[i];
      const x = it?.kind === 'row' ? it.index : it?.kind === 'placeholder' ? it.index : null;
      if (x === null || x === undefined) continue;
      lo = Math.min(lo, x);
      hi = Math.max(hi, x);
    }
    if (lo === Infinity) return;
    const key = `${lo}:${hi}`;
    if (reported.current === key) return;
    reported.current = key;
    store.setWindow(lo, hi);
  }, [store, items, start, end]);
  const unloaded = unloadedOf(state);
  useEffect(() => {
    if (state.status !== 'ready') return;
    const action = loadAction(items, start, end, {
      limited: limit !== null,
      hasMore: state.hasMore,
      unloaded,
      busy: state.loadingMore,
      gap: !!state.gap,
      gapAt: state.gap?.at,
      total: state.total,
      held: state.rows.length,
      stale: state.staleRows.size,
      pageSize: PAGE_SIZE,
    });
    if (!action) return;
    // The window's own loads: after a failure they wait out the store's backoff (round 4 C1), and run
    // again when it ends (`loadRetry`).
    const auto = { auto: true };
    if (action === 'end') void store.jumpToEnd(auto);
    else if (action === 'more') void store.loadMore(undefined, auto);
    else if ('at' in action) void store.loadAt(action.at, auto);
    else void store.loadMore(action.group, auto);
  }, [store, items, start, end, limit, state.hasMore, state.loadingMore, state.status, state.gap, state.total, state.rows.length, state.staleRows, state.loadRetry, unloaded]);
}
