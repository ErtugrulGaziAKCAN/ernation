import { useSyncExternalStore } from 'react';
import { api, type BacklinkPage, type PageDetail, type PagePatch, type TreePage } from '../api';
import type { BacklinksMode, PageMeta, RoomEnd, RoomStatus } from '../editor/room';
import { errorText } from '../i18n';
import { canEdit, canEditContent } from '../shell/tree-model';
import { toast } from '../ui/toast';

// What the open page shows besides the tree row: its detail (GET /api/pages/:id: cover,
// lock, view options), the live room's state (PageEditor writes it: connection, read-only,
// too large, ended) and "Bana aç" (this tab only, in memory). PageView, the lazy editor and
// the topbar's "⋯" menu share it here, so the shell does not load the editor to read it.

/** `empty`: the synced body holds no content (only empty paragraphs); null until the editor knows (an empty row offers its templates, Plan 6 Task 8). */
export type RoomView = { status: RoomStatus; readonly: boolean; tooLarge: boolean; ended: RoomEnd | null; empty?: boolean | null; droppedOffline?: boolean; maintenance?: boolean };
export type PageState = { detail: PageDetail | null; failed: boolean; room: RoomView; unlocked: boolean };

/** Backlinks GET /api/pages/:id carries (the worker's BACKLINKS_FIRST). */
export const BACKLINKS_FIRST = 20;
/** Backlinks GET /api/pages/:id/backlinks lists at most (the worker's BACKLINKS_MAX). */
export const BACKLINKS_MAX = 200;

const NO_ROOM: RoomView = { status: 'connecting', readonly: false, tooLarge: false, ended: null };
const EMPTY: PageState = { detail: null, failed: false, room: NO_ROOM, unlocked: false };

const states = new Map<string, PageState>();
const listeners = new Set<() => void>();

const get = (id: string): PageState => states.get(id) ?? EMPTY;
function set(id: string, next: (s: PageState) => PageState) {
  states.set(id, next(get(id)));
  for (const l of [...listeners]) l();
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const pageState = (id: string): PageState => get(id);
export const usePageState = (id: string | null): PageState => useSyncExternalStore(subscribe, () => (id ? get(id) : EMPTY), () => EMPTY);

/** Reads the page's detail (on every open: another person may have changed it meanwhile). */
export async function loadPage(id: string): Promise<void> {
  try {
    const detail = await api.getPage(id);
    set(id, (s) => ({ ...s, detail, failed: false }));
  } catch (e) {
    set(id, (s) => ({ ...s, failed: true }));
    toast(errorText(e));
  }
}

/** The room sent new page fields (`meta`), or this tab saved some. */
export function applyMeta(id: string, meta: Partial<PageMeta>) {
  const { backlinks: mode, ...rest } = meta;
  // Locked again (by anyone): this tab's "Bana aç" ends with it.
  set(id, (s) =>
    s.detail
      ? { ...s, detail: { ...s.detail, ...rest, ...(mode ? { backlinks: withBacklinksMode(s.detail.backlinks, mode) } : {}) }, unlocked: meta.locked === true && !s.detail.locked ? false : s.unlocked }
      : s,
  );
}

/**
 * The room's `meta` message (another tab or person changed the options): applied, and when it turns
 * backlinks on from 'off' (no count was read) the detail is read again. The room sends it after the
 * D1 write, so that read sees the new mode (Task 6 re-review m-B).
 */
export function applyRoomMeta(id: string, meta: Partial<PageMeta>) {
  applyMeta(id, meta);
  reloadStaleBacklinks(id);
}

/** Reads the detail again when its backlinks were switched on from 'off' here (their count and first 20 were never read). */
function reloadStaleBacklinks(id: string) {
  const b = get(id).detail?.backlinks;
  if (b?.stale && b.mode !== 'off') void loadPage(id);
}

/** A new backlinks mode over what the detail holds: the count and list stay, unless they were never read (the mode was 'off'). */
function withBacklinksMode(current: PageDetail['backlinks'], mode: BacklinksMode): NonNullable<PageDetail['backlinks']> {
  if (!current || current.mode === mode) return current ?? { mode, stale: true };
  return { ...current, mode, stale: current.stale || current.mode === 'off' };
}

/**
 * The backlink list the page loaded on show (`Backlinks`, at most BACKLINKS_MAX): its newest ones
 * replace the detail's. A list shorter than the cap is all of them (its length is the count); a full
 * one keeps the count the detail read (a page with more than 200 backlinks still says so).
 */
export function setBacklinks(id: string, pages: BacklinkPage[]) {
  set(id, (s) => {
    const b = s.detail?.backlinks;
    if (!s.detail || !b) return s;
    return { ...s, detail: { ...s.detail, backlinks: { ...b, count: pages.length < BACKLINKS_MAX ? pages.length : Math.max(b.count ?? 0, pages.length), first: pages.slice(0, BACKLINKS_FIRST) } } };
  });
}

export function setRoomView(id: string, patch: Partial<RoomView>) {
  set(id, (s) => ({ ...s, room: { ...s.room, ...patch } }));
}

/** The editor closed: the next open starts from a fresh room state. */
export function clearRoomView(id: string) {
  set(id, (s) => ({ ...s, room: NO_ROOM }));
}

/** "Bana aç": this tab edits the locked page; everyone else (and a reload) stays locked. */
export function unlockForMe(id: string) {
  set(id, (s) => ({ ...s, unlocked: true }));
}

/** Saves cover, lock or view options: shown at once, put back if the server refuses. */
export async function savePage(id: string, fields: PagePatch): Promise<void> {
  const before = get(id).detail;
  applyMeta(id, fields);
  try {
    const detail = await api.patchPage(id, fields);
    // A PATCH answers the backlinks mode only: the count and list read on open stay.
    set(id, (s) => ({ ...s, detail: s.detail ? { ...s.detail, ...detail, backlinks: s.detail.backlinks } : detail }));
    // Switched on from 'off': read the count now that the PATCH landed (a read sent with it could see 'off').
    reloadStaleBacklinks(id);
  } catch (e) {
    if (before) set(id, (s) => ({ ...s, detail: before }));
    toast(errorText(e));
  }
}

/**
 * Whether this tab may type in the page body: content-write level, a live page, the room did
 * not say read-only or end, and a locked page only after "Bana aç". The room does not enforce
 * the lock (Notion's lock is no security control); the write right is the room's.
 */
export function bodyEditable(page: TreePage, s: PageState): boolean {
  // The detail's level: read on open and again whenever the room says the write right changed
  // (the tree row can trail by a poll interval).
  if (!s.detail || s.detail.id !== page.id || !canEditContent(s.detail) || s.detail.trashed_at !== null) return false;
  // A database template's body is the database's to change: `edit` (P6-R65 I1; the room says the same).
  if (s.detail.template && !canEdit(s.detail)) return false;
  if (s.room.readonly || s.room.ended) return false;
  return !s.detail.locked || s.unlocked;
}

// The version history panel (Plan 3 Task 10): the topbar's "Geçmiş" and "⋯ › Sürüm geçmişi" open
// it, the editor chunk draws it beside the page. One page at a time, this tab only.
// The comments panel (Plan 6 Task 5) is the other side panel: the topbar's or the peek's "Yorumlar"
// opens it for that page (or row); opening one of the two closes the other.
let historyPage: string | null = null;
let commentsPage: string | null = null;
const historyListeners = new Set<() => void>();
const emitPanels = () => {
  for (const l of [...historyListeners]) l();
};
const setHistoryPage = (id: string | null) => {
  if (historyPage === id) return;
  historyPage = id;
  if (id !== null) commentsPage = null;
  emitPanels();
};
const setCommentsPage = (id: string | null) => {
  if (commentsPage === id) return;
  commentsPage = id;
  if (id !== null) historyPage = null;
  emitPanels();
};
const subscribeHistory = (l: () => void) => {
  historyListeners.add(l);
  return () => historyListeners.delete(l);
};

export const openHistory = (id: string) => setHistoryPage(id);
/** Closes the panel (of `id` only, when given: a page that closed does not close another's). */
export const closeHistory = (id?: string) => {
  if (id === undefined || historyPage === id) setHistoryPage(null);
};
export const useHistoryOpen = (id: string | null): boolean =>
  useSyncExternalStore(subscribeHistory, () => id !== null && historyPage === id, () => false);

export const openComments = (id: string) => setCommentsPage(id);
/** Closes the comments panel (of `id` only, when given: a page or peek that closed does not close another's). */
export const closeComments = (id?: string) => {
  if (id === undefined || commentsPage === id) setCommentsPage(null);
};
export const commentsOpen = (id: string): boolean => commentsPage === id;
export const useCommentsOpen = (id: string | null): boolean =>
  useSyncExternalStore(subscribeHistory, () => id !== null && commentsPage === id, () => false);

/**
 * Whether the page's version history may be opened and a version restored: the content-write
 * level on a live page with a body (not a database) whose room did not end. The lock and the
 * room's read-only state do not hide it: a restore is how a frozen room is repaired.
 */
export function historyAllowed(s: PageState): boolean {
  // A database template's versions are restored with `edit` (P6-R65 I1).
  return !!s.detail && s.detail.kind !== 'database' && (s.detail.template ? canEdit(s.detail) : canEditContent(s.detail)) && s.detail.trashed_at === null && !s.room.ended;
}
