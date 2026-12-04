import { useSyncExternalStore } from 'react';
import { api, type Tree, type TreePage } from '../api';
import { buildModel, type Model } from './tree-model';
import { createTreeSync, type TreeSync } from './tree-sync';
import { inbox } from '../inbox/inbox-store';
import { startDesktopNotifications } from '../inbox/desktop-notify';
import { refTitles } from '../editor/blocks/ref-titles-store';

// The page tree of the sidebar for components: the latest GET /api/tree as a
// model, kept fresh by tree-sync (change-log polling: 10 s focused, 60 s
// visible, none hidden — 60 s in the desktop shell; with backoff). The same
// polls carry the Inbox sequence to the Inbox store (Plan 6 Task 7).

export type TreeState = { status: 'loading' | 'ready' | 'error'; tree: Tree | null; model: Model | null; error: string | null };

let state: TreeState = { status: 'loading', tree: null, model: null, error: null };
const listeners = new Set<() => void>();
const set = (next: TreeState) => {
  state = next;
  for (const l of listeners) l();
};

let sync: TreeSync | null = null;

/** The latest tree model, for code outside React (the editor's mention and page menus); null while loading. */
export const treeModel = (): Model | null => state.model;

/** The workspace settings of the latest tree (the per-file upload limit); null while loading. */
export const treeWorkspace = () => state.tree?.workspace ?? null;

/**
 * Refetch the tree now (after an own write). `masking`: the write can hide or show pages (trash,
 * restore, move, share, membership): the Inbox's count is read again too.
 */
export async function refreshTree(opts: { masking?: boolean } = {}): Promise<void> {
  try {
    await sync?.refresh(opts);
  } catch (e) {
    if (!state.tree) set({ ...state, status: 'error', error: (e as Error).message });
  }
}

/** Local edit shown at once (title typing); the next refetch confirms it. */
export function patchLocalPage(id: string, fields: Partial<Pick<TreePage, 'title' | 'icon'>>) {
  if (!state.tree) return;
  const tree = { ...state.tree, pages: state.tree.pages.map((p) => (p.id === id ? { ...p, ...fields } : p)) };
  set({ ...state, tree, model: buildModel(tree) });
}

/** Local favorite toggle shown at once. */
export function setLocalFavorite(id: string, on: boolean) {
  if (!state.tree) return;
  const favorites = on ? [...state.tree.favorites.filter((f) => f !== id), id] : state.tree.favorites.filter((f) => f !== id);
  const tree = { ...state.tree, favorites };
  set({ ...state, tree, model: buildModel(tree) });
}

/** Load the tree and keep it in sync (and the Inbox count, and desktop notifications); returns a stop function. */
export function startTreeSync(): () => void {
  const desktop = typeof window !== 'undefined' && !!window.ernationDesktop;
  const mine = createTreeSync({
    desktop,
    onInbox: (n) => inbox.onInboxSeq(n),
    onMasking: () => inbox.onMasking(),
    onChanges: () => void refTitles.refresh(),
    fetchTree: async () => {
      try {
        return await api.tree();
      } catch (e) {
        if (!state.tree) set({ ...state, status: 'error', error: (e as Error).message });
        throw e;
      }
    },
    fetchChanges: (since) => api.changes(since),
    onTree: (tree) => set({ status: 'ready', tree, model: buildModel(tree), error: null }),
    activity: () => (document.visibilityState !== 'visible' ? 'hidden' : document.hasFocus() ? 'focused' : 'visible'),
    onActivityChange: (cb) => {
      document.addEventListener('visibilitychange', cb);
      window.addEventListener('focus', cb);
      window.addEventListener('blur', cb);
      return () => {
        document.removeEventListener('visibilitychange', cb);
        window.removeEventListener('focus', cb);
        window.removeEventListener('blur', cb);
      };
    },
  });
  sync = mine;
  mine.start();
  void inbox.start();
  const stopNotify = startDesktopNotifications();
  return () => {
    mine.stop();
    stopNotify();
    inbox.reset();
    if (sync === mine) sync = null;
  };
}

export function resetTree() {
  refTitles.reset();
  set({ status: 'loading', tree: null, model: null, error: null });
}

export function useTree(): TreeState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
    () => state,
  );
}
