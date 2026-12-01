import type { FullView } from '@ernation/shared';
import type { QueryBody } from '../../api';

// What a board view's query asks besides the view (Plan 5 Task 6), shared by the store
// (db-store.ts) and the board: each column's first rows (`per_group`, F23) and the column
// calculation ("Sütun hesabı", `board.column_calc`) in place of the table's calculations.

/** Cards a column shows before "Daha fazla yükle" when the view sets no load limit (Notion). */
export const BOARD_PER_GROUP = 25;

/** A board's cards per column: its load limit, else 25. */
export const perGroupOf = (view: FullView): number => view.load_limit ?? BOARD_PER_GROUP;

/** A grouped board: its columns page per group. */
export const isGroupedBoard = (view: FullView | null): view is FullView => !!view && view.type === 'board' && !!view.group_by;

/** The parts of every query a board view sends: its column calculation (none: no calculation). */
export function boardQuery(view: FullView | null): Partial<QueryBody> {
  if (!view || view.type !== 'board') return {};
  const c = view.board.column_calc;
  return { calculations: c ? { [c.property]: c.fn } : {} };
}
