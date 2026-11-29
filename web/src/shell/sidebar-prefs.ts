import { createPref, isStringRecord } from '../ui/prefs';

// Sidebar layout kept per browser: width, collapsed, collapsed sections and
// expanded rows (keyed by section and page, like Notion: the same page can be
// open under Favorites and closed in its teamspace).

export const SIDEBAR_DEFAULT = 270;
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 480;

type Layout = { width: number; collapsed: boolean };
const isLayout = (v: unknown): v is Layout =>
  !!v && typeof v === 'object' && typeof (v as Layout).width === 'number' && typeof (v as Layout).collapsed === 'boolean';

export const sidebarLayout = createPref<Layout>('ern.sidebar', { width: SIDEBAR_DEFAULT, collapsed: false }, isLayout);
export const clampWidth = (w: number) => Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w)));

/** Section key → collapsed. */
export const collapsedSections = createPref<Record<string, boolean>>('ern.sections', {}, isStringRecord);
/** Row key (section:page or ts:<id>) → expanded. */
export const expandedRows = createPref<Record<string, boolean>>('ern.expanded', {}, isStringRecord);

export function expandRow(key: string) {
  if (!expandedRows.get()[key]) expandedRows.set((m) => ({ ...m, [key]: true }));
}
export function toggleRow(key: string) {
  expandedRows.set((m) => {
    const next = { ...m };
    if (next[key]) delete next[key];
    else next[key] = true;
    return next;
  });
}
export function toggleSection(key: string) {
  collapsedSections.set((m) => ({ ...m, [key]: !m[key] }));
}
