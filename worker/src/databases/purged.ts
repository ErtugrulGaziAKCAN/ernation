import { insertChangesSql, type Writer } from '../changes';
import { bumpDatabasesSql, databasesChangedSql, STAMP_ROWS } from './bypass';
import type { RowsCtx } from './rows';

// Rows deleted for good (the trash's "Kalıcı olarak sil" and the daily cron, PR8-R1 e) leave the
// relation values of every other row that named them: in their own database (a self relation,
// sub-items) and in every database whose relation property targets theirs, two-way partners and
// one-way relations alike. Run inside the Workspace DO (`purgedRows`), which then recomputes what
// read those values and tells the open views.

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Statements one D1 read batch holds (one per chunk of purged ids). */
const MAX_STATEMENTS = 40;
/**
 * Characters one bound text parameter holds at most: D1 takes a value of up to 2 MB, and a character
 * of a row's values is up to 3 bytes in UTF-8 (PR8-R2). Id lists and rewritten values are cut to it.
 */
export const PARAM_MAX_CHARS = 600_000;
/** Purged ids one read statement matches (a UUID is 36 characters, 39 in a JSON list). */
const IDS_PER_CHUNK = Math.floor(PARAM_MAX_CHARS / 40);

/** `list` cut into JSON arrays of at most `per` items. */
const chunksOf = <T>(list: T[], per: number): T[][] => Array.from({ length: Math.ceil(list.length / per) }, (_, i) => list.slice(i * per, (i + 1) * per));

/** `updates` (row id → its new values as JSON text) cut into JSON objects of at most PARAM_MAX_CHARS characters. */
function objectChunks(updates: Map<string, string>): string[] {
  const out: string[] = [];
  let part: Record<string, string> = {};
  let size = 2;
  for (const [id, values] of updates) {
    const add = JSON.stringify(id).length + JSON.stringify(values).length + 2;
    if (size + add > PARAM_MAX_CHARS && Object.keys(part).length) {
      out.push(JSON.stringify(part));
      part = {};
      size = 2;
    }
    part[id] = values;
    size += add;
  }
  if (Object.keys(part).length) out.push(JSON.stringify(part));
  return out;
}

/**
 * Removes the ids `rows` (database rows deleted for good, with their databases) from the relation
 * values that hold them. D1 calls: one for the relation properties that target those databases;
 * one read batch per 40 id chunks (a statement each, reading the holders from the
 * reverse index `relation_refs`, never the related databases' rows); one write batch that moves each changed database's version once and stamps its
 * rows with it (databases/bypass.ts: the DO's cache re-reads exactly them), with one `row` change per
 * database. Every bound list stays under PARAM_MAX_CHARS. Answers the databases it changed. The
 * writer is the system (PR8-R2): nobody is credited with edits to databases they may not see.
 */
export async function dropFromRelations(ctx: RowsCtx, rows: { id: string; db: string }[], by: Writer): Promise<string[]> {
  if (rows.length === 0) return [];
  const gone = new Set(rows.map((r) => r.id));
  const found = await scan(ctx, rows);
  return writeDrops(ctx, gone, found, by);
}

/**
 * The rows of `rows` (database rows deleted for good, with their databases) that some row's relation
 * value still names (Workspace.resetAfterRewind: after a D1 rewind the cleanup of a purge made before
 * the rewound moment may never have finished). One scan, as `dropFromRelations` reads.
 */
export async function stillReferenced(ctx: RowsCtx, rows: { id: string; db: string }[]): Promise<{ id: string; db: string }[]> {
  if (rows.length === 0) return [];
  const named = new Set<string>();
  for (const h of await scan(ctx, rows)) {
    const values = JSON.parse(h.props ?? '{}') as Record<string, unknown>;
    for (const k of h.keys) for (const id of strings(values[k])) named.add(id);
  }
  return rows.filter((r) => named.has(r.id));
}

/** A row whose relation values (under `keys`, relations targeting `db`'s rows' database) name a row that left. */
export type Holder = { id: string; db: string; keys: string[] };
type Found = Holder & { props: string | null };

/** The rows naming any of `rows` in a relation that targets its database, with their values now. */
async function scan(ctx: RowsCtx, rows: { id: string; db: string }[]): Promise<Found[]> {
  const { d1 } = ctx;
  const gone = new Set(rows.map((r) => r.id));
  const idChunks = chunksOf([...gone], IDS_PER_CHUNK).map((c) => JSON.stringify(c));
  const targets = JSON.stringify([...new Set(rows.map((r) => r.db))]);
  const props = (
    await d1
      .prepare(
        `SELECT d.page_id AS db, x.value ->> '$.id' AS prop FROM databases d, json_each(d.schema, '$.properties') x
         WHERE x.value ->> '$.type' = 'relation' AND x.value ->> '$.config.target' IN (SELECT value FROM json_each(?1))
           -- A database an import discard is deleting holds nothing worth cleaning (P8-R101): its rows go too.
           AND NOT EXISTS (SELECT 1 FROM pages hp JOIN import_runs ir ON ir.id = hp.import_run WHERE hp.id = d.page_id AND ir.state = 'discarding')`,
      )
      .bind(targets)
      .all<{ db: string; prop: string }>()
  ).results;
  const byDb = new Map<string, string[]>();
  for (const p of props) byDb.set(p.db, [...(byDb.get(p.db) ?? []), p.prop]);
  const found: Found[] = [];
  if (byDb.size === 0) return found;
  // The holders come from the reverse index (relation_refs, migration 0042): the rows that name a
  // gone id, by `to_id`, so the cost follows the rows that name it, never the size of their databases
  // (F23: a scan of every row's props read 9,093 rows for a subtree of 2). Each holder is then read
  // by id and kept only if it lives in a related database; writeDrops checks its real values, so a
  // stale entry costs one read. The hints (`CROSS JOIN`, `+`) keep the walk in this order.
  const dbs = JSON.stringify([...byDb.keys()]);
  const seen = new Set<string>();
  for (const part of chunksOf(idChunks, MAX_STATEMENTS)) {
    const res = await d1.batch(
      part.map((ids) =>
        d1
          .prepare(
            `SELECT DISTINCT p.id, p.parent_id AS db, p.props FROM json_each(?1) j CROSS JOIN relation_refs r ON r.to_id = j.value CROSS JOIN pages p ON p.id = r.from_id
             WHERE +p.kind = 'row' AND +p.parent_id IN (SELECT value FROM json_each(?2))`,
          )
          .bind(ids, dbs),
      ),
    );
    for (const r of res.flatMap((x) => (x.results ?? []) as { id: string; db: string; props: string | null }[])) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      found.push({ id: r.id, db: r.db, keys: byDb.get(r.db) ?? [], props: r.props });
    }
  }
  return found;
}

/**
 * The rows whose relation values name row `row` of database `row.db` now (a move out of it, Plan 7
 * Task 4b, phase 1): read inside the DO's lock before the move, so the cleanup after it, and any
 * retry of it, touches only them (P7-R97: relations made to the row later are never removed).
 */
export async function relationHolders(ctx: RowsCtx, row: { id: string; db: string }): Promise<Holder[]> {
  return (await scan(ctx, [row])).map(({ id, db, keys }) => ({ id, db, keys }));
}

/**
 * Phase 2 of a move's cleanup: `gone` leaves the relation values (`keys`) of `holders`, as their
 * values are now (one read of those rows, then the same write as dropFromRelations). Answers the
 * databases it changed.
 */
export async function dropFromHolders(ctx: RowsCtx, gone: string, holders: Holder[], by: Writer): Promise<string[]> {
  if (holders.length === 0) return [];
  const { d1 } = ctx;
  const byId = new Map(holders.map((h) => [h.id, h]));
  const reads = chunksOf([...byId.keys()], IDS_PER_CHUNK).map((c) =>
    d1.prepare(`SELECT id, parent_id, props FROM pages WHERE id IN (SELECT value FROM json_each(?1)) AND kind = 'row'`).bind(JSON.stringify(c)),
  );
  const found: Found[] = [];
  for (const r of await d1.batch(reads)) {
    for (const row of (r.results ?? []) as { id: string; parent_id: string; props: string | null }[]) {
      const h = byId.get(row.id);
      // A holder that moved to another database since holds other relations now.
      if (h && h.db === row.parent_id) found.push({ ...h, props: row.props });
    }
  }
  return writeDrops(ctx, new Set([gone]), found, by);
}

/** `gone` out of `found`'s relation values: one write batch (versions, rows, one `row` change per database). */
async function writeDrops(ctx: RowsCtx, gone: ReadonlySet<string>, found: Found[], by: Writer): Promise<string[]> {
  const { d1 } = ctx;
  const updates = new Map<string, string>();
  const touched = new Set<string>();
  for (const r of found) {
    const values = JSON.parse(updates.get(r.id) ?? r.props ?? '{}') as Record<string, unknown>;
    let changed = false;
    for (const k of r.keys) {
      if (!Array.isArray(values[k])) continue;
      const list = strings(values[k]);
      const kept = list.filter((x) => !gone.has(x));
      if (kept.length === list.length) continue;
      changed = true;
      if (kept.length) values[k] = kept;
      else delete values[k];
    }
    if (!changed && !updates.has(r.id)) continue;
    touched.add(r.db);
    updates.set(r.id, JSON.stringify(values));
  }
  if (updates.size === 0) return [];
  const changed = JSON.stringify([...touched]);
  const now = Date.now();
  await d1.batch([
    d1.prepare(bumpDatabasesSql('SELECT value FROM json_each(?1)', '1')).bind(changed),
    ...objectChunks(updates).map((chunk) =>
      d1.prepare(`UPDATE pages SET props = (SELECT u.value FROM json_each(?1) u WHERE u.key = pages.id), ${STAMP_ROWS} WHERE id IN (SELECT key FROM json_each(?1))`).bind(chunk),
    ),
    d1.prepare(insertChangesSql(databasesChangedSql('SELECT value FROM json_each(?1)', '?2', '?3', '1'), by)).bind(changed, by.id, now),
  ]);
  return [...touched];
}

/**
 * Which of `rows` are live rows of their database again (a row that came back after a move out, or
 * a purged row a version restore re-created): their pending cleanup is dropped, so relations made to
 * them since are kept (P7-R97). One D1 call (a statement per ~6,000 rows).
 */
export async function backAgain(ctx: RowsCtx, rows: { id: string; db: string }[]): Promise<Set<string>> {
  if (rows.length === 0) return new Set();
  // An entry is ~90 characters as JSON: each bound list stays under PARAM_MAX_CHARS.
  const res = await ctx.d1.batch(
    chunksOf(rows, Math.floor(PARAM_MAX_CHARS / 100)).map((part) =>
      ctx.d1
        .prepare(
          `SELECT p.id FROM json_each(?1) j CROSS JOIN pages p ON p.id = j.value ->> '$.id'
           WHERE p.kind = 'row' AND p.parent_id = j.value ->> '$.db' AND +p.trashed_at IS NULL`,
        )
        .bind(JSON.stringify(part)),
    ),
  );
  return new Set(res.flatMap((r) => (r.results ?? []) as { id: string }[]).map((r) => r.id));
}
