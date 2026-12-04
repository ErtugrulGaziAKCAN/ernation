import { hiddenPageIds, maskHiddenIds, normalizeForSearch, rowAccessChanged, rowAccessSpec, ROLLUP_FUNCTIONS_BY_TYPE, searchPropsText, type PropertyDef, type Schema } from '@ernation/shared';
import { aclRankSql, myAclsSql, pageRankInSql, rankOf, rankOnPageSql, UUID } from '../acl/acl';
import { insertChangesSql } from '../changes';
import type { Env } from '../env';
import { filesStub } from '../files/files-do';
import { HEX_CHUNK_BYTES, joinHexChunks, SNAPSHOT_CHUNKS } from '../history/routes';
import { ROOM_RESET } from '../rooms/page-room';
import type { RoomTiming } from '../rooms/timing';
import { parentItemOf, type CachedRow, type DbCache } from './cache';
import { ok, refuse, type DbResult } from './result';
import { newGrantPairs, ROW_ACCESS_MAX_GRANTS, tooManyGrants } from './row-access';
import { complete, prefetchMirrors, stageMirrors, type RowsCtx, type Txn } from './rows';
import { chunks, type View } from './schema-ops';
import type { Caller } from './stub';
import { guardWritable } from '../import/lock';
import { idsOf, unseenStatement } from './views';

// Database versions (spec §4, Plan 4 Task 9; P4-R15, P4-R16, P4-R18, P4-R44). A version of a
// database is a `history` row with `format = 'database'`: gzip JSON of its schema, its views and its
// live rows (id, title, icon, position, unique number, stored values; never bodies, never computed
// values, which are recomputed). The Workspace DO writes them, as a page room writes page versions:
// after a write that changed a database it notes the database in its own SQLite table
// `snapshot_due(db_id, first_at, last_at, actors)` and its alarm snapshots it once the idle time
// (ROOM_SNAPSHOT_IDLE_MS) passed since the last write, or the longest wait (ROOM_SNAPSHOT_MAX_MS)
// since the first. `snapshot_last(db_id, version)` keeps the version each snapshot reflects: a
// database whose version has not moved since is not snapshotted again (P4-R44). A gzip over
// SNAPSHOT_MAX_GZIP_BYTES (a D1 row holds 2 MB) is skipped and logged.
//
// A restore (`restoreDatabase`) is a DO write: the schema and views of the version, then its rows'
// titles, icons and values; rows of the version in the trash come back; purged ones are re-created
// with their id and an empty body once their room and files are clean (P4-R18); live rows the
// version does not hold go to the trash. Row bodies never change. Rows with their own permissions
// below `edit_content` for the restorer (and locked rows) are left as they are and counted as
// skipped. Two-way partners are re-mirrored (rows.ts `stageMirrors`); formulas and rollups are
// recomputed (rows.ts `reconcile`).

/** The largest gzip a database version may be (a D1 value holds 2 MB; the page rooms use the same cap). */
export const SNAPSHOT_MAX_GZIP_BYTES = 1_800_000;
/** Purged rows a restore re-creates at most (each needs a room purge: ≤ 20 DO calls plus ≤ 8 Files calls, P4-R18). */
export const RESTORE_MAX_PURGED_ROWS = 20;

const EDIT = rankOf('edit');
const FULL = rankOf('full');

/**
 * `next` (the version's schema, fitted) with every people property's `row_access` as `current`
 * holds it (P5b-R41: a restore by a caller without `full` keeps the row-access setting, since
 * setting or changing it needs `full`, P5b-R3): a people property of `current` keeps its level, any
 * other people property gets none. Everything else of the version applies.
 */
export function keepRowAccess(next: Schema, current: Schema): Schema {
  const now = new Map(current.properties.map((p) => [p.id, p.type === 'people' ? (p.config.row_access ?? null) : null]));
  return {
    ...next,
    properties: next.properties.map((p) => (p.type === 'people' ? ({ ...p, config: { ...p.config, row_access: now.get(p.id) ?? null } } as PropertyDef) : p)),
  };
}
const EDIT_CONTENT = rankOf('edit_content');

/** A row as a version holds it. `own`: it had its own permissions (`c:<id>`), whose grants a purge deletes. */
export type SnapRow = { id: string; title: string; icon: string | null; position: string; unique_num: number | null; values: Record<string, unknown>; own?: 1 };
export type Snapshot = { version: number; schema: Schema; views: View[]; rows: SnapRow[] };

// --- the DO's tables --------------------------------------------------------------------------------

/** The DO's own tables (idempotent; the constructor runs it before any call is delivered). */
export function initVersionTables(sql: SqlStorage): void {
  sql.exec('CREATE TABLE IF NOT EXISTS snapshot_due (db_id TEXT PRIMARY KEY, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, actors TEXT NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS snapshot_last (db_id TEXT PRIMARY KEY, version INTEGER NOT NULL)');
}

/** A write changed these databases: their snapshot is due after the idle time (`actor` joins its editors; 'system' does not). */
export function noteDue(sql: SqlStorage, dbIds: Iterable<string>, actor: string, now: number): void {
  for (const id of dbIds) {
    const row = sql.exec<{ actors: string }>('SELECT actors FROM snapshot_due WHERE db_id = ?', id).toArray()[0];
    const actors = new Set<string>(row ? (JSON.parse(row.actors) as string[]) : []);
    if (actor !== 'system') actors.add(actor);
    sql.exec(
      `INSERT INTO snapshot_due (db_id, first_at, last_at, actors) VALUES (?1, ?2, ?2, ?3)
       ON CONFLICT(db_id) DO UPDATE SET last_at = excluded.last_at, actors = excluded.actors`,
      id, now, JSON.stringify([...actors]),
    );
  }
}

/** When the next snapshot is due: the earliest of min(last + idle, first + max) over the due databases, or null. */
export function nextSnapshotAt(sql: SqlStorage, timing: RoomTiming): number | null {
  const r = sql.exec<{ at: number | null }>('SELECT MIN(MIN(last_at + ?1, first_at + ?2)) AS at FROM snapshot_due', timing.snapshotIdleMs, timing.snapshotMaxMs).toArray()[0];
  return r?.at ?? null;
}

/** The databases whose snapshot is due at `now`, with their editors since the last one. */
export function dueAt(sql: SqlStorage, now: number, timing: RoomTiming): { id: string; actors: string[] }[] {
  return sql
    .exec<{ db_id: string; actors: string }>('SELECT db_id, actors FROM snapshot_due WHERE MIN(last_at + ?1, first_at + ?2) <= ?3', timing.snapshotIdleMs, timing.snapshotMaxMs, now)
    .toArray()
    .map((r) => ({ id: r.db_id, actors: JSON.parse(r.actors) as string[] }));
}

export function lastSnapshotVersion(sql: SqlStorage, dbId: string): number | null {
  return sql.exec<{ version: number }>('SELECT version FROM snapshot_last WHERE db_id = ?', dbId).toArray()[0]?.version ?? null;
}

/** The database is in a version now (`version`): nothing is due for it. */
export function markSnapshotted(sql: SqlStorage, dbId: string, version: number | null): void {
  if (version !== null) sql.exec('INSERT INTO snapshot_last (db_id, version) VALUES (?1, ?2) ON CONFLICT(db_id) DO UPDATE SET version = excluded.version', dbId, version);
  sql.exec('DELETE FROM snapshot_due WHERE db_id = ?', dbId);
}

// --- snapshots --------------------------------------------------------------------------------------

/** The version JSON of a database (its live rows in position order; templates are in no version, F10). */
export function snapshotJson(db: { schema: Schema; views: View[]; version: number; rows: Iterable<CachedRow> }): string {
  const rows = [...db.rows].filter((r) => !r.template).sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : 1));
  const out: Snapshot = {
    version: db.version,
    schema: db.schema,
    views: db.views,
    rows: rows.map((r) => ({
      id: r.id, title: r.title, icon: r.icon, position: r.position, unique_num: r.unique_num, values: r.values, ...(r.acl_id === `c:${r.id}` ? { own: 1 as const } : {}),
    })),
  };
  return JSON.stringify(out);
}

export async function gzipText(text: string): Promise<ArrayBuffer> {
  return new Response(new Response(new TextEncoder().encode(text)).body!.pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
}

async function gunzip(bytes: Uint8Array): Promise<string> {
  return new Response(new Response(bytes).body!.pipeThrough(new DecompressionStream('gzip'))).text();
}

/** A version's JSON, or null when it is not one (a damaged or foreign blob). */
export async function readSnapshot(bytes: Uint8Array): Promise<Snapshot | null> {
  try {
    const v = JSON.parse(await gunzip(bytes)) as Snapshot;
    if (!v || typeof v !== 'object' || !v.schema || !Array.isArray(v.schema.properties) || !Array.isArray(v.rows)) return null;
    if (!Array.isArray(v.views)) v.views = [];
    if (v.schema.sub_items === undefined) v.schema.sub_items = null;
    return v;
  } catch {
    return null;
  }
}

/** The statements that read version `vid` of database `dbId` as hex (R25: D1 refuses strings over 2 MB): its row and its chunks. */
export function versionStatements(d1: D1Database, dbId: string, vid: string): D1PreparedStatement[] {
  return [
    d1.prepare(`SELECT at, format FROM history WHERE id = ?1 AND page_id = ?2`).bind(vid, dbId),
    ...Array.from({ length: SNAPSHOT_CHUNKS }, (_, i) =>
      d1.prepare('SELECT hex(substr(snapshot, ?3, ?4)) AS hex FROM history WHERE id = ?1 AND page_id = ?2').bind(vid, dbId, i * HEX_CHUNK_BYTES + 1, HEX_CHUNK_BYTES)),
  ];
}
const VERSION_STATEMENTS = 1 + SNAPSHOT_CHUNKS;

/** A snapshot row's statement: `history` with format 'database' (a database that is gone gets no orphan row). */
export function historyInsert(
  d1: D1Database,
  dbId: string,
  at: number,
  actors: string[],
  gz: ArrayBuffer,
  restored?: { from: string; at: number },
): D1PreparedStatement {
  return d1
    .prepare(
      `INSERT INTO history (id, page_id, at, actors, kind, restored_from, restored_from_at, snapshot, bytes, format)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'database' WHERE EXISTS (SELECT 1 FROM pages WHERE id = ?2 AND kind = 'database')`,
    )
    .bind(crypto.randomUUID(), dbId, at, JSON.stringify(actors), restored ? 'restore' : 'auto', restored?.from ?? null, restored?.at ?? null, gz, gz.byteLength);
}

/**
 * Writes the snapshots of `due` databases whose version moved since their last one (one D1 batch
 * after the cache caught up). Returns what each became: its version, `same` (no new version
 * needed), `too_large` (logged) or `gone`.
 */
export async function writeSnapshots(
  ctx: RowsCtx,
  sql: SqlStorage,
  due: { id: string; actors: string[] }[],
  now: number,
  maxBytes: number,
): Promise<Map<string, number | null>> {
  const done = new Map<string, number | null>();
  if (due.length === 0) return done;
  await ctx.store.ensure(due.map((d) => d.id));
  const stmts: D1PreparedStatement[] = [];
  const written: [string, number][] = [];
  for (const d of due) {
    const db = ctx.store.get(d.id);
    if (!db) {
      done.set(d.id, null);
      continue;
    }
    if (lastSnapshotVersion(sql, d.id) === db.version) {
      done.set(d.id, db.version);
      continue;
    }
    const gz = await gzipText(snapshotJson({ ...db, rows: db.rows.values() }));
    if (gz.byteLength > maxBytes) {
      console.warn('DB_SNAPSHOT_TOO_LARGE', d.id, db.rows.size);
      done.set(d.id, null);
      continue;
    }
    stmts.push(historyInsert(ctx.d1, d.id, now, d.actors, gz));
    written.push([d.id, db.version]);
  }
  if (stmts.length) await ctx.d1.batch(stmts);
  for (const [id, v] of written) done.set(id, v);
  return done;
}

// --- tombstones -------------------------------------------------------------------------------------

/**
 * Rows of database ?1 deleted for good from the trash ("Kalıcı olarak sil", PR8-R1 c): a version
 * never shows them. The cron's 30-day purge writes none (Plan 4 F9).
 */
const tombstonesStatement = (d1: D1Database, dbId: string) => d1.prepare('SELECT row_id FROM purged_rows WHERE database_id = ?1').bind(dbId);
/** Ids one tombstone read matches (a UUID is 39 characters in a JSON list; D1 takes a 2 MB value). */
const TOMBSTONE_IDS_PER_READ = 15_000;
/** Where an id a version names is now: a page's kind and parent (no entry: no page has that id). */
type Place = { kind: string; parent_id: string | null };
/**
 * The tombstoned ones among the rows a version holds and every id its relation values name, under
 * the version's own schema (PR8-R2: a relation the database has dropped since still counts), and
 * where each of those ids is now (P7-R97: a row can leave its database, Plan 7 Task 4b). One D1
 * batch, two statements per TOMBSTONE_IDS_PER_READ ids.
 */
async function tombstonesIn(d1: D1Database, snap: { schema: Schema; rows: { id: string; values: Record<string, unknown> }[] }): Promise<{ dead: Set<string>; where: Map<string, Place> }> {
  const rels = snap.schema.properties.filter((p) => p.type === 'relation').map((p) => p.id);
  const ids = new Set<string>();
  for (const r of snap.rows) {
    ids.add(r.id);
    for (const p of rels) for (const t of strings(r.values[p])) ids.add(t);
  }
  const list = [...ids];
  if (list.length === 0) return { dead: new Set(), where: new Map() };
  const reads: D1PreparedStatement[] = [];
  for (let i = 0; i < list.length; i += TOMBSTONE_IDS_PER_READ) {
    const part = JSON.stringify(list.slice(i, i + TOMBSTONE_IDS_PER_READ));
    reads.push(
      d1.prepare('SELECT row_id FROM purged_rows WHERE row_id IN (SELECT value FROM json_each(?1))').bind(part),
      d1.prepare('SELECT id, kind, parent_id FROM pages WHERE id IN (SELECT value FROM json_each(?1))').bind(part),
    );
  }
  const res = await d1.batch(reads);
  const dead = new Set<string>();
  const where = new Map<string, Place>();
  res.forEach((r, i) => {
    if (i % 2 === 0) for (const t of tombstonesOf(r)) dead.add(t);
    else for (const p of (r.results ?? []) as (Place & { id: string })[]) where.set(p.id, { kind: p.kind, parent_id: p.parent_id });
  });
  return { dead, where };
}
const tombstonesOf = (r: D1Result | undefined) => new Set(((r?.results ?? []) as { row_id: string }[]).map((t) => t.row_id));

/** A page that is no row of `dbId` now: a row that left it (Plan 7 Task 4b), which a restore never touches (P7-R97). */
const leftFrom = (where: ReadonlyMap<string, Place>, id: string, dbId: string) => {
  const p = where.get(id);
  return p !== undefined && !(p.kind === 'row' && p.parent_id === dbId);
};

/**
 * `values` without the ids of rows deleted for good in its relation properties, nor (P7-R97) of
 * pages that are no row of the relation's target database now (a row that left it): a relation
 * restored from history names only rows of its target. An id no page has (a row the cron purged)
 * stays as before: this restore may re-create it.
 */
function withoutDead(schema: Schema, values: Record<string, unknown>, dead: ReadonlySet<string>, where: ReadonlyMap<string, Place> = new Map()): Record<string, unknown> {
  if (dead.size === 0 && where.size === 0) return values;
  let out = values;
  for (const p of schema.properties) {
    if (p.type !== 'relation' || !Array.isArray(values[p.id])) continue;
    const list = strings(values[p.id]);
    const kept = list.filter((id) => !dead.has(id) && !leftFrom(where, id, p.config.target));
    if (kept.length === list.length) continue;
    if (out === values) out = { ...values };
    if (kept.length) out[p.id] = kept;
    else delete out[p.id];
  }
  return out;
}

// --- preview ----------------------------------------------------------------------------------------

/** Rows of `dbId` (live and trashed) with the caller's rank on each (myAclsSql: one pass over their ACLs); templates are no rows of a version (F10). */
function rowRanksStatement(d1: D1Database, by: Caller, dbId: string, withProps = false): D1PreparedStatement {
  return d1
    .prepare(
      `WITH v AS MATERIALIZED (${myAclsSql('?2', { databases: 'json_array(?1)' })})
       SELECT p.id, p.trashed_at, p.acl_id, p.locked, ${pageRankInSql('p', 'v')} AS r${withProps ? `, CASE WHEN p.trashed_at IS NOT NULL THEN p.props END AS props` : ''}
       FROM pages p WHERE p.parent_id = ?1 AND p.kind = 'row' AND p.template = 0`,
    )
    .bind(dbId, by.id);
}
type RankedRow = { id: string; trashed_at: number | null; acl_id: string; locked: number; r: number; props?: string | null };

const accessStatement = (d1: D1Database, by: Caller, id: string, read = false) =>
  d1.prepare(`SELECT p.kind, p.trashed_at, p.locked, p.import_run, ${read ? aclRankSql('p', '?2') : rankOnPageSql('p', '?2')} AS r FROM pages p WHERE p.id = ?1`).bind(id, by.id);
type Access = { kind: string; trashed_at: number | null; locked: number; import_run: string | null; r: number };

/**
 * GET /api/pages/:id/history/:vid of a database (`edit`, P4-R16): `{ schema, views, rows: [{ id,
 * title }], row_count }`. Rows the reader cannot see now are left out (a purged row that had its own
 * permissions too: they are gone), and rows deleted for good from the trash (tombstones,
 * `purged_rows`, PR8-R1 c); `row_count` counts the rows shown, never the hidden ones (P4-R79).
 * The views' ids the reader may not see (a page they cannot see, a person they may not list, an
 * id of nothing) read `{ "$hidden": n }` (F6, P5-R43, P5-R61); a restore writes the stored ones.
 * One D1 call; a second, bounded by the ids the snapshot's views hold (each looked up by id), only
 * when they hold any (review N3). The snapshot is gzip in D1, so its ids are known only after the first.
 */
export async function versionPreview(ctx: RowsCtx, by: Caller, dbId: string, vid: string): Promise<DbResult<string>> {
  if (!UUID.test(dbId)) return refuse(404, 'page_not_found');
  if (!UUID.test(vid)) return refuse(404, 'version_not_found');
  // A read: the rank without the import cap (P8-R74).
  const res = await ctx.d1.batch([accessStatement(ctx.d1, by, dbId, true), rowRanksStatement(ctx.d1, by, dbId), ...versionStatements(ctx.d1, dbId, vid), tombstonesStatement(ctx.d1, dbId)]);
  const access = res[0]?.results[0] as Access | undefined;
  if (!access || access.r <= 0) return refuse(404, 'page_not_found');
  if (access.kind !== 'database') return refuse(400, 'not_a_database');
  if (access.r < EDIT) return refuse(403, 'forbidden');
  const head = res[2]?.results[0] as { at: number; format: string } | undefined;
  const bytes = joinHexChunks(res.slice(3, 2 + VERSION_STATEMENTS));
  const snap = head?.format === 'database' && bytes ? await readSnapshot(bytes) : null;
  if (!snap) return refuse(404, 'version_not_found');
  const now = new Map(((res[1]?.results ?? []) as RankedRow[]).map((r) => [r.id, r]));
  const dead = tombstonesOf(res[2 + VERSION_STATEMENTS]);
  // A row that left the database since (a page now, or a row elsewhere: Plan 7 Task 4b) is no row of
  // this version for anyone (P7-R97); one D1 call more, bounded by the version's rows not here now.
  const away = snap.rows.filter((r) => !now.has(r.id) && !dead.has(r.id)).map((r) => r.id);
  const left = away.length
    ? new Set((((await ctx.d1.prepare('SELECT id FROM pages WHERE id IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(away)).all()).results ?? []) as { id: string }[]).map((r) => r.id))
    : new Set<string>();
  const seen = (r: SnapRow) => {
    if (dead.has(r.id) || left.has(r.id)) return false;
    const cur = now.get(r.id);
    return cur ? cur.r > 0 : r.own !== 1;
  };
  // The count is of the rows the reader may see too: it never tells how many are hidden (P4-R79).
  const shown = snap.rows.filter(seen);
  const candidates = hiddenPageIds(snap.views);
  const unseen = candidates.length ? idsOf(await unseenStatement(ctx.d1, candidates, by).all()) : new Set<string>();
  const views = maskHiddenIds(snap.views, unseen);
  return ok(JSON.stringify({ schema: snap.schema, views, rows: shown.map((r) => ({ id: r.id, title: r.title })), row_count: shown.length }));
}

// --- restore ----------------------------------------------------------------------------------------

/** `left`: rows of the version that left the database since (a page now, or a row elsewhere; Plan 7 Task 4b): never touched (P7-R97). */
export type RestoreCounts = { restored: number; trashed: number; recreated: number; skipped: number; left: number };
/** What restoreDatabase answers: the counts, and the databases whose formulas and rollups the DO recomputes next. */
export type RestoreOut = RestoreCounts & { recompute: string[] };

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const parseProps = (t: string | null | undefined): Record<string, unknown> => {
  try {
    const v = JSON.parse(t ?? '{}') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/**
 * The version's schema made to fit the databases around it now (as schema-ops `repair` does for a
 * schema op): a two-way relation whose partner (in another database, or a separate property of this
 * one) is gone or no longer points back becomes one-way; a rollup whose target property in another database is gone shows the
 * related titles; the unique-ID prefix stays the current one (prefixes are workspace-unique).
 */
function fitSchema(version: Schema, current: Schema, dbId: string, others: (id: string) => Schema | undefined): Schema {
  const s: Schema = structuredClone(version);
  const find = (sc: Schema, id: string) => sc.properties.find((p) => p.id === id);
  for (const p of s.properties) {
    if (p.type === 'relation' && p.config.partner !== null && p.config.partner !== p.id) {
      // The partner lives in another database, or in this one (a self pair, P7-R78: the version's own schema).
      const other = p.config.target === dbId ? version : others(p.config.target);
      const back = other ? find(other, p.config.partner) : undefined;
      if (back?.type !== 'relation' || back.config.target !== dbId || back.config.partner !== p.id) p.config = { ...p.config, partner: null };
    } else if (p.type === 'rollup') {
      const rel = find(s, p.config.relation);
      if (rel?.type !== 'relation' || rel.config.target === dbId) continue;
      const other = others(rel.config.target);
      if (!other) continue;
      const tp = find(other, p.config.target);
      if (!tp || tp.type === 'rollup') p.config = { ...p.config, target: 'title', function: 'show_original' };
      else if (tp.type !== 'formula' && !ROLLUP_FUNCTIONS_BY_TYPE[tp.type].includes(p.config.function)) p.config = { ...p.config, function: 'show_original' };
    } else if (p.type === 'unique_id') {
      const now = current.properties.find((x) => x.type === 'unique_id');
      p.config = { ...p.config, prefix: now?.type === 'unique_id' ? now.config.prefix : null };
    }
  }
  return s;
}

/** A row's values as a re-created row keeps them: without `files` values (their bytes went with the purge, P4-R18). */
function withoutFiles(schema: Schema, values: Record<string, unknown>): Record<string, unknown> {
  const out = { ...values };
  for (const p of schema.properties) if (p.type === 'files') delete out[p.id];
  return out;
}

export type RestoreDeps = {
  env: Env;
  sql: SqlStorage;
  /** Writes a snapshot of the database's current state first (it changed since its last version): its `at`. */
  keepCurrent(db: DbCache): Promise<number | null>;
};

/**
 * POST /api/pages/:id/history/:vid/restore of a database (P4-R15; the Worker checked the lock and
 * the hourly limit). See the header. Answers the counts.
 */
export async function restoreDatabase(ctx: RowsCtx, deps: RestoreDeps, by: Caller, dbId: string, vid: string): Promise<DbResult<RestoreOut>> {
  const { d1, store } = ctx;
  if (!UUID.test(dbId)) return refuse(404, 'page_not_found');
  if (!UUID.test(vid)) return refuse(404, 'version_not_found');
  // 1. One read: the access, the version, every row with the caller's rank (trashed rows' values),
  //    the shards a purged row's files may be in and the relation edges when not known yet.
  const needEdges = !store.hasEdges();
  const res = await d1.batch([
    accessStatement(d1, by, dbId),
    rowRanksStatement(d1, by, dbId, true),
    d1.prepare('SELECT shard FROM file_shards'),
    ...(needEdges ? [store.edgesStatement(d1)] : []),
    ...versionStatements(d1, dbId, vid),
  ]);
  const access = res[0]?.results[0] as Access | undefined;
  if (!access || access.r <= 0 || access.trashed_at !== null) return refuse(404, 'page_not_found');
  if (access.kind !== 'database') return refuse(400, 'not_a_database');
  const locked = guardWritable(store, [dbId], [], [access]);
  if (locked) return locked;
  if (access.r < EDIT) return refuse(403, 'forbidden');
  if (access.locked) return refuse(409, 'page_locked');
  if (needEdges) store.setEdges((res[3]?.results ?? []) as { src: string; type: string; dst: string | null }[]);
  const at = needEdges ? 4 : 3;
  const head = res[at]?.results[0] as { at: number; format: string } | undefined;
  const blob = joinHexChunks(res.slice(at + 1, at + VERSION_STATEMENTS));
  const snap = head?.format === 'database' && blob ? await readSnapshot(blob) : null;
  if (!snap || !head) return refuse(404, 'version_not_found');
  const current = new Map(((res[1]?.results ?? []) as RankedRow[]).map((r) => [r.id, r]));
  const shards = new Set([0, ...((res[2]?.results ?? []) as { shard: number }[]).map((r) => r.shard)]);
  // Rows deleted for good from the trash never come back, nor do their ids in relations, under the
  // version's relations (PR8-R1 c, PR8-R2). One D1 call more, after the version is read.
  const { dead, where } = await tombstonesIn(d1, snap);

  // 2. The cache of the database and of everything related to it.
  await complete(ctx, { changed: new Map(), fresh: new Set() }, new Set(), [dbId]);
  const db = store.get(dbId);
  if (!db) return refuse(400, 'not_a_database');
  const fitted = fitSchema(snap.schema, db.schema, dbId, (id) => store.get(id)?.schema);
  // P5b-R41: only a `full` caller's restore sets the version's row access; any other keeps the current one.
  const schema = access.r >= FULL ? fitted : keepRowAccess(fitted, db.schema);
  // A restore that changes row access is `full`'s alone, also in the write's guard (P5b-R3).
  const writeRank = rowAccessChanged(db.schema, schema) ? FULL : EDIT;
  const editable = (r: RankedRow) => r.r >= EDIT_CONTENT && !r.locked;
  const counts: RestoreCounts = { restored: 0, trashed: 0, recreated: 0, skipped: 0, left: 0 };
  const inVersion = new Set(snap.rows.map((r) => r.id));
  // Every row the restorer cannot edit keeps what it holds; a property whose type the version
  // changes would then hold values of another type there (and, into options, show what they hold).
  // Every row counts, in the trash too: brought back later it would hold the old type (P4-R72, P4-R73 M6).
  const blocked = [...current.values()].some((r) => !editable(r));
  if (blocked) {
    for (const p of schema.properties) {
      const now = db.schema.properties.find((x) => x.id === p.id);
      if (now && now.type !== p.type) return refuse(409, 'conversion_restricted', { property: p.name.slice(0, 200) });
    }
  }

  // 3. What happens to each row.
  const txn: Txn = { by, now: Date.now(), guard: '1', subject: '', staged: new Map(), schemas: new Map([[dbId, schema]]), uid: new Map() };
  const restoredFromTrash = new Set<string>();
  const recreated: SnapRow[] = [];
  const mirrorWork: { id: string; before: Record<string, unknown> }[] = [];
  for (const snapRow of snap.rows) {
    if (dead.has(snapRow.id)) continue;
    const r = { ...snapRow, values: withoutDead(schema, snapRow.values, dead, where) };
    const cur = current.get(r.id);
    // A row that left the database since (Plan 7 Task 4b) is a page, or another database's row: it is
    // never trashed, reset, emptied or re-created here (P7-R97: no room reset, no file delete).
    if (!cur && leftFrom(where, r.id, dbId)) {
      counts.left++;
      continue;
    }
    if (cur) {
      if (!editable(cur)) {
        counts.skipped++;
        continue;
      }
      const cached = db.rows.get(r.id);
      const before = cur.trashed_at === null ? (cached?.values ?? {}) : parseProps(cur.props);
      if (cur.trashed_at === null && cached && cached.title === r.title && cached.icon === r.icon && JSON.stringify(cached.values) === JSON.stringify(r.values)) continue;
      if (cur.trashed_at !== null) restoredFromTrash.add(r.id);
      const base: CachedRow = cached ?? {
        id: r.id, title: r.title, icon: r.icon, position: r.position, created_at: 0, created_by: by.id, edited_at: 0, edited_by: by.id, unique_num: r.unique_num,
        values: before, computed: {}, parent_item: null, acl_id: cur.acl_id, props_edited_at: null, dbv: 0,
      };
      txn.staged.set(r.id, { db: dbId, insert: false, values: true, title: true, row: { ...base, title: r.title, icon: r.icon, values: r.values, parent_item: parentItemOf(schema, r.values) } });
      mirrorWork.push({ id: r.id, before });
      counts.restored++;
    } else if (r.own === 1 || recreated.length >= RESTORE_MAX_PURGED_ROWS) {
      // Its own permissions went with the purge: re-created under the database's, others would see it.
      counts.skipped++;
    } else {
      const values = withoutFiles(schema, r.values);
      recreated.push({ ...r, values });
      txn.staged.set(r.id, {
        db: dbId, insert: true, values: true, title: true,
        row: {
          id: r.id, title: r.title, icon: r.icon, position: r.position, created_at: txn.now, created_by: by.id, edited_at: txn.now, edited_by: by.id,
          unique_num: r.unique_num, values, computed: {}, parent_item: parentItemOf(schema, values), acl_id: db.page.acl_id, props_edited_at: txn.now, dbv: 0,
        },
      });
      mirrorWork.push({ id: r.id, before: {} });
      counts.recreated++;
    }
  }
  const toTrash: string[] = [];
  for (const cur of current.values()) {
    if (cur.trashed_at !== null || inVersion.has(cur.id)) continue;
    if (!editable(cur)) counts.skipped++;
    else toTrash.push(cur.id);
  }
  counts.trashed = toTrash.length;

  // 4. Two-way partners follow every relation the restore changes (in this database and others).
  //    Partners not in the cache (in the trash, or purged since) are read once for all (P4-R73 I1).
  const relations = schema.properties.filter((p) => p.type === 'relation' && p.config.partner !== null);
  const work = mirrorWork.map((w) => {
    const after = txn.staged.get(w.id)!.row.values;
    const changes = relations
      .map((p) => ({ prop: p as PropertyDef, before: strings(w.before[p.id]), after: strings(after[p.id]) }))
      .filter((c) => JSON.stringify(c.before) !== JSON.stringify(c.after));
    return { id: w.id, changes };
  });
  const known = await prefetchMirrors(ctx, txn, work.flatMap((w) => w.changes.flatMap((c) => [...c.before, ...c.after])));
  for (const w of work) if (w.changes.length) await stageMirrors(ctx, txn, w.id, w.changes, known);

  // 4b. The grants the restore makes (P5b-R41: a `full` restore applies the version's `row_access`, any
  //     other keeps the current one; P5b-R15/F10: a restore has no hourly row budget, so the schema op's cap holds). The
  //     version's spec over the rows it writes: the people they add; when the spec itself changes, every
  //     pair of every other row too (the trigger derives them all).
  const specThen = rowAccessSpec(schema);
  if (specThen) {
    const same = JSON.stringify(specThen) === JSON.stringify(rowAccessSpec(db.schema));
    let grants = 0;
    for (const w of mirrorWork) grants += newGrantPairs(schema, txn.staged.get(w.id)!.row.values, same ? w.before : undefined);
    if (!same) {
      for (const row of db.rows.values()) if (!txn.staged.has(row.id) && !row.template) grants += newGrantPairs(schema, row.values);
      for (const cur of current.values()) if (cur.trashed_at !== null && !txn.staged.has(cur.id)) grants += newGrantPairs(schema, parseProps(cur.props));
    }
    if (grants > ROW_ACCESS_MAX_GRANTS) return tooManyGrants(grants);
  }

  // 5. Nothing refused: the state before the restore becomes a version first, when it changed
  //    since the last one. A purged row's room and files are emptied before it comes back (P4-R18), so the next
  //    `drainRoomPurges` cannot delete its new files and the room seeds from D1's empty body.
  const keptAt = await deps.keepCurrent(db);
  const purgedIds = recreated.map((r) => r.id);
  if (purgedIds.length) {
    // `reset`: an object still in memory ends itself, so it seeds from D1 when next opened; its
    // call then fails with ROOM_RESET, which means the storage is empty.
    const resetRoom = (id: string) =>
      deps.env.PAGE_ROOM.get(deps.env.PAGE_ROOM.idFromName(id)).purge({ reset: true }).catch((e: unknown) => {
        if (!String(e).includes(ROOM_RESET)) throw e;
      });
    await Promise.all([...purgedIds.map(resetRoom), ...[...shards].map((n) => filesStub(deps.env, n).deleteForPages(purgedIds))]);
  }

  // 6. One write batch; its first statement carries the guard, every other one its mark.
  const nonce = crypto.randomUUID();
  const MARK = `EXISTS (SELECT 1 FROM databases mk WHERE mk.page_id = '${dbId}' AND mk.synced ->> '$.w' = '${nonce}')`;
  const stmts: D1PreparedStatement[] = [
    d1.prepare(
      // `version = ?6`: the version this restore read; the `restore` row's snapshot names the one
      // after it, so a write that moved the database meanwhile refuses the batch (409) rather than
      // leave that row off by one (P4-R75 N3).
      `UPDATE databases SET version = version + 1, schema = ?2, views_version = views_version + (views IS NOT ?3), views = ?3, synced = json_set(synced, '$.w', ?4)
       WHERE page_id = ?1 AND version = ?6 AND EXISTS (SELECT 1 FROM pages g WHERE g.id = ?1 AND g.kind = 'database' AND g.trashed_at IS NULL AND g.locked = 0
         AND ${rankOnPageSql('g', '?5')} >= ${writeRank})`,
    ).bind(dbId, JSON.stringify(schema), JSON.stringify(snap.views), nonce, by.id, db.version),
  ];
  const otherDbs = new Set([...txn.staged.values()].map((s) => s.db).filter((d) => d !== dbId));
  for (const other of otherDbs) stmts.push(d1.prepare(`UPDATE databases SET version = version + 1 WHERE page_id = ?1 AND ${MARK}`).bind(other));
  const version = (d: string) => `(SELECT version FROM databases WHERE page_id = '${d}')`;
  // Pages under rows coming back from the trash come back with them (those trashed with them).
  if (restoredFromTrash.size) {
    stmts.push(
      d1.prepare(
        `WITH RECURSIVE sub(id, stamp) AS (
           SELECT p.id, p.trashed_at FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1))
           UNION SELECT c.id, sub.stamp FROM pages c JOIN sub ON c.parent_id = sub.id AND c.parent_kind IN ('page', 'database') WHERE c.trashed_at = sub.stamp)
         UPDATE pages SET trashed_at = NULL WHERE id IN (SELECT id FROM sub) AND kind <> 'row' AND ${MARK}`,
      ).bind(JSON.stringify([...restoredFromTrash])),
    );
  }
  // Search's copy of the text values comes from the restored values and schema (Plan 6 F11).
  const sp = (values: Record<string, unknown>) => searchPropsText(schema, values) || null;
  for (const chunk of chunks(recreated.map((r) => [r.id, { t: r.title, s: normalizeForSearch(r.title), sp: sp(r.values), i: r.icon, p: JSON.stringify(r.values), o: r.position, n: r.unique_num }]))) {
    stmts.push(
      d1.prepare(
        `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, search_props, icon, position,
           created_by, created_at, edited_by, edited_at, under_row, props, unique_num, props_edited_at, dbv, under_template)
         SELECT j.key, d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, j.value ->> '$.t', j.value ->> '$.s', '', j.value ->> '$.sp', j.value ->> '$.i', j.value ->> '$.o',
                ?2, ?3, ?2, ?3, d.under_row, j.value ->> '$.p', j.value ->> '$.n', ?3, ${version(dbId)}, d.under_template
         FROM json_each(?1) j JOIN pages d ON d.id = ?4 WHERE ${MARK}`,
      ).bind(chunk, by.id, txn.now, dbId),
    );
  }
  if (purgedIds.length) stmts.push(d1.prepare(`DELETE FROM room_purge_queue WHERE page_id IN (SELECT value FROM json_each(?1)) AND ${MARK}`).bind(JSON.stringify(purgedIds)));
  // Rows of the version (live, or back from the trash) take its title, icon and values; rows
  // elsewhere (partners) only the relation lists their mirrors changed.
  const own: [string, unknown][] = [];
  const partners: [string, unknown][] = [];
  for (const [id, s] of txn.staged) {
    if (s.insert) continue;
    if (s.db === dbId && inVersion.has(id) && current.get(id) && editable(current.get(id)!)) {
      own.push([id, { t: s.row.title, s: normalizeForSearch(s.row.title), sp: sp(s.row.values), i: s.row.icon, p: JSON.stringify(s.row.values) }]);
    } else partners.push([id, { p: JSON.stringify(s.row.values) }]);
  }
  for (const chunk of chunks(own)) {
    stmts.push(
      d1.prepare(
        `UPDATE pages SET props = j.value ->> '$.p', title = j.value ->> '$.t', search_title = j.value ->> '$.s', search_props = j.value ->> '$.sp', icon = j.value ->> '$.i', trashed_at = NULL,
           edited_at = ?2, edited_by = ?3, props_edited_at = ?2, dbv = ${version(dbId)}
         FROM json_each(?1) j WHERE pages.id = j.key AND +pages.parent_id = ?4 AND +pages.kind = 'row' AND ${MARK}`,
      ).bind(chunk, txn.now, by.id, dbId),
    );
  }
  for (const chunk of chunks(partners)) {
    stmts.push(
      d1.prepare(
        `UPDATE pages SET props = j.value ->> '$.p', edited_at = ?2, edited_by = ?3, props_edited_at = ?2,
           dbv = (SELECT version FROM databases WHERE page_id = pages.parent_id)
         FROM json_each(?1) j WHERE pages.id = j.key AND +pages.kind = 'row' AND ${MARK}`,
      ).bind(chunk, txn.now, by.id),
    );
  }
  if (toTrash.length) {
    const list = JSON.stringify(toTrash);
    stmts.push(
      d1.prepare(
        `WITH RECURSIVE sub(id) AS (
           SELECT c.id FROM pages c WHERE c.parent_id IN (SELECT value FROM json_each(?1)) AND c.parent_kind = 'page'
           UNION SELECT c.id FROM pages c JOIN sub ON c.parent_id = sub.id AND c.parent_kind IN ('page', 'database'))
         UPDATE pages SET trashed_at = ?2 WHERE id IN (SELECT id FROM sub) AND +trashed_at IS NULL AND ${MARK}`,
      ).bind(list, txn.now),
      d1.prepare(`UPDATE pages SET trashed_at = ?2, dbv = ${version(dbId)} WHERE id IN (SELECT value FROM json_each(?1)) AND +trashed_at IS NULL AND ${MARK}`).bind(list, txn.now),
    );
  }
  const rowIds = [...txn.staged.keys(), ...toTrash];
  // The `restore` row rides in this batch (P4-R73 I2: the hourly limit counts every restore that
  // landed): the restored state as it will be (P4-R15: restored_from, its time), after the kept one.
  // Too large (rows grew since): the restored version's own bytes stand for it.
  let gz = await gzipText(snapshotJson({ schema, views: snap.views, version: db.version + 1, rows: restoredRows(db, txn, dbId, new Set(toTrash)) }));
  if (gz.byteLength > SNAPSHOT_MAX_GZIP_BYTES) gz = blob!.slice().buffer;
  stmts.push(
    d1.prepare(
      `INSERT INTO history (id, page_id, at, actors, kind, restored_from, restored_from_at, snapshot, bytes, format)
       SELECT ?1, ?2, ?3, ?4, 'restore', ?5, ?6, ?7, ?8, 'database' WHERE ${MARK}`,
    ).bind(crypto.randomUUID(), dbId, Math.max(txn.now, (keptAt ?? 0) + 1), JSON.stringify([by.id]), vid, head.at, gz, gz.byteLength),
  );
  // meta.seq stays: rows and schemas are not in the sidebar (P4-R83 I5).
  stmts.push(
    d1.prepare(
      insertChangesSql(
        `SELECT * FROM (SELECT p.id AS page_id, 'row' AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1))
           UNION ALL SELECT p.id, 'schema', p.acl_id, ?2, ?3 FROM pages p WHERE p.id = ?4) WHERE ${MARK}`,
        by,
      ),
    ).bind(JSON.stringify(rowIds), by.id, txn.now, dbId),
    d1.prepare(`SELECT page_id, version FROM databases WHERE page_id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify([dbId, ...otherDbs])),
  );
  const out = await d1.batch(stmts);
  if ((out[0]?.meta.changes ?? 0) === 0) return refuse(409, 'page_conflict');
  for (const r of (out.at(-1)?.results ?? []) as { page_id: string; version: number }[]) ctx.moved?.set(r.page_id, r.version);
  // Partners' databases changed too: their versions are due (this one's is the restore row below).
  for (const other of otherDbs) ctx.wrote?.add(other);

  const v = (out.at(-1)?.results as { page_id: string; version: number }[]).find((r) => r.page_id === dbId)?.version ?? null;
  markSnapshotted(deps.sql, dbId, v);
  // The cache catches up (the rows carry the new version) and formulas and rollups follow in the DO
  // (Workspace.restore): written now, a failure there is a pending recompute, not a refusal.
  return ok({ ...counts, recompute: [dbId, ...otherDbs] });
}

/** The database's live rows as the restore leaves them (its staged rows over the cached ones, without those it trashes). */
function restoredRows(db: DbCache, txn: Txn, dbId: string, trashed: ReadonlySet<string>): CachedRow[] {
  const out = new Map<string, CachedRow>();
  for (const r of db.rows.values()) if (!trashed.has(r.id)) out.set(r.id, r);
  for (const [id, st] of txn.staged) if (st.db === dbId && !st.trashed && !trashed.has(id)) out.set(id, st.row);
  return [...out.values()];
}
