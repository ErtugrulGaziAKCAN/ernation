import { useSyncExternalStore } from 'react';
import type { PropertyDef } from '@ernation/shared';
import { api, ApiError, type DatabaseInfo, type DbRow, type NewRow, type QueryBody, type QueryResult } from '../api';
import { errorText, getLocale } from '../i18n';
import { currentUser } from '../me';
import { addUnloadCheck } from '../page/unsynced';
import { backoffDelay, FOCUSED_MS } from '../shell/tree-sync';
import { toast } from '../ui/toast';

// The client side of one database (Plan 4 Task 10): its schema (GET /api/databases/:id), the rows
// loaded so far (POST …/query, 100 a page, "Daha fazla yükle" follows `next_cursor`), and the
// writes made here. Live notices (live.ts) carry no data:
// - `changed`: the rows are read again 300 ms later (one read in flight, one queued; a burst of
//   notices is one read);
// - `schema`: the schema is read again, then the rows (P4-R27);
// - a closed socket reconnects with the tree sync's backoff (10 s doubling to 2 min); the DO's
//   hourly close (4000) at once; a reconnect reads schema and rows again in full (P4-R34).
// Cell writes are optimistic: the value shows at once and goes back, with a toast, when the server
// refuses it. A write sends the row's last property time (`if_unchanged_since`); when someone
// else wrote the row meanwhile (409 page_conflict) the write is merged into their values (a list
// keeps what they added and removed, plus what this write added and removed) and sent again.
// Writes in flight count as unsynced for the leave guard (P4-R38, `pendingDbWrites`).

export type LiveMessage = { t: 'open' } | { t: 'close'; code: number } | { t: 'changed'; v?: number } | { t: 'schema'; v?: number };

export type DbDeps = {
  query(body: QueryBody): Promise<QueryResult>;
  database(): Promise<DatabaseInfo>;
  /** Opens the live socket; `onMessage` gets its notices and its open and close; returns the close. */
  connect(onMessage: (m: LiveMessage) => void): () => void;
  now(): number;
  /** PATCH /api/pages/:id/properties (default: the API). */
  write?(rowId: string, values: Record<string, unknown>, ifUnchangedSince: number | null): Promise<DbRow>;
  /** POST /api/databases/:id/rows (default: the API). */
  create?(rows: NewRow[]): Promise<DbRow[]>;
  /** Shows a failure (default: a toast). */
  report?(text: string): void;
  random?(): number;
};

export type DbState = {
  status: 'loading' | 'ready' | 'error';
  info: DatabaseInfo | null;
  /** The rows loaded, with the writes in flight shown on them. */
  rows: DbRow[];
  total: number;
  hasMore: boolean;
  loadingMore: boolean;
  error: string | null;
};

export type DbStore = {
  readonly dbId: string;
  getState(): DbState;
  subscribe(listener: () => void): () => void;
  start(): void;
  stop(): void;
  loadMore(): Promise<void>;
  /** Writes property values (ids as keys, 'title' the title) of a loaded row. */
  write(rowId: string, values: Record<string, unknown>): Promise<void>;
  /** A new row right after `after`, else at the end. */
  addRow(after?: string): Promise<DbRow | null>;
  /** Optimistic writes the server has not answered yet. */
  pendingWrites(): number;
  hasRow(id: string): boolean;
  /** Reads the schema and the rows again now (after an own schema change). */
  refresh(opts?: { schema?: boolean }): Promise<void>;
};

/** The reader's IANA zone: their choice (Ayarlar › Tercihler), else the device's. */
export function viewerZone(): string {
  const chosen = currentUser()?.prefs?.time_zone;
  if (chosen) return chosen;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

const PAGE_SIZE = 100;
export const REQUERY_DELAY_MS = 300;
/** The DO's close code of a socket open for DB_LIVE_MAX_MS (worker/src/databases/live.ts). */
const LIVE_EXPIRED = 4000;
const MAX_CONFLICT_RETRIES = 2;
const LIST_TYPES = new Set(['multi_select', 'people', 'relation', 'files']);

/** A relation list without its trailing `{ hidden: n }` (a write that contains it is refused). */
export const visibleIds = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
/** How many related pages the reader cannot see. */
export const hiddenCount = (v: unknown): number => {
  if (!Array.isArray(v)) return 0;
  const last = v.at(-1) as { hidden?: unknown } | undefined;
  return last && typeof last === 'object' && typeof last.hidden === 'number' ? last.hidden : 0;
};

/** A list value as a write sends it (relations without their hidden count). */
const listOf = (v: unknown, type: string): unknown[] => (type === 'relation' ? visibleIds(v) : Array.isArray(v) ? v : []);

/** Whether a write names a new option of a select (`{ name }`): the schema changes with it. */
const createsOptions = (values: Record<string, unknown>, schema: PropertyDef[]) =>
  Object.entries(values).some(([k, v]) => {
    const type = schema.find((p) => p.id === k)?.type;
    if (type !== 'select' && type !== 'multi_select') return false;
    return (Array.isArray(v) ? v : [v]).some((x) => !!x && typeof x === 'object' && 'name' in x);
  });

const key = (x: unknown) => (typeof x === 'string' ? x : JSON.stringify(x));

/** The list written after a conflict: theirs, without what this write removed from its base, plus what it added. */
export function mergeList(base: unknown[], ours: unknown[], theirs: unknown[]): unknown[] {
  const baseKeys = new Set(base.map(key));
  const ourKeys = new Set(ours.map(key));
  const removed = new Set([...baseKeys].filter((k) => !ourKeys.has(k)));
  const out = theirs.filter((x) => !removed.has(key(x)));
  const have = new Set(out.map(key));
  for (const x of ours) if (!baseKeys.has(key(x)) && !have.has(key(x))) out.push(x), have.add(key(x));
  return out;
}

/** The values as they are sent: relation lists without their hidden count. */
function sendable(values: Record<string, unknown>, schema: PropertyDef[] | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    const prop = schema?.find((p) => p.id === k);
    out[k] = Array.isArray(v) && (prop?.type === 'relation' || hiddenCount(v) > 0) ? visibleIds(v) : v;
  }
  return out;
}

function applyValues(row: DbRow, values: Record<string, unknown>, now: number): DbRow {
  const { title, ...rest } = values;
  return { ...row, ...(typeof title === 'string' ? { title } : {}), values: { ...row.values, ...rest }, edited_at: now };
}

type Pending = { id: number; rowId: string; values: Record<string, unknown> };

/** Every live store, for the leave guard. */
const stores = new Set<DbStore>();

/** True while a store of database `pageId`, or of the database row `pageId` belongs to, has a write in flight. */
export function pendingDbWrites(pageId: string): boolean {
  for (const s of stores) if (s.pendingWrites() > 0 && (s.dbId === pageId || s.hasRow(pageId))) return true;
  return false;
}
const anyPending = () => [...stores].some((s) => s.pendingWrites() > 0);
addUnloadCheck(anyPending);

export function createDbStore(dbId: string, deps: DbDeps): DbStore {
  const write = deps.write ?? ((id, values, since) => api.writeProperties(id, values, since));
  const create = deps.create ?? ((rows) => api.createRows(dbId, rows));
  const report = deps.report ?? ((text: string) => toast(text));

  let info: DatabaseInfo | null = null;
  /** The rows as the server last answered them. */
  let confirmed: DbRow[] = [];
  let pending: Pending[] = [];
  let nextPending = 1;
  let inFlight = 0;
  let cursor: string | null = null;
  let total = 0;
  let status: DbState['status'] = 'loading';
  let error: string | null = null;
  let loadingMore = false;
  let state: DbState = { status, info, rows: [], total: 0, hasMore: false, loadingMore: false, error: null };
  const listeners = new Set<() => void>();

  let running = false;
  let disconnect: (() => void) | null = null;
  let opened = false;
  let failures = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let changedTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshing: Promise<void> | null = null;
  let queued: { schema: boolean } | null = null;

  const emit = () => {
    let rows = confirmed;
    if (pending.length) {
      const byRow = new Map<string, Pending[]>();
      for (const p of pending) byRow.set(p.rowId, [...(byRow.get(p.rowId) ?? []), p]);
      rows = confirmed.map((r) => (byRow.get(r.id) ?? []).reduce((acc, p) => applyValues(acc, p.values, deps.now()), r));
    }
    state = { status, info, rows, total, hasMore: cursor !== null, loadingMore, error };
    for (const l of [...listeners]) l();
  };

  const body = (extra: Partial<QueryBody> = {}): QueryBody => ({
    view_id: info?.views[0]?.id ?? null,
    page_size: PAGE_SIZE,
    tz: viewerZone(),
    locale: getLocale(),
    week_start: currentUser()?.prefs?.week_start ?? 'monday',
    ...extra,
  });

  /** Reads the rows again, as many as were loaded (at least one page). */
  async function requery() {
    const want = Math.max(confirmed.length, 1);
    const rows: DbRow[] = [];
    let next: string | null = null;
    let result: QueryResult;
    do {
      result = await deps.query(body(next ? { cursor: next } : {}));
      rows.push(...result.rows);
      next = result.next_cursor;
    } while (next && rows.length < want && running);
    const seen = new Set<string>();
    confirmed = rows.filter((r) => !seen.has(r.id) && !!seen.add(r.id));
    cursor = next;
    total = result.total;
  }

  async function load(opts: { schema: boolean }) {
    if (opts.schema || !info) info = await deps.database();
    await requery();
  }

  /** One read at a time; what is asked meanwhile runs once after it. */
  function refresh(opts: { schema?: boolean } = {}): Promise<void> {
    const want = { schema: !!opts.schema };
    if (refreshing) {
      queued = { schema: (queued?.schema ?? false) || want.schema };
      return refreshing;
    }
    refreshing = (async () => {
      try {
        await load(want);
        status = 'ready';
        error = null;
      } catch (e) {
        // A first read that fails is the page's error; a later one keeps what is shown.
        if (status !== 'ready') {
          status = 'error';
          error = errorText(e);
        }
      } finally {
        refreshing = null;
        emit();
        const next = queued;
        queued = null;
        if (next && running) void refresh(next);
      }
    })();
    return refreshing;
  }

  const clearTimers = () => {
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    if (changedTimer !== undefined) clearTimeout(changedTimer);
    reconnectTimer = changedTimer = undefined;
  };

  function onMessage(m: LiveMessage) {
    if (!running) return;
    switch (m.t) {
      case 'open':
        failures = 0;
        // A reconnect may have missed notices: schema and rows again.
        if (opened) void refresh({ schema: true });
        opened = true;
        return;
      case 'close':
        disconnect = null;
        if (m.code !== LIVE_EXPIRED) failures++;
        reconnectTimer = setTimeout(connect, m.code === LIVE_EXPIRED ? 0 : backoffDelay(failures, FOCUSED_MS, deps.random));
        return;
      case 'changed':
        if (changedTimer === undefined) {
          changedTimer = setTimeout(() => {
            changedTimer = undefined;
            void refresh();
          }, REQUERY_DELAY_MS);
        }
        return;
      case 'schema':
        void refresh({ schema: true });
        return;
    }
  }

  function connect() {
    reconnectTimer = undefined;
    if (!running) return;
    disconnect = deps.connect(onMessage);
  }

  async function sendWrite(rowId: string, values: Record<string, unknown>): Promise<DbRow> {
    const before = confirmed.find((r) => r.id === rowId);
    let since = before?.props_edited_at ?? null;
    let out = sendable(values, info?.schema.properties);
    for (let attempt = 0; ; attempt++) {
      try {
        return await write(rowId, out, since);
      } catch (e) {
        const current = e instanceof ApiError && e.code === 'page_conflict' ? (e.body?.current_properties as Record<string, unknown> | undefined) : undefined;
        const editedAt = e instanceof ApiError ? e.params?.edited_at : undefined;
        if (!current || typeof editedAt !== 'number' || attempt >= MAX_CONFLICT_RETRIES) throw e;
        const merged: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(out)) {
          const type = info?.schema.properties.find((p) => p.id === k)?.type;
          merged[k] = type && LIST_TYPES.has(type) && Array.isArray(v) ? mergeList(listOf(before?.values[k], type), v, listOf(current[k], type)) : v;
        }
        out = merged;
        since = editedAt;
      }
    }
  }

  const store: DbStore = {
    dbId,
    getState: () => state,
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    start() {
      if (running) return;
      running = true;
      stores.add(store);
      // The socket opens once the database is known (a reader of one row may not see the database).
      void refresh({ schema: true }).then(() => {
        if (running && !disconnect && reconnectTimer === undefined && status === 'ready') connect();
      });
    },
    stop() {
      running = false;
      clearTimers();
      disconnect?.();
      disconnect = null;
      queued = null;
      // Writes in flight still answer; the store leaves the guard's list once they did.
      if (inFlight === 0) stores.delete(store);
    },
    async loadMore() {
      if (!cursor || loadingMore) return;
      loadingMore = true;
      emit();
      try {
        const result = await deps.query(body({ cursor }));
        const have = new Set(confirmed.map((r) => r.id));
        confirmed = [...confirmed, ...result.rows.filter((r) => !have.has(r.id))];
        cursor = result.next_cursor;
        total = result.total;
      } catch (e) {
        report(errorText(e));
      } finally {
        loadingMore = false;
        emit();
      }
    },
    async write(rowId, values) {
      const p: Pending = { id: nextPending++, rowId, values };
      pending = [...pending, p];
      inFlight++;
      emit();
      try {
        const row = await sendWrite(rowId, values);
        confirmed = confirmed.map((r) => (r.id === row.id ? row : r));
        // New options (a select's "Oluştur") are in the schema now.
        if (info && createsOptions(values, info.schema.properties)) void refresh({ schema: true });
      } catch (e) {
        report(errorText(e));
      } finally {
        pending = pending.filter((x) => x.id !== p.id);
        inFlight--;
        if (!running && inFlight === 0) stores.delete(store);
        emit();
      }
    },
    async addRow(after) {
      inFlight++;
      try {
        const input: NewRow = after === undefined ? {} : { after };
        const [row] = await create([input]);
        if (!row) return null;
        const at = after === undefined ? -1 : confirmed.findIndex((r) => r.id === after);
        confirmed = at < 0 ? [...confirmed, row] : [...confirmed.slice(0, at + 1), row, ...confirmed.slice(at + 1)];
        total++;
        return row;
      } catch (e) {
        report(errorText(e));
        return null;
      } finally {
        inFlight--;
        if (!running && inFlight === 0) stores.delete(store);
        emit();
      }
    },
    pendingWrites: () => inFlight,
    hasRow: (id) => confirmed.some((r) => r.id === id),
    refresh,
  };
  return store;
}

/** The store's state in a component. */
export function useDbState(store: DbStore): DbState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
