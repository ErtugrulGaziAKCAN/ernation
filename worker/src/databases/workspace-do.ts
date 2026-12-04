import { DurableObject } from 'cloudflare:workers';
import { IMPORT_MAX_BATCH_BYTES, type Level, type Schema } from '@ernation/shared';
import { templateFreeSql, UUID } from '../acl/acl';
import { fileSigningKey, signFileUrls } from '../files/signed';
import type { Writer } from '../changes';
import type { Env } from '../env';
import { DbCacheStore, rowOf, type DbCache, type Ensured } from './cache';
import { applyImport, batchRefusal, IMPORT_TAKE_BYTES, parseLines, readLines, type CacheNews, type ImportRooms } from '../import/apply';
import { roomStub } from '../rooms/page-room';
import { isMaintenance, MAINTENANCE_RETRY_MS } from '../maintenance';
import { parts, SETTLE_ROWS, SETTLE_STEPS, settleStep, valuesPage } from '../import/settle';
import type { ThreadImportResult } from '../comments/thread-ops';
import { Computer, FORMULA_CALL_STEPS, workspaceZone } from './compute';
import { acceptLive, expireLive, liveMaxMs, nextExpiry, notify } from './live';
import { actorView, exportRows, notionPage, presentAgentRows, presentRows, propertyItems, queryRows, readRows, sqlSnapshot, type SqlSnapshot } from './query';
import { ok, refuse, type DbResult } from './result';
import { countWrites, hourFreeAt } from './count-writes';
import { createRows, reconcile, writeValues, type AgentWrite, type NotionWrite, type RowsCtx } from './rows';
import { moveRows } from './moves';
import { runSql, SentKeys, SQL_MAX_IN_FLIGHT, SQL_MAX_QUERY_CHARS, SQL_MAX_SOURCES } from './sql';
import { SQL_MAX_PARAMS } from '../sql/shared';
import { FORM_ROWS_PER_HOUR, formFreeAt, submitForm } from './forms';
import { updateSchema, type View } from './schema-ops';
import { createLinkedView, deleteLinkedView, updateViews, type NewLink, type ViewsTarget } from './views';
import { importRows, IMPORT_ROWS_PER_HOUR } from './import-rows';
import { placeDatabase } from './placement';
import { describeDatabase, type DescribeAnswer, type DescribeInput } from './description';
import { setLayout } from './layout';
import { applyTemplate, createFromTemplate, createTemplate, listTemplates, setDefaultTemplate, writeTemplateValues } from './templates';
import { noTemplatesFor, type Caller } from './stub';
import { duplicateLimits, duplicatePages as copyPages, DUPLICATE_ROWS_PER_HOUR, DUPLICATES_PER_HOUR, type DuplicateLimits, type DuplicateStats } from '../pages/duplicate';
import { roomTiming } from '../rooms/timing';
import { duplicateRow, restoreRow, trashRow } from './duplicate';
import type { GrantBudget } from './row-access';
import { backAgain, dropFromHolders, dropFromRelations, relationHolders, stillReferenced, type Holder } from './purged';
import { movePageRows, type MovedRows } from './page-rows';
import type { Mover } from '../pages/write';
import {
  BACKFILL_AT_KEY, BACKFILL_BATCH_BYTES, BACKFILL_KICK, BACKFILL_KICK_KEY, BACKFILL_STEP_MS, BACKFILL_TRIES_KEY, backfillStep as runBackfillStep, BLOCK_INDEX_DAY_CONTAINERS, parentBlockStep, UNPLACED_SQL,
  blockIndexStep,
} from './backfill';
import {
  dueAt,
  gzipText,
  historyInsert,
  initVersionTables,
  lastSnapshotVersion,
  markSnapshotted,
  nextSnapshotAt,
  noteDue,
  restoreDatabase,
  SNAPSHOT_MAX_GZIP_BYTES,
  snapshotJson,
  versionPreview,
  writeSnapshots,
  type RestoreCounts,
} from './versions';

const PENDING_KEY = 'pending_recompute';
const PENDING_TRIES_KEY = 'pending_recompute_tries';
/** When the next retry of the pending recomputes is due (the alarm also serves live socket expiries). */
const PENDING_AT_KEY = 'pending_recompute_at';
/** Tries of the pending relation cleanup after a purge (purge_cleanup), and when the next one is due. */
const CLEANUP_TRIES_KEY = 'purge_cleanup_tries';
const CLEANUP_AT_KEY = 'purge_cleanup_at';
const SYSTEM: Writer = { id: 'system' };
const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 15 * 60_000;
const HOUR_MS = 3_600_000;
/** The JSON member a duplicate's answer gains when copied bodies still point at the original (P4-R83 m4). */
const incomplete = (yes: boolean) => (yes ? ',"rewrite_incomplete":true' : '');
/** Failed alarm retries before the DO stops retrying; the recompute stays pending until the next schema change (P4-R61 N4). */
export const RETRY_MAX_TRIES = 8;
/** Relation ids a close drops that its answer names (the count is whole). */
const CLOSE_DROPPED_LISTED = 200;
/** Relation ids one round of the close's drop reads at most (its read and write stay bounded: review round 2). */
const CLOSE_DROP_ROUND = 2_000;

/** What a close dropped (P8-R92 F3): kept on the run row (`import_runs.relations_dropped`). */
export type DroppedRelations = { count: number; items: { row: string; property: string; id: string }[] };

/**
 * The close's drop of relation ids that name no page at all, in the rows (live or in the trash) of
 * databases `dbs` (P8-R92: settle keeps them while the run is open, as their targets may still load),
 * added to `report`. In rounds of at most CLOSE_DROP_ROUND ids: one D1 read, then one batch that moves
 * each affected database's version once, writes the cleaned values with that version as `dbv` (the
 * rows-version trigger stays off) in parameters of at most ~900 KB (`parts`), and stores the report on
 * the run row (review round 2). Safe to run again: a retry finds nothing left and the report stands.
 */
async function dropMissingRelations(d1: D1Database, runId: string, dbs: string[], report: DroppedRelations): Promise<number> {
  let dropped = 0;
  for (;;) {
    const found = await d1.prepare(
      `SELECT p.id AS row, p.parent_id AS db, p.props AS props, x.key AS property, v.value AS id
       FROM pages p, json_each(p.props) x, json_each(x.value) v
       WHERE p.parent_id IN (SELECT value FROM json_each(?1)) AND p.kind = 'row' AND x.type = 'array'
         AND x.key IN (SELECT r.value ->> '$.id' FROM databases d, json_each(d.schema, '$.properties') r WHERE d.page_id = p.parent_id AND r.value ->> '$.type' = 'relation')
         AND NOT EXISTS (SELECT 1 FROM pages t WHERE t.id = v.value)
       ORDER BY p.id LIMIT ?2`,
    ).bind(JSON.stringify(dbs), CLOSE_DROP_ROUND).all<{ row: string; db: string; props: string; property: string; id: string }>();
    if (found.results.length === 0) return dropped;
    const rows = new Map<string, { db: string; props: Record<string, unknown> }>();
    for (const f of found.results) {
      let r = rows.get(f.row);
      if (!r) rows.set(f.row, (r = { db: f.db, props: JSON.parse(f.props) as Record<string, unknown> }));
      const cur = r.props[f.property];
      if (!Array.isArray(cur)) continue;
      const list = cur.filter((x) => x !== f.id);
      if (list.length > 0) r.props[f.property] = list;
      else delete r.props[f.property];
    }
    report.count += found.results.length;
    for (const f of found.results) if (report.items.length < CLOSE_DROPPED_LISTED) report.items.push({ row: f.row, property: f.property, id: f.id });
    await d1.batch([
      d1.prepare(`UPDATE databases SET version = version + 1 WHERE page_id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify([...new Set([...rows.values()].map((r) => r.db))])),
      ...parts([...rows].map(([id, r]) => ({ id, p: r.props }))).map((part) =>
        d1.prepare(`UPDATE pages SET props = json(j.value -> '$.p'), dbv = (SELECT version FROM databases WHERE page_id = pages.parent_id)
          FROM json_each(?1) j WHERE pages.id = (j.value ->> '$.id') AND +pages.kind = 'row'`).bind(part)),
      d1.prepare(`UPDATE import_runs SET relations_dropped = ?2 WHERE id = ?1`).bind(runId, JSON.stringify(report)),
    ]);
    dropped += found.results.length;
  }
}

/** Imported databases a close reads and snapshots at a time (the cache is trimmed between, P8-R73). */
const IMPORT_CLOSE_CHUNK = 4;

/**
 * The one Workspace Durable Object (spec §3, "tek"; `workspace(env)`): every database write goes
 * through it, so relation pairs, unique-ID counters, computed values and schemas are written by
 * one writer. It keeps an in-memory cache of the databases it touched (cache.ts) and computes
 * formulas and rollups at write time (compute.ts). A D1 `await` lets other calls in, so every
 * method runs inside `lock`: one promise chain, one call at a time. It keeps nothing in its own
 * storage (SQLite-backed only because the free plan has no other kind), except the databases whose
 * recompute after a schema change failed and the relation cleanups after a purge that failed
 * (`purge_cleanup`), which its alarm retries.
 *
 * Reads go through it too (query.ts: queries and row reads, masked per reader), and it holds the
 * live database sockets (live.ts): after every write that moved a database it tells that
 * database's sockets, and its alarm closes sockets older than DB_LIVE_MAX_MS.
 *
 * Database versions (versions.ts, Plan 4 Task 9): after every write that changed a database's
 * stored values or schema it notes the database in its SQLite table `snapshot_due`, and its alarm
 * writes the due versions; restores, duplicates (pages/duplicate.ts, duplicate.ts) and a parent
 * item's trash and restore with its sub-items are its writes too. The alarm time is the earliest of
 * the next socket expiry, the next pending-recompute retry, the next relation-cleanup retry, the
 * next due version and the next search backfill step.
 *
 * The search backfill (backfill.ts, Plan 6 F17, F18, P6-R63): while `meta.backfill` is not 'done',
 * the DO rewrites pages' search text in steps its alarm runs. The daily cron starts it, and starts it
 * again when it stopped (`startBackfill`); nothing else does.
 */
export class Workspace extends DurableObject {
  /** The databases this instance has read; public for tests (`runInDurableObject`). */
  readonly cache: DbCacheStore;
  readonly computer: Computer;
  private readonly usersAt: { at: number; active?: ReadonlySet<string> } = { at: 0 };
  private chain: Promise<unknown> = Promise.resolve();
  /** The largest version gzip written (SNAPSHOT_MAX_GZIP_BYTES; tests lower it). */
  snapshotMaxBytes = SNAPSHOT_MAX_GZIP_BYTES;
  /** The duplicate limits (pages/duplicate.ts; tests lower them). */
  duplicateLimits: DuplicateLimits = duplicateLimits();
  /** What the last duplicate read into the DO (tests, P4-R21). */
  lastDuplicate: DuplicateStats | null = null;
  /** D1 rows a person's duplicates may write in an hour (DUPLICATE_ROWS_PER_HOUR, P4-R83 I3; tests lower it). */
  duplicateRowsPerHour = DUPLICATE_ROWS_PER_HOUR;
  /** D1 rows a person's row imports may write in an hour (IMPORT_ROWS_PER_HOUR, Plan 5 Task 10; tests lower it). */
  importRowsPerHour = IMPORT_ROWS_PER_HOUR;
  /** D1 rows a person's form submissions may write in an hour (FORM_ROWS_PER_HOUR, P5-R69). */
  formRowsPerHour = FORM_ROWS_PER_HOUR;
  /** The next importClose calls that fail before doing anything (tests of a close retried, P8-R73). */
  importCloseFailures = 0;
  /** The formula steps each call may spend across its rows (FORMULA_CALL_STEPS, P4-R83; tests lower it). */
  callSteps = FORMULA_CALL_STEPS;
  /** Bytes of page bodies one backfill step reads (BACKFILL_BATCH_BYTES; tests lower it). */
  backfillBatchBytes = BACKFILL_BATCH_BYTES;
  /** The wait between two backfill steps (BACKFILL_STEP_MS; tests raise it to step by hand). */
  backfillStepMs = BACKFILL_STEP_MS;
  /**
   * The record bytes an import call takes before it defers the rest (F29). Counted in bytes, not
   * time (P8-R82: Workers' clock does not move while the DO computes); IMPORT_TAKE_BYTES (1 MB) in
   * production (P8-R85), so the cap fires; tests change it.
   */
  importTakeBytes = IMPORT_TAKE_BYTES;
  /** Tests only: the key of a record that fails after its plan is built (the `internal` refusal's rollback). */
  importFault: string | null = null;
  /** Tests only: runs between an import batch's plan and its write batch (a close racing the batch). */
  importBeforeWrite: (() => Promise<void>) | null = null;
  /** Formula steps and rows one settle step may take (SETTLE_STEPS, SETTLE_ROWS: F16; tests lower them). */
  settleSteps = SETTLE_STEPS;
  settleRows = SETTLE_ROWS;
  /** The block_index pass's daily container budget (shared with the rooms' baselines; tests set a small one). */
  blockIndexDayContainers = BLOCK_INDEX_DAY_CONTAINERS;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env as never);
    this.cache = new DbCacheStore(() => this.d1);
    this.computer = new Computer(this.cache, workspaceZone(env.WORKSPACE_TZ));
    initVersionTables(ctx.storage.sql);
    // Rows deleted for good whose ids still have to leave other rows' relations (purgedRows; the alarm retries).
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS purge_cleanup (row_id TEXT PRIMARY KEY, db TEXT NOT NULL)');
    // Rows moved out of a database (Plan 7 Task 4b) whose id still has to leave the relation values
    // that named it when it left (`holders`, read before the move: P7-R97); retried with purge_cleanup.
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS move_cleanup (row_id TEXT PRIMARY KEY, db TEXT NOT NULL, holders TEXT NOT NULL)');
    // Duplicates made in the last hour, per person, with the D1 rows each wrote (DUPLICATES_PER_HOUR, P4-R73 I4; DUPLICATE_ROWS_PER_HOUR, P4-R83 I3).
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS duplicate_log (actor TEXT NOT NULL, at INTEGER NOT NULL, rows INTEGER NOT NULL DEFAULT 0)');
    if (!ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(duplicate_log)').toArray().some((c) => c.name === 'rows')) {
      ctx.storage.sql.exec('ALTER TABLE duplicate_log ADD COLUMN rows INTEGER NOT NULL DEFAULT 0');
    }
    // Row imports of the last hour, per person, with the D1 rows each wrote (IMPORT_ROWS_PER_HOUR).
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS import_log (actor TEXT NOT NULL, at INTEGER NOT NULL, rows INTEGER NOT NULL)');
    ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS import_log_actor_at ON import_log (actor, at)');
    // Form submissions of the last hour, per person, with the D1 rows each wrote (forms.ts, F11).
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS form_log (actor TEXT NOT NULL, at INTEGER NOT NULL, rows INTEGER NOT NULL)');
    ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS form_log_actor ON form_log (actor, at)');
    // After a deploy whose migration started the backfill again, the first wake starts it (Task 6 review m7).
    if ((env as unknown as Env).BACKFILL_AUTOSTART !== 'off') ctx.waitUntil(this.kickBackfill().catch((e) => console.error('BACKFILL_KICK_FAILED', e)));
  }

  /**
   * 429 `import_limited` once `by`'s imports of the last hour wrote importRowsPerHour D1 rows.
   * Retry-After: when enough of them have left the hour (the hourly window forms use, review M5).
   */
  private importRefusal(by: Caller): DbResult<never> | null {
    const now = Date.now();
    const log = this.ctx.storage.sql
      .exec<{ at: number; rows: number }>('SELECT at, rows FROM import_log WHERE actor = ? AND at > ? ORDER BY at', by.id, now - HOUR_MS)
      .toArray();
    const free = hourFreeAt(log, now, { rows: this.importRowsPerHour });
    if (free === null) return null;
    return { ...refuse(429, 'import_limited'), headers: { 'Retry-After': String(Math.max(1, Math.ceil((free - now) / 1000))) } };
  }

  /**
   * 429 form_rate_limited once `by` submitted FORMS_PER_MINUTE forms in a minute, FORMS_PER_HOUR in
   * an hour, or forms that wrote formRowsPerHour D1 rows in an hour (P5-R69); Retry-After: when they may again.
   */
  private formRefusal(by: Caller): DbResult<never> | null {
    const now = Date.now();
    const log = this.ctx.storage.sql
      .exec<{ at: number; rows: number }>('SELECT at, rows FROM form_log WHERE actor = ? AND at > ? ORDER BY at', by.id, now - HOUR_MS)
      .toArray();
    const free = formFreeAt(log, now, this.formRowsPerHour);
    if (free === null) return null;
    return { ...refuse(429, 'form_rate_limited'), headers: { 'Retry-After': String(Math.max(1, Math.ceil((free - now) / 1000))) } };
  }

  /** A submission was written: it counts for an hour with the D1 rows it wrote (older entries leave the table). */
  private noteForm(by: Caller, rows: number): void {
    const now = Date.now();
    this.ctx.storage.sql.exec('DELETE FROM form_log WHERE at <= ?', now - HOUR_MS);
    this.ctx.storage.sql.exec('INSERT INTO form_log (actor, at, rows) VALUES (?, ?, ?)', by.id, now, rows);
  }

  /**
   * 429 `duplicate_limited` once `by` made DUPLICATES_PER_HOUR duplicates in an hour, or their
   * duplicates of the hour wrote duplicateRowsPerHour D1 rows. Retry-After: when enough of the
   * hour's duplicates have left it.
   */
  private duplicateRefusal(by: Caller, extraRows = 0): DbResult<never> | null {
    const now = Date.now();
    const log = this.ctx.storage.sql
      .exec<{ at: number; rows: number }>('SELECT at, rows FROM duplicate_log WHERE actor = ? AND at > ? ORDER BY at', by.id, now - HOUR_MS)
      .toArray();
    // `extraRows`: D1 rows the copy is known to write beyond the hour's log (its row grants, Plan 5b Task 5).
    let rows = log.reduce((n, d) => n + d.rows, 0) + extraRows;
    if (log.length < DUPLICATES_PER_HOUR && rows < this.duplicateRowsPerHour) return null;
    // The first entry whose leaving brings both under their limits.
    let free = now + HOUR_MS;
    for (let i = 0; i < log.length; i++) {
      rows -= log[i]!.rows;
      if (log.length - i - 1 < DUPLICATES_PER_HOUR && rows < this.duplicateRowsPerHour) {
        free = log[i]!.at + HOUR_MS;
        break;
      }
    }
    const retry = Math.max(1, Math.ceil((free - now) / 1000));
    return { ...refuse(429, 'duplicate_limited', { max: DUPLICATES_PER_HOUR, rows: this.duplicateRowsPerHour }), headers: { 'Retry-After': String(retry) } };
  }

  /** A duplicate was made: it counts for an hour with the D1 rows it wrote (older entries leave the table). */
  private noteDuplicate(by: Caller, rows: number): void {
    const now = Date.now();
    this.ctx.storage.sql.exec('DELETE FROM duplicate_log WHERE at <= ?', now - HOUR_MS);
    this.ctx.storage.sql.exec('INSERT INTO duplicate_log (actor, at, rows) VALUES (?, ?, ?)', by.id, now, rows);
  }

  /** A call's context whose D1 handle adds up the rows written through it (a duplicate's budget, P4-R83 I3). */
  private countingCtx(): { ctx: RowsCtx; written: () => number } {
    const ctx = this.rowsCtx();
    const counted = countWrites(ctx.d1);
    ctx.d1 = counted.db;
    return { ctx, written: counted.written };
  }

  /**
   * After a write that committed, formulas and rollups of `ids` are recomputed; a failure (D1, the
   * subrequest budget) is a pending recompute the alarm retries (P4-R60 M2), never the caller's
   * refusal: the write stands (P4-R73 I2).
   */
  private async recomputeAfter(ctx: RowsCtx, ids: string[], by: Caller, all: boolean): Promise<void> {
    if (ids.length === 0) return;
    try {
      await reconcile(ctx, ids, by, { all });
      await this.cache.ensure(ids);
    } catch (e) {
      console.error(JSON.stringify({ event: 'DB_RECOMPUTE_PENDING', dbs: ids, error: String(e) }));
      await this.markPending(ids);
    }
  }

  /** The D1 binding, read on each use (tests swap `env` for a counting one). */
  private get d1(): D1Database {
    return (this.env as unknown as Env).DB;
  }

  /** A call's context for rows.ts and query.ts: it collects the databases the call moved, and masks write answers per writer. */
  private rowsCtx(origin?: string, raw = false): RowsCtx {
    const ctx: RowsCtx = { d1: this.d1, store: this.cache, computer: this.computer, usersAt: this.usersAt, moved: new Map(), wrote: new Set(), ...(origin ? { origin } : {}), ...(raw ? { raw } : {}) };
    ctx.present = (by, db, rows, vouched, schema, known, people) => presentRows(ctx, by, db, rows, vouched, schema, known, people);
    ctx.presentAgent = (by, db, rows, vouched, schema, known, origin, listable) => presentAgentRows(ctx, by, db, rows, vouched, schema, known, origin, listable);
    const env = this.env as unknown as Env;
    ctx.signFiles = (origin, paths) => (fileSigningKey(env, origin) === null ? Promise.resolve(null) : signFileUrls(env, origin, paths));
    return ctx;
  }

  private get liveMax(): number {
    return liveMaxMs(this.env as unknown as Env);
  }

  /** Each cached database with a formula and a relation → its formulas' result types, as one comparable text. */
  private dependantTypes(): Map<string, string> {
    const out = new Map<string, string>();
    for (const d of this.cache.all()) {
      const props = d.schema.properties;
      if (!props.some((p) => p.type === 'formula') || !props.some((p) => p.type === 'relation')) continue;
      out.set(d.id, JSON.stringify([...this.computer.formulaTypes(d.id)].sort(([a], [b]) => (a < b ? -1 : 1))));
    }
    return out;
  }

  /** Tells the open sockets of every database a call moved. */
  private announce(ctx: RowsCtx, skip: ReadonlySet<string> = new Set()): void {
    // A row write that added options changed the schema too: a `schema` notice with its schema_version.
    for (const [db, v] of ctx.moved ?? []) {
      if (skip.has(db)) continue;
      const sv = ctx.schemaMoved?.get(db);
      notify(this.ctx, db, sv === undefined ? 'changed' : 'schema', v, sv);
    }
  }

  private get timing() {
    return roomTiming(this.env as unknown as Env);
  }

  /** A write changed these databases' stored values or schema (`ctx.wrote` and `more`): their versions are due (P4-R44). */
  private async noteWrites(ctx: RowsCtx, by: { id: string }, more: string[] = []): Promise<void> {
    const ids = new Set([...(ctx.wrote ?? []), ...more]);
    if (ids.size === 0) return;
    noteDue(this.ctx.storage.sql, ids, by.id, Date.now());
    await this.schedule();
  }

  /**
   * Sets the alarm to the earliest of the next live socket expiry, the next pending retry, the next
   * relation-cleanup retry, the next backfill step and the next due version (none: no alarm). The
   * DO's only alarm (F18): nothing else calls setAlarm.
   */
  private schedule(): Promise<void> {
    // One at a time: the alarm handler calls this after its lock, so without the queue its read of
    // the inputs could predate a locked writer's (a failed cleanup's retry time) while its write
    // lands after that writer's setAlarm, deleting it. Queued, the last call always reads after the
    // last write of an input (every writer calls schedule() after writing).
    const run = this.scheduling.then(() => this.scheduleNow());
    this.scheduling = run.catch(() => undefined);
    return run;
  }

  private scheduling: Promise<unknown> = Promise.resolve();

  private async scheduleNow(): Promise<void> {
    const times = [
      nextExpiry(this.ctx, this.liveMax),
      (await this.ctx.storage.get<number>(PENDING_AT_KEY)) ?? null,
      (await this.ctx.storage.get<number>(CLEANUP_AT_KEY)) ?? null,
      (await this.ctx.storage.get<number>(BACKFILL_AT_KEY)) ?? null,
      nextSnapshotAt(this.ctx.storage.sql, this.timing),
    ].filter((t): t is number => t !== null);
    const current = await this.ctx.storage.getAlarm();
    if (times.length === 0) {
      if (current !== null) await this.ctx.storage.deleteAlarm();
      return;
    }
    const at = Math.min(...times);
    if (current !== at) await this.ctx.storage.setAlarm(at);
  }

  /** GET /api/databases/:id/live after the Worker's checks (live.ts): a hibernating socket tagged with the database. */
  async fetch(request: Request): Promise<Response> {
    const res = acceptLive(this.ctx, request, Date.now());
    if (res.status === 101) await this.schedule();
    return res;
  }

  /** Clients send nothing the DO reads. */
  webSocketMessage(): void {}

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed (or a code that cannot be sent back, such as 1005).
    }
  }

  /**
   * Runs `fn` after every call queued before it; a failure does not stop the calls after it. Each
   * call starts with a fresh formula budget (FORMULA_CALL_STEPS across all its rows, P4-R83).
   */
  /**
   * `lock` for a call that names pages by id (`ids`: the database, row or page it is about): a token
   * caller (`noTemplatesFor`, P7-R88) naming a template or anything under one gets 404
   * page_not_found, as for a missing page, before the call runs. Known from the cache for its
   * databases and rows; any other id is asked in one D1 call (none for a session).
   */
  private async lockFor<T>(by: Caller, ids: (string | undefined)[], fn: () => Promise<DbResult<T>>): Promise<DbResult<T>> {
    if (noTemplatesFor(by)) {
      const ask: string[] = [];
      for (const id of ids) {
        if (typeof id !== 'string' || !UUID.test(id)) continue;
        const db = this.cache.get(id);
        if (db) {
          if (db.page.under_template) return refuse(404, 'page_not_found');
          continue;
        }
        const found = this.cache.findRow(id);
        if (found) {
          if (found.row.template || found.db.page.under_template) return refuse(404, 'page_not_found');
          continue;
        }
        ask.push(id);
      }
      if (ask.length > 0) {
        const hit = await this.d1
          .prepare(`SELECT 1 AS t FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1)) AND NOT ${templateFreeSql('p')} LIMIT 1`)
          .bind(JSON.stringify(ask))
          .first<{ t: number }>();
        if (hit) return refuse(404, 'page_not_found');
      }
    }
    return this.lock(fn);
  }

  /** Calls running inside `lock` right now (0 or 1; tests check that SQL tables are built outside it, N7). */
  locked = 0;

  private lock<T>(fn: () => Promise<T>): Promise<T> {
    const call = async () => {
      this.computer.beginCall(this.callSteps);
      this.locked++;
      try {
        return await fn();
      } finally {
        this.locked--;
      }
    };
    const run = this.chain.then(call, call);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Brings these databases' cache entries up to date (cache.ts `ensure`); the memory budget is kept afterwards. */
  ensure(dbIds: string[]): Promise<Ensured> {
    return this.lock(async () => {
      const out = await this.cache.ensure(dbIds);
      this.cache.trim(new Set(dbIds));
      return out;
    });
  }

  /**
   * PATCH /api/databases/:id/schema: up to 20 schema operations, all or none (schema-ops.ts); formulas and rollups follow.
   * `ifVersion`: the databases.schema_version the edit was built on; another answers 409 schema_conflict (P4-R81, P4-R82).
   */
  updateSchema(by: Caller, dbId: string, ops: unknown, ifVersion?: number): Promise<DbResult<{ schema: Schema; views: View[]; version: number; schema_version: number }>> {
    return this.lockFor(by, [dbId], async () => {
      let written: { id: string; schema: Schema; schema_version?: number; views_version?: number }[] = [];
      // A formula or rollup a change_type converts is read as the actor reads it (P4-R68); that
      // read's catch-up shares the call's context, so what it moved is announced too.
      const ctx = this.rowsCtx();
      const view = actorView(ctx, by, dbId);
      // The formula result types of databases whose formulas may read another one (a formula and a
      // relation), before the ops: a dependant is told only when its types change (P5-R79, review N5).
      const typesBefore = this.dependantTypes();
      // Grants the ops make charge the person's hour budget of copy rows (P5b-R42), logged once written.
      const grant: { budget: GrantBudget; rows?: number } = { budget: (extra) => this.duplicateRefusal(by, extra) };
      const r = await updateSchema(this.d1, this.cache, by, dbId, ops, (w) => (written = w), view, ifVersion, this.computer.tz, grant);
      if (r.ok && grant.rows) this.noteDuplicate(by, grant.rows);
      if (!r.ok || written.length === 0) {
        this.announce(ctx);
        return r;
      }
      await this.noteWrites(ctx, by, written.map((w) => w.id));
      await this.rearmPending();
      const ids = written.map((w) => w.id);
      try {
        await reconcile(ctx, ids, by, { all: true });
      } catch (e) {
        // The schema is written; its formulas and rollups are recomputed by the alarm (P4-R60 M2).
        console.error(JSON.stringify({ event: 'DB_RECOMPUTE_PENDING', dbs: ids, error: String(e) }));
        await this.markPending(ids);
      }
      this.cache.trim(this.cache.component(ids));
      // Every written schema is a `schema` notice (its version after the recompute); other databases the recompute moved, `changed`.
      for (const w of written) {
        const v = this.cache.get(w.id)?.version ?? ctx.moved?.get(w.id) ?? (w.id === dbId ? r.value.version : undefined);
        if (v !== undefined) notify(this.ctx, w.id, 'schema', v, w.schema_version);
        // A set the op pruned moved views_version: its view notice too (review M2).
        if (w.views_version !== undefined) notify(this.ctx, w.id, 'views', w.views_version);
      }
      // Databases whose formulas read a written one through a relation are typed from its schema
      // (GET /api/databases/:id `formula_types`): their readers read them again (Task 13 review M9),
      // only when a type changed, so a schema op that changes no type tells nobody else (P5-R79, N5).
      const writtenIds = new Set(ids);
      for (const [id, before] of this.dependantTypes()) {
        const d = this.cache.get(id);
        if (!d || writtenIds.has(id) || !d.schema.properties.some((p) => p.type === 'relation' && writtenIds.has(p.config.target))) continue;
        if (typesBefore.get(id) !== before) notify(this.ctx, id, 'schema', d.version);
      }
      this.announce(ctx, new Set(ids));
      const v = this.cache.get(dbId)?.version;
      return v !== undefined && v > r.value.version ? { ok: true, value: { ...r.value, version: v } } : r;
    });
  }

  /**
   * PATCH /api/databases/:id/views and PATCH /api/linked-views/:id (views.ts): up to 20 view ops on
   * a database's set (`edit`, unlocked) or a linked block's (`edit` on the host, `view` on the
   * database). Moves only views_version (a link: its own version), logs one 'schema' change, no
   * meta.seq (F7); the database's sockets get `{"t":"views","db","v"}`, a link's write with the
   * database's unchanged views_version (F8). Answers `{ views, views_version }` / `{ views, version }`.
   */
  updateViews(by: Caller, target: ViewsTarget, ops: unknown): Promise<DbResult<string>> {
    return this.lockFor(by, ['db' in target ? target.db : undefined], async () => {
      const r = await updateViews(this.d1, this.cache, by, target, ops);
      if (!r.ok) return r;
      notify(this.ctx, r.value.db, 'views', r.value.views_version);
      return ok(r.value.text);
    });
  }

  /**
   * A database's description (P7-R78, P7-R92 F3/F6; description.ts): merged against the value
   * stored now, under the lock, so a hidden reference written meanwhile is never dropped. A change
   * moves schema_version and the database's sockets get `{"t":"schema",…}`, as a schema op's do.
   */
  describe(by: Caller, dbId: string, input: DescribeInput): Promise<DbResult<DescribeAnswer>> {
    return this.lockFor(by, [dbId], async () => {
      const r = await describeDatabase(this.d1, by, dbId, input);
      if (r.ok && r.value.changed) notify(this.ctx, dbId, 'schema', this.cache.get(dbId)?.version ?? 0, r.value.schema_version);
      return r;
    });
  }

  /**
   * PATCH /api/databases/:id/layout (layout.ts): the row page layout (`edit`, unlocked). As a view
   * write: only views_version moves, one 'schema' change, no meta.seq (F7); the cache holds the new
   * layout, so the next row page reads it without a fresh load (F18); the database's sockets get
   * `{"t":"views","db","v"}`. Answers `{ layout, views_version }`.
   */
  setLayout(by: Caller, dbId: string, layout: unknown): Promise<DbResult<string>> {
    return this.lockFor(by, [dbId], async () => {
      const r = await setLayout(this.d1, this.cache, by, dbId, layout);
      if (!r.ok) return r;
      notify(this.ctx, dbId, 'views', r.value.views_version);
      return ok(r.value.text);
    });
  }

  /** POST /api/linked-views (views.ts): the link of a database block, idempotent on (host, block). Answers `{ link }`. */
  createLinkedView(by: Caller, input: NewLink): Promise<DbResult<string>> {
    return this.lockFor(by, [input.host, input.database], () => createLinkedView(this.d1, by, input, this.cache));
  }

  /** DELETE /api/linked-views/:id (views.ts): a linked view block deleted in the editor soft-deletes its own row (F15, P5-R77). */
  deleteLinkedView(by: Caller, linkId: string, at: { block: string; host: string }): Promise<DbResult<string>> {
    return this.lock(() => deleteLinkedView(this.d1, by, linkId, at, this.cache));
  }

  /**
   * POST /api/databases/:id/placement (placement.ts): an inline database becomes a full page or
   * back; its ref block in the parent's body changes type through the parent's room.
   */
  inline(by: Caller, dbId: string, inline: boolean): Promise<DbResult<{ inline: boolean }>> {
    return this.lockFor(by, [dbId], () => placeDatabase(this.env as unknown as Env, this.d1, by, dbId, inline, this.cache));
  }

  /**
   * POST /api/databases/:id/rows/import (import-rows.ts): up to 200 rows at the end of the database
   * (createRows' value path, one insert), counted against the person's hourly rows-written budget.
   * `input`: Plan 5's rows, or a CSV's text cells `{ columns, cells }` (Plan 6 Task 10, ImportRowsInput).
   */
  importRows(by: Caller, dbId: string, input: unknown): Promise<DbResult<string>> {
    return this.lockFor(by, [dbId], async () => {
      const limited = this.importRefusal(by);
      if (limited) return limited;
      const { ctx, written } = this.countingCtx();
      const r = await importRows(ctx, by, dbId, input);
      if (r.ok) {
        const now = Date.now();
        this.ctx.storage.sql.exec('DELETE FROM import_log WHERE at <= ?', now - HOUR_MS);
        this.ctx.storage.sql.exec('INSERT INTO import_log (actor, at, rows) VALUES (?, ?, ?)', by.id, now, written());
      }
      this.cache.trim(this.cache.component([dbId]));
      this.announce(ctx);
      await this.noteWrites(ctx, by);
      return r;
    });
  }

  /** Databases whose recompute after a schema change failed: kept in the DO's storage and retried by the alarm. */
  private async markPending(ids: string[]): Promise<void> {
    const pending = new Set((await this.ctx.storage.get<string[]>(PENDING_KEY)) ?? []);
    for (const id of ids) pending.add(id);
    await this.ctx.storage.put(PENDING_KEY, [...pending]);
    await this.ctx.storage.put(PENDING_TRIES_KEY, 0);
    await this.ctx.storage.put(PENDING_AT_KEY, Date.now() + RETRY_FIRST_MS);
    await this.schedule();
  }

  /** A schema change retries recomputes the alarm gave up on (their tries start again). */
  private async rearmPending(): Promise<void> {
    const pending = (await this.ctx.storage.get<string[]>(PENDING_KEY)) ?? [];
    const tries = (await this.ctx.storage.get<number>(PENDING_TRIES_KEY)) ?? 0;
    if (pending.length === 0 || tries < RETRY_MAX_TRIES) return;
    await this.ctx.storage.put(PENDING_TRIES_KEY, 0);
    await this.ctx.storage.put(PENDING_AT_KEY, Date.now() + RETRY_FIRST_MS);
    await this.schedule();
  }

  /**
   * Runs every job that is due (F18): closes live sockets older than DB_LIVE_MAX_MS (code 4000),
   * writes due versions, retries a failed relation cleanup, runs a search backfill step, then retries the pending recomputes
   * (every row of those databases) once their retry is due (an alarm for a socket leaves it); on
   * failure again later, the wait doubling up to 15 minutes, at most RETRY_MAX_TRIES times. Then it
   * logs once and stops; the recompute stays pending (the next schema change retries it, a fresh
   * load reconciles the rows). The next alarm is the earliest of what is left.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    expireLive(this.ctx, now, this.liveMax);
    // The owner's maintenance (P8-R105): due versions, the relation cleanup, the backfill and the
    // recomputes all write D1 from this cache, which a restore made stale; they wait (one meta read),
    // the alarm looking again in MAINTENANCE_RETRY_MS. The reset's resetAfterRewind clears the cache first.
    if (await isMaintenance({ DB: this.d1, RESTORE_MODE: (this.env as unknown as Env).RESTORE_MODE })) {
      await this.ctx.storage.setAlarm(now + MAINTENANCE_RETRY_MS);
      return;
    }
    const ctx = this.rowsCtx();
    await this.lock(async () => {
      await this.snapshotsDue(ctx, now);
      // A relation cleanup after a purge that failed, once its retry is due (never before its time).
      const cleanupAt = (await this.ctx.storage.get<number>(CLEANUP_AT_KEY)) ?? null;
      if (cleanupAt !== null && cleanupAt <= now) await this.runCleanup();
      // A search backfill step, once due (F18).
      const backfillAt = (await this.ctx.storage.get<number>(BACKFILL_AT_KEY)) ?? null;
      if (backfillAt !== null && backfillAt <= now) await this.backfillStep();
      // The catch-up may have read databases no call uses now: the memory budget holds (P4-R73 M9).
      this.cache.trim(new Set());
      const pending = (await this.ctx.storage.get<string[]>(PENDING_KEY)) ?? [];
      if (pending.length === 0) return;
      // Never before its time (P4-R62 M3): an alarm for a socket, closed meanwhile or not, leaves the backoff alone.
      const due = (await this.ctx.storage.get<number>(PENDING_AT_KEY)) ?? null;
      if (due === null || due > now) return;
      try {
        await reconcile(ctx, pending, { id: 'system' }, { all: true });
        await this.ctx.storage.delete([PENDING_KEY, PENDING_TRIES_KEY, PENDING_AT_KEY]);
      } catch (e) {
        const tries = ((await this.ctx.storage.get<number>(PENDING_TRIES_KEY)) ?? 0) + 1;
        await this.ctx.storage.put(PENDING_TRIES_KEY, tries);
        if (tries >= RETRY_MAX_TRIES) {
          console.error(JSON.stringify({ event: 'DB_RECOMPUTE_GAVE_UP', dbs: pending, tries, error: String(e) }));
          await this.ctx.storage.delete(PENDING_AT_KEY);
          return;
        }
        console.error(JSON.stringify({ event: 'DB_RECOMPUTE_RETRY', dbs: pending, tries, error: String(e) }));
        await this.ctx.storage.put(PENDING_AT_KEY, Date.now() + Math.min(RETRY_FIRST_MS * 2 ** tries, RETRY_MAX_MS));
      }
    });
    this.announce(ctx);
    await this.schedule();
  }

  /**
   * The daily cron's call (P6-R63): while a pass of the backfill (the search pass's `meta.backfill`,
   * the block_index pass's `meta.block_index_backfill`, Plan 7 Task 5) is not 'done', the next step
   * is due now and its failed tries start from zero (a job that gave up resumes). One D1 read.
   */
  startBackfill(): Promise<{ started: boolean }> {
    return this.lock(() => this.startBackfillLocked());
  }

  /** `startBackfill`'s body, for callers already inside the lock. */
  private async startBackfillLocked(): Promise<{ started: boolean }> {
    // The two passes' watermarks, and whether a database waits for its place (the parent_block pass, Task 9c): one D1 read.
    const states = await this.d1.prepare(`SELECT value FROM meta WHERE key IN ('backfill', 'block_index_backfill') UNION ALL SELECT CASE WHEN ${UNPLACED_SQL} THEN 'due' ELSE 'done' END`).all<{ value: string }>();
    if (states.results.every((r) => r.value === 'done')) return { started: false };
    await this.ctx.storage.delete(BACKFILL_TRIES_KEY);
    await this.ctx.storage.put(BACKFILL_AT_KEY, Date.now());
    await this.schedule();
    return { started: true };
  }

  /**
   * Starts the backfill once per BACKFILL_KICK (the migration that last reset it): a DO storage read
   * on every wake, a D1 read and the schedule only the first time after such a deploy, so baseline
   * backlinks do not wait up to a day for the cron. Public for tests (worker tests turn the automatic
   * call off, BACKFILL_AUTOSTART).
   */
  async kickBackfill(): Promise<{ started: boolean } | null> {
    if ((await this.ctx.storage.get<string>(BACKFILL_KICK_KEY)) === BACKFILL_KICK) return null;
    const out = await this.startBackfill();
    await this.ctx.storage.put(BACKFILL_KICK_KEY, BACKFILL_KICK);
    return out;
  }

  /**
   * One step of the search backfill (backfill.ts, F17), as the alarm runs it: `done` once
   * `meta.backfill` says so. Public for tests and for a manual run.
   */
  backfill(): Promise<{ done: boolean }> {
    return this.lock(() => this.backfillStep());
  }

  /**
   * A backfill step inside the lock; the next one is due BACKFILL_STEP_MS later, none once done.
   * The search pass while it is not done, then the block_index pass (Plan 7 Task 5, its own
   * watermark), then the parent_block pass: all three within BLOCK_INDEX_DAY_CONTAINERS units a UTC
   * day, with the rooms' baselines (P7-R113); past it, they wait for the next daily cron. A step is
   * one pass's batch, two only in the step where the search pass ends. A failure
   * is retried with the pending recompute's backoff, at most RETRY_MAX_TRIES times in a row; the
   * next daily cron starts it again.
   */
  private async backfillStep(): Promise<{ done: boolean }> {
    let done = false;
    try {
      // The search pass (Plan 6), on the same daily budget as the index passes (P7-R113).
      const search = await runBackfillStep(this.d1, this.backfillBatchBytes, this.blockIndexDayContainers);
      // Once the search pass is done, the block_index pass's step (one read when it is done too),
      // within its daily budget of rows written; past it, the next daily cron resumes it.
      let paused = search.paused === true;
      if (search.done) {
        // Within the day's budget of index rows, shared with the page rooms (P7-R98 F7): a step that stops short waits for the next daily cron.
        const step = await blockIndexStep(this.d1, this.backfillBatchBytes, this.blockIndexDayContainers);
        paused = step.paused === true;
        // Then the parent_block pass (Task 9c), on the same budget, until no database waits for its place.
        if (step.done) {
          const placing = await parentBlockStep(this.d1, this.backfillBatchBytes, this.blockIndexDayContainers);
          done = placing.done;
          paused = placing.paused === true;
        }
      }
      await this.ctx.storage.delete(BACKFILL_TRIES_KEY);
      if (done || paused) await this.ctx.storage.delete(BACKFILL_AT_KEY);
      else await this.ctx.storage.put(BACKFILL_AT_KEY, Date.now() + this.backfillStepMs);
    } catch (e) {
      const tries = ((await this.ctx.storage.get<number>(BACKFILL_TRIES_KEY)) ?? 0) + 1;
      await this.ctx.storage.put(BACKFILL_TRIES_KEY, tries);
      if (tries >= RETRY_MAX_TRIES) {
        console.error(JSON.stringify({ event: 'BACKFILL_GAVE_UP', tries, error: String(e) }));
        await this.ctx.storage.delete([BACKFILL_AT_KEY, BACKFILL_TRIES_KEY]);
      } else {
        console.error(JSON.stringify({ event: 'BACKFILL_RETRY', tries, error: String(e) }));
        await this.ctx.storage.put(BACKFILL_AT_KEY, Date.now() + Math.min(RETRY_FIRST_MS * 2 ** tries, RETRY_MAX_MS));
      }
    }
    await this.schedule();
    return { done };
  }

  /** Writes the versions due at `now` (versions.ts); a failure leaves them due (the next alarm tries again). */
  private async snapshotsDue(ctx: RowsCtx, now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const due = dueAt(sql, now, this.timing);
    if (due.length === 0) return;
    try {
      const done = await writeSnapshots(ctx, sql, due, now, this.snapshotMaxBytes);
      for (const [id, v] of done) markSnapshotted(sql, id, v);
    } catch (e) {
      console.error(JSON.stringify({ event: 'DB_SNAPSHOT_FAILED', dbs: due.map((d) => d.id), error: String(e) }));
      // Retried one idle time later.
      for (const d of due) sql.exec('UPDATE snapshot_due SET last_at = ?2, first_at = MIN(first_at, ?2) WHERE db_id = ?1', d.id, now);
    }
  }

  /**
   * GET /api/pages/:id/history/:vid of a database (versions.ts `versionPreview`; `edit`): the
   * version's schema, views and the row titles the reader can see.
   */
  versionPreview(by: Caller, dbId: string, vid: string): Promise<DbResult<string>> {
    return this.lockFor(by, [dbId], () => versionPreview(this.rowsCtx(), by, dbId, vid));
  }

  /**
   * POST /api/pages/:id/history/:vid/restore of a database (versions.ts `restoreDatabase`; the
   * Worker checked the lock and the hourly limit): counts of rows restored, trashed, re-created and skipped.
   */
  restore(by: Caller, dbId: string, versionId: string): Promise<DbResult<RestoreCounts>> {
    return this.lockFor(by, [dbId], async () => {
      const ctx = this.rowsCtx();
      const sql = this.ctx.storage.sql;
      const keepCurrent = async (db: DbCache) => {
        if (lastSnapshotVersion(sql, db.id) === db.version) return null;
        const gz = await gzipText(snapshotJson({ ...db, rows: db.rows.values() }));
        if (gz.byteLength > this.snapshotMaxBytes) {
          console.warn('DB_SNAPSHOT_TOO_LARGE', db.id, db.rows.size);
          return null;
        }
        const due = dueAt(sql, Number.MAX_SAFE_INTEGER, this.timing).find((d) => d.id === db.id);
        const at = Date.now();
        await historyInsert(this.d1, db.id, at, due?.actors.length ? due.actors : [by.id], gz).run();
        markSnapshotted(sql, db.id, db.version);
        return at;
      };
      let out;
      try {
        out = await restoreDatabase(ctx, { env: this.env as unknown as Env, sql, keepCurrent }, by, dbId, versionId);
      } catch (e) {
        console.error(JSON.stringify({ event: 'DB_RESTORE_FAILED', db: dbId, error: String(e) }));
        throw e;
      }
      if (!out.ok) return out;
      const { recompute, ...counts } = out.value;
      // Written (with its `restore` history row): formulas and rollups follow, a failure is pending (P4-R73 I2).
      await this.recomputeAfter(ctx, [dbId], by, true);
      if (recompute.length > 1) await this.cache.ensure(recompute).catch(() => undefined);
      await this.noteWrites(ctx, by);
      await this.rearmPending();
      // The restored schema's schema_version (the 0018 trigger moved it when the schema changed).
      const vs = await this.d1.prepare('SELECT schema_version, views_version FROM databases WHERE page_id = ?1').bind(dbId).first<{ schema_version: number; views_version: number }>().catch(() => null);
      notify(this.ctx, dbId, 'schema', this.cache.get(dbId)?.version ?? ctx.moved?.get(dbId) ?? 0, vs?.schema_version ?? undefined);
      // A restore writes the version's views (views_version moves when they differ, review M2).
      if (vs) {
        const cached = this.cache.get(dbId);
        if (cached) cached.views_version = vs.views_version;
        notify(this.ctx, dbId, 'views', vs.views_version);
      }
      this.announce(ctx, new Set([dbId]));
      this.cache.trim(this.cache.component([dbId]));
      await this.schedule();
      return ok(counts);
    });
  }

  /**
   * POST /api/pages/:id/duplicate and POST /api/databases/:id/duplicate (pages/duplicate.ts): a copy
   * of a page or a database with what is under it, right after the original; a row duplicates as a
   * row (`duplicateRow`). Answers `{ page }` and, for the Worker, where the copy is.
   */
  duplicatePages(by: Caller, rootId: string, opts: { title?: string; after?: string | null; database?: boolean } = {}): Promise<DbResult<string>> {
    return this.lockFor(by, [rootId], async () => {
      const limited = this.duplicateRefusal(by);
      if (limited) return limited;
      const { ctx, written } = this.countingCtx();
      const stats: DuplicateStats = { bodiesRead: [] };
      this.lastDuplicate = stats;
      const r = await copyPages(ctx, this.env as unknown as Env, by, rootId, { ...opts, limits: this.duplicateLimits, stats, budget: (extra) => this.duplicateRefusal(by, extra) });
      if ('row' in r) {
        const out = await duplicateRow(ctx, this.env as unknown as Env, by, rootId, { limits: this.duplicateLimits, stats, budget: (extra) => this.duplicateRefusal(by, extra) });
        // Inline databases copied with the rows: their formulas and rollups follow (P6-R65 I5).
        if (out.ok) await this.recomputeAfter(ctx, out.value.databases, by, true);
        if (out.ok) this.noteDuplicate(by, (stats.rowsWritten = written()));
        await this.afterWrite(ctx, by, out.ok ? out.value.databases : []);
        return out.ok ? ok(`{"page":${out.value.page},"parent":${JSON.stringify({ kind: 'database', id: out.value.db })}${incomplete(out.value.incomplete)}}`) : out;
      }
      if (!r.ok) return r;
      await this.recomputeAfter(ctx, r.value.databases, by, true);
      this.noteDuplicate(by, (stats.rowsWritten = written()));
      await this.afterWrite(ctx, by, r.value.databases);
      return ok(`{"page":${r.value.page},"parent":${JSON.stringify(r.value.parent)}${r.value.inline ? ',"inline":true' : ''}${incomplete(r.value.incomplete)}}`);
    });
  }

  /** POST /api/databases/:id/rows/:rowId/duplicate (duplicate.ts `duplicateRow`): the row and its sub-items. */
  duplicateRow(by: Caller, dbId: string, rowId: string): Promise<DbResult<string>> {
    return this.lockFor(by, [dbId, rowId], async () => {
      const limited = this.duplicateRefusal(by);
      if (limited) return limited;
      const { ctx, written } = this.countingCtx();
      const stats: DuplicateStats = { bodiesRead: [] };
      this.lastDuplicate = stats;
      const r = await duplicateRow(ctx, this.env as unknown as Env, by, rowId, { dbId, limits: this.duplicateLimits, stats, budget: (extra) => this.duplicateRefusal(by, extra) });
      if (r.ok) await this.recomputeAfter(ctx, r.value.databases, by, true);
      if (r.ok) this.noteDuplicate(by, (stats.rowsWritten = written()));
      await this.afterWrite(ctx, by, r.ok ? r.value.databases : []);
      return r.ok ? ok(`{"page":${r.value.page}${incomplete(r.value.incomplete)}}`) : r;
    });
  }

  // --- templates (templates.ts, Plan 6 Task 8) --------------------------------------------------------

  /** The duplicate limits and budget a template's copy runs under (F12): its refusal is asked only when the copy has sub-pages or files. */
  private copyOpts(by: Caller) {
    const stats: DuplicateStats = { bodiesRead: [] };
    this.lastDuplicate = stats;
    return { limits: this.duplicateLimits, stats, budget: (extra = 0) => this.duplicateRefusal(by, extra) };
  }

  /** GET /api/databases/:id/templates: the database's templates and its default (`view`). */
  listTemplates(by: Caller, dbId: string): Promise<DbResult<string>> {
    return this.lockFor(by, [dbId], async () => {
      const r = await listTemplates(this.rowsCtx(), by, dbId);
      this.cache.trim(this.cache.component([dbId]));
      return r;
    });
  }

  /** POST /api/databases/:id/templates { title?, from? } (`edit`): a new template, or a copy of one; a copy with sub-pages or files counts as a duplicate. */
  createTemplate(by: Caller, dbId: string, input: unknown): Promise<DbResult<string>> {
    return this.lockFor(by, [dbId], async () => {
      const { ctx, written } = this.countingCtx();
      const opts = this.copyOpts(by);
      const r = await createTemplate(ctx, this.env as unknown as Env, by, dbId, input, opts);
      if (r.ok) await this.recomputeAfter(ctx, r.value.databases, by, true);
      if (r.ok && r.value.counted) this.noteDuplicate(by, (opts.stats.rowsWritten = written()));
      await this.afterWrite(ctx, by, r.ok ? r.value.databases : []);
      return r.ok ? ok(r.value.text) : r;
    });
  }

  /** PUT /api/databases/:id/default-template { template, view? } (`edit`): the database's default, or one view's (a partial view update, F43). */
  setDefaultTemplate(by: Caller, dbId: string, input: unknown): Promise<DbResult<string>> {
    return this.lockFor(by, [dbId], async () => {
      const ctx = this.rowsCtx();
      let views: number | null = null;
      const r = await setDefaultTemplate(ctx, by, dbId, input, async (ops) => {
        const v = await updateViews(this.d1, this.cache, by, { db: dbId }, ops);
        if (!v.ok) return v;
        views = v.value.views_version;
        return ok(v.value.text);
      });
      if (r.ok && views !== null) notify(this.ctx, dbId, 'views', views);
      return r;
    });
  }

  /**
   * POST /api/databases/:id/rows/from-template (`edit_content`): one row made from a template (the
   * view's default, else the database's, unless named or 'none'). A use that copies sub-pages or
   * files counts as one duplicate and its rows go to the hourly rows budget (F12); else none.
   */
  createFromTemplate(by: Caller, dbId: string, input: unknown): Promise<DbResult<string>> {
    return this.lockFor(by, [dbId], async () => {
      const { ctx, written } = this.countingCtx();
      const opts = this.copyOpts(by);
      const r = await createFromTemplate(ctx, this.env as unknown as Env, by, dbId, input, opts);
      // Inline databases copied with the template's sub-pages: their formulas follow (P6-R65 I5).
      if (r.ok) await this.recomputeAfter(ctx, r.value.databases, by, true);
      if (r.ok && r.value.counted) this.noteDuplicate(by, (opts.stats.rowsWritten = written()));
      this.cache.trim(this.cache.component([dbId]));
      this.announce(ctx);
      await this.noteWrites(ctx, by, r.ok ? r.value.databases : []);
      return r.ok ? ok(r.value.text) : r;
    });
  }

  /** POST /api/pages/:id/apply-template { template, tz } (`edit_content` on an empty row): the template's values, body, sub-pages and files. */
  applyTemplate(by: Caller, rowId: string, input: unknown): Promise<DbResult<string>> {
    return this.lockFor(by, [rowId], async () => {
      const { ctx, written } = this.countingCtx();
      const opts = this.copyOpts(by);
      const r = await applyTemplate(ctx, this.env as unknown as Env, by, rowId, input, opts);
      if (r.ok) await this.recomputeAfter(ctx, r.value.databases, by, true);
      if (r.ok && r.value.counted) this.noteDuplicate(by, (opts.stats.rowsWritten = written()));
      await this.afterWrite(ctx, by, r.ok ? r.value.databases : []);
      return r.ok ? ok(r.value.text) : r;
    });
  }

  /** DELETE /api/pages/:id of a row (duplicate.ts `trashRow`): with its sub-items. */
  trashRow(by: Caller, rowId: string): Promise<DbResult<{ ok: true }>> {
    return this.lockFor(by, [rowId], async () => {
      const ctx = this.rowsCtx();
      const r = await trashRow(ctx, by, rowId);
      if (!r.ok) return r;
      await this.afterBypass(ctx, by, r.value.db);
      return ok({ ok: true as const });
    });
  }

  /** POST /api/pages/:id/restore of a row (duplicate.ts `restoreRow`): with the sub-items trashed with it. */
  restoreRow(by: Caller, rowId: string): Promise<DbResult<{ ok: true }>> {
    return this.lockFor(by, [rowId], async () => {
      const ctx = this.rowsCtx();
      const r = await restoreRow(ctx, by, rowId);
      if (!r.ok) return r;
      if (r.value) await this.afterBypass(ctx, by, r.value.db);
      return ok({ ok: true as const });
    });
  }

  /**
   * POST /api/pages/:id/move into or out of a database (page-rows.ts, Plan 7 Task 4b): a page that
   * becomes a row of `hint.into`, a row of `hint.out` that becomes a page (or a row of `hint.into`).
   * After the write: a row that left is dropped from the cache and its id leaves every relation
   * value that named it (the purge cleanup: `purge_cleanup`, retried by the alarm on failure, written
   * as the system, PR8-R2); then both databases are recomputed, noted for their versions and announced.
   */
  movePage(by: Mover, id: string, body: Record<string, unknown>, hint: { into: string | null; out: string | null }): Promise<DbResult<MovedRows>> {
    return this.lock(async () => {
      const ctx = this.rowsCtx();
      // The rows naming the row that leaves, read before the move inside the lock (nothing can link
      // it meanwhile): the cleanup and any retry of it touch only them (P7-R97).
      const holders = hint.out && UUID.test(id) && UUID.test(hint.out) ? await relationHolders(ctx, { id, db: hint.out }) : [];
      const r = await movePageRows(ctx, by, id, body, hint);
      if (!r.ok) return r;
      const caller: Caller = by.connection ? { id: by.id, role: by.role, connection: { id: by.connection.id } } : { id: by.id, role: by.role };
      if (hint.out) {
        const left = this.cache.get(hint.out);
        if (left) this.cache.dropRow(left, id);
        this.ctx.storage.sql.exec('INSERT OR REPLACE INTO move_cleanup (row_id, db, holders) VALUES (?, ?, ?)', id, hint.out, JSON.stringify(holders));
        await this.ctx.storage.delete([CLEANUP_TRIES_KEY, CLEANUP_AT_KEY]);
        await this.runCleanup();
        await this.afterBypass(ctx, caller, hint.out);
      }
      if (hint.into) await this.afterBypass(ctx, caller, hint.into);
      return r;
    });
  }

  /** After a DO write: its databases' versions are due, their sockets hear of it, the cache keeps its budget. */
  private async afterWrite(ctx: RowsCtx, by: { id: string }, more: string[] = []): Promise<void> {
    await this.noteWrites(ctx, by, more);
    this.announce(ctx);
    const ids = [...(ctx.moved?.keys() ?? []), ...more];
    if (ids.length) this.cache.trim(this.cache.component(ids));
  }

  /** After a write whose rows' columns the 0018 triggers stamped (a trash or restore): as `touched`. */
  private async afterBypass(ctx: RowsCtx, by: Caller, dbId: string): Promise<void> {
    await this.recomputeAfter(ctx, [dbId], by, false);
    await this.noteWrites(ctx, by, [dbId]);
    this.announce(ctx);
    if (!ctx.moved?.has(dbId) && this.ctx.getWebSockets(dbId).length > 0) {
      await this.cache.ensure([dbId]);
      const v = this.cache.get(dbId)?.version;
      if (v !== undefined) notify(this.ctx, dbId, 'changed', v);
    }
    this.cache.trim(this.cache.component([dbId]));
  }

  /**
   * POST /api/databases/:id/query (query.ts): the rows the reader can see, filtered, sorted,
   * grouped and paged. `access.level`: the reader's level on the database (the Worker checked it).
   * With `format: 'notion'` (POST /v1/data_sources/:id/query, Plan 7 Task 3): Notion's list of page
   * objects, flat, with a keyset cursor (query.ts `notionList`).
   */
  query(by: Caller, dbId: string, input: unknown, access: { level: Level }, origin?: string): Promise<DbResult<string>> {
    return this.lockFor(by, [dbId], async () => {
      const ctx = this.rowsCtx(origin);
      const r = await queryRows(ctx, by, dbId, input, access);
      this.cache.trim(this.cache.component([dbId]));
      this.announce(ctx);
      return r;
    });
  }

  /** Keys of the SQL tables sent to the callers' runners (sql.ts: the next call sends the key only). */
  readonly sqlSent = new SentKeys();
  /** Called as each SQL table is built (tests: never inside `lock`, N7). */
  onSqlBuild?: () => void;

  /**
   * MCP `query` mode `sql` (sql.ts, Plan 7 Task 8, P7-R32/F25; review round 1, P7-R96): `query` with
   * `params` over the tables of `dsIds` (database ids; at most SQL_MAX_SOURCES), each holding
   * exactly the rows and values a query of it gives `by`. `access.levels[i]`: the caller's level on
   * `dsIds[i]`, from the Worker's access read (as `query` takes it). Inside `lock` (`lockFor`: a
   * token caller finds no template content) only the snapshots are taken (query.ts `sqlSnapshot`);
   * the tables are built, and the caller's SqlRunner runs the statement, after it, so neither a
   * build nor a slow query holds the database writes up. Answers `{ columns, rows, has_more }` as text.
   */
  async sql(by: Caller, dsIds: string[], query: string, params: unknown[], access: { levels: Level[]; origin: string }): Promise<DbResult<string>> {
    if (!Array.isArray(dsIds) || dsIds.length === 0 || !Array.isArray(access?.levels) || access.levels.length !== dsIds.length) return refuse(400, 'invalid_request');
    if (dsIds.length > SQL_MAX_SOURCES) return refuse(400, 'sql_too_many_tables', { max: SQL_MAX_SOURCES });
    if (typeof query !== 'string' || query.length > SQL_MAX_QUERY_CHARS || !Array.isArray(params) || params.length > SQL_MAX_PARAMS) return refuse(400, 'invalid_request');
    // At most SQL_MAX_IN_FLIGHT calls hold snapshots and tables at once (review round 4 S3): checked
    // before the snapshot, so a burst of parallel calls cannot pile its tables up in this isolate.
    if (this.sqlInFlight >= SQL_MAX_IN_FLIGHT) return { ...refuse(429, 'sql_busy', { seconds: 1 }), headers: { 'Retry-After': '1' } };
    this.sqlInFlight++;
    try {
      return await this.sqlCall(by, dsIds, query, params, access);
    } finally {
      this.sqlInFlight--;
    }
  }

  /** SQL calls between the cap check and their answer (`sql`). */
  sqlInFlight = 0;

  private async sqlCall(by: Caller, dsIds: string[], query: string, params: unknown[], access: { levels: Level[]; origin: string }): Promise<DbResult<string>> {
    const ids = [...new Set(dsIds)];
    const levels = ids.map((id) => access.levels[dsIds.indexOf(id)]!);
    const snapped = await this.lockFor(by, ids, async () => {
      const ctx = this.rowsCtx();
      const out: SqlSnapshot[] = [];
      for (const [i, id] of ids.entries()) {
        const r = await sqlSnapshot(ctx, by, id, { level: levels[i]! }, access.origin);
        if (!r.ok) return r;
        out.push(r.value);
      }
      this.cache.trim(this.cache.component(ids));
      this.announce(ctx);
      return ok(out);
    });
    if (!snapped.ok) return snapped;
    const ctx = this.rowsCtx();
    return runSql(this.env as unknown as Env, by, snapped.value, this.sqlSent, query, params, {
      origin: access.origin,
      ...(ctx.signFiles ? { signFiles: ctx.signFiles } : {}),
      built: () => this.onSqlBuild?.(),
    });
  }

  /**
   * POST /api/databases/:id/export (query.ts `exportRows`, Plan 6 Task 9): 1,000 rows a call as CSV
   * lines on the reader's masked rows, `{ header, csv, rows, next_cursor }` as JSON text.
   * `input`: `{ view?, link?, cursor?, stale_ok?, tz, locale, origin }` (`link` and `origin` from the Worker's checks).
   */
  exportCsv(by: Caller, dbId: string, input: unknown, access: { level: Level }): Promise<DbResult<string>> {
    return this.lockFor(by, [dbId], async () => {
      const ctx = this.rowsCtx();
      const r = await exportRows(ctx, by, dbId, input, access);
      this.cache.trim(this.cache.component([dbId]));
      this.announce(ctx);
      return r;
    });
  }

  /**
   * Rows by id with their values as the reader sees them (query.ts `readRows`; the DO checks the
   * access itself). `one`: GET /api/pages/:id/properties, `{ database, row }`; `db`: POST
   * /api/databases/:id/rows/read, only that database's rows (F19).
   */
  rows(by: Caller, ids: unknown, opts: { tz?: string; locale?: string; format?: 'ids' | 'agent'; origin?: string; one?: boolean; db?: string; raw?: boolean } = {}): Promise<DbResult<string>> {
    return this.lockFor(by, [opts.db], async () => {
      const ctx = this.rowsCtx(opts.origin, opts.raw === true);
      const r = await readRows(ctx, by, ids, opts);
      const list = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
      this.cache.trim(this.cache.component(list.flatMap((id) => this.cache.findRow(id)?.db.id ?? [])));
      this.announce(ctx);
      return r;
    });
  }

  /**
   * GET /v1/pages/:id of a row (query.ts `notionPage`): Notion's page object as the reader sees it,
   * built as a /v1 query's results are. The DO checks the reader's access to the row itself.
   * `trashedAt`: the page's, from the Worker's access read.
   */
  notionPage(by: Caller, rowId: string, opts: { origin?: string; lang?: 'tr' | 'en'; trashedAt?: number | null }): Promise<DbResult<string>> {
    return this.lockFor(by, [rowId], async () => {
      const ctx = this.rowsCtx();
      const r = await notionPage(ctx, by, rowId, opts);
      const db = this.cache.findRow(rowId)?.db.id;
      this.cache.trim(this.cache.component(db ? [db] : []));
      this.announce(ctx);
      return r;
    });
  }

  /**
   * GET /v1/pages/:id/properties/:propId (query.ts `propertyItems`, Plan 7 Task 3): one property of a
   * row as the reader sees it, Notion's property items (paged for title, rich_text, people and
   * relation). The DO checks the reader's access to the row itself. `origin` and `lang`: the
   * request's, for file addresses and the hidden-page label.
   */
  propertyItems(by: Caller, rowId: string, propId: string, opts: { cursor?: string; page_size?: number; origin?: string; lang?: 'tr' | 'en' }): Promise<DbResult<string>> {
    return this.lockFor(by, [rowId], async () => {
      const ctx = this.rowsCtx();
      const r = await propertyItems(ctx, by, rowId, propId, opts);
      const db = this.cache.findRow(rowId)?.db.id;
      this.cache.trim(this.cache.component(db ? [db] : []));
      this.announce(ctx);
      return r;
    });
  }

  /**
   * POST /api/databases/:id/rows and POST /api/pages under a database (rows.ts `createRows`); `agent`:
   * MCP's names and values; `notion`: POST /v1/pages's stored values, checked by hiddenPlan (P7-R75).
   */
  createRows(by: Caller, dbId: string, rows: unknown, opts: { pages?: boolean; agent?: AgentWrite; notion?: NotionWrite; origin?: string } = {}): Promise<DbResult<string>> {
    return this.lockFor(by, [dbId], async () => {
      const ctx = this.rowsCtx(opts.origin);
      const r = await createRows(ctx, by, dbId, rows, opts);
      this.cache.trim(this.cache.component([dbId]));
      this.announce(ctx);
      await this.noteWrites(ctx, by);
      return r;
    });
  }

  /**
   * POST /api/databases/:id/forms/:viewId/responses (forms.ts `submitForm`): a form view's answers
   * as a new row, by anyone with `view` on the database, within the submitter's form limits.
   */
  submitForm(by: Caller, dbId: string, viewId: string, answers: unknown): Promise<DbResult<string>> {
    return this.lockFor(by, [dbId], async () => {
      const limited = this.formRefusal(by);
      if (limited) return limited;
      const { ctx, written } = this.countingCtx();
      const r = await submitForm(ctx, by, dbId, viewId, answers);
      if (r.ok) this.noteForm(by, written());
      this.cache.trim(this.cache.component([dbId]));
      this.announce(ctx);
      await this.noteWrites(ctx, by);
      return r;
    });
  }

  /**
   * PATCH /api/pages/:id/properties, MCP update-page (`agent`) and PATCH /v1/pages/:id (`notion`:
   * stored values checked by hiddenPlan, P7-R75) (rows.ts `writeValues`); a
   * template's values go to templates.ts `writeTemplateValues`, only from the web session (`session`, F26).
   */
  writeValues(by: Caller, rowId: string, values: unknown, opts: { ifUnchangedSince?: number; agent?: AgentWrite; notion?: NotionWrite; session?: boolean; origin?: string } = {}): Promise<DbResult<string>> {
    return this.lockFor(by, [rowId], async () => {
      const ctx = this.rowsCtx(opts.origin);
      const { session, origin: _origin, ...rest } = opts;
      const template = () =>
        session && !opts.agent
          ? writeTemplateValues(ctx, by, rowId, values, opts.ifUnchangedSince === undefined ? {} : { ifUnchangedSince: opts.ifUnchangedSince })
          : Promise.resolve(noTemplatesFor(by) ? refuse(404, 'page_not_found') : refuse(403, 'account_session_required'));
      // A template the cache knows goes straight to its writer: one read, not two (review M3).
      const r = this.cache.findRow(rowId)?.row.template ? await template() : await writeValues(ctx, by, rowId, values, { ...rest, template });
      const db = this.cache.findRow(rowId)?.db.id;
      this.cache.trim(db ? this.cache.component([db]) : new Set());
      this.announce(ctx);
      await this.noteWrites(ctx, by);
      return r;
    });
  }

  /**
   * POST /api/databases/:id/rows/move (moves.ts `moveRows`): up to 50 rows placed after others and,
   * across groups, their grouped values written; all or none. One `row` change per moved row and
   * one `changed` notice per database moved.
   */
  moveRows(by: Caller, dbId: string, moves: unknown): Promise<DbResult<string>> {
    return this.lockFor(by, [dbId], async () => {
      const ctx = this.rowsCtx();
      const r = await moveRows(ctx, by, dbId, moves);
      this.cache.trim(this.cache.component([dbId]));
      this.announce(ctx);
      await this.noteWrites(ctx, by);
      return r;
    });
  }

  /**
   * Rows were deleted for good (the trash's "Kalıcı olarak sil" or the daily cron, PR8-R1 e): their
   * ids leave every relation value that named them (purged.ts), written as the system (PR8-R2), then
   * what read those values is recomputed and the open views of the changed databases hear of it. The
   * rows are kept in the DO's table `purge_cleanup` first: a cleanup that fails is retried by the
   * alarm with the pending recompute's backoff (30 s doubling up to 15 min, at most RETRY_MAX_TRIES
   * times, then logged and left pending; P4-R61 N4), and every later purge retries what is pending.
   */
  /** Forgets these databases (an import discard deleted them, P8-R101): a later use reads them afresh. */
  forget(dbIds: string[]): Promise<{ databases: number }> {
    return this.lock(async () => {
      let n = 0;
      for (const id of dbIds) {
        if (!this.cache.get(id)) continue;
        this.cache.evict(id);
        n++;
      }
      return { databases: n };
    });
  }

  /**
   * After a D1 rewind or restore (Plan 9 Task 2, P9-R63; replaces Plan 8's `dropCache`, which only evicted
   * the cache): forgets everything this DO learned from the moment the rewind threw away, under the lock.
   * - clears `snapshot_due`, `snapshot_last`, `duplicate_log`, `import_log`, `form_log`, `move_cleanup` (a
   *   move made after the rewind point is undone by it: `moves_dropped` = their count, logged) and the
   *   storage keys `pending_recompute`, `pending_recompute_tries`, `pending_recompute_at`,
   *   `purge_cleanup_tries`, `purge_cleanup_at`;
   * - rebuilds `purge_cleanup` from D1 `purged_rows` that a relation still names (`cleanup` = their count; the
   *   alarm runs it once maintenance is off);
   * - evicts the whole database cache (the cache trusts `databases.version` to only grow) and forgets the SQL
   *   `SentKeys`, so every table goes to the runner whole once and replaces it by key (P9-R74);
   * - keeps `backfill_kick` and restarts the backfill, so the restored `meta.backfill` and
   *   `block_index_backfill` resume;
   * - queues the full reconcile of every database (`pending_recompute`, due now; the alarm runs
   *   `reconcile(…, { all: true })`, which writes only changed values): `databases` = their count.
   */
  resetAfterRewind(): Promise<{ cleanup: number; moves_dropped: number; databases: number }> {
    return this.lock(async () => {
      const sql = this.ctx.storage.sql;
      const moves = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM move_cleanup').one().n;
      for (const t of ['snapshot_due', 'snapshot_last', 'duplicate_log', 'import_log', 'form_log', 'move_cleanup', 'purge_cleanup']) {
        sql.exec(`DELETE FROM ${t}`);
      }
      await this.ctx.storage.delete([PENDING_KEY, PENDING_TRIES_KEY, PENDING_AT_KEY, CLEANUP_TRIES_KEY, CLEANUP_AT_KEY]);
      if (moves > 0) console.warn(JSON.stringify({ event: 'MOVES_DROPPED_BY_REWIND', moves }));
      for (const d of [...this.cache.all()]) this.cache.evict(d.id);
      this.sqlSent.clear();
      // The purges the rewound D1 still shows unfinished: the tombstones whose id a relation still names.
      const purged = (await this.d1.prepare('SELECT row_id AS id, database_id AS db FROM purged_rows').all<{ id: string; db: string }>()).results;
      const referenced = await stillReferenced(this.rowsCtx(), purged);
      for (const r of referenced) sql.exec('INSERT OR IGNORE INTO purge_cleanup (row_id, db) VALUES (?, ?)', r.id, r.db);
      if (referenced.length > 0) await this.ctx.storage.put(CLEANUP_AT_KEY, Date.now());
      const dbIds = (await this.d1.prepare('SELECT page_id FROM databases ORDER BY page_id').all<{ page_id: string }>()).results.map((r) => r.page_id);
      if (dbIds.length > 0) {
        await this.ctx.storage.put(PENDING_KEY, dbIds);
        await this.ctx.storage.put(PENDING_TRIES_KEY, 0);
        await this.ctx.storage.put(PENDING_AT_KEY, Date.now());
      }
      await this.startBackfillLocked();
      await this.schedule();
      return { cleanup: referenced.length, moves_dropped: moves, databases: dbIds.length };
    });
  }

  purgedRows(rows: { id: string; db: string }[]): Promise<{ databases: number; pending: boolean }> {
    return this.lock(async () => {
      const sql = this.ctx.storage.sql;
      for (const r of rows) sql.exec('INSERT OR IGNORE INTO purge_cleanup (row_id, db) VALUES (?, ?)', r.id, r.db);
      // A new purge tries again whatever is pending, its tries counted from zero.
      await this.ctx.storage.delete([CLEANUP_TRIES_KEY, CLEANUP_AT_KEY]);
      return this.runCleanup();
    });
  }

  /** The pending relation cleanup (inside the lock): see `purgedRows`. */
  private async runCleanup(): Promise<{ databases: number; pending: boolean }> {
    const sql = this.ctx.storage.sql;
    const pending = sql.exec<{ id: string; db: string }>('SELECT row_id AS id, db FROM purge_cleanup').toArray();
    const moves = sql.exec<{ id: string; db: string; holders: string }>('SELECT row_id AS id, db, holders FROM move_cleanup').toArray();
    if (pending.length === 0 && moves.length === 0) return { databases: 0, pending: false };
    const ctx = this.rowsCtx();
    let changed: string[];
    try {
      // A row that is a live row of its database again (it came back, or a restore re-created a
      // purged one) keeps the relations made to it since (P7-R97): its cleanup is dropped.
      const back = await backAgain(ctx, [...pending, ...moves.map(({ id, db }) => ({ id, db }))]);
      const set = new Set<string>();
      for (const m of moves) {
        if (back.has(m.id)) continue;
        for (const d of await dropFromHolders(ctx, m.id, JSON.parse(m.holders) as Holder[], SYSTEM)) set.add(d);
      }
      for (const d of await dropFromRelations(ctx, pending.filter((p) => !back.has(p.id)), SYSTEM)) set.add(d);
      changed = [...set];
    } catch (e) {
      const tries = ((await this.ctx.storage.get<number>(CLEANUP_TRIES_KEY)) ?? 0) + 1;
      await this.ctx.storage.put(CLEANUP_TRIES_KEY, tries);
      if (tries >= RETRY_MAX_TRIES) {
        console.error(JSON.stringify({ event: 'PURGE_CLEANUP_GAVE_UP', rows: pending.length, tries, error: String(e) }));
        await this.ctx.storage.delete(CLEANUP_AT_KEY);
      } else {
        console.error(JSON.stringify({ event: 'PURGE_CLEANUP_RETRY', rows: pending.length, tries, error: String(e) }));
        await this.ctx.storage.put(CLEANUP_AT_KEY, Date.now() + Math.min(RETRY_FIRST_MS * 2 ** tries, RETRY_MAX_MS));
      }
      await this.schedule();
      return { databases: 0, pending: true };
    }
    sql.exec('DELETE FROM purge_cleanup');
    sql.exec('DELETE FROM move_cleanup');
    await this.ctx.storage.delete([CLEANUP_TRIES_KEY, CLEANUP_AT_KEY]);
    if (changed.length === 0) return { databases: 0, pending: false };
    try {
      await reconcile(ctx, changed, SYSTEM);
    } catch (e) {
      console.error(JSON.stringify({ event: 'DB_RECOMPUTE_PENDING', dbs: changed, error: String(e) }));
      await this.markPending(changed);
    }
    this.announce(ctx);
    await this.noteWrites(ctx, SYSTEM, changed);
    for (const dbId of changed) {
      if (ctx.moved?.has(dbId) || this.ctx.getWebSockets(dbId).length === 0) continue;
      await this.cache.ensure([dbId]);
      const v = this.cache.get(dbId)?.version;
      if (v !== undefined) notify(this.ctx, dbId, 'changed', v);
    }
    this.cache.trim(this.cache.component(changed));
    return { databases: changed.length, pending: false };
  }

  /**
   * The close of Notion import run `runId` (Plan 8 Task 1, F8), after its D1 batch cleared
   * `pages.import_run`: the marker leaves this cache (every cached database and row of the run), the
   * open tables of the run's databases hear of it, and each imported database gets one baseline
   * version (history `format = 'database'`, F9: the import wrote none while it ran), credited to the
   * run's owner. The run's databases come from `import_items` (D1 no longer marks them). Rooms learn
   * at their next access recheck (ROOM_RECHECK_MS). Answers how many databases and versions.
   * Safe to run again (the close's retry, P8-R73): a database whose last version is its current one
   * gets none, and the databases are read and snapshotted a few at a time, the cache trimmed between.
   */
  async importClose(runId: string): Promise<{ databases: number; versions: number; relations_dropped: DroppedRelations }> {
    if (this.importCloseFailures > 0) {
      this.importCloseFailures--;
      throw new Error('importClose failed (test)');
    }
    return this.lock(async () => {
      for (const db of this.cache.all()) {
        if (db.page.import_run === runId) db.page.import_run = null;
        for (const row of db.rows.values()) if (row.import_run === runId) delete row.import_run;
      }
      const found = await this.d1
        .prepare(`SELECT i.target_id AS id, r.created_by AS owner FROM import_items i JOIN import_runs r ON r.id = i.run_id WHERE i.run_id = ?1 AND i.kind = 'database'`)
        .bind(runId)
        .all<{ id: string; owner: string }>();
      const ids = found.results.map((r) => r.id);
      // What an earlier try of this close dropped stands (a retry answers it again: review round 2).
      const stored = await this.d1.prepare('SELECT relations_dropped AS r FROM import_runs WHERE id = ?1').bind(runId).first<{ r: string | null }>();
      const dropped: DroppedRelations = stored?.r ? (JSON.parse(stored.r) as DroppedRelations) : { count: 0, items: [] };
      if (ids.length === 0) return { databases: 0, versions: 0, relations_dropped: dropped };
      const ctx = this.rowsCtx();
      const owner = found.results[0]!.owner;
      const sql = this.ctx.storage.sql;
      let versions = 0;
      for (let i = 0; i < ids.length; i += IMPORT_CLOSE_CHUNK) {
        const chunk = ids.slice(i, i + IMPORT_CLOSE_CHUNK);
        // Relation ids that never arrived (P8-R92): settle kept them while the run was open; now they go, reported.
        const gone = await dropMissingRelations(this.d1, runId, chunk, dropped);
        if (gone > 0) for (const id of chunk) this.cache.evict(id);
        const before = new Map(chunk.map((id) => [id, lastSnapshotVersion(sql, id)]));
        const done = await writeSnapshots(ctx, sql, chunk.map((id) => ({ id, actors: [owner] })), Date.now(), this.snapshotMaxBytes);
        for (const [id, v] of done) {
          if (v === null) continue;
          if (before.get(id) !== v) versions++;
          markSnapshotted(sql, id, v);
        }
        for (const id of chunk) {
          const v = this.cache.get(id)?.version;
          if (v !== undefined) notify(this.ctx, id, 'changed', v);
        }
        this.cache.trim(new Set());
      }
      return { databases: ids.length, versions, relations_dropped: dropped };
    });
  }

  /**
   * POST /api/import/batch (Plan 8 Task 3, import/apply.ts): the import records of run `runId` as
   * NDJSON, the request body stream as the Worker received it (F41: the Worker never reads it). The
   * stream is read and its lines parsed, with page bodies' markdown and search text made, before the
   * lock (the team's database work waits only for the reads, checks and write: P8-R82); more than
   * IMPORT_MAX_BATCH_BYTES, IMPORT_MAX_RECORDS lines or IMPORT_MAX_STATEMENTS estimated statements is
   * 413 import_batch_too_large. The one write path that skips the import lock (`guardWritable`): the
   * import key is the only writer of imported content. No `reconcile`, no `noteWrites` (F9): the
   * cache takes the written rows in place, `computed` waits for settle (Task 4), and no database
   * version is scheduled. Answers the batch's JSON (`ImportAnswer`).
   */
  async importBatch(runId: string, body: ReadableStream<Uint8Array>): Promise<DbResult<string>> {
    const started = Date.now();
    const raw = await readLines(body);
    if (raw === null) return refuse(413, 'import_batch_too_large', { max: IMPORT_MAX_BATCH_BYTES });
    const lines = parseLines(raw);
    const tooLarge = batchRefusal(lines);
    if (tooLarge) return tooLarge;
    return this.lock(async () => {
      const r = await applyImport(this.d1, runId, lines, { started, takeBytes: this.importTakeBytes, fault: this.importFault, rooms: this.importRooms(runId), beforeWrite: this.importBeforeWrite });
      if (!r.ok) return r;
      this.learnImport(runId, r.news);
      return ok(JSON.stringify(r.answer));
    });
  }

  /**
   * POST /api/import/settle/:dbId (Plan 8 Task 4, import/settle.ts): one settle step of the run's
   * database `dbId`: its formulas and rollups row by row through the engine `reconcile` uses, at most
   * `settleSteps` formula steps, `settleRows` rows or SETTLE_WALL_MS, resumed from `cursor`. Answers
   * `{ done, cursor, rows_written, steps_used, wall_ms, problems }` as JSON. Under the plain lock (the
   * import key is no token caller); the cache takes the computed values in place.
   */
  importSettle(runId: string, dbId: string, cursor: string | null): Promise<DbResult<string>> {
    const started = Date.now();
    return this.lock(async () => {
      const ctx = this.rowsCtx();
      const r = await settleStep(ctx, runId, dbId, cursor, { steps: this.settleSteps, rows: this.settleRows, started });
      this.cache.trim(this.cache.component([dbId]));
      return r;
    });
  }

  /**
   * GET /api/import/values/:dbId (Plan 8 Task 4, F31): one page of the run's database `dbId`'s rows
   * for the verify report, with volatile formulas computed at `at` in `tz` when `at` is given.
   */
  importValues(runId: string, dbId: string, opts: { cursor: string; at: number | null; tz: string | null }): Promise<DbResult<string>> {
    void runId;
    return this.lock(async () => {
      const r = await valuesPage(this.rowsCtx(), dbId, opts);
      this.cache.trim(this.cache.component([dbId]));
      return r;
    });
  }

  /**
   * The rooms of the import's pages (Task 4): a changed body (`PageRoom.importContent`) and a page's
   * threads (`threadOp` mode `import`, at level `full` as the run's owner: the import key is no
   * person and no token, so no connection, no notification budget), each one call on a plain stub.
   */
  private importRooms(runId: string): ImportRooms {
    const env = this.env as unknown as Env;
    return {
      content: (page, blocks, by, at, item) => roomStub(env, page).importContent(blocks, { id: by }, { pageId: page, editedAt: at, run: runId, item }),
      threads: async (page, op) => (await roomStub(env, page).threadOp(op, { id: SYSTEM.id, name: '', level: 'full' }, page)) as ThreadImportResult,
    };
  }

  /**
   * What an import batch wrote, into the cache without a recompute (F9): a cached database whose
   * version was the one the batch read takes its written rows in place (their `computed` as cached:
   * D1's is untouched) and the new version, so the next `ensure` reads nothing of them and no
   * catch-up computes them before settle; a database whose schema was written leaves the cache (its
   * relation edges follow). Open tables of the written databases hear of it.
   */
  private learnImport(runId: string, news: CacheNews): void {
    for (const [id, schema] of news.schemas) {
      this.cache.evict(id);
      this.cache.setTargets(id, schema);
    }
    for (const [id, rows] of news.rows) {
      const db = this.cache.get(id);
      const v = news.versions.get(id);
      if (!db) continue;
      // A cached database the batch did not read (a row moved out of it, Task 10 review M7) or one
      // that moved on meanwhile: read again from D1 rather than kept stale.
      if (!v || v.before === null || db.version !== v.before) {
        this.cache.evict(id);
        continue;
      }
      for (const c of rows.written) {
        // A row inserted under a trashed database is in the trash: no live row of the cache.
        if (c.tr !== null) {
          this.cache.dropRow(db, c.id);
          continue;
        }
        const old = db.rows.get(c.id);
        const row = rowOf(
          {
            id: c.id, title: c.title, icon: c.icon, cover: c.cover, position: c.position, created_at: c.ca, created_by: c.cb, edited_at: c.ea, edited_by: c.eb,
            unique_num: c.n, props: c.props, computed: null, acl_id: c.acl_id, props_edited_at: c.pe, trashed_at: null, dbv: v.after, locked: c.locked,
            template: 0, import_run: runId,
          },
          db.schema,
        );
        this.cache.setRow(db, old ? { ...row, computed: old.computed } : row);
      }
      for (const t of rows.trashed) this.cache.dropRow(db, t);
      db.version = v.after;
      db.next_unique_id = v.next;
    }
    for (const [id, v] of news.versions) if (v.after > 0) notify(this.ctx, id, news.schemas.has(id) ? 'schema' : 'changed', v.after);
    this.cache.trim(new Set());
  }

  /**
   * A write bypassed the DO on a row of `dbId` (title, icon, trash, restore): bring the cache up to
   * date and recompute what read the row (P4-R4). `by`: whom the 'computed' change rows name. Open
   * sockets of the database hear of it (the bypass write moved its version).
   */
  touched(dbId: string, by: Writer = { id: 'system' }): Promise<void> {
    return this.lock(async () => {
      const ctx = this.rowsCtx();
      await reconcile(ctx, [dbId], by);
      this.announce(ctx);
      await this.noteWrites(ctx, by, [dbId]);
      if (!ctx.moved?.has(dbId) && this.ctx.getWebSockets(dbId).length > 0) {
        await this.cache.ensure([dbId]);
        const v = this.cache.get(dbId)?.version;
        if (v !== undefined) notify(this.ctx, dbId, 'changed', v);
      }
      this.cache.trim(this.cache.component([dbId]));
    });
  }
}
