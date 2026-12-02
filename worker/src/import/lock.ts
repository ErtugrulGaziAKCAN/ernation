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
//   2. the Workspace DO: every write path calls `guardWritable` with its databases and rows (cached)
//      and the page rows it read from D1 (its subject, before the rank check: that rank is capped at
//      view; a link's host; schema ops' partner databases), and `commit` (every row write) runs it
//      over everything the write staged (new rows, values, relation mirrors, new options);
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
 * The Workspace DO's lock check (F6), called by every DO write path after its read and before its
 * write (P8-R74): 409 import_locked when any of `dbIds` (as cached: the op's databases, partner
 * databases of schema ops included), `rowIds` (cached rows) or `seen` (the page rows the op read
 * from D1: its subject, a link's host, a partner) belongs to the open import run; null otherwise.
 * `cache`: the DO's cache (null where an op reads D1 only). `importBatch` (Plan 8 Task 3) is the
 * only writer that skips it.
 */
export function guardWritable(
  cache: DbCacheStore | null | undefined,
  dbIds: Iterable<string>,
  rowIds: Iterable<string> = [],
  seen: Iterable<Importable | null | undefined> = [],
): DbResult<never> | null {
  for (const page of seen) if (page && isImportLocked(page)) return importLocked();
  if (!cache) return null;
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
