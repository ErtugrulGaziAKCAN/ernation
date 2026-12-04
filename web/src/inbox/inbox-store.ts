import { useSyncExternalStore } from 'react';
import { fillParams } from '@ernation/shared';
import { api, type InboxItem, type InboxKind, type InboxPage, type InboxPageRef, type InboxView, type PageInboxItem, type SystemInboxItem } from '../api';
import { messages, type Messages } from '../i18n';
import { navigate } from '../router';
import { openSettings } from '../settings/settings-ui';
import { toast } from '../ui/toast';

// The Inbox on the client (Plan 6 Task 7): the unread count for the sidebar badge and the list the
// panel shows. The count is read at start and again whenever the caller's Inbox sequence rises
// (`inbox` of every /api/changes answer, handed over by tree-sync); the list is read when the panel
// opens, and again on a rise while it is open. Read and archive actions show at once and roll back
// with a toast when the server refuses. Dependencies are passed in, so the store is unit tested.

/** The most the server's count says (COUNT_SCAN): the badge shows "99+" from there. */
export const COUNT_CAP = 100;

export type InboxDeps = {
  list(view: InboxView, unreadOnly: boolean, cursor?: string | null): Promise<InboxPage>;
  /** The newest unread items for desktop notifications: the server walks at most its newest 300 unread rows (review N3). */
  peek?(): Promise<InboxPage>;
  count(): Promise<number>;
  /** The answers carry the caller's new Inbox sequence (`inbox`). */
  read(body: { ids: string[]; read: boolean } | { all: true; read: true }): Promise<{ inbox?: number } | unknown>;
  archive(body: { ids: string[]; archived: boolean } | { scope: 'read' | 'all'; archived: true }): Promise<{ inbox?: number } | unknown>;
  now(): number;
  /** A failed action's notice (the app's toast). */
  toast?(text: string): void;
};

export type InboxListState = {
  view: InboxView;
  unreadOnly: boolean;
  /** Null until the first page arrived. */
  items: InboxItem[] | null;
  next: string | null;
  loading: boolean;
  error: string | null;
};

export type InboxState = { unread: number; list: InboxListState | null };

export type InboxStore = {
  get(): InboxState;
  subscribe(l: () => void): () => void;
  unread(): number;
  /** The list of `view` while the panel shows it (null otherwise, or before it loaded). */
  items(view: InboxView, unreadOnly: boolean): InboxItem[] | null;
  /** Reads the count (at start). */
  start(): Promise<void>;
  /** The caller's Inbox sequence from a changes answer: a rise refetches the count (and the open list). */
  onInboxSeq(n: number): void;
  /**
   * What the reader may see changed (a tree reload after a trash, restore, move or access change):
   * the count, and the list while the panel is open, are read again. Those never move the
   * sequence: the server masks at read time.
   */
  onMasking(): void;
  /** Calls `cb` on every rise of the sequence (desktop notifications); returns the unsubscribe. */
  onRise(cb: () => void): () => void;
  /** The newest unread Inbox items, read now (not kept in the store; `notifications_unread` on the server). */
  peekUnread(): Promise<InboxItem[]>;
  /** The server time of the newest Inbox item (0 when there is none): desktop notifications' baseline. */
  newestAt(): Promise<number>;
  /** The panel shows `view`: its first page is read. */
  open(view: InboxView, unreadOnly: boolean): Promise<void>;
  /** The panel closed: rises no longer read the list. */
  close(): void;
  /** The next page of the open list. */
  more(): Promise<void>;
  setRead(ids: string[], read: boolean): Promise<void>;
  markAllRead(): Promise<void>;
  setArchived(ids: string[], archived: boolean): Promise<void>;
  archiveScope(scope: 'read' | 'all'): Promise<void>;
  reset(): void;
};

export function createInboxStore(deps: InboxDeps): InboxStore {
  let state: InboxState = { unread: 0, list: null };
  let seq: number | null = null;
  let counting: Promise<void> | null = null;
  let countAgain = false;
  /** The last count or list read failed or was dropped: the next changes answer reads it again, risen or not. */
  let countStale = false;
  let listStale = false;
  /** Bumped by every local change, so an answer read before it does not overwrite it. */
  let epoch = 0;
  const listeners = new Set<() => void>();
  const risers = new Set<() => void>();
  const set = (next: InboxState) => {
    state = next;
    for (const l of listeners) l();
  };
  const setList = (fields: Partial<InboxListState>) => state.list && set({ ...state, list: { ...state.list, ...fields } });

  /** One count at a time; a rise during one reads once more after it. */
  const refreshCount = (): Promise<void> => {
    if (counting) {
      countAgain = true;
      return counting;
    }
    counting = (async () => {
      try {
        do {
          countAgain = false;
          const at = epoch;
          try {
            const n = await deps.count();
            if (at === epoch) {
              countStale = false;
              set({ ...state, unread: n });
            } else countStale = true; // read across a local action: read again on the next poll
          } catch {
            countStale = true; // the next changes answer reads it again
          }
        } while (countAgain);
      } finally {
        counting = null;
      }
    })();
    return counting;
  };

  const loadFirst = async () => {
    const list = state.list;
    if (!list) return;
    const { view, unreadOnly } = list;
    const at = epoch;
    setList({ loading: true, error: null });
    try {
      const page = await deps.list(view, unreadOnly, null);
      const cur = state.list;
      if (!cur || cur.view !== view || cur.unreadOnly !== unreadOnly) return;
      if (at !== epoch) {
        // Read across a local action: not shown (it may predate it), read again on the next poll.
        listStale = true;
        setList({ loading: false });
        return;
      }
      listStale = false;
      countStale = false;
      set({ unread: page.unread, list: { ...cur, items: page.items, next: page.next_cursor, loading: false, error: null } });
    } catch (e) {
      listStale = true;
      const cur = state.list;
      if (cur && cur.view === view && cur.unreadOnly === unreadOnly) setList({ loading: false, error: (e as Error).message });
    }
  };

  /**
   * Shows `change` at once; when `send` fails, the state before it comes back with a toast. The
   * answer's sequence becomes the baseline when only this action moved it (one above the last one
   * seen), so this window does not read again what it already shows (review Minor 4); anything
   * else (a notification came meanwhile) is left to the next poll.
   */
  async function optimistic(change: (s: InboxState) => InboxState, send: () => Promise<unknown>) {
    const before = state;
    epoch++;
    set(change(state));
    try {
      const answer = (await send()) as { inbox?: unknown } | null | undefined;
      const k = answer?.inbox;
      if (typeof k === 'number' && seq !== null && k === seq + 1) {
        seq = k;
        // At the cap the local arithmetic is wrong (100 means "100 or more"): read the count (review N1).
        if (before.unread >= COUNT_CAP) void refreshCount();
      }
    } catch {
      epoch++;
      set(before);
      deps.toast?.(messages().inbox.failed);
    }
  }

  const mapItems = (s: InboxState, fn: (items: InboxItem[]) => InboxItem[]): InboxState =>
    s.list?.items ? { ...s, list: { ...s.list, items: fn(s.list.items) } } : s;
  const known = (ids: string[]) => {
    const want = new Set(ids);
    return (state.list?.items ?? []).filter((i) => want.has(i.id));
  };
  const clamp = (n: number) => Math.max(0, n);

  return {
    get: () => state,
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    unread: () => state.unread,
    items(view, unreadOnly) {
      const l = state.list;
      return l && l.view === view && l.unreadOnly === unreadOnly ? l.items : null;
    },
    start: () => refreshCount(),
    onInboxSeq(n) {
      if (seq !== null && n <= seq) {
        // No rise, but a read that failed or was dropped is read again now (review I1).
        if (countStale) void refreshCount();
        if (listStale && state.list) void loadFirst();
        return;
      }
      // The first number is the baseline; a notification may have come between the start's count
      // and this answer, so it reads the count too.
      seq = n;
      void refreshCount();
      if (state.list) void loadFirst();
      for (const cb of risers) cb();
    },
    onMasking() {
      void refreshCount();
      if (state.list) void loadFirst();
    },
    onRise(cb) {
      risers.add(cb);
      return () => risers.delete(cb);
    },
    peekUnread: () => (deps.peek ? deps.peek() : deps.list('inbox', true, null)).then((p) => p.items),
    newestAt: () => deps.list('inbox', false, null).then((p) => p.items[0]?.created_at ?? 0),
    async open(view, unreadOnly) {
      const keep = state.list && state.list.view === view && state.list.unreadOnly === unreadOnly ? state.list.items : null;
      set({ ...state, list: { view, unreadOnly, items: keep, next: null, loading: true, error: null } });
      await loadFirst();
    },
    close() {
      if (state.list) set({ ...state, list: null });
    },
    async more() {
      const list = state.list;
      if (!list || !list.next || list.loading) return;
      const { view, unreadOnly, next } = list;
      setList({ loading: true });
      try {
        const page = await deps.list(view, unreadOnly, next);
        const cur = state.list;
        if (!cur || cur.view !== view || cur.unreadOnly !== unreadOnly) return;
        if (cur.next !== next) {
          setList({ loading: false });
          return;
        }
        const have = new Set((cur.items ?? []).map((i) => i.id));
        set({ unread: page.unread, list: { ...cur, items: [...(cur.items ?? []), ...page.items.filter((i) => !have.has(i.id))], next: page.next_cursor, loading: false } });
      } catch (e) {
        setList({ loading: false, error: (e as Error).message });
      }
    },
    setRead(ids, read) {
      const flips = known(ids).filter((i) => i.read !== read && !i.archived).length;
      return optimistic(
        (s) => ({
          ...mapItems(s, (items) => (s.list?.unreadOnly && read ? items.filter((i) => !ids.includes(i.id)) : items.map((i) => (ids.includes(i.id) ? { ...i, read } : i)))),
          unread: clamp(s.unread + (read ? -flips : flips)),
        }),
        () => deps.read({ ids, read }),
      );
    },
    markAllRead() {
      return optimistic(
        (s) => ({ ...mapItems(s, (items) => (s.list?.unreadOnly ? [] : items.map((i) => ({ ...i, read: true })))), unread: 0 }),
        () => deps.read({ all: true, read: true }),
      );
    },
    setArchived(ids, archived) {
      const unreadMoved = known(ids).filter((i) => !i.read && i.archived !== archived).length;
      return optimistic(
        (s) => ({ ...mapItems(s, (items) => items.filter((i) => !ids.includes(i.id))), unread: clamp(s.unread + (archived ? -unreadMoved : unreadMoved)) }),
        () => deps.archive({ ids, archived }),
      );
    },
    archiveScope(scope) {
      return optimistic(
        (s) => ({
          ...mapItems(s, (items) => (s.list?.view === 'archive' ? items : items.filter((i) => scope === 'read' && !i.read))),
          unread: scope === 'all' ? 0 : s.unread,
        }),
        () => deps.archive({ scope, archived: true }),
      );
    },
    reset() {
      seq = null;
      countStale = false;
      listStale = false;
      epoch++;
      set({ unread: 0, list: null });
    },
  };
}

/** The app's Inbox. */
export const inbox = createInboxStore({
  list: (view, unreadOnly, cursor) => api.inbox.list(view, unreadOnly, cursor),
  peek: () => api.inbox.peek(),
  count: () => api.inbox.count(),
  read: (body) => api.inbox.read(body),
  archive: (body) => api.inbox.archive(body),
  now: () => Date.now(),
  toast: (text) => toast(text),
});

export function useInbox(): InboxState {
  return useSyncExternalStore(inbox.subscribe, inbox.get, inbox.get);
}

/**
 * Where an item opens (F27): a mention in the body at its block (`#b-<block>`), a comment with
 * its thread selected (`?thread=`; on a row whose database the reader sees, the row in the
 * database's peek, `?peek=<row>&thread=`), an assignment the row page, a share the page.
 */
export function itemPath(item: PageInboxItem): string {
  const page = item.page;
  if (item.thread_id) {
    if (page.kind === 'row' && page.parent_id) return `/p/${page.parent_id}?peek=${page.id}&thread=${item.thread_id}`;
    return `/p/${page.id}?thread=${item.thread_id}`;
  }
  if (item.kind === 'mention' && item.block_id) return `/p/${page.id}#b-${item.block_id}`;
  return `/p/${page.id}`;
}

/** Opens an item's place (a backup alert: Settings › Yedekler, Plan 9 Task 3) and marks it read. */
export function openItem(item: InboxItem, store: InboxStore = inbox) {
  if (item.kind === 'system') openSettings('backups');
  else navigate(itemPath(item));
  if (!item.read) void store.setRead([item.id], true);
}

/**
 * A backup alert's sentence from its snippet `<code>:<n>` (Plan 9 Task 3): "Gece yedeği 37 saattir
 * alınamadı." An unknown code shows the snippet as it is.
 */
export function systemLine(item: SystemInboxItem, m: Messages = messages()): string {
  const at = item.snippet.indexOf(':');
  const code = at < 0 ? item.snippet : item.snippet.slice(0, at);
  const n = at < 0 ? '' : item.snippet.slice(at + 1);
  const lines = m.inbox.system;
  if (code === 'backup_stale') return fillParams(lines.backup_stale, { hours: n });
  if (code === 'backup_failed') return fillParams(lines.backup_failed, { code: n });
  if (code === 'drill_due') return fillParams(lines.drill_due, { days: n });
  return item.snippet;
}

/** The kinds the "⋯ › Göster" menu turns on and off together (comments and replies are one). */
export const KIND_GROUPS = {
  mention: ['mention'],
  comments: ['comment', 'reply'],
  assigned: ['assigned'],
  share: ['share'],
} as const satisfies Record<string, readonly InboxKind[]>;
export type KindGroup = keyof typeof KIND_GROUPS;
const KIND_ORDER: readonly InboxKind[] = ['mention', 'comment', 'reply', 'assigned', 'share'];

/** The hidden kinds of `prefs.inbox_hidden` (unknown parts ignored). */
export function hiddenKinds(pref: string | undefined | null): Set<InboxKind> {
  return new Set((pref ?? '').split(',').filter((k): k is InboxKind => (KIND_ORDER as readonly string[]).includes(k)));
}

/** The hidden kinds after showing (`show`) or hiding `group`, in a fixed order, each once (what `prefs.inbox_hidden` stores). */
export function withKinds(hidden: Set<InboxKind>, group: KindGroup, show: boolean): InboxKind[] {
  const next = new Set(hidden);
  for (const k of KIND_GROUPS[group]) {
    if (show) next.delete(k);
    else next.add(k);
  }
  return KIND_ORDER.filter((k) => next.has(k));
}

/**
 * Items grouped by page, groups in the order of their newest item (the list is newest first); the
 * page-less backup alerts (Plan 9 Task 3) form one group whose `page` is null.
 */
export function groupByPage(items: InboxItem[]): { page: InboxPageRef | null; items: InboxItem[] }[] {
  const groups = new Map<string | null, { page: InboxPageRef | null; items: InboxItem[] }>();
  for (const item of items) {
    const key = item.page?.id ?? null;
    const g = groups.get(key);
    if (g) g.items.push(item);
    else groups.set(key, { page: item.page, items: [item] });
  }
  return [...groups.values()];
}
