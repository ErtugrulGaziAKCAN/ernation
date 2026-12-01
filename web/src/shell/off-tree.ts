import { useEffect, useSyncExternalStore } from 'react';
import { api, type PageDetail, type TreePage } from '../api';
import { ancestors, type Model } from './tree-model';

// Pages the sidebar tree does not hold (P4-R35, Plan 4 Task 10): database rows and the pages under
// a row, which /api/tree leaves out, and a page shared with the reader whose tree row has not
// arrived yet. They are read with GET /api/pages/:id when a tab shows one, and their parents the
// same way for the breadcrumb, up to the first page the tree holds.

type Entry = { status: 'loading' | 'ready' | 'missing'; page: PageDetail | null };
const entries = new Map<string, Entry>();
const loading = new Map<string, Promise<PageDetail | null>>();
const listeners = new Set<() => void>();
let version = 0;
const emit = () => {
  version++;
  for (const l of [...listeners]) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** Reads page `id` (again, when `fresh`); null when the reader cannot see it. */
export function loadOffTree(id: string, fresh = false): Promise<PageDetail | null> {
  const running = loading.get(id);
  if (running) return running;
  if (!fresh && entries.get(id)?.status === 'ready') return Promise.resolve(entries.get(id)!.page);
  if (!entries.has(id)) entries.set(id, { status: 'loading', page: null });
  const p = api
    .getPage(id)
    .then(
      (page) => {
        entries.set(id, { status: 'ready', page });
        return page;
      },
      () => {
        entries.set(id, { status: 'missing', page: null });
        return null;
      },
    )
    .finally(() => {
      loading.delete(id);
      emit();
    });
  loading.set(id, p);
  emit();
  return p;
}

/** A local title or icon edit of an off-tree page (its title typed on the row page). */
export function patchOffTree(id: string, fields: Partial<Pick<TreePage, 'title' | 'icon'>>) {
  const e = entries.get(id);
  if (!e?.page) return;
  entries.set(id, { ...e, page: { ...e.page, ...fields } });
  emit();
}

/** What is known of off-tree page `id` (undefined: never read). */
export const peekOffTree = (id: string): Entry | undefined => entries.get(id);
/** Re-renders the caller when an off-tree page is read or edited. */
export const useOffTreeVersion = () => useSyncExternalStore(subscribe, () => version, () => version);

/** Page `id` when the tree does not hold it (null `id`: none), read on first use and on every open. */
export function useOffTreePage(id: string | null): Entry {
  useSyncExternalStore(subscribe, () => version, () => version);
  useEffect(() => {
    if (id) void loadOffTree(id, true);
  }, [id]);
  if (!id) return { status: 'ready', page: null };
  return entries.get(id) ?? { status: 'loading', page: null };
}

const isParent = (p: TreePage) => (p.parent_kind === 'page' || p.parent_kind === 'database') && !!p.parent_id;

/**
 * The pages above `page`, top first: off-tree parents (a row, a page under a row) read one by one
 * up to the first page the tree holds, then that page's tree ancestors. A parent the reader cannot
 * see ends the chain there.
 */
export function useOffTreeChain(model: Model | null, page: TreePage | null): TreePage[] {
  useSyncExternalStore(subscribe, () => version, () => version);
  const chain: TreePage[] = [];
  let missing: string | null = null;
  if (model && page && !model.byId.has(page.id)) {
    const seen = new Set([page.id]);
    let p: TreePage = page;
    while (isParent(p) && !seen.has(p.parent_id!)) {
      const id = p.parent_id!;
      seen.add(id);
      const inTree = model.byId.get(id);
      if (inTree) {
        chain.unshift(...ancestors(model, id), inTree);
        break;
      }
      const e = entries.get(id);
      if (!e || e.status === 'loading') {
        if (!e) missing = id;
        break;
      }
      if (!e.page) break;
      chain.unshift(e.page);
      p = e.page;
    }
  }
  useEffect(() => {
    if (missing) void loadOffTree(missing);
  }, [missing]);
  return chain;
}
