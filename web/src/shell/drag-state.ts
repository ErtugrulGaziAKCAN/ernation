import { useSyncExternalStore } from 'react';
import type { Zone } from './dnd';

// What is being dragged in the sidebar and where the blue drop hint is. A database row dragged
// out of a table (Plan 7 Task 4b) is dragged here too, with its database: it is in no tree.

export const DRAG_TYPE = 'application/x-ernation-page';

type Hint = { key: string; zone: Zone } | null;
let dragged: string | null = null;
/** The database of the dragged row (a table's row handle), else null: a page of the tree. */
let draggedRowDb: string | null = null;
let hint: Hint = null;
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};

export const getDragged = () => dragged;
export const getDraggedRowDb = () => draggedRowDb;
/** A drag starts: a tree page, or (`rowDb`) a row of that database dragged out of a view. */
export function startDrag(id: string, rowDb: string | null = null) {
  dragged = id;
  draggedRowDb = rowDb;
  hint = null;
  emit();
}
export function endDrag() {
  dragged = null;
  draggedRowDb = null;
  hint = null;
  emit();
}
export function setHint(next: Hint) {
  if (hint?.key === next?.key && hint?.zone === next?.zone) return;
  hint = next;
  emit();
}

export function useDropHint(key: string): Zone | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => (hint?.key === key ? hint.zone : null),
    () => null,
  );
}
