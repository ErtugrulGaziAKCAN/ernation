import { useSyncExternalStore } from 'react';

// "Son açılanlar" (Notion's Recents, parity 2.1): pages this user opened, most
// recent first, kept per browser in localStorage `ern.recents` with the user's
// id (like the tabs: another account never sees them). The sidebar shows the
// last RECENTS_SHOWN that are still visible in the tree.

export const RECENTS_KEY = 'ern.recents';
export const RECENTS_SHOWN = 10;
const KEEP = 30;

export type RecentsStore = {
  getState(): string[];
  subscribe(listener: () => void): () => void;
  visit(pageId: string): void;
};

function load(storage: Storage | null, owner: string): string[] {
  try {
    const v = JSON.parse(storage?.getItem(RECENTS_KEY) ?? 'null') as { user?: unknown; ids?: unknown } | null;
    if (!v || v.user !== owner || !Array.isArray(v.ids) || !v.ids.every((x) => typeof x === 'string')) return [];
    return (v.ids as string[]).slice(0, KEEP);
  } catch {
    return [];
  }
}

export function createRecentsStore(storage: Storage | null, owner: string): RecentsStore {
  let ids = load(storage, owner);
  const listeners = new Set<() => void>();
  return {
    getState: () => ids,
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    visit(pageId) {
      if (ids[0] === pageId) return;
      ids = [pageId, ...ids.filter((id) => id !== pageId)].slice(0, KEEP);
      try {
        storage?.setItem(RECENTS_KEY, JSON.stringify({ user: owner, ids }));
      } catch {
        // not saved
      }
      for (const l of listeners) l();
    },
  };
}

/** The recents to show: still visible, at most RECENTS_SHOWN, most recent first. */
export const visibleRecents = (ids: string[], visible: (id: string) => boolean) => ids.filter(visible).slice(0, RECENTS_SHOWN);

let shared: { store: RecentsStore; owner: string } | null = null;
function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** The signed-in user's recents. */
export function recentsStore(userId: string): RecentsStore {
  if (shared?.owner !== userId) shared = { store: createRecentsStore(storage(), userId), owner: userId };
  return shared.store;
}

export function useRecents(userId: string): string[] {
  const store = recentsStore(userId);
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
