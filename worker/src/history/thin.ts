// Version history thinning (spec §4: "süre sınırı yok; kota %70'i geçerse 1 yıldan eski sürümler
// günde bire seyreltilir"). History is the main consumer of the D1 database's space, so the daily
// cron keeps it under the cap: while the database is above 70 % of its size limit, rows older than
// a year are thinned to the newest one per page and UTC day. Younger rows are never touched.

/**
 * The Workers Free plan's limit for one D1 database: 500 MB (developers.cloudflare.com/d1/platform/limits,
 * "Maximum database size … 500 MB (Free)"; the 5 GB is the account's total over all databases).
 */
export const D1_DATABASE_LIMIT_BYTES = 500_000_000;
/** Thinning starts above this share of the limit. */
export const THIN_AT = 0.7;
/** Versions younger than this are kept whole. */
export const KEEP_ALL_MS = 365 * 86_400_000;
/** Rows deleted per run at most: the free plan writes 100.000 D1 rows a day; the rest waits for the next run. */
export const THIN_ROWS_PER_RUN = 10_000;

/**
 * One D1 call when there is room (a trivial statement's `meta.size_after`, no rows read); above
 * 70 % one more that deletes, within one statement, every row older than `now - 365 days` that is
 * not the newest of its page and UTC day (at most THIN_ROWS_PER_RUN a run).
 */
export async function thinHistory(db: D1Database, now: number, opts: { limitBytes?: number } = {}): Promise<{ deleted: number }> {
  const limit = opts.limitBytes ?? D1_DATABASE_LIMIT_BYTES;
  const probe = await db.prepare('SELECT 1').run();
  const size = probe.meta.size_after ?? 0;
  if (size <= THIN_AT * limit) return { deleted: 0 };
  // at / 86400000: the UTC day (integer division of an INTEGER column by an integer literal).
  const res = await db.prepare(
    `DELETE FROM history WHERE id IN (
       SELECT id FROM (
         SELECT id, ROW_NUMBER() OVER (PARTITION BY page_id, at / 86400000 ORDER BY at DESC, id DESC) AS n
         FROM history WHERE at < ?1
       ) WHERE n > 1 LIMIT ?2
     )`,
  ).bind(now - KEEP_ALL_MS, THIN_ROWS_PER_RUN).run();
  return { deleted: res.meta.changes ?? 0 };
}
