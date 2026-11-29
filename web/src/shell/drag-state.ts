import { useSyncExternalStore } from 'react';
import type { Zone } from './dnd';

// What is being dragged in the sidebar and where the blue drop hint is.

export const DRAG_TYPE = 'application/x-ernation-page';

type Hint = { key: string; zone: Zone } | null;
let dragged: string | null = null;
let hint: Hint = null;
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};

export const getDragged = () => dragged;
export function startDrag(id: string) {
  dragged = id;
  hint = null;
  emit();
}
export function endDrag() {
  dragged = null;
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
