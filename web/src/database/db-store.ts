import { createContext, useSyncExternalStore } from 'react';
import {
  applyViewOps,
  calendarColorProperty,
  calendarWindow,
  createTypeEnv,
  encodeCursor,
  groupChange,
  MAX_PAGE_SIZE,
  MAX_PER_GROUP,
  MAX_RANGE_PAGE_SIZE,
  normalizeStoredViews,
  STATUS_GROUP_PREFIX,
  todayKey,
  type Computed,
  type Filter,
  type FType,
  type FullView,
  type PropertyDef,
  type RowMove,
  type Schema,
  type Sort,
  type ViewOp,
} from '@ernation/shared';
import { api, ApiError, TIMED_OUT, type DatabaseInfo, type DbRow, type NewRow, type QueryBody, type QueryGroup, type QueryResult, type StoredView } from '../api';
import { completeFilter, unsavedDraft } from './filter-model';
import { errorText, getLocale } from '../i18n';
import { currentUser } from '../me';
import { addUnloadCheck } from '../page/unsynced';
import { chartQuery } from './chart/chart-model';
import { boardQuery, isGroupedBoard, perGroupOf } from './board/board-query';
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
//
// Plan 5 Task 3 (F3, F4, F8, F16) extends this store, still the only one, with a view source: the
// database's views or a linked block's own set (`link`), each run through normalizeView on every
// read (stored Plan 4 views are not upgraded on the server), and the view shown (`viewId`, else the
// first). Its queries carry the view, the in-view search (250 ms after the last keystroke) and the
// personal filter/sort draft (localStorage `ern:view-draft:<database or link id>:<viewId>`, read and
// written inside try/catch; "Herkes için kaydet" writes it as one `update` op). A change of view,
// search or draft reads the first page again at once; an answer to a request a newer one replaced
// is dropped. A `views` notice re-reads the database's views when its `v` is above the store's
// views_version (a linked set: on every one, one D1 call). After `changed` or `schema`, the rows are
// read again within bounds (F4): the first page plus the loaded rows within one viewport above and
// below the rendered window (`setWindow`), ≤ 300 rows in ≤ 3 queries; every other loaded row stays
// as it was, marked stale, and is read again by id when the window reaches it. `jumpToEnd` loads
// the last page alone and leaves a gap that "Daha fazla yükle" fills from its start. Row moves
// (`moveRows`) show at once and go back, with a toast, when the server refuses them. The live
// socket is one per database (live.ts `liveFor`).
//
// Plan 5 Task 13: a calendar view reads no pages. One `range` query (up to 500 rows, ungrouped)
// covers the days its grid shows (`setCalendarWindow`; until the calendar says, this month's grid,
// or this week in week mode) and is sent again on navigation, notices and writes' notices; the
// undated rows ("Tarihsiz") come from a `no_date` query read with it, but not on navigation (the
// view, its filter and search decide them, the window does not). Writes show at once on both lists.

export type LiveMessage = { t: 'open' } | { t: 'close'; code: number } | { t: 'changed'; v?: number } | { t: 'schema'; v?: number; sv?: number } | { t: 'views'; v?: number };

/**
 * Where a store's views come from: a database's own set, or a linked view block's (`link`); `viewId`
 * null shows the first; `limit`: rows a page loads when the view sets none (a database block's 25,
 * Plan 5 Task 10; else PAGE_SIZE).
 */
export type ViewSource = { link?: string; viewId: string | null; limit?: number };
/** A personal filter and sort draft of one view (F16), until "Herkes için kaydet" or "Sıfırla". */
export type ViewDraft = { filter: Filter | null; sorts: Sort[] };
/** A row as a view's query answers it: its group keys on a grouped view, `context` when shown only as a passing sub-item's ancestor. */
export type ListRow = QueryResult['rows'][number];
/**
 * One entry of the list: a row in two groups (a multi-select, people or relation group) is two
 * entries, as the server answers them and as Notion shows them (P5-R63). Values are per row;
 * the place in the list is per entry.
 */
export const entryKey = (r: ListRow): string => (r.group === undefined && r.sub_group === undefined ? r.id : `${r.id}\u0000${r.group ?? ''}\u0000${r.sub_group ?? ''}`);
/** A linked block's views and its database (GET /api/linked-views/:id?database=). */
export type LinkedAnswer = { link: { id: string; host: string; block: string; database: string; views: StoredView[] }; database: DatabaseInfo };

export type DbDeps = {
  query(body: QueryBody): Promise<QueryResult>;
  database(): Promise<DatabaseInfo>;
  /** Opens the live socket; `onMessage` gets its notices and its open and close; returns the close. */
  connect(onMessage: (m: LiveMessage) => void): () => void;
  now(): number;
  /** PATCH /api/pages/:id/properties (default: the API). */
  write?(rowId: string, values: Record<string, unknown>, ifUnchangedSince: number | null): Promise<DbRow>;
  /** One new row (default: POST /api/databases/:id/rows/from-template with the view shown, so its default template applies; Plan 6 Task 8). */
  create?(rows: (NewRow & { template?: string | 'none' })[]): Promise<DbRow[]>;
  /** Shows a failure (default: a toast). */
  report?(text: string): void;
  random?(): number;
  /** PATCH /api/databases/:id/views (default: the API). */
  views?(ops: ViewOp[]): Promise<{ views: StoredView[]; views_version: number }>;
  /** GET /api/linked-views/:id?database= (default: the API). */
  linked?(id: string, database: string): Promise<LinkedAnswer>;
  /** PATCH /api/linked-views/:id (default: the API). */
  updateLinked?(id: string, ops: ViewOp[]): Promise<{ views: StoredView[]; version: number }>;
  /** POST /api/databases/:id/rows/move (default: the API). */
  move?(moves: RowMove[]): Promise<{ rows: DbRow[] }>;
  /** Where view drafts are kept (default: localStorage; null keeps them in memory only). */
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
};

export type DbState = {
  status: 'loading' | 'ready' | 'error';
  info: DatabaseInfo | null;
  /** The rows loaded, with the writes in flight shown on them. */
  rows: DbRow[];
  total: number;
  /**
   * The entries the view lists: `total` but for a group cap's cut, whose rows `total` counts and no
   * page reaches (round 4 M1). Rows left to load are `listed − rows`.
   */
  listed: number;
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
  /** The views of the source (normalized), and the one shown. */
  views: FullView[];
  view: FullView | null;
  /** This reader's unsaved filter and sorts of the view shown, or null. */
  draft: ViewDraft | null;
  /** The in-view search as typed. */
  search: string;
  /** The search the rows shown were read with (it trails `search` while a read is pending). */
  searchApplied: string;
  /** The groups of a grouped view (counts, calculations, a board column's next cursor, a stacked chart's cells). */
  groups: QueryGroup[];
  /** The sub-groups of a sub-grouped view, and whether the chart caps cut groups or sub-groups (Task 7). */
  subGroups: QueryGroup[];
  groupsTruncated: boolean;
  /** With `groupsTruncated`: how many groups the server had before its cut (a board's "N grup daha", P5-R84). */
  groupsTotal: number | null;
  subGroupsTruncated: boolean;
  /** With `subGroupsTruncated`: how many sub-groups (swimlanes) the server had before its cut (P5-R85). */
  subGroupsTotal: number | null;
  /** The view's calculations over every row its filter and search keep. */
  calculations: Record<string, Computed>;
  /** Names of people the answer names whom the reader cannot list (never their emails, F29). */
  people: Record<string, string>;
  /** Loaded rows not read again after the last notice (F4): read by id once the window reaches them. */
  staleRows: ReadonlySet<string>;
  /**
   * Rows not loaded between the rows held from the start of the list and a later stretch (its last
   * page, `jumpToEnd`, or the page at a scrolled-to offset, `loadAt`): `rows[at]` is the first row
   * after them. A stretch read in the middle leaves the rows after it unloaded too (`total` counts them).
   */
  gap: { at: number; size: number } | null;
  /** A calendar view's window (its `range` query), or null for any other view or a calendar without a date property. */
  calendarWindow: { from: string; to: string } | null;
  /** A calendar view's undated rows (its `no_date` query: the first page, the writes in flight shown), or null. */
  noDate: { rows: ListRow[]; total: number; hasMore: boolean } | null;
  /**
   * Moves when a page load that failed may be tried again (round 4): automatic loads (the window's)
   * wait out a backoff after a failure instead of asking again at once; a view's effect re-runs on it.
   */
  loadRetry: number;
};

/** A page load's caller: `auto`, the window's own (it waits out the backoff after a failure); else the reader's (a click). */
export type PageLoad = { auto?: boolean };

export type DbStore = {
  readonly dbId: string;
  getState(): DbState;
  subscribe(listener: () => void): () => void;
  start(): void;
  stop(): void;
  /** The next page (with `group`: that board column's next rows). */
  loadMore(group?: string, opts?: PageLoad): Promise<void>;
  /** The last page of the list (the rows between stay unloaded: `gap`); never every row (F4). */
  jumpToEnd(opts?: PageLoad): Promise<void>;
  /**
   * The rows at list index `index` (a placeholder the reader scrolled to): one page read by offset
   * there, not every page before it (a scrollbar dragged to the middle of 10,000 rows is one read).
   * Next to the rows held it reads the next page (or the one before the stretch held after a gap).
   */
  loadAt(index: number, opts?: PageLoad): Promise<void>;
  /** The rows drawn now (indexes in the list, a gap counted): the re-read after a notice stays near them (F4). */
  setWindow(firstIndex: number, lastIndex: number): void;
  /**
   * The cards a board shows now (by row id; a board has no list window): a notice's re-read reads
   * them first, and a stale card coming into view is read again by id (P5-R83 I2: cards past the
   * notice's 300 rows are never left stale while shown).
   */
  showRows(ids: Iterable<string>): void;
  /** Shows view `id` (null: the first). */
  setViewId(id: string | null): void;
  /** Sets this reader's filter and sort draft of the view shown (null: none). */
  setDraft(draft: ViewDraft | null): void;
  resetDraft(): void;
  /** Saves the draft for everyone: one `update` op (needs `edit`). */
  saveDraft(): Promise<void>;
  /** View operations (needs `edit`): the views after them; a refusal throws (the views go back). */
  updateViews(ops: ViewOp[]): Promise<FullView[]>;
  /** The in-view search; the rows are read again 250 ms after the last call. */
  setSearch(q: string): void;
  /** Moves rows (new place, group values): shown at once, back with a toast when refused. */
  moveRows(moves: RowMove[]): Promise<void>;
  /**
   * Writes property values (ids as keys, 'title' the title) of a loaded row. `failure` words the
   * toast of a refusal (the calendar's "Tarih değiştirilemedi: …"); `regroup`: the entry the write
   * moves between groups (a sorted board's column change, Task 6 review M4), shown there at once
   * (at its sorted place by `place`, the column counts moved too, re-review N4) and back with the
   * values when refused.
   */
  write(rowId: string, values: Record<string, unknown>, opts?: { failure?(reason: string): string; regroup?: Regroup; place?: RowOrder }): Promise<void>;
  /** A calendar's window (the days its grid shows): its rows are read again when it changes (one query). */
  setCalendarWindow(window: { from: string; to: string }): void;
  /** The next page of a calendar's undated rows. */
  loadMoreNoDate(): Promise<void>;
  /**
   * A new row right after `after` (null: first), else at the end; `init`: its values, and the group
   * it is drawn in (a grouped table's "Yeni", Plan 5 Task 5); `template` (Plan 6 Task 8): the
   * template it starts from, absent for the view's default, 'none' for an empty row.
   */
  addRow(after?: string | null, init?: { values?: Record<string, unknown>; group?: string; sub_group?: string; template?: string | 'none' }): Promise<DbRow | null>;
  /** Writes the server has not answered yet, and fields being typed in. */
  pendingWrites(): number;
  /** A field is being typed in (a draft); the returned function ends it. */
  beginDraft(): () => void;
  hasRow(id: string): boolean;
  /**
   * A row this window moved to the trash ("Sil" in a view or a peek, P5-R83 I3): it leaves the list
   * and its groups' counts at once; the notice's re-read brings the server's.
   */
  forgetRow(id: string): void;
  /**
   * A copy of row `original` this window made ("Çoğalt"): read by id with the view's query and shown
   * right after the original (each of its groups), until the notice's re-read places it exactly.
   */
  showCopy(copy: string, original: string): Promise<void>;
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
/** The in-view search reads again this long after the last keystroke. */
export const SEARCH_DELAY_MS = 250;
/** Loaded rows read again by id after a notice, besides the first page (F4: ≤ 300 rows in all). */
const MAX_REREAD = 200;
/**
 * How far the window may move after a notice's re-read without reading the stale rows it now
 * reaches: the notice's own change (a row added or gone) shifts it a little, and that read would be
 * a fourth query of the notice (F4; Task 5 review I1). A real scroll moves it further.
 */
const NOTICE_SLACK = 10;
/** Rows one notice may read in all (F4): its re-read, then the end or a group's tail it brings (a board's re-read across every column, Task 6). */
const MAX_NOTICE_ROWS = 300;
/** Rows before the end a read of the end takes again, in case stale rows held there were deleted (Task 5 review I1). */
const TAIL_MARGIN = 10;
/** Ids one query may name (Task 2). */
const MAX_IDS = 500;
/** A view query names these parts of the view: a change to any reads the rows again. */
const QUERY_KEYS = ['filter', 'sorts', 'group_by', 'sub_group_by', 'sub_items', 'calculations', 'group_settings', 'sub_group_settings', 'load_limit'] as const;
const formulaTypeCache = new WeakMap<Schema, ReadonlyMap<string, FType>>();
/** The server's formula types of a schema read with them (`DatabaseInfo.formula_types`). */
const serverFormulaTypes = new WeakMap<Schema, Readonly<Record<string, FType>>>();
/** Keeps the formula types the server gave with `schema` (GET /api/databases/:id): `formulaTypesOf` answers with them. */
export function rememberFormulaTypes(schema: Schema, types: Readonly<Record<string, FType>> | undefined): void {
  if (!types) return;
  serverFormulaTypes.set(schema, types);
  formulaTypeCache.delete(schema);
}
/**
 * The result type of each formula of `schema` (database `db`), as the server's type env gives it
 * (Task 3 review M4): views normalize here as they do there (a calendar or chart on a date or
 * number formula keeps its setting). A formula reading another database is typed by the server,
 * which knows its relation targets' schemas (`formula_types`, Plan 5 Task 13); without those
 * (a schema read without them) it is `any`, which keeps every setting a formula may have.
 */
export function formulaTypesOf(db: string, schema: Schema): ReadonlyMap<string, FType> {
  let types = formulaTypeCache.get(schema);
  if (!types) {
    const env = createTypeEnv(db, new Map([[db, schema]]));
    const server = serverFormulaTypes.get(schema);
    types = new Map(schema.properties.filter((p) => p.type === 'formula').map((p) => [p.id, server?.[p.id] ?? env.propType(db, p)] as const));
    formulaTypeCache.set(schema, types);
  }
  return types;
}
/** The key of a view's draft (F16): by database, or by link for a linked view. */
export const draftKey = (owner: string, viewId: string) => `ern:view-draft:${owner}:${viewId}`;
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

/** The entry keys a write moves a row's entry between (a sorted board's column change). */
export type Regroup = { group?: { from: string; to: string }; sub_group?: { from: string; to: string } };
/** The order a sorted view's rows follow (a sorted board places a regrouped card by it, re-review N4). */
export type RowOrder = (a: ListRow, b: ListRow) => number;
type Pending = { id: number; rowId: string; values: Record<string, unknown>; base: Record<string, unknown>; regroup?: Regroup; place?: RowOrder };

/**
 * `rows` with the entry of `rowId` in `regroup`'s source groups put in its target ones (a copy
 * already there stays alone): with `place`, before the first entry of its new group it sorts
 * before (else after that group's last), its sorted place; without, where it was.
 */
function regrouped(rows: ListRow[], rowId: string, regroup: Regroup, place?: RowOrder): ListRow[] {
  const at = rows.findIndex((r) => r.id === rowId && (!regroup.group || (r.group ?? '') === regroup.group.from) && (!regroup.sub_group || (r.sub_group ?? '') === regroup.sub_group.from));
  if (at < 0) return rows;
  const moved: ListRow = { ...rows[at]!, ...(regroup.group ? { group: regroup.group.to } : {}), ...(regroup.sub_group ? { sub_group: regroup.sub_group.to } : {}) };
  const out = rows.filter((_, i) => i !== at);
  if (out.some((r) => r.id === rowId && r.group === moved.group && r.sub_group === moved.sub_group)) return out;
  let to = at;
  if (place) {
    const same = (r: ListRow) => (r.group ?? '') === (moved.group ?? '') && (r.sub_group ?? '') === (moved.sub_group ?? '');
    const before = out.findIndex((r) => same(r) && place(moved, r) < 0);
    if (before >= 0) to = before;
    else {
      let last = -1;
      out.forEach((r, i) => same(r) && (last = i));
      if (last >= 0) to = last + 1;
    }
  }
  out.splice(to, 0, moved);
  return out;
}

/** Calculations with each of `counted` (a count of the rows, `count`) moved by `by`. */
function shiftCounts(calcs: Record<string, Computed> | undefined, counted: readonly string[], by: number): Record<string, Computed> | undefined {
  if (!calcs || !counted.length) return calcs;
  const out = { ...calcs };
  for (const p of counted) {
    const v = out[p];
    if (v && v.t === 'number') out[p] = { ...v, v: Math.max(0, v.v + by) };
  }
  return out;
}

/** A group's count (and its count calculations, and with `sub` that cell's count) moved by one entry, `by` ±1. */
function bumpGroup(list: QueryGroup[], key: string, sub: string | undefined, by: 1 | -1, counted: readonly string[]): QueryGroup[] {
  return list.map((g) => {
    if (g.key !== key) return g;
    const calculations = shiftCounts(g.calculations, counted, by);
    let out: QueryGroup = { ...g, count: Math.max(0, g.count + by), ...(calculations ? { calculations } : {}) };
    if (out.cells && sub !== undefined) out = { ...out, cells: by > 0 ? addToCell(out.cells, sub) : out.cells.map((c) => (c.key === sub ? { ...c, count: Math.max(0, c.count - 1) } : c)) };
    return out;
  });
}

/**
 * Group counts with a regrouped entry counted in its new group and sub-group (and cell), not its
 * old ones; `counted`: the properties whose calculation is a count of the rows, moved with the
 * counts (a board column's figure, review M1).
 */
function recount(list: QueryGroup[], regroup: Regroup, level: 'group' | 'sub_group', counted: readonly string[] = []): QueryGroup[] {
  const part = regroup[level];
  const cell = level === 'group' ? regroup.sub_group : undefined;
  if (!part || (part.from === part.to && !cell)) return list;
  const bump = (cells: NonNullable<QueryGroup['cells']>, key: string, by: number) =>
    by > 0 ? addToCell(cells, key) : cells.map((c) => (c.key === key ? { ...c, count: Math.max(0, c.count - 1) } : c));
  return list.map((g) => {
    let out = g;
    if (g.key === part.from && part.from !== part.to) {
      const calculations = shiftCounts(out.calculations, counted, -1);
      out = { ...out, count: Math.max(0, out.count - 1), ...(calculations ? { calculations } : {}) };
    }
    if (g.key === part.to && part.from !== part.to) {
      const calculations = shiftCounts(out.calculations, counted, 1);
      out = { ...out, count: out.count + 1, ...(calculations ? { calculations } : {}) };
    }
    if (out.cells && level === 'group') {
      const sub = regroup.sub_group;
      const fromSub = sub?.from;
      const toSub = sub?.to;
      if (g.key === part.from && fromSub !== undefined) out = { ...out, cells: bump(out.cells!, fromSub, -1) };
      if (g.key === part.to && toSub !== undefined) out = { ...out, cells: bump(out.cells!, toSub, 1) };
    }
    return out;
  });
}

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

/**
 * A move's group key as the query's entries carry it: a status board grouped by its groups moves
 * into `group:<id>` and its entries are keyed `<id>` (Plan 5 Task 6).
 */
function entryGroupOf(schema: PropertyDef[] | undefined, part: NonNullable<RowMove['group']>, key: string | null): string {
  return key !== null && key.startsWith(STATUS_GROUP_PREFIX) && schema?.find((p) => p.id === part.property)?.type === 'status' ? key.slice(STATUS_GROUP_PREFIX.length) : (key ?? '');
}

/** The regroup of a move (its entry keys), for the group counts (review M1); null when it stays in its groups. */
function moveRegroup(mv: RowMove, schema: PropertyDef[] | undefined): Regroup | null {
  const out: Regroup = {};
  if (mv.group) out.group = { from: entryGroupOf(schema, mv.group, mv.group.from), to: entryGroupOf(schema, mv.group, mv.group.to) };
  if (mv.sub_group) out.sub_group = { from: entryGroupOf(schema, mv.sub_group, mv.sub_group.from), to: entryGroupOf(schema, mv.sub_group, mv.sub_group.to) };
  const moved = (p?: { from: string; to: string }) => !!p && p.from !== p.to;
  return moved(out.group) || moved(out.sub_group) ? out : null;
}

/** Rows in `rows` order with `moves` applied: each moved after its `after` (null: first) and, with `values`, its group values written as the move writes them. */
function applyMoves(rows: ListRow[], moves: readonly RowMove[], schema: PropertyDef[] | undefined, view: FullView | null, values: boolean): ListRow[] {
  const list = [...rows];
  const entryGroup = (part: NonNullable<RowMove['group']>, key: string | null) => entryGroupOf(schema, part, key);
  for (const mv of moves) {
    // The entry moved is the row's one in the group it leaves (a row may be in several, P5-R63).
    const at = list.findIndex(
      (r) =>
        r.id === mv.id &&
        (mv.group === undefined || r.group === undefined || r.group === entryGroup(mv.group, mv.group.from)) &&
        (mv.sub_group === undefined || r.sub_group === undefined || r.sub_group === entryGroup(mv.sub_group, mv.sub_group.from)),
    );
    if (at < 0) continue;
    let r = list[at]!;
    for (const [part, key] of [
      [mv.group, 'group'],
      [mv.sub_group, 'sub_group'],
    ] as const) {
      if (!part) continue;
      r = { ...r, [key]: entryGroup(part, part.to) };
      if (!values) continue;
      const prop = schema?.find((p) => p.id === part.property);
      const grouping = key === 'group' ? view?.group_by : view?.sub_group_by;
      const old = r.values[part.property] ?? null;
      const change = prop ? groupChange(prop, grouping?.property === part.property ? grouping.by : undefined, old, part.from, part.to) : null;
      if (!change?.ok) continue;
      // A relation keeps its count of pages the reader cannot see.
      // A move within its own column gives the value back as it was, its count already at the end (review M5).
      const counted = Array.isArray(change.value) && change.value.some((x) => typeof x === 'object' && x !== null);
      const value = prop?.type === 'relation' && Array.isArray(change.value) && !counted && hiddenCount(old) > 0 ? [...change.value, { hidden: hiddenCount(old) }] : change.value;
      r = { ...r, values: { ...r.values, [part.property]: value } };
    }
    list.splice(at, 1);
    // Moved into a group the row is already in: that entry stays, the moved copy goes.
    if (r.group !== undefined && list.some((x) => x.id === r.id && x.group === r.group && x.sub_group === r.sub_group)) continue;
    // Its place (P5-R81): after `after` (null: first), before `before`, or where it was (no anchor), its
    // own group's entry of the anchor first.
    const anchor = mv.before ?? mv.after ?? null;
    const sameGroup = anchor === null ? -1 : list.findIndex((x) => x.id === anchor && (x.group ?? '') === (r.group ?? '') && (x.sub_group ?? '') === (r.sub_group ?? ''));
    const found = sameGroup < 0 && anchor !== null ? list.findIndex((x) => x.id === anchor) : sameGroup;
    const place = mv.before !== undefined ? (found < 0 ? at : found) : mv.after === null ? 0 : mv.after === undefined || found < 0 ? at : found + 1;
    list.splice(place, 0, r);
  }
  return list;
}

/** A group's cells with one more row in sub-group `key` (a new cell when the group had none there). */
function addToCell(cells: NonNullable<QueryGroup['cells']>, key: string): NonNullable<QueryGroup['cells']> {
  return cells.some((c) => c.key === key) ? cells.map((c) => (c.key === key ? { ...c, count: c.count + 1 } : c)) : [...cells, { key, count: 1 }];
}

/**
 * The parts of a view (and its draft) a query reads, as one comparable text; `window` and
 * `properties`: a calendar's window and the properties it reads (Task 13; a shown-properties change
 * that moves its colour property reads again, re-review N1).
 */
function queryKey(view: FullView | null, draft: ViewDraft | null, search: string, window: CalendarRange | null = null, properties: readonly string[] | null = null): string {
  if (!view) return '';
  const parts: Record<string, unknown> = { id: view.id, search, window, properties };
  for (const k of QUERY_KEYS) parts[k] = view[k];
  // A chart's y, its caps and its cells (a type change to or from a chart, Task 7).
  parts.chart = chartQuery(view);
  // A board's column calculation and cards per column (Task 6).
  parts.board = boardQuery(view);
  // A form reads no rows (Task 8 review M6): a type change to or from a form reads again.
  parts.form = view.type === 'form';
  if (draft) Object.assign(parts, { filter: draft.filter, sorts: draft.sorts });
  return JSON.stringify(parts);
}

/** A calendar view's window query (Task 13): its date property and the days shown. */
type CalendarRange = { property: string; from: string; to: string };

/** The default draft storage: localStorage when the browser gives it (it may throw: private mode, blocked storage). */
function browserStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function createDbStore(dbId: string, deps: DbDeps, source?: ViewSource): DbStore {
  const write = deps.write ?? ((id, values, since) => api.writeProperties(id, values, since));
  // A new row starts from the view's default template, else the database's (Plan 6 Task 8): a linked
  // block's view is none of the database's, so the database's default applies there.
  const create =
    deps.create ??
    (([row]: (NewRow & { template?: string | 'none' })[]) => api.rowsFromTemplate(dbId, { ...row!, view: link ? null : (activeView()?.id ?? null), tz: viewerZone() }));
  const report = deps.report ?? ((text: string) => toast(text));
  const sendViews = deps.views ?? ((ops) => api.updateViews(dbId, ops));
  const readLinked = deps.linked ?? ((id, database) => api.linkedViews.get(id, database));
  const sendLinked = deps.updateLinked ?? ((id, ops) => api.linkedViews.update(id, ops));
  const sendMoves = deps.move ?? ((moves) => api.moveRows(dbId, moves));
  const storage = () => (deps.storage === undefined ? browserStorage() : deps.storage);
  const link = source?.link;

  let info: DatabaseInfo | null = null;
  /** The rows as the server last answered them (a `gap` of unloaded rows may sit at `gap.at`). */
  let confirmed: ListRow[] = [];
  let pending: Pending[] = [];
  let nextPending = 1;
  let moving: { moves: RowMove[] }[] = [];
  let inFlight = 0;
  let drafts = 0;
  let cursor: string | null = null;
  /** Pages loaded ("Daha fazla yükle" adds one). */
  let pages = 1;
  let total = 0;
  /** The version the rows were last read at (a cursor made here starts there). */
  let version = 0;
  let seen = 0;
  const saw = (v: number | undefined) => {
    if (typeof v === 'number' && v > seen) seen = v;
  };
  let status: DbState['status'] = 'loading';
  let error: string | null = null;
  let stale = false;
  let loadingMore = false;
  let gap: { at: number; size: number } | null = null;
  let staleRows: ReadonlySet<string> = new Set();
  let groups: QueryGroup[] = [];
  let calculations: Record<string, Computed> = {};
  let people: Record<string, string> = {};
  let subGroups: QueryGroup[] = [];
  let groupsTruncated = false;
  let groupsTotal: number | null = null;
  /** Moves each time the groups' counts come from the server: a local count change after a write skips when one came meanwhile (review M2). */
  let countsRead = 0;
  /**
   * The entries the view lists (its pages page over these): `total` counts every match, the rows of
   * groups a cap cut included (re-review server N1), so "Daha fazla yükle" follows this (round 4 M1).
   */
  let listed = 0;
  // A failed page load (round 4): the window's automatic loads wait out a backoff (the tree sync's,
  // 10 s doubling to 2 min) instead of asking again on the next render; a click asks at once.
  let pageFailures = 0;
  let pageBackoff = false;
  let pageRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let loadRetry = 0;
  let subGroupsTruncated = false;
  let subGroupsTotal: number | null = null;
  /** The rendered window (F4); the first page until the view says otherwise. */
  let win: [number, number] = [0, PAGE_SIZE - 1];
  let readingStale = false;
  /** The cards a board shows now (`showRows`). */
  let shownIds: ReadonlySet<string> = new Set();
  /** Rows a board's notice re-read keeps for the cards shown that its columns' first cards may not reach. */
  const shownReserve = () => {
    if (!shownIds.size) return 0;
    const held = new Set(confirmed.map((r) => r.id));
    return Math.min(MAX_REREAD, [...shownIds].filter((id) => held.has(id)).length);
  };
  /** The window the last notice's re-read covered (one viewport around it), at its epoch. */
  let covered: { epoch: number; lo: number; hi: number } | null = null;
  /**
   * Rows the last notice may still read (F4: ≤ 300 rows a notice): set by its re-read, spent by the
   * reads that follow it without the reader scrolling (the end, a group's tail); a scroll gives the
   * reads back to the reader (Infinity). Task 5 re-review M-r4: a hard cap, not just the usual sizes.
   */
  let noticeBudget = Infinity;
  const noticeLeft = () => (staleRows.size > 0 ? noticeBudget : Infinity);
  const spend = (n: number) => {
    if (noticeBudget !== Infinity) noticeBudget = Math.max(0, noticeBudget - n);
  };
  /** A calendar's window as its grid set it (null: this month's grid, or this week, until it does). */
  let calWindow: { from: string; to: string } | null = null;
  /** A calendar's undated rows (`no_date`), the key of the query they answered, and where their next page starts. */
  let noDate: { rows: ListRow[]; total: number; cursor: string | null } | null = null;
  let noDateKey: string | null = null;

  // The view source.
  let confirmedViews: FullView[] = [];
  /** A view write not answered yet, shown meanwhile (moves, renames, settings). */
  let optimisticViews: FullView[] | null = null;
  let viewsVersion = 0;
  let viewId = source?.viewId ?? null;
  let draft: ViewDraft | null = null;
  /** The view whose draft `draft` is (read from storage once per view). */
  let draftFor: string | null = null;
  let search = '';
  /** The search the next reads ask for (set 250 ms after the last keystroke). */
  let searched = '';
  /** The search of the rows shown. */
  let searchApplied = '';
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  /** Moves on every request that changes what the list holds: an answer to an older one is dropped. */
  let gen = 0;
  /** Moves when the rows are read again after a notice: a stale-row read begun before it no longer applies. */
  let epoch = 0;
  let viewsReading: Promise<void> | null = null;
  let viewsQueued = false;

  let state: DbState = {
    status, info, rows: [], total: 0, listed: 0, hasMore: false, loadingMore: false, error: null, stale: false, seenVersion: 0,
    views: [], view: null, draft: null, search: '', searchApplied: '', groups: [], subGroups: [], groupsTruncated: false, groupsTotal: null, subGroupsTruncated: false, subGroupsTotal: null, calculations: {}, people: {}, staleRows, gap: null,
    calendarWindow: null, noDate: null, loadRetry: 0,
  };
  const listeners = new Set<() => void>();

  let running = false;
  let disconnect: (() => void) | null = null;
  let opened = false;
  let failures = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let changedTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshing: Promise<void> | null = null;
  let queued: { schema: boolean } | null = null;

  const views = () => optimisticViews ?? confirmedViews;
  const activeView = (): FullView | null => {
    const list = views();
    return list.find((v) => v.id === viewId) ?? list[0] ?? null;
  };
  const draftOwner = link ?? dbId;
  /** The draft of the view shown, read from storage the first time that view is asked for (sources only). */
  const currentDraft = (): ViewDraft | null => {
    const v = source ? activeView() : null;
    if (!v) return null;
    if (draftFor !== v.id) {
      draftFor = v.id;
      draft = null;
      try {
        const raw = storage()?.getItem(draftKey(draftOwner, v.id));
        const parsed = raw ? (JSON.parse(raw) as Partial<ViewDraft>) : null;
        if (parsed && typeof parsed === 'object') draft = { filter: parsed.filter ?? null, sorts: Array.isArray(parsed.sorts) ? parsed.sorts : [] };
      } catch {
        // No storage (or a broken entry): no draft.
      }
    }
    return draft;
  };
  const storeDraft = (v: FullView, d: ViewDraft | null) => {
    try {
      const s = storage();
      if (d) s?.setItem(draftKey(draftOwner, v.id), JSON.stringify(d));
      else s?.removeItem(draftKey(draftOwner, v.id));
    } catch {
      // Storage refused (private mode, quota): the draft lives in memory for this page.
    }
  };
  /** The draft as a query sends it (Task 4): rules still missing a value left out. */
  const sentDraft = (): ViewDraft | null => {
    const d = currentDraft();
    return d && { filter: info ? completeFilter(info.schema, d.filter, formulaTypesOf(dbId, info.schema)) : d.filter, sorts: d.sorts };
  };
  const setViews = (raw: StoredView[] | undefined) => {
    confirmedViews = info ? normalizeStoredViews(info.schema, raw ?? [], formulaTypesOf(dbId, info.schema)) : [];
  };
  const pageSize = () => Math.min(MAX_PAGE_SIZE, activeView()?.load_limit ?? source?.limit ?? PAGE_SIZE);
  /** A page load failed: told once a streak, and the window's next automatic load waits (round 4). */
  const pageFailed = (e: unknown) => {
    if (pageFailures === 0) report(errorText(e));
    const wait = backoffDelay(pageFailures, FOCUSED_MS, deps.random);
    pageFailures++;
    pageBackoff = true;
    if (pageRetryTimer !== undefined) clearTimeout(pageRetryTimer);
    pageRetryTimer = setTimeout(() => {
      pageRetryTimer = undefined;
      pageBackoff = false;
      loadRetry++;
      emit();
    }, wait);
  };
  /** Any read that succeeded (a page, a re-read, a new view, search or draft) ends a failure streak and its backoff (round 5 m1). */
  const pageOk = () => {
    pageFailures = 0;
    if (!pageBackoff) return;
    pageBackoff = false;
    if (pageRetryTimer !== undefined) clearTimeout(pageRetryTimer);
    pageRetryTimer = undefined;
    loadRetry++;
  };
  /** An automatic load waits while a failed one's backoff runs. */
  const waiting = (opts?: PageLoad) => !!opts?.auto && pageBackoff;
  /** A row's index in the whole list (the unloaded rows of a gap counted). */
  const indexAt = (i: number) => (gap && i >= gap.at ? i + gap.size : i);
  /** Rows of the view after the last row held (a stretch read in the middle leaves some, `loadAt`). */
  const trailing = () => Math.max(0, total - confirmed.length - (gap?.size ?? 0));

  /** `rows` with the writes in flight shown on them. */
  const withPending = (rows: ListRow[]): ListRow[] => {
    if (!pending.length) return rows;
    const byRow = new Map<string, Pending[]>();
    for (const p of pending) byRow.set(p.rowId, [...(byRow.get(p.rowId) ?? []), p]);
    return rows.map((r) => (byRow.get(r.id) ?? []).reduce((acc, p) => applyValues(acc, p.values, deps.now()), r));
  };
  const shown = (): ListRow[] => {
    let rows = withPending(confirmed);
    // A sorted board's column change shows the card in its new column while the write runs (Task 6 review M4).
    for (const p of pending) if (p.regroup) rows = regrouped(rows, p.rowId, p.regroup, p.place);
    for (const m of moving) rows = applyMoves(rows, m.moves, info?.schema.properties, activeView(), true);
    return rows;
  };
  /**
   * A calendar view's window query (Task 13): its date property and the days its grid shows (this
   * month's grid or this week, in the reader's zone and week start, until the grid sets them); null
   * for any other view, and for a calendar with no date property yet.
   */
  const calendarRange = (): CalendarRange | null => {
    const v = activeView();
    const property = v?.type === 'calendar' ? v.calendar.date_property : null;
    if (!v || !property) return null;
    const w = calWindow ?? calendarWindow(v.calendar.mode, todayKey(deps.now(), viewerZone()), currentUser()?.prefs?.week_start ?? 'monday');
    return { property, from: w.from, to: w.to };
  };
  /** The properties a calendar view's queries read (review M14): its date property and its colour property; null for any other view. */
  const drawnProperties = (): string[] | null => {
    const v = activeView();
    if (v?.type !== 'calendar' || !v.calendar.date_property) return null;
    const color = info ? calendarColorProperty(info.schema, v) : undefined;
    return [v.calendar.date_property, ...(color ? [color.id] : [])];
  };
  /** The groups (or sub-groups) with the regroups of writes in flight counted where they show (re-review N4). */
  const shownGroups = (level: 'group' | 'sub_group'): QueryGroup[] => {
    const counted = countedProps();
    let list = pending.reduce((acc, p) => (p.regroup ? recount(acc, p.regroup, level, counted) : acc), level === 'group' ? groups : subGroups);
    // Moves in flight move the counts at once too (a board column's figure, review M1).
    for (const m of moving) for (const mv of m.moves) {
      const r = moveRegroup(mv, info?.schema.properties);
      if (r) list = recount(list, r, level, counted);
    }
    return list;
  };
  /** The properties whose calculation counts the rows (a board's column figure, else the view's): they move with the counts. */
  function countedProps(): string[] {
    const v = activeView();
    if (!v) return [];
    const calcs: Record<string, string> = v.type === 'board' ? (v.board.column_calc ? { [v.board.column_calc.property]: v.board.column_calc.fn } : {}) : v.calculations;
    return Object.entries(calcs).filter(([, fn]) => fn === 'count').map(([p]) => p);
  }
  /** What a query reads now (the calendar's window and properties included): a change reads the rows again. */
  const currentKey = () => queryKey(activeView(), sentDraft(), searched, calendarRange(), drawnProperties());
  const emit = () => {
    const range = calendarRange();
    state = {
      status, info, rows: shown(), total, listed: Math.min(listed || total, total), hasMore: cursor !== null, loadingMore, error, stale, seenVersion: Math.max(seen, info?.schema_version ?? 0),
      views: views(), view: activeView(), draft: currentDraft(), search, searchApplied, groups: shownGroups('group'), subGroups: shownGroups('sub_group'), groupsTruncated, groupsTotal, subGroupsTruncated, subGroupsTotal, calculations, people, staleRows, gap,
      calendarWindow: range && { from: range.from, to: range.to },
      noDate: range && noDate ? { rows: withPending(noDate.rows), total: noDate.total, hasMore: noDate.cursor !== null } : null,
      loadRetry,
    };
    for (const l of [...listeners]) l();
  };
  /** Leaves the guard's list once stopped with nothing unsynced. */
  const settle = () => {
    if (!running && inFlight === 0 && drafts === 0) stores.delete(store);
  };

  /** A query's body; `window: false` leaves a calendar's window out (its `no_date` query). */
  const body = (extra: Partial<QueryBody> = {}, opts: { window?: boolean } = {}): QueryBody => {
    const d = sentDraft();
    const range = opts.window === false ? null : calendarRange();
    const calendar = activeView()?.type === 'calendar';
    // A calendar reads only what it draws (review M14): its date property and its colour (title and icon come with every row).
    const properties = drawnProperties();
    const drawn = properties ? { properties } : {};
    return {
      view_id: activeView()?.id ?? info?.views[0]?.id ?? null,
      ...(link ? { link } : {}),
      page_size: pageSize(),
      tz: viewerZone(),
      locale: getLocale(),
      week_start: currentUser()?.prefs?.week_start ?? 'monday',
      ...(searched ? { search: searched } : {}),
      // A chart reads its y calculation, its group caps and a stack's cells, not rows (Task 7).
      ...chartQuery(activeView()),
      // A board's column calculation in place of the table's (Task 6).
      ...boardQuery(activeView()),
      // A sub-grouped table counts each sub-group within its group (its cells, Task 5).
      ...(activeView()?.type !== 'chart' && !calendar && activeView()?.sub_group_by ? { cells: true } : {}),
      // A calendar reads its rows ungrouped, the days its grid shows in one call (Task 13, F4).
      ...(calendar ? { group_by: null, sub_group_by: null, ...drawn } : {}),
      ...(range ? { range, page_size: MAX_RANGE_PAGE_SIZE } : {}),
      ...(d ? { filter: d.filter, sorts: d.sorts } : {}),
      ...extra,
    };
  };

  /** A read's rows, each kept as this window last saw it when that is newer (a write answered meanwhile). */
  const fresher = (rows: ListRow[]): ListRow[] => {
    const have = new Map([...(noDate?.rows ?? []), ...confirmed].map((r) => [r.id, r]));
    return rows.map((r) => {
      const mine = have.get(r.id);
      if (!mine || !newer(mine, r)) return r;
      // The row's values from this window; its place (group, sub-group, context) is the read's entry's (P5-R63).
      const { group: _g, sub_group: _s, context: _c, ...own } = mine;
      return { ...r, ...own };
    });
  };

  /**
   * Reads `ids` by id with the view's query (rows that no longer match or are no longer visible are
   * not in the answer): every entry of each row answered, by entry key (P5-R63).
   */
  async function readIds(ids: string[]): Promise<{ rows: Map<string, ListRow>; result: QueryResult | null }> {
    const rows = new Map<string, ListRow>();
    let result: QueryResult | null = null;
    for (let i = 0; i < ids.length; i += MAX_IDS) {
      result = await deps.query(body({ ids: ids.slice(i, i + MAX_IDS), page_size: PAGE_SIZE }));
      for (const row of fresher(result.rows)) rows.set(entryKey(row), row);
    }
    return { rows, result };
  }

  /**
   * Entries of a read that the list does not hold yet (a row joining a group): each goes after the
   * last entry of its group held, or is left for the next page when none is (the next first-page
   * read puts it in its exact place).
   */
  function insertJoined(list: ListRow[], fresh: ReadonlyMap<string, ListRow>): ListRow[] {
    const held = new Set(list.map(entryKey));
    let out = list;
    for (const [k, r] of fresh) {
      if (held.has(k)) continue;
      let at = -1;
      for (let i = out.length - 1; i >= 0; i--) {
        const x = out[i]!;
        if ((x.group ?? '') === (r.group ?? '') && (x.sub_group ?? '') === (r.sub_group ?? '')) {
          at = i;
          break;
        }
      }
      if (at < 0) continue;
      out = [...out.slice(0, at + 1), r, ...out.slice(at + 1)];
      held.add(k);
    }
    return out;
  }

  /** The loaded rows not in `first`, nearest to the window first, at most `max`, within one viewport of it. */
  function nearWindow(keep: (r: ListRow) => boolean, max: number): string[] {
    const [w0, w1] = win;
    const span = Math.max(1, w1 - w0 + 1);
    const near: { id: string; d: number }[] = [];
    confirmed.forEach((r, i) => {
      if (!keep(r)) return;
      const x = indexAt(i);
      if (x < w0 - span || x > w1 + span) return;
      near.push({ id: r.id, d: x < w0 ? w0 - x : x > w1 ? x - w1 : 0 });
    });
    near.sort((a, b) => a.d - b.d);
    // One id per row, however many groups it is drawn in.
    return [...new Set(near.map((n) => n.id))].slice(0, max);
  }

  /** Per board column: how many of its first cards the last read gave in their place (review M3). */
  const inPlace = new Map<string, number>();
  /**
   * Each board column's next cursor. A column holding only the cards the per-group read gave keeps
   * the server's own cursor (its per-group caps may give a column fewer cards than asked, P5-R84);
   * one holding more (cards it loaded, kept through a notice) continues after them, while it holds
   * fewer than its count.
   */
  const columnCursors = (list: QueryGroup[], v: number): QueryGroup[] =>
    list.map((x) => {
      const held = confirmed.filter((r) => r.group === x.key).length;
      if (x.next_cursor !== undefined && held <= (inPlace.get(x.key) ?? 0)) return x;
      return { ...x, next_cursor: held < x.count ? cursorAt(dbId, held, v, x.key) : null };
    });

  /** The cursor of the next page after the rows loaded before the gap (or the end), at `v`. */
  const cursorAfterHead = (v: number) => cursorAt(dbId, gap ? gap.at : confirmed.length, v);

  /**
   * Reads the rows again. `reset` (a new view, search or draft): the first page alone. Otherwise
   * (P4-R78, P4-R80, F4): the first page as the view orders it, and the other loaded rows within one
   * viewport of the window by id (one query; ≤ 300 rows in all); the rest stay as they were, marked
   * stale. Rows read again that no longer match or are no longer visible drop out; the next page
   * starts after the rows loaded, at the current version. False when a newer request replaced it.
   */
  async function requery(g: number, reset = false): Promise<boolean> {
    const askedSearch = searched;
    // A form view shows no rows: it asks for a new one (Task 8 review M6). Nothing is read.
    if (activeView()?.type === 'form') {
      confirmed = [];
      cursor = null;
      pages = 1;
      gap = null;
      staleRows = new Set();
      epoch++;
      total = 0;
      groups = [];
      subGroups = [];
      calculations = {};
      return true;
    }
    // A calendar's undated rows, beside its window: on a notice, and when the view, its filter or its
    // search changed (never for a new window alone: navigation is one query, Task 13).
    const undatedKey = calendarRange() ? queryKey(activeView(), sentDraft(), searched, null, drawnProperties()) : null;
    const undated =
      undatedKey !== null && (!reset || undatedKey !== noDateKey)
        ? deps.query(body({ no_date: true, page_size: PAGE_SIZE }, { window: false })).then(
            (r) => ({ ok: true as const, r }),
            (e: unknown) => ({ ok: false as const, e }),
          )
        : null;
    // A grouped board reads each column's first cards (`per_group`, F23). A re-read stays within F4
    // across every column: with many columns, fewer cards a column (the rest held stay, stale).
    const board = activeView();
    const perGroup = isGroupedBoard(board) ? perGroupOf(board) : 0;
    // A re-read reads each column as far as the most cards one holds (within the cap), so a card
    // entering between held cards shows in its place (review M3).
    const cap = Math.min(MAX_PER_GROUP, Math.floor((MAX_NOTICE_ROWS - shownReserve()) / Math.max(1, groups.length)));
    const mostHeld = perGroup && !reset ? Math.max(0, ...groups.map((x) => confirmed.filter((r) => r.group === x.key).length)) : 0;
    const perColumn = perGroup && !reset ? Math.max(1, Math.min(cap, Math.max(perGroup, mostHeld))) : perGroup;
    const result = await deps.query(body(perGroup ? { per_group: perColumn } : {}));
    if (g !== gen) return false;
    if (undated) {
      const u = await undated;
      if (g !== gen) return false;
      if (!u.ok) throw u.e;
      noDate = { rows: fresher(u.r.rows), total: u.r.total, cursor: u.r.next_cursor };
      noDateKey = undatedKey;
    } else if (undatedKey === null) {
      noDate = null;
      noDateKey = null;
    }
    const first = fresher(result.rows);
    const meta = () => {
      searchApplied = askedSearch;
      total = result.total;
      version = result.version;
      groups = result.groups ?? [];
      countsRead++;
      listed = result.entries_listed ?? result.total;
      calculations = result.calculations ?? {};
      people = result.people ?? {};
      subGroups = result.sub_groups ?? [];
      groupsTruncated = result.groups_truncated === true;
      groupsTotal = groupsTruncated ? (result.groups_total ?? null) : null;
      subGroupsTruncated = result.sub_groups_truncated === true;
      subGroupsTotal = subGroupsTruncated ? (result.sub_groups_total ?? null) : null;
    };
    if (perGroup && result.groups) {
      // Cards a column loaded beyond its first ones (`loadMore(group)`) stay (Task 3 review M2): read
      // again by id within what is left of the notice's bound, the others kept as they were, stale.
      const firstKeys = new Set(first.map(entryKey));
      const columns = new Set(result.groups.map((x) => x.key));
      const extras = reset ? [] : confirmed.filter((r) => !firstKeys.has(entryKey(r)) && columns.has(r.group ?? ''));
      // The cards shown first (P5-R83 I2), then the others in column order.
      const reread = [...new Set(extras.map((r) => r.id))].sort((a, b) => Number(shownIds.has(b)) - Number(shownIds.has(a))).slice(0, Math.max(0, MAX_NOTICE_ROWS - first.length));
      const { rows: fresh } = await readIds(reread);
      if (g !== gen) return false;
      const named = new Set(reread);
      const nextStale = new Set<string>();
      const kept = extras.flatMap((r): ListRow[] => {
        if (named.has(r.id)) return fresh.has(entryKey(r)) ? [fresh.get(entryKey(r))!] : [];
        nextStale.add(r.id);
        return [r];
      });
      meta();
      confirmed = insertJoined([...first, ...kept], new Map([...fresh].filter(([k]) => !firstKeys.has(k))));
      cursor = null;
      pages = 1;
      gap = null;
      staleRows = nextStale;
      epoch++;
      noticeBudget = Math.max(0, MAX_NOTICE_ROWS - first.length - reread.length);
      // Each column's cards in their place: those the per-group read gave (review M3).
      inPlace.clear();
      for (const r of first) inPlace.set(r.group ?? '', (inPlace.get(r.group ?? '') ?? 0) + 1);
      groups = columnCursors(groups, result.version);
      return true;
    }
    if (reset || (pages <= 1 && !gap)) {
      confirmed = first;
      cursor = result.next_cursor;
      pages = 1;
      gap = null;
      staleRows = new Set();
      epoch++;
      meta();
      return true;
    }
    // The first page holds the whole view: every other row loaded before is gone from it.
    if (result.next_cursor === null) {
      confirmed = first;
      cursor = null;
      gap = null;
      staleRows = new Set();
      epoch++;
      meta();
      return true;
    }
    const firstKeys = new Set(first.map(entryKey));
    // Every row loaded before that the new first page does not hold stays, in the order shown: rows
    // of the old first page an insert or a sort pushed down too (P4-R80). Rows read again match the
    // view; stale ones may since have left it (deleted, filtered out), so while any stay the count
    // of rows held is not trusted: the next page first reads them by id (`settleStale`).
    const readFor = win;
    const reread = nearWindow((r) => !firstKeys.has(entryKey(r)), MAX_REREAD);
    const { rows: fresh } = await readIds(reread);
    if (g !== gen) return false;
    const asked = new Set(reread);
    const nextStale = new Set<string>();
    const keep = (r: ListRow): ListRow[] => {
      if (asked.has(r.id)) return fresh.has(entryKey(r)) ? [fresh.get(entryKey(r))!] : [];
      nextStale.add(r.id);
      return [r];
    };
    // Entries held after the gap (the end, or a stretch read in the middle) stay there: a re-read of
    // them is no row joining the head (re-review N1: they were inserted twice).
    const endKeys = new Set(gap ? confirmed.slice(gap.at).map(entryKey) : []);
    const head = insertJoined(
      (gap ? confirmed.slice(0, gap.at) : confirmed).filter((r) => !firstKeys.has(entryKey(r))).flatMap(keep),
      new Map([...fresh].filter(([k]) => !firstKeys.has(k) && !endKeys.has(k))),
    );
    const end = gap ? confirmed.slice(gap.at).filter((r) => !firstKeys.has(entryKey(r))).flatMap(keep) : [];
    // Rows after a stretch read in the middle stay after it (`loadAt`); a change in the count goes to the gap.
    const trail = trailing();
    meta();
    confirmed = [...first, ...head, ...end];
    staleRows = nextStale;
    epoch++;
    covered = { epoch, lo: readFor[0], hi: readFor[1] };
    noticeBudget = Math.max(0, MAX_NOTICE_ROWS - result.rows.length - reread.length);
    if (gap) {
      const size = Math.max(0, total - first.length - head.length - end.length - trail);
      // Stale rows may be gone: the gap stays (maybe empty) until they are read again.
      gap = size > 0 || nextStale.size > 0 ? { at: first.length + head.length, size } : null;
      cursor = gap ? cursorAfterHead(result.version) : confirmed.length >= listed ? null : cursorAt(dbId, confirmed.length, result.version);
    } else {
      cursor = nextStale.size === 0 && confirmed.length >= listed ? null : cursorAt(dbId, confirmed.length, result.version);
    }
    // The window moved while the rows near the old one were read (re-review I2): the stale rows near
    // it now are read next, within what is left of the notice's F4 bound (≤ 300 rows with the first
    // page; re-review 2, M-c). The rest wait for the next window change.
    const left = MAX_REREAD - reread.length;
    if (win !== readFor && left > 0) queueMicrotask(() => readStaleNearWindow(left));
    return true;
  }

  /**
   * Puts the rows of an `ids` read in place: a row answered replaces the one held, a row asked for
   * and not answered (deleted, no longer matching or visible) drops out, the gap's start moving with
   * it; the rows asked are no longer stale.
   */
  function placeRead(asked: ReadonlySet<string>, fresh: Map<string, ListRow>) {
    let goneBeforeGap = 0;
    const next: ListRow[] = [];
    confirmed.forEach((r, i) => {
      if (!asked.has(r.id)) next.push(r);
      else if (fresh.has(entryKey(r))) next.push(fresh.get(entryKey(r))!);
      else if (gap && i < gap.at) goneBeforeGap++;
    });
    const before = gap ? next.slice(0, gap.at - goneBeforeGap) : next;
    // Entries held after the gap were replaced in place above: only entries held nowhere join the head (re-review N1).
    const held = new Set(next.map(entryKey));
    const placed = insertJoined(before, new Map([...fresh].filter(([k]) => !held.has(k))));
    const joinedBeforeGap = placed.length - before.length;
    confirmed = gap ? [...placed, ...next.slice(gap.at - goneBeforeGap)] : placed;
    if (gap) gap = { at: gap.at - goneBeforeGap + joinedBeforeGap, size: gap.size };
    staleRows = new Set([...staleRows].filter((id) => !asked.has(id)));
  }

  /** The cursor after the rows held, once none is stale (null when the view holds no more). */
  function cursorAfterRows(v: number, trail = 0) {
    if (gap) {
      const size = Math.max(0, total - confirmed.length - trail);
      gap = size > 0 ? { at: gap.at, size } : null;
      if (gap) return cursorAfterHead(v);
    }
    return confirmed.length >= listed ? null : cursorAt(dbId, confirmed.length, v);
  }

  /**
   * Before the next page (a user's request, not a notice: F4's bound does not apply): every stale row
   * is read by id (500 a query) and the ones gone drop out, so the next page's offset counts only
   * rows the view holds (P4-R80, review I1). False when a newer request replaced it.
   */
  async function settleStale(g: number): Promise<boolean> {
    // A notice re-read landing during the read marks a new stale set and rebuilds the cursor (it
    // moves `epoch`): that answer is dropped and the new set read instead (re-review), a few times at most.
    for (let tries = 0; tries < 3; tries++) {
      if (staleRows.size === 0) return true;
      const e = epoch;
      const ids = [...staleRows];
      const { rows: fresh, result } = await readIds(ids);
      if (g !== gen || !result) return false;
      if (e !== epoch) continue;
      const trail = trailing();
      placeRead(new Set(ids), fresh);
      epoch++;
      // An ids read's total counts the rows it names, not the view's (Task 5): the pages' total stays.
      version = result.version;
      cursor = cursorAfterRows(result.version, trail);
      return true;
    }
    return false;
  }

  /** Reads the source's views (and the database): the database's own, or a linked block's set. */
  async function readSource() {
    if (link) {
      const r = await readLinked(link, dbId);
      info = r.database;
      rememberFormulaTypes(info.schema, info.formula_types);
      setViews(r.link.views);
    } else {
      info = await deps.database();
      rememberFormulaTypes(info.schema, info.formula_types);
      viewsVersion = Math.max(viewsVersion, info.views_version ?? 0);
      setViews(info.views);
    }
  }

  async function load(opts: { schema: boolean }) {
    const g = gen;
    if (opts.schema || !info) {
      const before = currentKey();
      await readSource();
      // The view shown changed meanwhile (someone else saved it, or deleted it): its rows are read as new.
      if (source && before && currentKey() !== before) return void (await reload());
    }
    if (g !== gen) return;
    await requery(g);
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
        pageOk();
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

  /** The first page of the view as it is now (a new view, search or draft); an older such read's answer is dropped. */
  async function reload(): Promise<void> {
    const g = ++gen;
    emit();
    try {
      if (!(await requery(g, true))) return;
      status = 'ready';
      error = null;
      stale = false;
      pageOk();
    } catch (e) {
      if (g !== gen) return;
      if (status !== 'ready') {
        status = 'error';
        error = errorText(e);
      } else report(errorText(e));
    } finally {
      if (g === gen) emit();
    }
  }

  /** A `views` notice: the source's views read again (one at a time; one more after it when asked meanwhile). */
  function refreshViews(): Promise<void> {
    if (viewsReading) {
      viewsQueued = true;
      return viewsReading;
    }
    viewsReading = (async () => {
      try {
        const before = currentKey();
        await readSource();
        if (currentKey() !== before) await reload();
      } catch {
        // The views stay as they were; the next notice or reconnect reads them again.
      } finally {
        viewsReading = null;
        emit();
        if (viewsQueued && running) {
          viewsQueued = false;
          void refreshViews();
        }
      }
    })();
    return viewsReading;
  }

  /** Re-reads the stale rows within one viewport of the window, by id (one query at a time). */
  function readStaleNearWindow(max: number = MAX_IDS) {
    if (readingStale || staleRows.size === 0 || !running) return;
    // A board: its stale cards shown (it reports no list window, `showRows`).
    const board = isGroupedBoard(activeView());
    const ids = board ? [...shownIds].filter((id) => staleRows.has(id)).slice(0, max) : nearWindow((r) => staleRows.has(r.id), max);
    if (!ids.length) return;
    readingStale = true;
    const g = gen;
    const e = epoch;
    const w = win;
    const sh = shownIds;
    /** A re-read landed meanwhile: this answer is dropped and the read runs again on the new stale set. */
    let dropped = false;
    void (async () => {
      try {
        const { rows: fresh, result } = await readIds(ids);
        if (g !== gen || !result) return;
        if (e !== epoch) return void (dropped = true);
        const trail = trailing();
        placeRead(new Set(ids), fresh);
        // The view's total stays the pages' (an ids read's counts only the rows it names, Task 5).
        // While stale rows stay, the count held is not trusted: "Daha fazla yükle" settles them first.
        if (board) {
          // A card gone from its column (deleted, moved out) leaves it short of its count: its next cursor follows.
          version = result.version;
          groups = columnCursors(groups, result.version);
        } else if (cursor !== null) cursor = staleRows.size > 0 ? (gap ? cursorAfterHead(result.version) : cursorAt(dbId, confirmed.length, result.version)) : cursorAfterRows(result.version, trail);
      } catch {
        // They stay stale; the next window change tries again.
      } finally {
        readingStale = false;
        emit();
        // The window moved while this read ran, or a re-read replaced the stale set: the rows now
        // near the window are read too (review I2).
        if (win !== w || shownIds !== sh || dropped) readStaleNearWindow();
      }
    })();
  }

  const clearTimers = () => {
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    if (changedTimer !== undefined) clearTimeout(changedTimer);
    if (searchTimer !== undefined) clearTimeout(searchTimer);
    if (pageRetryTimer !== undefined) clearTimeout(pageRetryTimer);
    reconnectTimer = changedTimer = searchTimer = pageRetryTimer = undefined;
    pageBackoff = false;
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
      case 'views':
        // A store without a view source shows no views (a row page): nothing to read (review I3).
        if (!source) return;
        // A linked set's writes move its own version, which the notice does not carry (F8).
        if (!link && typeof m.v === 'number' && m.v <= viewsVersion) return;
        void refreshViews();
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
    let since = (confirmed.find((r) => r.id === p.rowId) ?? noDate?.rows.find((r) => r.id === p.rowId))?.props_edited_at ?? null;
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

  /** Runs `change`, then reads the first page again when what the query names changed. */
  const requeryIfChanged = (change: () => void) => {
    const before = currentKey();
    change();
    if (currentKey() !== before) void reload();
    else emit();
  };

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
    async loadMore(group, opts) {
      if (waiting(opts)) return;
      if (group !== undefined) return loadGroup(group);
      if (!cursor || loadingMore) return;
      loadingMore = true;
      emit();
      const g = gen;
      try {
        if (!(await settleStale(g)) || !cursor || staleRows.size > 0) return;
        // Every listed entry is held (a group cap cut the rest): no page past them (round 4 M1).
        if (!gap && confirmed.length >= listed) {
          cursor = null;
          return;
        }
        // The page counts from rows held at this epoch: an answer after a re-read moved it is dropped
        // (the rows it would place may be counted wrong; the next "Daha fazla yükle" reads again).
        const e = epoch;
        // Into a gap: from a few rows before its start, so a head row the server now places later
        // (its sort value changed) does not make the page skip a row; those read again are put in
        // the server's order (re-review N1).
        const from = gap ? Math.max(0, gap.at - TAIL_MARGIN) : null;
        // Within the server's page cap (MAX_PAGE_SIZE: more is refused, round 4 C1): the overlap is
        // part of the page, not added to it.
        const result = await deps.query(body(from === null ? { cursor } : { cursor: cursorAt(dbId, from, version), page_size: Math.min(MAX_PAGE_SIZE, pageSize() + (gap!.at - from)) }));
        if (g !== gen || e !== epoch) return;
        const have = new Set(confirmed.map(entryKey));
        const rows = fresher(result.rows).filter((r) => !have.has(entryKey(r)));
        const trail = trailing();
        total = result.total;
        listed = result.entries_listed ?? result.total;
        version = result.version;
        if (gap) {
          // The page reaches the stretch held after the gap (read in the middle) only when it holds
          // that stretch's first entry: then it closes the gap, its entries from there on already
          // held. Any other entry it shares with what is held is a head row the server now places
          // here (its sort value changed): it moves here, and the gap stays open (re-review N1).
          const after = confirmed[gap.at];
          const cut = trail > 0 && after ? result.rows.findIndex((r) => entryKey(r) === entryKey(after)) : -1;
          const met = cut >= 0;
          const page = fresher(met ? result.rows.slice(0, cut) : result.rows);
          const headKeys = new Set(confirmed.slice(0, gap.at).map(entryKey));
          const tailKeys = new Set(confirmed.slice(gap.at).map(entryKey));
          const moved = new Set(page.filter((r) => headKeys.has(entryKey(r))).map(entryKey));
          const head = confirmed.slice(0, gap.at).filter((r) => !moved.has(entryKey(r)));
          const placed = page.filter((r) => !tailKeys.has(entryKey(r)));
          confirmed = [...head, ...placed, ...confirmed.slice(gap.at)];
          const at = head.length + placed.length;
          const size = met ? 0 : Math.max(0, total - confirmed.length - trail);
          // With the stretch after the gap at the list's end, once the gap is filled (or the server has
          // no more) nothing is left to load; else the next page starts after the stretch.
          gap = size > 0 && result.next_cursor !== null ? { at, size } : null;
          cursor = gap ? result.next_cursor : trail > 0 && confirmed.length < total ? cursorAt(dbId, confirmed.length, result.version) : null;
        } else {
          confirmed = [...confirmed, ...rows];
          cursor = result.next_cursor;
        }
        pages++;
        pageOk();
      } catch (e) {
        // A failure of a request a newer one replaced is no failure of the reader's loads (round 5 m1).
        if (g === gen) pageFailed(e);
      } finally {
        loadingMore = false;
        emit();
      }
    },
    async jumpToEnd(opts) {
      if (waiting(opts) || !cursor || loadingMore) return;
      const held = gap ? gap.at : confirmed.length;
      // The rows before the last page are all held: the next page, unless some are stale, whose
      // settling reads every one of them; then only the rows past those held (and a few before, in
      // case stale rows were deleted meanwhile), one query: a notice at the end of the list stays
      // within F4 (Task 5 review I1).
      const settling = Math.max(0, total - PAGE_SIZE) <= held;
      if (settling && staleRows.size === 0) return store.loadMore();
      const offset = settling ? Math.max(0, Math.min(held, total) - TAIL_MARGIN) : Math.max(0, total - PAGE_SIZE);
      const size = Math.min(PAGE_SIZE, Math.max(1, total - offset), settling ? noticeLeft() : Infinity);
      if (size < 1) return;
      loadingMore = true;
      emit();
      const g = gen;
      const e = epoch;
      try {
        const result = await deps.query(body({ cursor: cursorAt(dbId, offset, version), page_size: size }));
        if (settling) spend(result.rows.length);
        if (g !== gen || e !== epoch) return;
        const head = gap ? confirmed.slice(0, gap.at) : confirmed;
        const read = fresher(result.rows);
        const byKey = new Map(read.map((r) => [entryKey(r), r]));
        // Entries already held are read again in place (no longer stale); the others are the end.
        const kept = head.map((r) => byKey.get(entryKey(r)) ?? r);
        const have = new Set(head.map(entryKey));
        const end = read.filter((r) => !have.has(entryKey(r)));
        const refreshed = new Set(read.filter((r) => have.has(entryKey(r))).map((r) => r.id));
        if (refreshed.size) staleRows = new Set([...staleRows].filter((id) => !refreshed.has(id)));
        confirmed = [...kept, ...end];
        // A stretch held in the middle (`loadAt`) is dropped for the end: its stale rows go with it.
        if (staleRows.size) {
          const held = new Set(confirmed.map((r) => r.id));
          staleRows = new Set([...staleRows].filter((id) => held.has(id)));
        }
        total = result.total;
        listed = result.entries_listed ?? result.total;
        version = result.version;
        const missing = Math.max(0, total - confirmed.length);
        gap = missing > 0 && offset > head.length ? { at: head.length, size: missing } : null;
        if (!gap) cursor = staleRows.size > 0 ? cursorAt(dbId, confirmed.length, result.version) : null;
        pages = Math.max(pages, 2);
        pageOk();
      } catch (e) {
        // A failure of a request a newer one replaced is no failure of the reader's loads (round 5 m1).
        if (g === gen) pageFailed(e);
      } finally {
        loadingMore = false;
        emit();
      }
    },
    async loadAt(index, opts) {
      if (waiting(opts) || loadingMore || status !== 'ready' || total === 0) return;
      const at = Math.max(0, Math.min(Math.floor(index), total - 1));
      const head = gap ? gap.at : confirmed.length;
      const tailStart = gap ? gap.at + gap.size : confirmed.length;
      const end = confirmed.length + (gap?.size ?? 0);
      let mode: 'after' | 'before' | 'jump';
      let offset: number;
      if (at >= end) {
        // Past every row held: the next page when it is near, else the page at `at`.
        if (at - end < PAGE_SIZE) {
          if (!gap) return store.loadMore(undefined, opts);
          mode = 'after';
          offset = end;
        } else {
          mode = 'jump';
          offset = at;
        }
      } else if (gap && at >= head && at < tailStart) {
        // In the gap: from its start when near it (the next page), the page just before the stretch
        // held after it when near that, else the page at `at` (the stretch is dropped for it).
        if (at - head < PAGE_SIZE) return store.loadMore(undefined, opts);
        if (tailStart - at <= PAGE_SIZE) {
          mode = 'before';
          offset = Math.max(head, tailStart - PAGE_SIZE);
        } else {
          mode = 'jump';
          offset = at;
        }
      } else return;
      if (mode === 'jump') offset = Math.max(head, Math.min(offset, total - PAGE_SIZE));
      // After a notice (the reader did not scroll), within what is left of its F4 rows.
      const size = Math.min(mode === 'before' ? tailStart - offset : PAGE_SIZE, noticeLeft());
      if (size < 1) return;
      loadingMore = true;
      emit();
      const g = gen;
      const e = epoch;
      try {
        const result = await deps.query(body({ cursor: cursorAt(dbId, offset, version), page_size: size }));
        spend(result.rows.length);
        if (g !== gen || e !== epoch) return;
        total = result.total;
        listed = result.entries_listed ?? result.total;
        version = result.version;
        if (mode === 'jump') {
          const base = confirmed.slice(0, head);
          const have = new Set(base.map(entryKey));
          const rows = fresher(result.rows).filter((r) => !have.has(entryKey(r)));
          confirmed = [...base, ...rows];
          gap = offset > head ? { at: head, size: offset - head } : null;
          const held = new Set(confirmed.map((r) => r.id));
          if (staleRows.size) staleRows = new Set([...staleRows].filter((id) => held.has(id)));
        } else {
          const have = new Set(confirmed.map(entryKey));
          const rows = fresher(result.rows).filter((r) => !have.has(entryKey(r)));
          if (mode === 'after') confirmed = [...confirmed, ...rows];
          else {
            confirmed = [...confirmed.slice(0, head), ...rows, ...confirmed.slice(head)];
            gap = offset > head ? { at: head, size: offset - head } : null;
          }
        }
        cursor = gap ? cursorAfterHead(result.version) : confirmed.length < total ? cursorAt(dbId, confirmed.length, result.version) : null;
        pages = Math.max(pages, 2);
        pageOk();
      } catch (err) {
        if (g === gen) pageFailed(err);
      } finally {
        loadingMore = false;
        emit();
      }
    },
    setWindow(firstIndex, lastIndex) {
      win = [Math.max(0, Math.floor(firstIndex)), Math.max(0, Math.floor(lastIndex))];
      const c = covered;
      if (c && c.epoch === epoch && Math.abs(win[0] - c.lo) <= NOTICE_SLACK && Math.abs(win[1] - c.hi) <= NOTICE_SLACK) return;
      // The reader scrolled: what follows is their reading, not the notice's.
      noticeBudget = Infinity;
      readStaleNearWindow();
    },
    showRows(ids) {
      const next = new Set(ids);
      const added = [...next].some((id) => !shownIds.has(id));
      shownIds = next;
      // New cards came into view (the reader scrolled): what follows is their reading, not the notice's.
      if (!added) return;
      noticeBudget = Infinity;
      readStaleNearWindow();
    },
    setViewId(id) {
      if (id === viewId) return;
      requeryIfChanged(() => {
        viewId = id;
        // Another view's calendar starts on today's grid.
        calWindow = null;
      });
    },
    setCalendarWindow(w) {
      if (calWindow && calWindow.from === w.from && calWindow.to === w.to) return;
      requeryIfChanged(() => {
        calWindow = { from: w.from, to: w.to };
      });
    },
    async loadMoreNoDate() {
      const at = noDate;
      if (!at?.cursor) return;
      const g = gen;
      try {
        const result = await deps.query(body({ no_date: true, page_size: PAGE_SIZE, cursor: at.cursor }, { window: false }));
        if (g !== gen || noDate !== at) return;
        const have = new Set(at.rows.map((r) => r.id));
        noDate = { rows: [...at.rows, ...fresher(result.rows).filter((r) => !have.has(r.id))], total: result.total, cursor: result.next_cursor };
      } catch (e) {
        report(errorText(e));
      } finally {
        emit();
      }
    },
    setDraft(d) {
      const v = activeView();
      if (!source || !v) return;
      currentDraft();
      // A draft that is the saved view again is no draft (nothing to reset or save, Task 4).
      const next = d && unsavedDraft(v, d.filter, d.sorts);
      requeryIfChanged(() => {
        draft = next;
        storeDraft(v, next);
      });
    },
    resetDraft() {
      store.setDraft(null);
    },
    async saveDraft() {
      const v = activeView();
      const d = sentDraft();
      if (!v || !d) return;
      await store.updateViews([{ op: 'update', id: v.id, patch: { filter: d.filter, sorts: d.sorts } }]);
      // Saved: the view holds what the draft did, so the rows stay as they are.
      requeryIfChanged(() => {
        draft = null;
        storeDraft(v, null);
      });
    },
    async updateViews(ops) {
      // The view shown stays shown whatever the ops do to the order (with no `?v=`, the first was shown).
      const shownNow = activeView();
      if (shownNow && viewId !== shownNow.id) viewId = shownNow.id;
      const before = currentKey();
      // Moves, updates and deletes show at once; adds and copies wait for the ids the server gives.
      if (info && ops.every((op) => op.op !== 'add' && op.op !== 'duplicate')) {
        const local = applyViewOps(info.schema, views(), ops, () => '', formulaTypesOf(dbId, info.schema));
        if (local.ok) {
          optimisticViews = local.views;
          emit();
        }
      }
      inFlight++;
      stores.add(store);
      try {
        if (link) {
          const r = await sendLinked(link, ops);
          setViews(r.views);
        } else {
          const r = await sendViews(ops);
          setViews(r.views);
          viewsVersion = Math.max(viewsVersion, r.views_version);
          if (info) info = { ...info, views: r.views, views_version: viewsVersion };
        }
        // A deleted view's draft goes with it (review M8).
        for (const op of ops) {
          if (op.op !== 'delete') continue;
          try {
            storage()?.removeItem(draftKey(draftOwner, op.id));
          } catch {
            // Storage refused: the entry stays, unread.
          }
          if (draftFor === op.id) draftFor = null;
        }
        return confirmedViews;
      } finally {
        optimisticViews = null;
        inFlight--;
        settle();
        if (currentKey() !== before) void reload();
        else emit();
      }
    },
    setSearch(q) {
      search = q;
      if (searchTimer !== undefined) clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchTimer = undefined;
        const next = q.trim();
        if (next === searched) return;
        searched = next;
        void reload();
      }, SEARCH_DELAY_MS);
      emit();
    },
    async moveRows(moves) {
      if (!moves.length) return;
      const m = { moves };
      moving = [...moving, m];
      inFlight++;
      stores.add(store);
      emit();
      const v0 = countsRead;
      try {
        const answer = await sendMoves(moves);
        const byId = new Map(answer.rows.map((r) => [r.id, r]));
        const merged = confirmed.map((r) => {
          const a = byId.get(r.id);
          return a ? { ...r, ...a } : r;
        });
        confirmed = applyMoves(merged, moves, info?.schema.properties, activeView(), false);
        // The counts stay moved until the notice's re-read brings the server's; a read that landed
        // meanwhile already has them (review M2).
        if (countsRead === v0) {
          const counted = countedProps();
          for (const mv of moves) {
            const r = moveRegroup(mv, info?.schema.properties);
            if (!r) continue;
            groups = recount(groups, r, 'group', counted);
            subGroups = recount(subGroups, r, 'sub_group', counted);
          }
        }
      } catch (e) {
        report(errorText(e));
      } finally {
        moving = moving.filter((x) => x !== m);
        inFlight--;
        settle();
        emit();
      }
    },
    async write(rowId, values, opts) {
      // The base: what this write started from, as shown now (earlier writes in flight included).
      const base = valuesOf(shown().find((r) => r.id === rowId) ?? (noDate ? withPending(noDate.rows).find((r) => r.id === rowId) : undefined), Object.keys(values));
      const regroup = opts?.regroup;
      const p: Pending = { id: nextPending++, rowId, values, base, ...(regroup ? { regroup, ...(opts?.place ? { place: opts.place } : {}) } : {}) };
      pending = [...pending, p];
      inFlight++;
      stores.add(store);
      emit();
      const v0 = countsRead;
      try {
        const row = await sendWrite(p);
        confirmed = confirmed.map((r) => (r.id === row.id ? { ...r, ...row } : r));
        if (regroup) {
          confirmed = regrouped(confirmed, rowId, regroup, opts?.place);
          // The counts stay moved until the notice's re-read brings the server's (as a move's do); a
          // read that landed meanwhile already counts the write (review M2).
          if (countsRead === v0) {
            groups = recount(groups, regroup, 'group', countedProps());
            subGroups = recount(subGroups, regroup, 'sub_group', countedProps());
          }
        }
        if (noDate) noDate = { ...noDate, rows: noDate.rows.map((r) => (r.id === row.id ? { ...r, ...row } : r)) };
        // New options (a select's "Oluştur") are in the schema now.
        if (info && createsOptions(values, info.schema.properties)) void refresh({ schema: true });
      } catch (e) {
        report(opts?.failure ? opts.failure(errorText(e)) : errorText(e));
      } finally {
        pending = pending.filter((x) => x.id !== p.id);
        inFlight--;
        settle();
        emit();
      }
    },
    async addRow(after, init) {
      inFlight++;
      const v0 = countsRead;
      try {
        const input = { ...(after === undefined ? {} : { after }), ...(init?.values ? { values: init.values } : {}), ...(init?.template ? { template: init.template } : {}) };
        const [created] = await create([input]);
        if (!created) return null;
        // In a grouped table it shows in the group it was added to (its count moves with it).
        const row: ListRow = { ...created, ...(init?.group !== undefined ? { group: init.group } : {}), ...(init?.sub_group !== undefined ? { sub_group: init.sub_group } : {}) };
        // Its group's count and, sub-grouped, its cell's count move with it (review M7).
        // A read that landed meanwhile already holds and counts it (review M2).
        if (confirmed.some((r) => entryKey(r) === entryKey(row))) return created;
        if (init?.group !== undefined && countsRead === v0) groups = bumpGroup(groups, init.group, init.sub_group, 1, countedProps());
        // `after` null: first (a board column's "+", Task 6).
        const at = after === undefined || after === null ? -1 : confirmed.findIndex((r) => r.id === after);
        confirmed = after === null ? [row, ...confirmed] : at < 0 ? [...confirmed, row] : [...confirmed.slice(0, at + 1), row, ...confirmed.slice(at + 1)];
        total++;
        listed++;
        return created;
      } catch (e) {
        report(errorText(e));
        // Given up waiting: the row may still have been made; the rows are read again so it shows (P6-R71 N2).
        if (e instanceof ApiError && e.code === TIMED_OUT) void refresh().catch(() => undefined);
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
    // A calendar's undated rows are its rows too: a peek opened from "Tarihsiz" walks them (review M4).
    hasRow: (id) => confirmed.some((r) => r.id === id) || !!noDate?.rows.some((r) => r.id === id),
    forgetRow(id) {
      const gone = confirmed.filter((r) => r.id === id);
      const undated = noDate?.rows.some((r) => r.id === id) ?? false;
      if (!gone.length && !undated) return;
      if (gap) gap = { at: gap.at - confirmed.slice(0, gap.at).filter((r) => r.id === id).length, size: gap.size };
      confirmed = confirmed.filter((r) => r.id !== id);
      if (gone.length) {
        total = Math.max(0, total - gone.length);
        listed = Math.max(0, listed - gone.length);
      }
      const counted = countedProps();
      for (const r of gone) {
        if (r.group !== undefined) groups = bumpGroup(groups, r.group, r.sub_group, -1, counted);
        if (r.sub_group !== undefined) subGroups = bumpGroup(subGroups, r.sub_group, undefined, -1, counted);
      }
      if (gone.length) calculations = shiftCounts(calculations, counted, -1) ?? calculations;
      if (noDate && undated) noDate = { ...noDate, rows: noDate.rows.filter((r) => r.id !== id), total: Math.max(0, noDate.total - 1) };
      if (staleRows.has(id)) staleRows = new Set([...staleRows].filter((x) => x !== id));
      emit();
    },
    async showCopy(copy, original) {
      const g = gen;
      const c = countsRead;
      try {
        const { rows: read } = await readIds([copy]);
        if (g !== gen) return;
        const counted = countedProps();
        let changed = false;
        for (const r of read.values()) {
          if (confirmed.some((x) => entryKey(x) === entryKey(r))) continue;
          // Right after the original's entry in the same group; else after its group's last entry held.
          const at = confirmed.findIndex((x) => x.id === original && (x.group ?? '') === (r.group ?? '') && (x.sub_group ?? '') === (r.sub_group ?? ''));
          if (at >= 0) {
            confirmed = [...confirmed.slice(0, at + 1), r, ...confirmed.slice(at + 1)];
            if (gap && at < gap.at) gap = { at: gap.at + 1, size: gap.size };
          } else {
            const before = confirmed.length;
            confirmed = insertJoined(confirmed, new Map([[entryKey(r), r]]));
            if (confirmed.length === before) continue;
          }
          changed = true;
          total++;
          listed++;
          if (countsRead === c && r.group !== undefined) groups = bumpGroup(groups, r.group, r.sub_group, 1, counted);
          if (countsRead === c && r.sub_group !== undefined) subGroups = bumpGroup(subGroups, r.sub_group, undefined, 1, counted);
        }
        if (changed && countsRead === c) calculations = shiftCounts(calculations, counted, 1) ?? calculations;
        if (changed) emit();
      } catch {
        // The notice's re-read shows it.
      }
    },
    refresh,
  };

  /** Board columns loading their next cards (one read a column at a time). */
  const columnsLoading = new Set<string>();
  /**
   * A board column's next cards (`per_group` paging, F23), as many as its first read. The cards it
   * holds past those last read in their place (the per-group read of the last notice, `inPlace`)
   * are read again by place with them, from the column's own cursor (pages of ≤ 100): a card that
   * entered between them shows in its place and one gone drops out, so the column follows its count
   * exactly (Task 3 review M2, Task 6 review M3). A user's request: F4's notice bound does not apply.
   */
  async function loadGroup(key: string) {
    const at = groups.findIndex((x) => x.key === key);
    // A table group (no per-group cursor): its tail after a notice (Task 5).
    if (at >= 0 && groups[at]!.next_cursor === undefined) return readGroupTail(key, at);
    if (at < 0 || !groups[at]!.next_cursor || columnsLoading.has(key)) return;
    const g = gen;
    columnsLoading.add(key);
    try {
      const view = activeView();
      const size = isGroupedBoard(view) ? perGroupOf(view) : pageSize();
      const column = confirmed.filter((r) => r.group === key);
      const from = Math.min(inPlace.get(key) ?? column.length, column.length);
      const want = column.length - from + size;
      const read: ListRow[] = [];
      let next: string | null = cursorAt(dbId, from, version, key);
      while (next && read.length < want) {
        const result = await deps.query(body({ group: key, cursor: next, page_size: Math.min(MAX_PER_GROUP, want - read.length) }));
        if (g !== gen) return;
        read.push(...fresher(result.rows).map((r) => ({ ...r, group: r.group ?? key })));
        next = result.next_cursor;
      }
      // The column: its cards before `from` as held, then the read in its order.
      const kept = new Set(column.slice(0, from).map(entryKey));
      const fresh = read.filter((r) => !kept.has(entryKey(r)));
      confirmed = [...confirmed.filter((r) => r.group !== key || kept.has(entryKey(r))), ...fresh];
      // Cards read again are fresh; one no longer held anywhere is no stale card either.
      const readIdsSet = new Set(read.map((r) => r.id));
      if (staleRows.size) {
        const held = new Set(confirmed.map((r) => r.id));
        staleRows = new Set([...staleRows].filter((id) => !readIdsSet.has(id) && held.has(id)));
      }
      inPlace.set(key, from + fresh.length);
      groups = groups.map((x) => (x.key === key ? { ...x, next_cursor: next } : x));
      pageOk();
    } catch (e) {
      if (g === gen) pageFailed(e);
    } finally {
      columnsLoading.delete(key);
      emit();
    }
  }

  /**
   * A table group's entries past those held (its placeholders while stale rows are held after a
   * notice, Task 5 re-review I1b): one query by the group's cursor (F23), from a few entries before
   * those held (stale ones may have been deleted), within what is left of the notice's F4 rows. The
   * entries held are replaced in place; the new ones go after the group's last entry held, or before
   * the first entry of a later group.
   */
  async function readGroupTail(key: string, at: number) {
    if (loadingMore) return;
    const held = confirmed.filter((r) => (r.group ?? '') === key).length;
    const offset = Math.max(0, held - TAIL_MARGIN);
    const size = Math.min(PAGE_SIZE, Math.max(0, groups[at]!.count - offset), noticeLeft());
    if (size < 1) return;
    loadingMore = true;
    emit();
    const g = gen;
    const e = epoch;
    try {
      const result = await deps.query(body({ group: key, cursor: cursorAt(dbId, offset, version, key), page_size: size }));
      spend(result.rows.length);
      if (g !== gen || e !== epoch) return;
      const read = fresher(result.rows).map((r) => ({ ...r, group: r.group ?? key }));
      const byKey = new Map(read.map((r) => [entryKey(r), r]));
      const refreshed = new Set<string>();
      let list = confirmed.map((r) => {
        const fresh = byKey.get(entryKey(r));
        if (!fresh) return r;
        refreshed.add(r.id);
        return fresh;
      });
      const have = new Set(list.map(entryKey));
      const order = new Map(groups.map((x, i) => [x.key, i] as const));
      for (const r of read) {
        if (have.has(entryKey(r))) continue;
        let last = -1;
        for (let i = list.length - 1; i >= 0 && last < 0; i--) if ((list[i]!.group ?? '') === key && (list[i]!.sub_group ?? '') === (r.sub_group ?? '')) last = i;
        if (last < 0) for (let i = list.length - 1; i >= 0 && last < 0; i--) if ((list[i]!.group ?? '') === key) last = i;
        if (last < 0) {
          const later = list.findIndex((x) => (order.get(x.group ?? '') ?? -1) > at);
          last = (later < 0 ? list.length : later) - 1;
        }
        list = [...list.slice(0, last + 1), r, ...list.slice(last + 1)];
        have.add(entryKey(r));
      }
      confirmed = list;
      if (refreshed.size) staleRows = new Set([...staleRows].filter((id) => !refreshed.has(id)));
      version = result.version;
      pageOk();
    } catch (err) {
      if (g === gen) pageFailed(err);
    } finally {
      loadingMore = false;
      emit();
    }
  }

  return store;
}

/** The store's state in a component. */
export function useDbState(store: DbStore): DbState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
