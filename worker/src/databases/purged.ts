import { insertChangesSql, type Writer } from '../changes';
import { bumpDatabasesSql, databasesChangedSql, STAMP_ROWS } from './bypass';
import type { RowsCtx } from './rows';

// Rows deleted for good (the trash's "Kalıcı olarak sil" and the daily cron, PR8-R1 e) leave the
// relation values of every other row that named them: in their own database (a self relation,
// sub-items) and in every database whose relation property targets theirs, two-way partners and
// one-way relations alike. Run inside the Workspace DO (`purgedRows`), which then recomputes what
// read those values and tells the open views.

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Databases whose rows one D1 read batch scans (one statement each). */
const MAX_DATABASES = 40;

/**
 * Removes the ids `rows` (database rows deleted for good, with their databases) from the relation
 * values that hold them. Three D1 calls (one more per 40 related databases): the relation
 * properties that target those databases, the rows holding one of the ids (one statement per
 * database, each reading that database's rows), and one write batch that moves each changed database's version once and stamps
 * its rows with it (databases/bypass.ts: the DO's cache re-reads exactly them) with one `row` change
 * per database. Answers the databases it changed.
 */
export async function dropFromRelations(ctx: RowsCtx, rows: { id: string; db: string }[], by: Writer): Promise<string[]> {
  if (rows.length === 0) return [];
  const { d1 } = ctx;
  const ids = JSON.stringify([...new Set(rows.map((r) => r.id))]);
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
  const gone = new Set(JSON.parse(ids) as string[]);
  const updates: Record<string, string> = {};
  const touched = new Set<string>();
  const dbs = [...byDb.entries()];
  for (let i = 0; i < dbs.length; i += MAX_DATABASES) {
    const part = dbs.slice(i, i + MAX_DATABASES);
    const found = await d1.batch(
      part.map(([db, keys]) =>
        d1
          .prepare(
            `SELECT id, props FROM pages WHERE parent_id = ?1 AND kind = 'row' AND EXISTS (
               SELECT 1 FROM json_each(pages.props) k, json_each(k.value) v
               WHERE k.key IN (SELECT value FROM json_each(?2)) AND k.type = 'array' AND v.value IN (SELECT value FROM json_each(?3)))`,
          )
          .bind(db, JSON.stringify(keys), ids),
      ),
    );
    part.forEach(([db, keys], j) => {
      for (const r of (found[j]?.results ?? []) as { id: string; props: string }[]) {
        touched.add(db);
        const values = JSON.parse(updates[r.id] ?? r.props ?? '{}') as Record<string, unknown>;
        for (const k of keys) {
          if (!Array.isArray(values[k])) continue;
          const kept = strings(values[k]).filter((x) => !gone.has(x));
          if (kept.length) values[k] = kept;
          else delete values[k];
        }
        updates[r.id] = JSON.stringify(values);
      }
    });
  }
  if (Object.keys(updates).length === 0) return [];
  const changed = JSON.stringify([...touched]);
  const now = Date.now();
  await d1.batch([
    d1.prepare(bumpDatabasesSql('SELECT value FROM json_each(?1)', '1')).bind(changed),
    d1.prepare(`UPDATE pages SET props = (SELECT u.value FROM json_each(?1) u WHERE u.key = pages.id), ${STAMP_ROWS} WHERE id IN (SELECT key FROM json_each(?1))`).bind(JSON.stringify(updates)),
    d1.prepare(insertChangesSql(databasesChangedSql('SELECT value FROM json_each(?1)', '?2', '?3', '1'), by)).bind(changed, by.id, now),
  ]);
  return [...touched];
}
