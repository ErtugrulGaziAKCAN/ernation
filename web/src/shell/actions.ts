import { api, type After, type ParentRef, type User } from '../api';
import { errorText, messages } from '../i18n';
import { updateMe } from '../me';
import { resolvedTheme, setTheme } from '../theme';
import { toast } from '../ui/toast';
import { startTypeAhead } from '../ui/type-ahead';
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
 * A new page under `parent`; it opens in the active tab with its title focused. One at a time
 * (Plan 6 Task 13): pressing "Yeni sayfa" again (Enter on the button, a double click) while one is
 * being made makes none. What is typed meanwhile is kept and lands in the new title, as in Notion
 * (ui/type-ahead.ts).
 */
export async function createPage(parent: ParentRef, opts: { after?: After; expandKey?: string } = {}) {
  if (creating) return null;
  setCreating(true);
  const typed = startTypeAhead({ target: (el) => el.classList.contains('page-title') });
  try {
    const page = await api.createPage(parent, { after: opts.after });
    if (opts.expandKey) expandRow(opts.expandKey);
    await refreshTree();
    focusTitleOf = page.id;
    openPage(page.id, { title: '' });
    // Its title takes the focus (and the kept keys) on its first render; never hold the keys longer.
    setTimeout(() => typed.stop(), 3000);
    return page;
  } catch (e) {
    typed.stop();
    fail(e);
    return null;
  } finally {
    setCreating(false);
  }
}

/** A page is being made (createPage): its buttons show it and do nothing meanwhile. */
let creating = false;
const creatingListeners = new Set<() => void>();
function setCreating(on: boolean) {
  creating = on;
  for (const l of [...creatingListeners]) l();
}
export const creatingPage = {
  get: () => creating,
  subscribe: (l: () => void) => (creatingListeners.add(l), () => void creatingListeners.delete(l)),
};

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

export async function movePage(id: string, parent: ParentRef, after?: After) {
  try {
    await api.movePage(id, parent, after);
  } catch (e) {
    fail(e);
  }
  await refreshTree();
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
  await refreshTree();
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
  await refreshTree();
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
  await refreshTree();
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
