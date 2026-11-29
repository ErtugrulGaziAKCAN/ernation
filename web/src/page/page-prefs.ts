import { createPref, isStringRecord } from '../ui/prefs';

// "Tam genişlik" per page, kept in this browser until Plan 4 stores page
// options on the server (parity 2.5: per page, no global default).

export const fullWidthPages = createPref<Record<string, boolean>>('ern.fullWidth', {}, isStringRecord);

export function toggleFullWidth(pageId: string) {
  fullWidthPages.set((m) => {
    const next = { ...m };
    if (next[pageId]) delete next[pageId];
    else next[pageId] = true;
    return next;
  });
}
