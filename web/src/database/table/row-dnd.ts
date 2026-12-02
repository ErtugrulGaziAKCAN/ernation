import { STATUS_GROUP_PREFIX, type GroupBy, type PropertyDef, type RowMove } from '@ernation/shared';
import type { Item } from './virtual-rows';

// Dragging a table row by its handle (Plan 5 Task 5, `edit_content`): where it lands. The upper
// half of a row places it before that row, the lower half after; a group header places it first in
// that group. `after` is the row before it in its group (database order within a group is the
// view's order there); first in a group is `before` that group's first row as the table shows it,
// or no anchor in a group with no row shown (only the value changes): the server never works out
// which rows are in a group (P5-R81). Only an ungrouped list's top is `after: null` (first of the
// database). In a grouped view the move names the dragged entry's group
// (`RowMove.group`, `from` = `to` within it), and a drop into another group changes the grouped
// property (Task 2 `groupChange` on the server). A sorted view refuses: its rows follow the
// sort (the table says "Sıralama açıkken satırlar elle taşınamaz.").

export type Drop = Pick<RowMove, 'after' | 'before' | 'group' | 'sub_group'>;

/**
 * A group key as a move writes it: a status grouped by its groups takes `group:<id>` (Task 2), where
 * the query's groups name the bare id. Shared by the table, the gallery and the board.
 */
export function moveKey(prop: PropertyDef | undefined, by: GroupBy['by'], key: string): string {
  return prop?.type === 'status' && by === 'group' && key !== '' && !key.startsWith(STATUS_GROUP_PREFIX) ? `${STATUS_GROUP_PREFIX}${key}` : key;
}

/** The group (and sub-group) keys of an item's path. */
function keysOf(path: string | null): { group: string | null; sub: string | null } {
  if (path === null) return { group: null, sub: null };
  const at = path.indexOf('\u0000');
  return at < 0 ? { group: path, sub: null } : { group: path.slice(0, at), sub: path.slice(at + 1) };
}

/**
 * Where the dragged row (`drag`: its id and group keys) lands when dropped on `items[overIndex]`,
 * `offsetY` px into that item of `height` px; null when nothing moves (its own place, a
 * placeholder, a sorted view). `view.group`/`view.subGroup`: the grouped properties.
 */
export function dropTarget(
  items: readonly Item[],
  overIndex: number,
  offsetY: number,
  height: number,
  drag: { id: string; group?: string; sub_group?: string },
  view: { sorted: boolean; group?: string; subGroup?: string; groupKey?(key: string): string; subGroupKey?(key: string): string },
): Drop | null {
  if (view.sorted) return null;
  const over = items[overIndex];
  if (!over || over.kind === 'placeholder') return null;
  let path: string | null;
  /** The index after which the row goes (in `items`), or -1 / a header's index: first in its group. */
  let afterIndex: number;
  if (over.kind === 'row') {
    path = over.path;
    afterIndex = offsetY < height / 2 ? overIndex - 1 : overIndex;
  } else if (over.kind === 'group') {
    // A sub-grouped group's own header holds no rows: its first sub-group's.
    if (view.subGroup && over.level === 0) return null;
    path = over.path;
    afterIndex = overIndex;
  } else {
    // A group's end: after its last row.
    path = over.path;
    afterIndex = overIndex - 1;
  }
  // The row before the drop place in the same group, the dragged row left out: null at the group's
  // start (its header, the list's top); undefined beside rows not loaded yet (a placeholder), whose
  // neighbours are unknown, so no drop there (Task 5 review I4: never "first of the database").
  const rowBefore = (from: number, skip: string): string | null | undefined => {
    for (let i = from; i >= 0; i--) {
      const it = items[i]!;
      if (it.kind === 'placeholder' && it.path === path) return undefined;
      if (it.kind !== 'row' || it.path !== path) return null;
      if (it.row.id !== skip) return it.row.id;
    }
    return null;
  };
  // The first row of the group from the drop place on, the dragged row left out: the anchor of
  // "first in this group"; undefined when a placeholder comes first (unknown), null when the group
  // shows no row (an empty or collapsed group: no anchor).
  const rowFrom = (from: number, skip: string): string | null | undefined => {
    for (let i = from; i < items.length; i++) {
      const it = items[i]!;
      if (it.kind === 'placeholder' && it.path === path) return undefined;
      if (it.kind !== 'row' || it.path !== path) return null;
      if (it.row.id !== skip) return it.row.id;
    }
    return null;
  };
  const after = rowBefore(afterIndex, drag.id);
  if (after === undefined) return null;
  const { group, sub } = keysOf(path);
  let out: Drop;
  if (after !== null || path === null) out = { after };
  else {
    const first = rowFrom(afterIndex + 1, drag.id);
    if (first === undefined) return null;
    out = first === null ? {} : { before: first };
  }
  const gk = (k: string) => view.groupKey?.(k) ?? k;
  const sk = (k: string) => view.subGroupKey?.(k) ?? k;
  // A grouped move always names the entry's own group (and sub-group), even within it: a row in two
  // groups is two entries, and the store moves the one dragged (Task 5 re-review I2b; the server
  // writes no value when `from` = `to`, P5-R49 M2).
  if (view.group && group !== null) out.group = { property: view.group, from: gk(drag.group ?? ''), to: gk(group) };
  if (view.subGroup && sub !== null) out.sub_group = { property: view.subGroup, from: sk(drag.sub_group ?? ''), to: sk(sub) };
  const moved = (out.group && out.group.from !== out.group.to) || (out.sub_group && out.sub_group.from !== out.sub_group.to);
  // Where it already is (the row before it is `after`, or the row after it is `before`, in its own group): nothing moves.
  if (!moved) {
    const own = items.findIndex((i) => i.kind === 'row' && i.row.id === drag.id && i.path === path);
    if (own >= 0 && 'after' in out && rowBefore(own - 1, drag.id) === out.after) return null;
    if (own >= 0 && 'before' in out && rowFrom(own + 1, drag.id) === out.before) return null;
    if (own >= 0 && !('after' in out) && !('before' in out)) return null;
  }
  return out;
}
