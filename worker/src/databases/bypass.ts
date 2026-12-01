// Plan 1–3 writers that change many rows of a database at once (P4-R83 I2): sharing and its reset
// (acl_id), moves (acl_id), trash and restore (trashed_at) walk a subtree that can hold whole
// databases. Fired once per row, 0018's `rows_version_au` would add ~3 rows written and one
// version per row. These writers apply P4-R19's own pattern instead: one statement earlier in the
// batch moves each affected database's version once (`bumpDatabasesSql`), and the subtree's UPDATE
// stamps every row it changes with that version in the same statement (`STAMP_ROWS`), so the
// trigger's `new.dbv IS old.dbv` is false and it stays off. The Workspace DO's cache then re-reads
// exactly those rows (`dbv` above the version it holds): their ACLs and trash state, so masking stays
// right. The change log gets one `row` row per affected database (`databasesChangedSql`), never one
// per row: a `row` change on a database page means "many of its rows changed; read them again".

/**
 * The SET part of an UPDATE of `pages` (unaliased) that keeps the trigger off: a row takes its
 * database's version, which `bumpDatabasesSql` moved earlier in the same batch (versions only grow,
 * so it differs from the row's `dbv`). A row whose database has no `databases` row keeps its `dbv`
 * and the trigger handles it as before.
 */
export const STAMP_ROWS = `dbv = CASE WHEN kind = 'row' THEN COALESCE((SELECT sv.version FROM databases sv WHERE sv.page_id = pages.parent_id), dbv) ELSE dbv END`;

/**
 * Moves the version of every database among `ids` (an SQL list of page ids) once, while `cond`
 * holds. It must run before the UPDATE that uses STAMP_ROWS, under a condition no stricter than that
 * UPDATE's (a bump without a row stamped is harmless; a row stamped without a bump would hide it
 * from the DO's cache).
 */
export const bumpDatabasesSql = (ids: string, cond: string) => `UPDATE databases SET version = version + 1 WHERE page_id IN (${ids}) AND ${cond}`;

/**
 * The change-log rows of a subtree write for its databases: one `row` row per database among `ids`
 * (page_id, kind, acl_id, actor_id, at, as insertChangesSql reads them) while `cond` holds.
 */
export const databasesChangedSql = (ids: string, actor: string, at: string, cond: string) =>
  `SELECT d.id AS page_id, 'row' AS kind, d.acl_id, ${actor} AS actor_id, ${at} AS at FROM pages d WHERE d.kind = 'database' AND d.id IN (${ids}) AND ${cond}`;
