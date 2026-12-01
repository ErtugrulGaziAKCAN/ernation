import { insertChangesSql, type Writer } from '../changes';
import { bumpDatabasesSql, databasesChangedSql, STAMP_ROWS } from './bypass';
import type { RowsCtx } from './rows';

// Rows deleted for good (the trash's "Kalıcı olarak sil" and the daily cron, PR8-R1 e) leave the
// relation values of every other row that named them: in their own database (a self relation,
// sub-items) and in every database whose relation property targets theirs, two-way partners and
// one-way relations alike. Run inside the Workspace DO (`purgedRows`), which then recomputes what
// read those values and tells the open views.

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Databases whose rows one D1 read batch scans (one statement each, per id chunk). */
const MAX_DATABASES = 40;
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
 * one read batch per 40 related databases (a statement per database and id chunk, each reading that
 * database's rows); one write batch that moves each changed database's version once and stamps its
 * rows with it (databases/bypass.ts: the DO's cache re-reads exactly them), with one `row` change per
 * database. Every bound list stays under PARAM_MAX_CHARS. Answers the databases it changed. The
 * writer is the system (PR8-R2): nobody is credited with edits to databases they may not see.
 */
export async function dropFromRelations(ctx: RowsCtx, rows: { id: string; db: string }[], by: Writer): Promise<string[]> {
  if (rows.length === 0) return [];
  const { d1 } = ctx;
  const gone = new Set(rows.map((r) => r.id));
  const idChunks = chunksOf([...gone], IDS_PER_CHUNK).map((c) => JSON.stringify(c));
  const targets = JSON.stringify([...new Set(rows.map((r) => r.db))]);
  const props = (
    await d1
      .prepare(
        `SELECT d.page_id AS db, x.value ->> '$.id' AS prop FROM databases d, json_each(d.schema, '$.properties') x
         WHERE x.value ->> '$.type' = 'relation' AND x.value ->> '$.config.target' IN (SELECT value FROM json_each(?1))`,
      )
      .bind(targets)
      .all<{ db: string; prop: string }>()
  ).results;
  const byDb = new Map<string, string[]>();
  for (const p of props) byDb.set(p.db, [...(byDb.get(p.db) ?? []), p.prop]);
  if (byDb.size === 0) return [];
  const updates = new Map<string, string>();
  const touched = new Set<string>();
  for (const part of chunksOf([...byDb.entries()], MAX_DATABASES)) {
    const work = part.flatMap(([db, keys]) => idChunks.map((ids) => ({ db, keys, ids })));
    const found = await d1.batch(
      work.map(({ db, keys, ids }) =>
        d1
          .prepare(
            `SELECT id, props FROM pages WHERE parent_id = ?1 AND kind = 'row' AND EXISTS (
               SELECT 1 FROM json_each(pages.props) k, json_each(k.value) v
               WHERE k.key IN (SELECT value FROM json_each(?2)) AND k.type = 'array' AND v.value IN (SELECT value FROM json_each(?3)))`,
          )
          .bind(db, JSON.stringify(keys), ids),
      ),
    );
    work.forEach(({ db, keys }, j) => {
      for (const r of (found[j]?.results ?? []) as { id: string; props: string }[]) {
        touched.add(db);
        const values = JSON.parse(updates.get(r.id) ?? r.props ?? '{}') as Record<string, unknown>;
        for (const k of keys) {
          if (!Array.isArray(values[k])) continue;
          const kept = strings(values[k]).filter((x) => !gone.has(x));
          if (kept.length) values[k] = kept;
          else delete values[k];
        }
        updates.set(r.id, JSON.stringify(values));
      }
    });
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
