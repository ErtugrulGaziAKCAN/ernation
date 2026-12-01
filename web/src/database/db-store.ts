import { createContext, useSyncExternalStore } from 'react';
import { encodeCursor, type PropertyDef } from '@ernation/shared';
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
//   notices is one read): the first page, and every row loaded after it by id;
// - `schema`: the schema is read again, then the rows (P4-R27);
// - the socket's open reads the rows again (a change made before it opened is not missed); a
//   closed socket reconnects with the tree sync's backoff (10 s doubling to 2 min), the DO's hourly
//   close (4000) at once, and the reconnect reads the schema and the rows again (P4-R34).
// A read that fails once the table is shown keeps the rows, marks them stale and says so once.
// A read never takes a row back to before a write this window made (the row with the newer
// `props_edited_at` stays).
// Cell writes are optimistic: the value shows at once and goes back, with a toast, when the server
// refuses it. Each write keeps its base: the values it started from. It sends the row's last
// property time (`if_unchanged_since`); when someone wrote the row meanwhile (409 page_conflict) it
// merges three ways (base, this write, their `current_properties`; a list by the elements each side
// added and removed, a cleared list included, in this write's order; a single-valued property as
// this write has it) and sends again, at most twice.
// Writes in flight and fields being typed in (drafts) count as unsynced for the leave guard (P4-R38,
// `pendingDbWrites`).

export type LiveMessage = { t: 'open' } | { t: 'close'; code: number } | { t: 'changed'; v?: number } | { t: 'schema'; v?: number; sv?: number };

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
  /** The last read failed: the rows shown may be out of date. */
  stale: boolean;
  /**
   * The newest schema_version this store has heard of (its schema read, `schema` notices). Above
   * `info.schema_version`, the schema changed since it was read: a schema edit reads it again before
   * building on it (P4-R82; row writes move `version`, never this).
   */
  seenVersion: number;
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
  /** Writes the server has not answered yet, and fields being typed in. */
  pendingWrites(): number;
  /** A field is being typed in (a draft); the returned function ends it. */
  beginDraft(): () => void;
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

export const PAGE_SIZE = 100;
export const REQUERY_DELAY_MS = 300;
/** The DO's close code of a socket open for DB_LIVE_MAX_MS (worker/src/databases/live.ts). */
const LIVE_EXPIRED = 4000;
/** Conflicting writes are merged and sent again at most this many times. */
export const MAX_CONFLICT_RETRIES = 2;
const LIST_TYPES = new Set(['multi_select', 'people', 'relation', 'files']);

/** A relation list without its trailing `{ hidden: n }` (a write that contains it is refused). */
export const visibleIds = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
/** How many related pages the reader cannot see. */
export const hiddenCount = (v: unknown): number => {
  if (!Array.isArray(v)) return 0;
  const last = v.at(-1) as { hidden?: unknown } | undefined;
  return last && typeof last === 'object' && typeof last.hidden === 'number' ? last.hidden : 0;
};

/** A list value as a write sends it: relations without their hidden count; null (cleared) is []. */
const listOf = (v: unknown, type: string): unknown[] => (type === 'relation' ? visibleIds(v) : Array.isArray(v) ? v : []);

/** Whether a write names a new option of a select (`{ name }`): the schema changes with it. */
const createsOptions = (values: Record<string, unknown>, schema: PropertyDef[]) =>
  Object.entries(values).some(([k, v]) => {
    const type = schema.find((p) => p.id === k)?.type;
    if (type !== 'select' && type !== 'multi_select') return false;
    return (Array.isArray(v) ? v : [v]).some((x) => !!x && typeof x === 'object' && 'name' in x);
  });

const key = (x: unknown) => (typeof x === 'string' ? x : JSON.stringify(x));

/**
 * Three-way list merge (P4-R78): this write's list in its own order, without what theirs removed
 * from base, then what theirs added (in their order). A reorder made here survives a conflict on
 * any property of the row; what this side removed stays removed, what it added stays added.
 */
export function mergeList(base: unknown[], ours: unknown[], theirs: unknown[]): unknown[] {
  const baseKeys = new Set(base.map(key));
  const theirKeys = new Set(theirs.map(key));
  const out: unknown[] = [];
  const have = new Set<string>();
  const push = (x: unknown) => {
    if (have.has(key(x))) return;
    have.add(key(x));
    out.push(x);
  };
  for (const x of ours) if (!baseKeys.has(key(x)) || theirKeys.has(key(x))) push(x);
  for (const x of theirs) if (!baseKeys.has(key(x))) push(x);
  return out;
}

/**
 * A conflicting write's values merged three ways: a list property by the elements each side added
 * and removed since `base` (an empty result clears it), a single-valued one (a relation or people
 * property with limit 1) and any other value as this write has it (the last writer wins: never
 * two items where one fits).
 */
export function mergeValues(schema: PropertyDef[] | undefined, base: Record<string, unknown>, ours: Record<string, unknown>, theirs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ours)) {
    const prop = schema?.find((p) => p.id === k);
    const single = (prop?.type === 'relation' || prop?.type === 'people') && prop.config.limit === 1;
    if (!prop || !LIST_TYPES.has(prop.type) || single) {
      out[k] = v;
      continue;
    }
    const merged = mergeList(listOf(base[k], prop.type), listOf(v, prop.type), listOf(theirs[k], prop.type));
    out[k] = merged.length ? merged : null;
  }
  return out;
}

/**
 * A query cursor at `offset` of database `db` at `version` (worker query.ts `encodeCursor`): after a
 * live re-read the next page starts after every row loaded, at the current version (P4-R33).
 * `group`: a board column's cursor, valid only for that group's query (F23).
 */
export function cursorAt(db: string, offset: number, version: number, group?: string): string {
  return encodeCursor(db, offset, version, group);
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

/** The current values of `keys` on a row ('title' its title). */
const valuesOf = (row: DbRow | undefined, keys: string[]): Record<string, unknown> =>
  Object.fromEntries(keys.map((k) => [k, row ? (k === 'title' ? row.title : (row.values[k] ?? null)) : null]));

/** `a` is a newer answer for the row than `b` (its properties were written later). */
const newer = (a: DbRow, b: DbRow) => (a.props_edited_at ?? -1) > (b.props_edited_at ?? -1);

type Pending = { id: number; rowId: string; values: Record<string, unknown>; base: Record<string, unknown> };

/** Every live store (and any stopped one with a write still in flight), for the leave guard. */
const stores = new Set<DbStore>();

/** True while a store of database `pageId`, or of the database row `pageId` belongs to, has unsynced writes. */
export function pendingDbWrites(pageId: string): boolean {
  for (const s of stores) if (s.pendingWrites() > 0 && (s.dbId === pageId || s.hasRow(pageId))) return true;
  return false;
}
const anyPending = () => [...stores].some((s) => s.pendingWrites() > 0);
addUnloadCheck(anyPending);

/** Cells reach their store's drafts through this (DatabaseView, RowProperties provide it). */
export const DraftContext = createContext<(() => () => void) | null>(null);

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
  let drafts = 0;
  let cursor: string | null = null;
  /** Pages loaded ("Daha fazla yükle" adds one). */
  let pages = 1;
  let total = 0;
  let seen = 0;
  const saw = (v: number | undefined) => {
    if (typeof v === 'number' && v > seen) seen = v;
  };
  let status: DbState['status'] = 'loading';
  let error: string | null = null;
  let stale = false;
  let loadingMore = false;
  let state: DbState = { status, info, rows: [], total: 0, hasMore: false, loadingMore: false, error: null, stale: false, seenVersion: 0 };
  const listeners = new Set<() => void>();

  let running = false;
  let disconnect: (() => void) | null = null;
  let opened = false;
  let failures = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let changedTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshing: Promise<void> | null = null;
  let queued: { schema: boolean } | null = null;

  const shown = (): DbRow[] => {
    if (!pending.length) return confirmed;
    const byRow = new Map<string, Pending[]>();
    for (const p of pending) byRow.set(p.rowId, [...(byRow.get(p.rowId) ?? []), p]);
    return confirmed.map((r) => (byRow.get(r.id) ?? []).reduce((acc, p) => applyValues(acc, p.values, deps.now()), r));
  };
  const emit = () => {
    state = { status, info, rows: shown(), total, hasMore: cursor !== null, loadingMore, error, stale, seenVersion: Math.max(seen, info?.schema_version ?? 0) };
    for (const l of [...listeners]) l();
  };
  /** Leaves the guard's list once stopped with nothing unsynced. */
  const settle = () => {
    if (!running && inFlight === 0 && drafts === 0) stores.delete(store);
  };

  const body = (extra: Partial<QueryBody> = {}): QueryBody => ({
    view_id: info?.views[0]?.id ?? null,
    page_size: PAGE_SIZE,
    tz: viewerZone(),
    locale: getLocale(),
    week_start: currentUser()?.prefs?.week_start ?? 'monday',
    ...extra,
  });

  /** A read's rows, each kept as this window last saw it when that is newer (a write answered meanwhile). */
  const fresher = (rows: DbRow[]): DbRow[] => {
    const have = new Map(confirmed.map((r) => [r.id, r]));
    return rows.map((r) => {
      const mine = have.get(r.id);
      return mine && newer(mine, r) ? mine : r;
    });
  };

  /**
   * Reads the rows again (P4-R78, P4-R80): the first page as the view orders it, and every other row
   * loaded before by id (100 ids a query) in the order shown, so a change to any loaded row shows; a row that
   * no longer matches or is no longer visible drops out. The next page then starts after the rows
   * loaded, at the current version.
   */
  async function requery() {
    const result = await deps.query(body());
    const first = fresher(result.rows);
    if (pages <= 1) {
      confirmed = first;
      cursor = result.next_cursor;
    } else {
      const ids = new Set(first.map((r) => r.id));
      // Every row loaded before that the new first page does not hold, in the order shown: rows of
      // the old first page an insert or a sort pushed down stay too, so the count of rows held
      // matches the view again and the next page starts after them (P4-R80).
      const tail = confirmed.map((r) => r.id).filter((id) => !ids.has(id));
      const fresh = new Map<string, DbRow>();
      for (let i = 0; i < tail.length; i += PAGE_SIZE) {
        const r = await deps.query(body({ ids: tail.slice(i, i + PAGE_SIZE), page_size: PAGE_SIZE }));
        for (const row of fresher(r.rows)) fresh.set(row.id, row);
      }
      confirmed = [...first, ...tail.flatMap((id) => fresh.get(id) ?? [])];
      cursor = result.next_cursor === null || confirmed.length >= result.total ? null : cursorAt(dbId, confirmed.length, result.version);
    }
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
        stale = false;
      } catch (e) {
        // A first read that fails is the page's error; a later one keeps what is shown, marked stale.
        if (status !== 'ready') {
          status = 'error';
          error = errorText(e);
        } else if (!stale) {
          stale = true;
          report(errorText(e));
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
        // Changes made before the socket opened (or while it was closed) are read now; a reconnect
        // may have missed a schema change too.
        void refresh({ schema: opened });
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
        saw(m.sv);
        void refresh({ schema: true });
        return;
    }
  }

  function connect() {
    reconnectTimer = undefined;
    if (!running) return;
    disconnect = deps.connect(onMessage);
  }

  /** Sends a write; on a conflict merges base, this write and theirs, and sends again (at most MAX_CONFLICT_RETRIES times). */
  async function sendWrite(p: Pending): Promise<DbRow> {
    let since = confirmed.find((r) => r.id === p.rowId)?.props_edited_at ?? null;
    const ours = sendable(p.values, info?.schema.properties);
    let out = ours;
    for (let attempt = 0; ; attempt++) {
      try {
        return await write(p.rowId, out, since);
      } catch (e) {
        const theirs = e instanceof ApiError && e.code === 'page_conflict' ? (e.body?.current_properties as Record<string, unknown> | undefined) : undefined;
        const editedAt = e instanceof ApiError ? e.params?.edited_at : undefined;
        if (!theirs || typeof editedAt !== 'number' || attempt >= MAX_CONFLICT_RETRIES) throw e;
        // Always from the write's own base and values: a merge result is never the next "ours".
        out = mergeValues(info?.schema.properties, p.base, ours, theirs);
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
      settle();
    },
    async loadMore() {
      if (!cursor || loadingMore) return;
      loadingMore = true;
      emit();
      try {
        const result = await deps.query(body({ cursor }));
        const have = new Set(confirmed.map((r) => r.id));
        confirmed = [...confirmed, ...fresher(result.rows).filter((r) => !have.has(r.id))];
        cursor = result.next_cursor;
        total = result.total;
        pages++;
      } catch (e) {
        report(errorText(e));
      } finally {
        loadingMore = false;
        emit();
      }
    },
    async write(rowId, values) {
      // The base: what this write started from, as shown now (earlier writes in flight included).
      const base = valuesOf(shown().find((r) => r.id === rowId), Object.keys(values));
      const p: Pending = { id: nextPending++, rowId, values, base };
      pending = [...pending, p];
      inFlight++;
      stores.add(store);
      emit();
      try {
        const row = await sendWrite(p);
        confirmed = confirmed.map((r) => (r.id === row.id ? row : r));
        // New options (a select's "Oluştur") are in the schema now.
        if (info && createsOptions(values, info.schema.properties)) void refresh({ schema: true });
      } catch (e) {
        report(errorText(e));
      } finally {
        pending = pending.filter((x) => x.id !== p.id);
        inFlight--;
        settle();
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
        settle();
        emit();
      }
    },
    pendingWrites: () => inFlight + drafts,
    beginDraft() {
      drafts++;
      stores.add(store);
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        drafts--;
        settle();
      };
    },
    hasRow: (id) => confirmed.some((r) => r.id === id),
    refresh,
  };
  return store;
}

/** The store's state in a component. */
export function useDbState(store: DbStore): DbState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
