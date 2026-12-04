import { useSyncExternalStore } from 'react';
import { api } from '../../api';
import { askablePagesOnly, createRefTitles, type RefAnswers } from './ref-titles';

// The session's one resolver of titles the tree lacks (ref-titles.ts), for page references. The
// tree store resets it with the tree (sign-out, workspace switch) and the change poll refreshes it.

export const refTitles = createRefTitles({ fetchTitles: askablePagesOnly((ids) => api.pageTitles(ids)) });

/** The answers so far (a new map whenever one arrives). */
export function useRefAnswers(): RefAnswers {
  return useSyncExternalStore(refTitles.subscribe, refTitles.snapshot, refTitles.snapshot);
}
