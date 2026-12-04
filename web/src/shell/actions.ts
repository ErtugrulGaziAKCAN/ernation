import { useSyncExternalStore } from 'react';
import { api, ApiError, TIMED_OUT, type After, type ParentRef, type User } from '../api';
import { errorText, messages } from '../i18n';
import { updateMe } from '../me';
import { resolvedTheme, setTheme } from '../theme';
import { toast } from '../ui/toast';
import { startTypeAhead } from '../ui/type-ahead';
import { moveNotice } from './dnd';
import { tabsStore } from './tabs-store';
import { patchLocalPage, refreshTree, setLocalFavorite } from './tree-store';
import { expandRow } from './sidebar-prefs';

// Page actions shared by the sidebar, the top bar and the page header. Each
// one calls the API, shows the server's error (in the user's language) on failure and refetches
// the tree on success.

const fail = (e: unknown) => toast((e as Error).message || messages().unexpected);

/** Show a page: in a new tab (⌘-click, middle click) or in the active tab. */
export function openPage(pageId: string, opts: { newTab?: boolean; title?: string; icon?: string | null } = {}) {
  tabsStore().open(pageId, opts);
}

/**
 * A new page under `parent`; it opens in the active tab with its title focused. One at a time per
 * parent (Plan 6 Task 13, P6-R71 I1): pressing the same "Yeni sayfa" or "+" again while its page is
 * being made makes none (that button shows it is busy), while another parent's "+" makes its own
 * page, as in Notion. What is typed meanwhile lands in the new title (ui/type-ahead.ts). The
 * request gives up after CREATE_TIMEOUT_MS, so a stuck one never keeps a button busy.
 */
export async function createPage(parent: ParentRef, opts: { after?: After; expandKey?: string } = {}) {
  const key = parentKey(parent);
  if (creating.has(key)) return null;
  setCreating(key, true);
  // In the press's own handler: the keyboard leaves the button (or the page body) at once. The text
  // goes to this page's title only (with two parents in flight, to the one pressed last).
  let made: string | null = null;
  const typed = startTypeAhead({ target: (el) => made !== null && el.classList.contains('page-title') && el.dataset.pageId === made });
  try {
    const page = await api.createPage(parent, { after: opts.after });
    made = page.id;
    if (opts.expandKey) expandRow(opts.expandKey);
    await refreshTree();
    focusTitleOf = page.id;
    openPage(page.id, { title: '' });
    // Its title takes the focus (and the kept keys) on its first render; never hold the keys longer.
    setTimeout(() => typed.stop(), 3000);
    return page;
  } catch (e) {
    typed.stop('failed');
    fail(e);
    // A create that timed out may still land on the server: the tree shows it if it did (the
    // message says so), so a retry is not made blindly. Not awaited: a stalled server must not
    // keep the button busy (P6-R71 re-review 2, R2).
    if (e instanceof ApiError && e.code === TIMED_OUT) void refreshTree();
    return null;
  } finally {
    setCreating(key, false);
  }
}

const parentKey = (p: ParentRef) => `${p.kind}:${p.id}`;
/** Parents a page is being made under (createPage): their buttons show it and do nothing meanwhile. */
const creating = new Set<string>();
const creatingListeners = new Set<() => void>();
function setCreating(key: string, on: boolean) {
  if (on) creating.add(key);
  else creating.delete(key);
  for (const l of [...creatingListeners]) l();
}
const subscribeCreating = (l: () => void) => (creatingListeners.add(l), () => void creatingListeners.delete(l));
/** Whether a page is being made under `parent` (null: never): its "Yeni sayfa" or "+" is busy. */
export function useCreatingPage(parent: ParentRef | null): boolean {
  const key = parent ? parentKey(parent) : null;
  const read = () => key !== null && creating.has(key);
  return useSyncExternalStore(subscribeCreating, read, read);
}

/** The page whose title should take focus when it opens (just created). */
export let focusTitleOf: string | null = null;
export const consumeFocusTitle = (id: string) => {
  if (focusTitleOf !== id) return false;
  focusTitleOf = null;
  return true;
};

export async function renamePage(id: string, title: string) {
  patchLocalPage(id, { title });
  try {
    await api.patchPage(id, { title });
  } catch (e) {
    fail(e);
  }
  await refreshTree();
}

export async function setIcon(id: string, icon: string | null) {
  patchLocalPage(id, { icon });
  try {
    await api.patchPage(id, { icon });
  } catch (e) {
    fail(e);
  }
  await refreshTree();
}

/**
 * Moves a page (or a database row, `wasRow`) under `parent`. Under a database a page becomes its
 * row, and a row moved anywhere else becomes a page without its values (Plan 7 Task 4b): a toast
 * says which. Open views hear of their rows from the Workspace DO.
 */
export async function movePage(id: string, parent: ParentRef, after?: After, opts: { wasRow?: boolean } = {}) {
  try {
    const page = await api.movePage(id, parent, after);
    const notice = moveNotice(page.kind, opts.wasRow === true);
    if (notice) toast(messages().move[notice]);
  } catch (e) {
    fail(e);
  }
  await refreshTree({ masking: true });
}

/**
 * "Çoğalt" / ⌘D (P4-R7): a copy of the page right after it. From the page's "⋯" menu (`open`) the
 * copy opens; from the sidebar it is selected in place (its row takes the focus).
 */
export async function duplicatePage(id: string, opts: { open?: boolean } = {}) {
  // One copy of a page at a time (P4-R83 I3): a second request while the first runs does nothing.
  if (duplicating.has(id)) return null;
  duplicating.add(id);
  toast(messages().rowMenu.duplicating);
  try {
    const page = await api.duplicatePage(id);
    if (page.rewrite_incomplete) toast(messages().rowMenu.duplicateIncomplete);
    await refreshTree();
    if (opts.open) openPage(page.id, { title: page.title, icon: page.icon });
    else requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-testid="sidebar"] [data-page-id="${page.id}"] > [role="treeitem"]`)?.focus());
    return page;
  } catch (e) {
    toast(errorText(e));
    return null;
  } finally {
    duplicating.delete(id);
  }
}
/** Pages whose duplicate request is in flight. */
const duplicating = new Set<string>();

export async function trashPage(id: string) {
  const m = messages();
  try {
    await api.trashPage(id);
    toast(m.rowMenu.trashed, { label: m.rowMenu.undo, run: () => void restorePage(id) });
  } catch (e) {
    fail(e);
  }
  await refreshTree({ masking: true });
}

/** Restore from the trash; false (with the server's message shown) when it did not happen. */
export async function restorePage(id: string): Promise<boolean> {
  let ok = false;
  try {
    await api.restorePage(id);
    toast(messages().trash.restored);
    ok = true;
  } catch (e) {
    fail(e);
  }
  await refreshTree({ masking: true });
  return ok;
}

/** "Kalıcı olarak sil" from the trash; false (with the server's message shown) when it did not happen. */
export async function purgePage(id: string): Promise<boolean> {
  let ok = false;
  try {
    await api.purgePage(id);
    toast(messages().trash.deleted);
    ok = true;
  } catch (e) {
    fail(e);
  }
  await refreshTree({ masking: true });
  return ok;
}

export async function setFavorite(id: string, on: boolean, after?: After) {
  setLocalFavorite(id, on);
  try {
    if (on) await api.favorite(id, after);
    else await api.unfavorite(id);
  } catch (e) {
    fail(e);
  }
  await refreshTree();
}

/** The page's link (`<origin>/p/<id>`) to the clipboard: "Bağlantıyı kopyala" and ⌘L. */
export async function copyLink(id: string) {
  const m = messages();
  try {
    await navigator.clipboard.writeText(`${location.origin}/p/${id}`);
    toast(m.rowMenu.linkCopied);
  } catch {
    toast(m.rowMenu.copyFailed);
  }
}

/** Counts ⌘⇧L presses, so a failed save knows whether a newer press came since. */
let themeToggles = 0;

/**
 * ⌘⇧L: the other one of light and dark, from the theme on screen. It is the account's theme
 * (Ayarlar > Tercihler), shown at once and saved in the background; a refused save puts the
 * one before back, unless another ⌘⇧L came since (that newer choice stands).
 */
export async function toggleTheme(user: User) {
  const before = user.prefs ?? {};
  const next = resolvedTheme() === 'dark' ? 'light' : 'dark';
  const press = ++themeToggles;
  setTheme(next);
  updateMe({ prefs: { ...before, theme: next } });
  try {
    await api.patchUser(user.id, { prefs: { theme: next } });
  } catch (e) {
    if (press === themeToggles) {
      setTheme(before.theme ?? 'system');
      updateMe({ prefs: before });
    }
    toast(errorText(e));
  }
}
