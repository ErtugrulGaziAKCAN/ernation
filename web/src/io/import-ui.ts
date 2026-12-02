import { useSyncExternalStore } from 'react';
import type { Schema } from '@ernation/shared';
import type { ParentRef } from '../api';

// Whether the import window (ImportDialog.tsx, loaded when first opened) is open, and into what
// (Plan 6 Task 10). The sidebar's "İçe aktar" asks where (`target` null); a page's "⋯ › İçe
// aktar" names the page; a database's "⋯ › CSV ile birleştir" names the database to merge into.

/** What the window imports into: `target` (null: the window asks), or a database to merge a CSV into. */
export type ImportRequest = { target: ParentRef | null; merge?: { id: string; schema: Schema } };

let request: ImportRequest | null = null;
const listeners = new Set<() => void>();

/** Opens the import window (null closes it). */
export function openImport(r: ImportRequest | null) {
  request = r;
  for (const l of [...listeners]) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useImportRequest = () => useSyncExternalStore(subscribe, () => request, () => request);
