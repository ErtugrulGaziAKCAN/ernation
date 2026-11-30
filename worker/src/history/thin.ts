// Version history thinning (spec §4, final fix wave F3). History is the main consumer of the D1
// database's space: every snapshot is a full gzip of the page's Yjs state, written every 10 min
// while someone edits. So the daily cron checks the database's size, and above 70 % of its limit
// it thins history by age: every version younger than 7 days stays; from 7 to 90 days one per page
// and UTC day (the newest of the day); older than 90 days one per page and week (the newest of the
// week). Each run logs the size it found (`D1_ABOVE_70`), and the owner sees the warning in
// Ayarlar › Çalışma alanı (GET /api/workspace/usage).

/**
 * The Workers Free plan's limit for one D1 database: 500 MB (developers.cloudflare.com/d1/platform/limits,
 * "Maximum database size … 500 MB (Free)"; the 5 GB is the account's total over all databases).
 */
export const D1_DATABASE_LIMIT_BYTES = 500_000_000;
/** Thinning starts above this share of the limit (and the owner's warning shows). */
export const THIN_AT = 0.7;
/** Versions younger than this are kept whole. */
export const KEEP_ALL_MS = 7 * 86_400_000;
/** Versions younger than this (and older than KEEP_ALL_MS) keep one per page and day; older ones one per page and week. */
export const KEEP_DAILY_MS = 90 * 86_400_000;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
/** Rows deleted per run at most: the free plan writes 100.000 D1 rows a day; the rest waits for the next run. */
export const THIN_ROWS_PER_RUN = 10_000;
/** D1 calls one run makes at most (the cron's subrequest budget counts them). */
export const THIN_D1_CALLS = 2;

/** The database's size now: a trivial statement's `meta.size_after` (no rows read). One D1 call. */
export async function databaseBytes(db: D1Database): Promise<number> {
  return (await db.prepare('SELECT 1').run()).meta.size_after ?? 0;
}

/**
 * One D1 call when there is room. Above 70 % one more, a batch: what history holds (for the log
 * line) and one statement that deletes every row older than 7 days that is not the newest of its
 * page and bucket (the UTC day up to 90 days back, the week before that), at most
 * THIN_ROWS_PER_RUN a run.
 */
export async function thinHistory(
  db: D1Database,
  now: number,
  opts: { limitBytes?: number } = {},
): Promise<{ deleted: number; bytes: number }> {
  const limit = opts.limitBytes ?? D1_DATABASE_LIMIT_BYTES;
  const bytes = await databaseBytes(db);
  if (bytes <= THIN_AT * limit) return { deleted: 0, bytes };
  // Day buckets are the UTC day number (≥ 0); week buckets are negative, so the two never meet.
  const [held, res] = await db.batch([
    db.prepare('SELECT COUNT(*) AS rows, COALESCE(SUM(bytes), 0) AS bytes FROM history'),
    db.prepare(
      `DELETE FROM history WHERE id IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (
             PARTITION BY page_id, CASE WHEN at >= ?2 THEN at / ${DAY_MS} ELSE -1 - at / ${WEEK_MS} END
             ORDER BY at DESC, id DESC) AS n
           FROM history WHERE at < ?1
         ) WHERE n > 1 LIMIT ?3
       )`,
    ).bind(now - KEEP_ALL_MS, now - KEEP_DAILY_MS, THIN_ROWS_PER_RUN),
  ]);
  const h = held!.results[0] as { rows: number; bytes: number };
  const deleted = res!.meta.changes ?? 0;
  console.warn('D1_ABOVE_70', { bytes, limit, historyBytes: h.bytes, historyRows: h.rows, deleted });
  return { deleted, bytes };
}
