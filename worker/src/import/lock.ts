import { fail } from '../auth/http';
import type { DbCacheStore } from '../databases/cache';
import type { DbResult } from '../databases/result';

// The scoped import lock (Plan 8 Task 1, P8-R2, F6): while the Notion import run is open, only what
// it created is read-only (pages, databases and rows whose `pages.import_run` is set); the rest of
// ErNation stays writable. The lock sits at three choke points, so a new write path is refused by
// default (worker/test/import-census.test.ts walks every route and Workspace write method):
//   1. the permission engine: `checkLevel` (and `requireLive`, `requireLevel` on top of it) refuses
//      any level above `view` on an imported page, and `rankOnPageSql` / `hasFullSql` cap it at
//      `view` in SQL, so a write batched before its check writes nothing;
//   2. the Workspace DO: every write op refuses an imported subject on the access row it reads
//      (`isImportLocked`, before the rank check: that rank is capped at view), schema ops also any
//      imported partner database, and `commit` (every row write) runs `guardWritable` over every
//      database and row the write staged (new rows, values, relation mirrors, new options);
//   3. page rooms: the room's level comes from `rankOnPageSql` (view), so no edits, no threads.
// The import key's own writes (Plan 8 Tasks 3–4) go through `Workspace.importBatch`, the one op that
// skips it. Closing the run clears the marker (D1, the DO cache, rooms within one recheck).
// Cost: `import_run` is a column of the `pages` row every check already reads, and of the DO cache:
// no extra D1 row read.

/** The page as the lock reads it (`PageRow`, `DbCache.page`, a cached row). */
export type Importable = { import_run?: string | null };

/** True while the page, database or row belongs to the open import run. */
export const isImportLocked = (page: Importable): boolean => page.import_run !== null && page.import_run !== undefined;

/** 409 import_locked for a page of the open import run. */
export function requireNotImported(page: Importable): void {
  if (isImportLocked(page)) fail(409, 'import_locked');
}

/**
 * The Workspace DO's form of the refusal (a value, not a throw: it crosses the RPC boundary). Built
 * here rather than with result.ts `refuse`: the permission engine imports this file, and result.ts
 * reaches back to it through content.ts.
 */
export const importLocked = (): { ok: false; status: number; code: 'import_locked' } => ({ ok: false, status: 409, code: 'import_locked' });

/**
 * `rank` (an SQL rank, 0 none .. 5 full) capped at `view` (1) for the page row aliased `p` while it
 * belongs to the open import run.
 */
export const importCapSql = (p: string, rank: string) => `MIN(${rank}, CASE WHEN ${p}.import_run IS NULL THEN 5 ELSE 1 END)`;

/**
 * The Workspace DO's lock check (F6): 409 import_locked when any of `dbIds` (as cached: the op's
 * databases, partner databases of schema ops included) or `rowIds` (cached rows) belongs to the open
 * import run; null otherwise. rows.ts `commit` calls it after its read (which brought these
 * databases up to date) and before its write; `importBatch` (Plan 8 Task 3) is the only writer that skips it.
 */
export function guardWritable(cache: DbCacheStore, dbIds: Iterable<string>, rowIds: Iterable<string> = []): DbResult<never> | null {
  for (const id of dbIds) {
    const db = cache.get(id);
    if (db && isImportLocked(db.page)) return importLocked();
  }
  for (const id of rowIds) {
    // A row is the run's only while its database is (the database's page columns are read again by
    // every `ensure`): a cache that missed a close never keeps a row locked.
    const found = cache.findRow(id);
    if (found && isImportLocked(found.row) && isImportLocked(found.db.page)) return importLocked();
  }
  return null;
}
