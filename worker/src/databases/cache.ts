import type { Computed, QueryRow, Schema } from '@ernation/shared';
import { normalizeLayout, type FullView, type RowLayout } from '@ernation/shared';

// The Workspace DO's in-memory copy of the databases it touched (spec §3). D1 stays the source of
// truth: every change of a row's own columns (values, title, trash, …) moves `databases.version`
// and stamps the row with it (`pages.dbv`; the DO in its write, migration 0018's triggers for
// writes that bypass it), so `ensure` reads one version row per database plus only the rows
// changed since the version it holds (a warm database with no change reads its version row and
// nothing else). Computed-only writes move the version but not `dbv`: only the DO writes
// `computed`, and it updates this cache in the same step; nothing may sync rows by `dbv` to learn
// computed changes (a `computed` change row means: re-read that database).
//
// Memory (DO limit 128 MB, of which the regex cache takes up to 6.5 MB, P4-R52): every row's
// size is estimated as it enters the cache (`rowBytes`, calibrated by worker/bench/db-cache-memory.mjs),
// and after each `ensure` the least recently used databases leave until the estimate is under
// MAX_CACHE_BYTES. The databases a call works on are never evicted by that call.

/** A row as the cache holds it: the query engine's row plus what reads and writes check. */
/** `locked`: the row page's lock (1), read with ROW_COLUMNS; rows made in the DO start unlocked (absent). */
/** `cover`: the row page's cover (F12), read with ROW_COLUMNS; rows made in the DO start without one (absent). */
/** `import_run`: the open Notion import run that created the row (Plan 8 F6; absent otherwise): read-only until it closes. */
export type CachedRow = QueryRow & { acl_id: string; icon: string | null; cover?: string | null; props_edited_at: number | null; dbv: number; locked?: number; import_run?: string };

export type DbCache = {
  id: string;
  /** `import_run`: the open Notion import run that created the database (Plan 8 F6), read with every `ensure`. */
  page: { acl_id: string; space_kind: 'teamspace' | 'private'; space_id: string; locked: number; trashed_at: number | null; title: string; under_template?: number; import_run: string | null };
  schema: Schema;
  /** The stored views as D1 holds them (a Plan 4 view lacks Plan 5's fields until a view write normalizes it). */
  views: FullView[];
  /** `databases.views_version`: moves with every write of `views` or `layout` (Plan 5 F7), never with rows or the schema. */
  views_version: number;
  /** The row page layout (`databases.layout`, Plan 5 Task 9, F18), normalized for `schema` when read. */
  layout: RowLayout;
  /** `databases.version` this copy reflects: every row with a higher `dbv` is newer than the copy. */
  version: number;
  /** What the stored computed values reflect: rows up to `self`, and each related database up to its version. */
  synced: { self: number; targets: Record<string, number> };
  next_unique_id: number;
  uid_prefix: string | null;
  /** `databases.default_template` (Plan 6 Task 8): the template "Yeni" uses in a view with no default of its own. */
  default_template: string | null;
  /** `databases.data_source_id` (Plan 7 Task 3): Notion's data source id when Plan 8 kept one; null when it is the database id. */
  data_source_id: string | null;
  /** Live rows by id (trashed rows are dropped), templates (`template: true`, F10) among them: every row consumer skips those (`isRow`). */
  rows: Map<string, CachedRow>;
  /** Moves whenever the schema text changes: compiled formulas are keyed on it. */
  schemaRev: number;
  /** Estimated bytes of the rows (rowBytes). */
  bytes: number;
  /** The `ensure` tick that last used it (least recently used leaves first). */
  used: number;
  /**
   * Every row's touched sets are known (Computer.touchAll; Task 7 masks with them). False when the
   * database was read in: touched sets live in memory only, so a fresh copy has none yet.
   */
  touchedReady: boolean;
};

type DbRowOut = {
  id: string; schema: string; views: string; layout: string | null; views_version: number; version: number; synced: string; next_unique_id: number; uid_prefix: string | null;
  default_template: string | null; data_source_id: string | null;
  acl_id: string; space_kind: 'teamspace' | 'private'; space_id: string; locked: number; trashed_at: number | null; title: string; under_template: number;
  import_run: string | null;
};
/** A `pages` row as ROW_COLUMNS reads it. */
export type PageRowOut = {
  id: string; title: string; icon: string | null; cover: string | null; position: string; created_at: number; created_by: string; edited_at: number; edited_by: string;
  unique_num: number | null; props: string | null; computed: string | null; acl_id: string; props_edited_at: number | null; trashed_at: number | null; dbv: number;
  locked?: number;
  template?: number;
  import_run?: string | null;
};

/** The cache's memory budget (estimated): the rest of the DO's 128 MB is the regex cache, compiled formulas and request work. */
export const MAX_CACHE_BYTES = 48 * 1024 * 1024;
/** Fixed cost of a cached row (the row object, its maps and strings' headers), from the memory bench. */
const ROW_OVERHEAD = 950;

const parseObj = <T>(text: string | null, fallback: T): T => {
  if (!text) return fallback;
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === 'object' ? (v as T) : fallback;
  } catch {
    return fallback;
  }
};

/** The row's parent in the sub-item tree: the first page of the schema's parent relation, else null. */
export function parentItemOf(schema: Schema, values: Record<string, unknown>): string | null {
  if (!schema.sub_items) return null;
  const v = values[schema.sub_items.parent];
  return Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null;
}

/**
 * A touched-set entry is a row id, or a person whose email the value read (P4-R67): `@` and their
 * id (row ids are UUIDs, so never one). Masking asks whether the reader may list that person.
 * Entries are interned, so each costs a set slot (~40 bytes, as a row id) and not a string of its own.
 */
const EMAIL_MARK = '@';
const MAX_EMAIL_ENTRIES = 10_000;
const emailEntries = new Map<string, string>();

/** The touched-set entry for reading person `userId`'s email. */
export function emailEntry(userId: string): string {
  let e = emailEntries.get(userId);
  if (e === undefined) {
    if (emailEntries.size >= MAX_EMAIL_ENTRIES) emailEntries.clear();
    emailEntries.set(userId, (e = EMAIL_MARK + userId));
  }
  return e;
}

/**
 * A touched-set entry for a page a stored value names by reference (P7-R103): a mention or link in
 * rich text, a url, a file's address. A computed value that read one is restricted for a reader
 * who cannot see that page (its label or address would show through).
 */
export const REF_MARK = '#';
export const refEntry = (pageId: string) => REF_MARK + pageId;
/** The page a touched-set entry names by reference, else null. */
export function refReadOf(entry: string): string | null {
  return entry.startsWith(REF_MARK) ? entry.slice(REF_MARK.length) : null;
}

/** The person a touched-set entry names when it is an email read, else null (a row id). */
export function emailReadOf(entry: string): string | null {
  return entry.startsWith(EMAIL_MARK) ? entry.slice(EMAIL_MARK.length) : null;
}

/** Estimated heap bytes of one row's `touched` sets (a Map, a Set per property, ~40 bytes an entry: a row or an email read). */
export function touchedBytes(m: Map<string, Set<string>> | undefined): number {
  if (!m) return 0;
  let n = 64;
  for (const s of m.values()) n += 64 + 40 * s.size;
  return n;
}

/** Estimated heap bytes of a cached row: strings count 2 bytes a character, plus a fixed overhead. */
export function rowBytes(r: CachedRow): number {
  return ROW_OVERHEAD + 2 * (r.title.length + r.position.length + (r.cover?.length ?? 0) + JSON.stringify(r.values).length + JSON.stringify(r.computed).length);
}

/** A row read from D1 (ROW_COLUMNS) as the cache holds it. */
export function rowOf(r: PageRowOut, schema: Schema): CachedRow {
  const values = parseObj<Record<string, unknown>>(r.props, {});
  return {
    id: r.id, title: r.title, position: r.position, created_at: r.created_at, created_by: r.created_by, edited_at: r.edited_at,
    edited_by: r.edited_by, unique_num: r.unique_num, values, computed: parseObj<Record<string, Computed>>(r.computed, {}),
    parent_item: parentItemOf(schema, values), acl_id: r.acl_id, icon: r.icon, props_edited_at: r.props_edited_at, dbv: r.dbv,
    ...(r.cover ? { cover: r.cover } : {}),
    ...(r.locked ? { locked: 1 } : {}),
    ...(r.template ? { template: true as const } : {}),
    ...(r.import_run ? { import_run: r.import_run } : {}),
  };
}

/** A live row of a view, count, relation or computed value: not a template (Plan 6 Task 8, F10). */
export const isRow = (r: { template?: true }): boolean => !r.template;

// `locked` changes go through PATCH /api/pages/:id, which also sets edited_at: rows_version_au catches them up;
// `cover` is in that trigger's column list itself (0019, F12). `template` (0025) never changes on a
// page once written (a template stays one; its copies are written with 0).
// `import_run` (Plan 8) is set only by the import, which stamps `dbv`; the close clears it in D1 and in
// this cache (Workspace.importClose), so it never needs a trigger.
export const ROW_COLUMNS = `id, title, icon, cover, position, created_at, created_by, edited_at, edited_by, unique_num, props, computed, acl_id, props_edited_at, trashed_at, dbv, locked, template, import_run`;

/** The relation targets of a schema (a self relation included). */
export function targetsOfSchema(schema: Schema): Set<string> {
  const out = new Set<string>();
  for (const p of schema.properties ?? []) if (p.type === 'relation' && typeof p.config?.target === 'string') out.add(p.config.target);
  return out;
}

export type Ensured = {
  /** Per database, the ids of the rows read (changed since the cached version; every row of a database read for the first time). */
  changed: Map<string, Set<string>>;
  /** Databases read for the first time (or again after an eviction). */
  fresh: Set<string>;
};

export class DbCacheStore {
  private readonly dbs = new Map<string, DbCache>();
  /** Row id → its database, for every cached row. */
  private readonly rowDb = new Map<string, string>();
  /** Relation edges of every database (source → targets), read once and kept by the DO's schema writes. Null until read. */
  private edges: Map<string, Set<string>> | null = null;
  /** The databases with a formula or rollup property (kept with the edges). */
  private computedDbs = new Set<string>();
  private tick = 0;
  /** Schema revisions handed out (unique across evictions, so a compiled formula never outlives its schema). */
  private revs = 0;
  /**
   * For each formula or rollup value, the other rows its evaluation read (P4-R24; Task 7 masks with
   * it), and the people whose emails it read (`emailEntry`, P4-R67). Memory only, never in D1.
   */
  readonly touched = new Map<string, Map<string, Set<string>>>();
  /**
   * Rows whose cached computed values a call's formula budget cut (P4-R83, Computer.touchAll): the
   * cache shows too_complex for them while D1 still holds these (what a recompute diffs against).
   * Any write or re-read of the row (`setRow`) ends it.
   */
  readonly cutStored = new Map<string, Record<string, Computed>>();

  constructor(
    private readonly d1: () => D1Database,
    readonly maxBytes = MAX_CACHE_BYTES,
  ) {}

  get(id: string): DbCache | undefined {
    return this.dbs.get(id);
  }

  /** The cached databases. */
  all(): IterableIterator<DbCache> {
    return this.dbs.values();
  }

  /** The database a cached row belongs to and the row. */
  findRow(id: string): { db: DbCache; row: CachedRow } | null {
    const dbId = this.rowDb.get(id);
    const db = dbId === undefined ? undefined : this.dbs.get(dbId);
    const row = db?.rows.get(id);
    return db && row ? { db, row } : null;
  }

  /** Puts a row into a cached database (memory estimate and row index follow). */
  setRow(db: DbCache, row: CachedRow): void {
    this.cutStored.delete(row.id);
    const old = db.rows.get(row.id);
    if (old) db.bytes -= rowBytes(old);
    db.rows.set(row.id, row);
    db.bytes += rowBytes(row);
    this.rowDb.set(row.id, db.id);
  }

  /** Removes a row from a cached database (a trashed row). */
  dropRow(db: DbCache, id: string): void {
    const old = db.rows.get(id);
    if (!old) return;
    db.bytes -= rowBytes(old) + touchedBytes(this.touched.get(id));
    db.rows.delete(id);
    this.rowDb.delete(id);
    this.touched.delete(id);
    this.cutStored.delete(id);
  }

  /** A cached row's computed values as a call's budget left them (`computed`); D1 keeps what it had until a recompute writes. */
  cutRow(db: DbCache, row: CachedRow, computed: Record<string, Computed>): void {
    const stored = this.cutStored.get(row.id) ?? row.computed;
    this.setRow(db, { ...row, computed });
    this.cutStored.set(row.id, stored);
  }

  /** What D1 holds as a cached row's computed values (they differ from the cache's only for a cut row). */
  storedComputed(row: CachedRow): Record<string, Computed> {
    return this.cutStored.get(row.id) ?? row.computed;
  }

  /** Keeps (or, with an empty map, drops) a cached row's touched sets; they count in its database's estimate. */
  setTouched(rowId: string, m: Map<string, Set<string>>): void {
    const db = this.findRow(rowId)?.db;
    if (!db) return;
    db.bytes -= touchedBytes(this.touched.get(rowId));
    if (m.size === 0) this.touched.delete(rowId);
    else {
      this.touched.set(rowId, m);
      db.bytes += touchedBytes(m);
    }
  }

  /** Estimates a database's rows (and their touched sets) again, after rows changed in place. */
  remeasure(id: string): void {
    const db = this.dbs.get(id);
    if (db) db.bytes = [...db.rows.values()].reduce((n, r) => n + rowBytes(r) + touchedBytes(this.touched.get(r.id)), 0);
  }

  evict(id: string): void {
    const db = this.dbs.get(id);
    if (!db) return;
    for (const rowId of db.rows.keys()) {
      this.rowDb.delete(rowId);
      this.touched.delete(rowId);
      this.cutStored.delete(rowId);
    }
    this.dbs.delete(id);
  }

  /** Estimated bytes of every cached database's rows. */
  totalBytes(): number {
    let n = 0;
    for (const db of this.dbs.values()) n += db.bytes;
    return n;
  }

  /** Evicts the least recently used databases outside `keep` until the estimate fits `maxBytes`. */
  trim(keep: ReadonlySet<string>): void {
    let total = this.totalBytes();
    if (total <= this.maxBytes) return;
    const victims = [...this.dbs.values()].filter((d) => !keep.has(d.id)).sort((a, b) => a.used - b.used);
    for (const v of victims) {
      if (total <= this.maxBytes) break;
      total -= v.bytes;
      this.evict(v.id);
    }
  }

  // --- relation edges --------------------------------------------------------------------------

  /** Whether the relation edges have been read. */
  hasEdges(): boolean {
    return this.edges !== null;
  }

  /**
   * Reads every database's relation targets and which databases have formulas or rollups (once per
   * DO instance; rows read: the databases).
   */
  edgesStatement(db: D1Database): D1PreparedStatement {
    return db.prepare(
      `SELECT d.page_id AS src, x.value ->> '$.type' AS type, x.value ->> '$.config.target' AS dst FROM databases d, json_each(d.schema, '$.properties') x
       WHERE x.value ->> '$.type' IN ('relation', 'formula', 'rollup')`,
    );
  }

  setEdges(rows: { src: string; type: string; dst: string | null }[]): void {
    const edges = new Map<string, Set<string>>();
    const computed = new Set<string>();
    for (const r of rows) {
      if (r.type !== 'relation') {
        computed.add(r.src);
        continue;
      }
      if (typeof r.dst !== 'string') continue;
      let s = edges.get(r.src);
      if (!s) edges.set(r.src, (s = new Set()));
      s.add(r.dst);
    }
    this.edges = edges;
    this.computedDbs = computed;
    // Schemas the DO holds are at least as new as the scan.
    for (const db of this.dbs.values()) this.setTargets(db.id, db.schema);
  }

  /** A database's schema was read or written by the DO: its relation targets and computed properties follow. */
  setTargets(dbId: string, schema: Schema | null): void {
    if (!this.edges) return;
    if (schema) {
      this.edges.set(dbId, targetsOfSchema(schema));
      if (schema.properties.some((p) => p.type === 'formula' || p.type === 'rollup')) this.computedDbs.add(dbId);
      else this.computedDbs.delete(dbId);
    } else {
      this.edges.delete(dbId);
      this.computedDbs.delete(dbId);
    }
  }

  /** Whether any of `ids` has a formula or rollup (from the edges scan and the schemas since). */
  anyComputed(ids: Iterable<string>): boolean {
    for (const id of ids) if (this.computedDbs.has(id)) return true;
    return false;
  }

  /** A cached database's schema was replaced in place (the DO's schema writes): compiled formulas and edges follow. */
  schemaChanged(dbId: string, schema: Schema): void {
    const db = this.dbs.get(dbId);
    if (db) {
      db.schema = schema;
      db.schemaRev = ++this.revs;
    }
    this.setTargets(dbId, schema);
  }

  /**
   * Every database linked to `ids` through relations in either direction (the databases whose
   * computed values a change can reach, and those they read). Needs the edges.
   */
  component(ids: Iterable<string>): Set<string> {
    const out = new Set<string>();
    const edges = this.edges ?? new Map<string, Set<string>>();
    const reverse = new Map<string, Set<string>>();
    for (const [src, dsts] of edges) {
      for (const d of dsts) {
        let s = reverse.get(d);
        if (!s) reverse.set(d, (s = new Set()));
        s.add(src);
      }
    }
    const queue = [...ids];
    while (queue.length) {
      const id = queue.pop()!;
      if (out.has(id)) continue;
      out.add(id);
      for (const n of edges.get(id) ?? []) if (!out.has(n)) queue.push(n);
      for (const n of reverse.get(id) ?? []) if (!out.has(n)) queue.push(n);
    }
    return out;
  }

  /** The databases `id` reads through relations, transitively (itself excluded). */
  forward(id: string): Set<string> {
    const targets = (x: string) => this.edges?.get(x) ?? (this.dbs.get(x) ? targetsOfSchema(this.dbs.get(x)!.schema) : new Set<string>());
    const out = new Set<string>();
    const queue = [...targets(id)];
    while (queue.length) {
      const t = queue.pop()!;
      if (out.has(t) || t === id) continue;
      out.add(t);
      queue.push(...targets(t));
    }
    return out;
  }

  // --- ensure ------------------------------------------------------------------------------------

  /**
   * The statements that bring `dbIds` up to date (to ride in a caller's batch), and `apply`, which
   * takes their results: each one's `databases` row and page columns, and its rows (every live
   * row when not cached, else those with `dbv` above the cached version; trashed ones are
   * dropped). A database that is gone (purged, or not a database) leaves the cache.
   */
  ensureStatements(dbIds: string[]): { stmts: D1PreparedStatement[]; apply(results: D1Result[]): Ensured } {
    const ids = [...new Set(dbIds)];
    const db = this.d1();
    const since = ids.map((id) => this.dbs.get(id)?.version ?? -1);
    const stmts =
      ids.length === 0
        ? []
        : [
            db.prepare(
              `SELECT d.page_id AS id, d.schema, d.views, d.layout, d.views_version, d.version, d.synced, d.next_unique_id, d.uid_prefix, d.default_template, d.data_source_id,
                      p.acl_id, p.space_kind, p.space_id, p.locked, p.trashed_at, p.title, p.under_template, p.import_run
               FROM databases d JOIN pages p ON p.id = d.page_id AND p.kind = 'database' WHERE d.page_id IN (SELECT value FROM json_each(?1))`,
            ).bind(JSON.stringify(ids)),
            ...ids.map((id, i) =>
              db.prepare(`SELECT ${ROW_COLUMNS} FROM pages WHERE parent_id = ?1 AND kind = 'row' AND dbv > ?2${since[i]! < 0 ? ' AND trashed_at IS NULL' : ''}`)
                .bind(id, since[i]),
            ),
          ];
    return {
      stmts,
      apply: (results) => this.applyEnsure(ids, since, results),
    };
  }

  private applyEnsure(ids: string[], since: number[], results: D1Result[]): Ensured {
    const changed = new Map<string, Set<string>>();
    const fresh = new Set<string>();
    if (ids.length === 0) return { changed, fresh };
    this.tick++;
    const found = new Map(((results[0]?.results ?? []) as DbRowOut[]).map((r) => [r.id, r]));
    ids.forEach((id, i) => {
      const d = found.get(id);
      if (!d) {
        this.evict(id);
        this.setTargets(id, null);
        return;
      }
      const schema = parseObj<Schema>(d.schema, { properties: [], sub_items: null });
      if (!Array.isArray(schema.properties)) schema.properties = [];
      if (schema.sub_items === undefined) schema.sub_items = null;
      const views = parseObj<FullView[]>(d.views, []);
      const layout = normalizeLayout(schema, parseObj<unknown>(d.layout, {}));
      const synced = parseObj(d.synced, { self: 0, targets: {} }) as DbCache['synced'];
      if (typeof synced.self !== 'number') synced.self = 0;
      if (!synced.targets || typeof synced.targets !== 'object') synced.targets = {};
      let entry = this.dbs.get(id);
      const isFresh = !entry || since[i]! < 0;
      if (isFresh) {
        if (entry) this.evict(id);
        entry = {
          id, page: pageOf(d), schema, views, layout, views_version: d.views_version, version: d.version, synced, next_unique_id: d.next_unique_id, uid_prefix: d.uid_prefix,
          default_template: d.default_template, data_source_id: d.data_source_id ?? null, rows: new Map(), schemaRev: ++this.revs, bytes: 0, used: this.tick, touchedReady: false,
        };
        this.dbs.set(id, entry);
        fresh.add(id);
      } else {
        const e = entry!;
        const schemaMoved = JSON.stringify(e.schema) !== JSON.stringify(schema);
        const subItemsMoved = JSON.stringify(e.schema.sub_items) !== JSON.stringify(schema.sub_items);
        Object.assign(e, {
          page: pageOf(d), schema, views, layout, views_version: d.views_version, version: d.version, synced, next_unique_id: d.next_unique_id, uid_prefix: d.uid_prefix,
          default_template: d.default_template, data_source_id: d.data_source_id ?? null, used: this.tick,
        });
        if (schemaMoved) e.schemaRev = ++this.revs;
        if (subItemsMoved) for (const r of e.rows.values()) r.parent_item = parentItemOf(schema, r.values);
      }
      this.setTargets(id, schema);
      const set = new Set<string>();
      for (const r of (results[i + 1]?.results ?? []) as PageRowOut[]) {
        set.add(r.id);
        if (r.trashed_at !== null) this.dropRow(entry!, r.id);
        else this.setRow(entry!, rowOf(r, schema));
      }
      if (set.size > 0 || isFresh) changed.set(id, set);
    });
    return { changed, fresh };
  }

  /**
   * Brings the given databases up to date in one D1 batch (`ensureStatements`). `changed`: per
   * database, the ids of the rows read. A read only: even a cold `ensure` writes nothing (rows'
   * search_props are filled by the backfill, backfill.ts, never by a read; Plan 6 F17).
   */
  async ensure(dbIds: string[]): Promise<Ensured> {
    const { stmts, apply } = this.ensureStatements(dbIds);
    if (stmts.length === 0) return apply([]);
    return apply(await this.d1().batch(stmts));
  }
}

function pageOf(d: DbRowOut): DbCache['page'] {
  return {
    acl_id: d.acl_id, space_kind: d.space_kind, space_id: d.space_id, locked: d.locked, trashed_at: d.trashed_at, title: d.title, under_template: d.under_template,
    import_run: d.import_run ?? null,
  };
}

/**
 * The people whose emails the computed values of `rows` read (P4-R67): a reader sees each such
 * value only when they may list every one of them.
 */
export function emailsReadOf(store: DbCacheStore, rows: Iterable<CachedRow>, overrides?: ReadonlyMap<string, { touched: Map<string, Set<string>> }>): Set<string> {
  const out = new Set<string>();
  const add = (sets: Iterable<Set<string>> | undefined) => {
    for (const set of sets ?? []) for (const entry of set) {
      const person = emailReadOf(entry);
      if (person !== null) out.add(person);
    }
  };
  for (const r of rows) {
    add(store.touched.get(r.id)?.values());
    add(overrides?.get(r.id)?.touched.values());
  }
  return out;
}

/**
 * What a reader's view of `rows` depends on (Plan 5b Task 4): `acls` are the ACLs of each row, of
 * the rows it relates to and of those whose values its computed values read; `dbs` are the cached
 * databases that hold those rows, where the reader's row grants are looked up (a grant only ever
 * raises the row it is on, so it is keyed by page, never by ACL).
 */
export type Scope = { acls: string[]; dbs: string[] };

/** `home`: the database of rows the cache does not hold (a trashed row's evaluation), when the caller knows it. */
export function scopeOf(store: DbCacheStore, schema: Schema, rows: Iterable<CachedRow>, overrides?: ReadonlyMap<string, { touched: Map<string, Set<string>> }>, home?: string): Scope {
  const acls = new Set<string>();
  const dbs = new Set<string>();
  const rels = schema.properties.filter((p) => p.type === 'relation').map((p) => p.id);
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const add = (id: string) => {
    const f = store.findRow(id);
    if (f) {
      acls.add(f.row.acl_id);
      dbs.add(f.db.id);
    }
  };
  for (const r of rows) {
    acls.add(r.acl_id);
    const own = store.findRow(r.id);
    if (own) dbs.add(own.db.id);
    else if (home !== undefined) dbs.add(home);
    for (const p of rels) for (const id of strings(r.values[p])) add(id);
    for (const set of store.touched.get(r.id)?.values() ?? []) for (const id of set) add(id);
    for (const set of overrides?.get(r.id)?.touched.values() ?? []) for (const id of set) add(id);
  }
  return { acls: [...acls], dbs: [...dbs] };
}
