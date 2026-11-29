import { useSyncExternalStore } from 'react';
import { api, type Tree, type TreePage } from '../api';
import { buildModel, type Model } from './tree-model';

// The page tree of the sidebar (GET /api/tree) kept fresh by polling the
// change log (GET /api/changes?since=N) every 2 s while the page is visible:
// any change means "refetch the tree"; a new epoch means the log was reset.

const POLL_MS = 2000;
const SEQ_KEY = 'ern.changes';

export type TreeState = { status: 'loading' | 'ready' | 'error'; tree: Tree | null; model: Model | null; error: string | null };

let state: TreeState = { status: 'loading', tree: null, model: null, error: null };
const listeners = new Set<() => void>();
const set = (next: TreeState) => {
  state = next;
  for (const l of listeners) l();
};

let loading: Promise<void> | null = null;
let again = false;

/** Refetch the tree; calls made while a fetch runs share one follow-up fetch. */
export function refreshTree(): Promise<void> {
  if (loading) {
    again = true;
    return loading;
  }
  loading = (async () => {
    do {
      again = false;
      try {
        const tree = await api.tree();
        set({ status: 'ready', tree, model: buildModel(tree), error: null });
      } catch (e) {
        if (!state.tree) set({ ...state, status: 'error', error: (e as Error).message });
      }
    } while (again);
    loading = null;
  })();
  return loading;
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

type Cursor = { epoch: string | null; seq: number };
function readCursor(): Cursor | null {
  try {
    const v = JSON.parse(localStorage.getItem(SEQ_KEY) ?? 'null') as Cursor | null;
    return v && typeof v.seq === 'number' && (typeof v.epoch === 'string' || v.epoch === null) ? v : null;
  } catch {
    return null;
  }
}
function saveCursor(c: Cursor) {
  try {
    localStorage.setItem(SEQ_KEY, JSON.stringify(c));
  } catch {
    // not saved: the next load catches up from 0
  }
}

/** Reads the log from `c` to its end; true when anything changed (or the epoch moved). */
async function catchUp(c: Cursor): Promise<boolean> {
  let changed = false;
  for (let i = 0; i < 100; i++) {
    const r = await api.changes(c.seq);
    if (c.epoch !== null && r.epoch !== c.epoch) {
      c.epoch = r.epoch;
      c.seq = 0;
      changed = true;
      continue;
    }
    c.epoch = r.epoch;
    if (r.changes.length) changed = true;
    c.seq = r.seq;
    if (!r.more) break;
  }
  saveCursor(c);
  return changed;
}

/** Load the tree and keep it in sync; returns a stop function. */
export function startTreeSync(): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stored = readCursor();
  const cursor: Cursor = stored ?? { epoch: null, seq: 0 };

  const tick = async () => {
    timer = undefined;
    if (stopped) return;
    if (document.visibilityState === 'visible') {
      try {
        if (await catchUp(cursor)) await refreshTree();
      } catch {
        // offline or signed out: try again on the next tick
      }
    }
    if (!stopped) timer = setTimeout(tick, POLL_MS);
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible' && timer !== undefined) {
      clearTimeout(timer);
      void tick();
    }
  };

  void (async () => {
    // Without a saved cursor, find the log's end first so old rows do not count as news.
    if (!stored) await catchUp(cursor).catch(() => false);
    await refreshTree();
    if (!stopped) timer = setTimeout(tick, POLL_MS);
  })();
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

export function resetTree() {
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
