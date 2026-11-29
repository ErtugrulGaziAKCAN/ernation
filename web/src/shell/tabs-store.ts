import { useSyncExternalStore } from 'react';

// The top tab strip's state (Notion desktop app tabs): an ordered list of tabs,
// the active one, and a stack of closed tabs for ⌘⇧T. Persisted in
// localStorage under `ern.tabs` together with the signed-in user's id: tabs
// saved by another account on this browser are not shown (their titles could
// name pages this user may not see). Every storage call is guarded, so the
// strip works in a private window or with storage blocked.

export const TABS_KEY = 'ern.tabs';
const MAX_CLOSED = 20;
const MAX_TABS = 50;

export type Tab = { id: string; pageId: string | null; title: string; icon?: string | null };
export type TabsState = { tabs: Tab[]; activeId: string; closed: { tab: Tab; index: number }[] };
export type OpenOptions = { newTab?: boolean; title?: string; icon?: string | null };

export type TabsStore = {
  getState(): TabsState;
  subscribe(listener: () => void): () => void;
  /** Show a page: activates a tab that already shows it, else opens it in a new tab (newTab) or in the active tab. */
  open(pageId: string, opts?: OpenOptions): void;
  /** Ana sayfa: the active tab shows the home view. */
  home(): void;
  /** ⌘T: an empty tab after the active one. */
  newTab(): void;
  /** Close a tab; the active one hands over to its right neighbour, else the left one. */
  close(tabId: string): void;
  /** ⌘⇧T: the last closed tab, back at its place. */
  reopenClosed(): void;
  activate(tabId: string): void;
  /** Keep tab labels in step with the page tree. */
  setPageInfo(pageId: string, info: { title: string; icon?: string | null }): void;
  /** A page that is gone (trashed, no longer visible): its tabs close without going to the closed stack. */
  forgetPage(pageId: string): void;
};

const newId = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `t${Math.random().toString(36).slice(2)}`);
const emptyTab = (): Tab => ({ id: newId(), pageId: null, title: '' });

function isTab(v: unknown): v is Tab {
  if (!v || typeof v !== 'object') return false;
  const t = v as Record<string, unknown>;
  return (
    typeof t.id === 'string' &&
    (t.pageId === null || typeof t.pageId === 'string') &&
    typeof t.title === 'string' &&
    (t.icon === undefined || t.icon === null || typeof t.icon === 'string')
  );
}

function fresh(): TabsState {
  const t = emptyTab();
  return { tabs: [t], activeId: t.id, closed: [] };
}

function load(storage: Storage | null, owner: string | null): TabsState {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(TABS_KEY) ?? null;
  } catch {
    return fresh();
  }
  if (!raw) return fresh();
  try {
    const v = JSON.parse(raw) as { tabs?: unknown; activeId?: unknown; closed?: unknown; user?: unknown } | null;
    if (!v || (v.user ?? null) !== owner) return fresh();
    if (!Array.isArray(v.tabs) || !v.tabs.length || !v.tabs.every(isTab)) return fresh();
    const tabs = (v.tabs as Tab[]).slice(0, MAX_TABS).map((t) => ({ id: t.id, pageId: t.pageId, title: t.title, icon: t.icon ?? null }));
    const activeId = tabs.some((t) => t.id === v.activeId) ? (v.activeId as string) : tabs[0]!.id;
    const closed = Array.isArray(v.closed)
      ? (v.closed as unknown[])
          .filter((c): c is { tab: Tab; index: number } => !!c && typeof c === 'object' && isTab((c as { tab?: unknown }).tab) && Number.isInteger((c as { index?: unknown }).index))
          .slice(-MAX_CLOSED)
      : [];
    return { tabs, activeId, closed };
  } catch {
    return fresh();
  }
}

export function createTabsStore(storage: Storage | null, owner: string | null = null): TabsStore {
  let state = load(storage, owner);
  const listeners = new Set<() => void>();

  const commit = (next: TabsState) => {
    state = next;
    try {
      storage?.setItem(TABS_KEY, JSON.stringify({ ...state, user: owner }));
    } catch {
      // storage full or blocked: the strip still works for this session
    }
    for (const l of listeners) l();
  };

  const indexOfActive = () => Math.max(0, state.tabs.findIndex((t) => t.id === state.activeId));

  /** The list without `index`, and which tab becomes active when that tab was active. */
  const without = (tabs: Tab[], index: number, activeId: string): { tabs: Tab[]; activeId: string } => {
    const removed = tabs[index]!;
    const rest = tabs.filter((_, i) => i !== index);
    if (!rest.length) {
      const t = emptyTab();
      return { tabs: [t], activeId: t.id };
    }
    if (removed.id !== activeId) return { tabs: rest, activeId };
    return { tabs: rest, activeId: (rest[index] ?? rest[index - 1])!.id };
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open(pageId, opts = {}) {
      const existing = state.tabs.find((t) => t.pageId === pageId);
      const info = (t: Tab): Tab => ({ ...t, title: opts.title ?? t.title, icon: opts.icon !== undefined ? opts.icon : t.icon ?? null });
      if (existing) {
        commit({ ...state, tabs: state.tabs.map((t) => (t.id === existing.id ? info(t) : t)), activeId: existing.id });
        return;
      }
      if (opts.newTab && state.tabs.length < MAX_TABS) {
        const t: Tab = { id: newId(), pageId, title: opts.title ?? '', icon: opts.icon ?? null };
        const tabs = [...state.tabs];
        tabs.splice(indexOfActive() + 1, 0, t);
        commit({ ...state, tabs, activeId: t.id });
        return;
      }
      const tabs = state.tabs.map((t) =>
        t.id === state.activeId ? { ...t, pageId, title: opts.title ?? '', icon: opts.icon ?? null } : t,
      );
      commit({ ...state, tabs });
    },
    home() {
      const tab = state.tabs.find((t) => t.id === state.activeId);
      if (!tab || tab.pageId === null) return;
      commit({ ...state, tabs: state.tabs.map((t) => (t.id === tab.id ? { ...t, pageId: null, title: '', icon: null } : t)) });
    },
    newTab() {
      if (state.tabs.length >= MAX_TABS) return;
      const t = emptyTab();
      const tabs = [...state.tabs];
      tabs.splice(indexOfActive() + 1, 0, t);
      commit({ ...state, tabs, activeId: t.id });
    },
    close(tabId) {
      const index = state.tabs.findIndex((t) => t.id === tabId);
      if (index < 0) return;
      const tab = state.tabs[index]!;
      const closed = tab.pageId ? [...state.closed, { tab, index }].slice(-MAX_CLOSED) : state.closed;
      commit({ ...without(state.tabs, index, state.activeId), closed });
    },
    reopenClosed() {
      const last = state.closed[state.closed.length - 1];
      if (!last) return;
      const closed = state.closed.slice(0, -1);
      const open = state.tabs.find((t) => t.pageId === last.tab.pageId);
      if (open) {
        commit({ ...state, closed, activeId: open.id });
        return;
      }
      const tabs = [...state.tabs];
      // A lone empty tab is replaced, like a browser does with its blank start tab.
      if (tabs.length === 1 && tabs[0]!.pageId === null) tabs.splice(0, 1);
      const tab = tabs.some((t) => t.id === last.tab.id) ? { ...last.tab, id: newId() } : last.tab;
      tabs.splice(Math.min(last.index, tabs.length), 0, tab);
      commit({ tabs, activeId: tab.id, closed });
    },
    activate(tabId) {
      if (tabId === state.activeId || !state.tabs.some((t) => t.id === tabId)) return;
      commit({ ...state, activeId: tabId });
    },
    setPageInfo(pageId, { title, icon }) {
      let changed = false;
      const tabs = state.tabs.map((t) => {
        if (t.pageId !== pageId) return t;
        const nextIcon = icon !== undefined ? icon : t.icon ?? null;
        if (t.title === title && (t.icon ?? null) === nextIcon) return t;
        changed = true;
        return { ...t, title, icon: nextIcon };
      });
      if (changed) commit({ ...state, tabs });
    },
    forgetPage(pageId) {
      let next = { tabs: state.tabs, activeId: state.activeId };
      for (let i = next.tabs.length - 1; i >= 0; i--) {
        if (next.tabs[i]!.pageId === pageId) next = without(next.tabs, i, next.activeId);
      }
      const closed = state.closed.filter((c) => c.tab.pageId !== pageId);
      if (next.tabs === state.tabs && closed.length === state.closed.length) return;
      commit({ ...next, closed });
    },
  };
}

function browserStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

let shared: { store: TabsStore; owner: string | null } | null = null;

/** The signed-in user's tabs; call before rendering the shell for that user. */
export function initTabs(userId: string) {
  if (shared?.owner !== userId) shared = { store: createTabsStore(browserStorage(), userId), owner: userId };
}

/** The app-wide store. */
export function tabsStore(): TabsStore {
  shared ??= { store: createTabsStore(browserStorage()), owner: null };
  return shared.store;
}

/** The tab strip state plus its actions, for components. */
export function useTabs(): TabsState & Omit<TabsStore, 'getState' | 'subscribe'> {
  const store = tabsStore();
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  return { ...state, ...store };
}
