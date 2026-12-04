import { fail } from '../auth/http';
import { UUID_V4_SQL } from '../comments/notify';
import type { Env } from '../env';

// Plan 9 Task 3: the backup tool's run reports, the owners' backup alerts and the owner's status.
// - POST /api/backup/report (backup key): one `backup_runs` row per nightly or drill; a failed
//   nightly tells every active owner at once.
// - The daily cron's watch: a nightly not done for 36 h, or a restore drill not done for 35 days,
//   becomes an item in every active owner's Inbox (at most one a day and one a week).
// - GET /api/backup/status (the owner's web session): what Settings › Yedekler shows.
// The owners' items are `system` notifications (F24, P9-R75): `actor_id 'system'`, `page_id ''`,
// no thread, comment, block, property or connection, `snippet '<code>:<n>'`; each insert moves its
// recipient's `inbox_seq` (their open windows refetch the Inbox on their next poll). Never content:
// counts, sizes, the manifest name and error codes only.

/** A run report's body (the tool's `BackupReport`, tools/backup/src/target.ts). */
export type BackupReport = {
  kind: 'nightly' | 'drill';
  ok: boolean;
  started_at: number;
  finished_at: number;
  manifest?: string;
  bytes?: number;
  files?: number;
  code?: string;
};

/** A night's set name (`gece-2026-12-04`, a second set that night `gece-2026-12-04-2`). */
export const MANIFEST_NAME = /^gece-\d{4}-\d{2}-\d{2}(-\d+)?$/;
/** A failure's code. */
export const REPORT_CODE = /^[a-z_]{1,40}$/;
/** A report body is a few hundred bytes. */
export const REPORT_BODY_BYTES = 2048;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** No successful nightly for this long → `backup_stale`. */
export const STALE_AFTER_MS = 36 * HOUR;
/** An unread `backup_stale` item younger than this holds the next one back (at most one a day). */
export const STALE_REPEAT_MS = DAY;
/** No successful drill for this long (or, before the first drill, since the first nightly) → `drill_due`. */
export const DRILL_AFTER_MS = 35 * DAY;
/** A `drill_due` item younger than this, read or not, holds the next one back (at most one a week). */
export const DRILL_REPEAT_MS = 7 * DAY;
/** `backup_runs` rows older than this are deleted by the watch. */
export const RUNS_KEEP_MS = 400 * DAY;
/** D1 Time Travel's window on the Free plan (spec §13), shown on Settings › Yedekler. */
export const TIME_TRAVEL_DAYS = 7;
/** D1 calls the watch makes at most (cron-budget.ts `backup`). */
export const BACKUP_WATCH_D1_CALLS = 2;

export type SystemCode = 'backup_stale' | 'backup_failed' | 'drill_due';

/** The people a system item goes to: every active owner (not disabled, not pending, not a placeholder). */
const ACTIVE_OWNERS = `SELECT id FROM users WHERE role = 'owner' AND disabled_at IS NULL AND status = 'active' AND placeholder = 0`;

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** A report body, or a 400 `invalid_request` (F39): exactly the known fields, each of its shape. */
export function parseReport(v: Record<string, unknown>): BackupReport {
  const known = ['kind', 'ok', 'started_at', 'finished_at', 'manifest', 'bytes', 'files', 'code'];
  const valid =
    Object.keys(v).every((k) => known.includes(k)) &&
    (v.kind === 'nightly' || v.kind === 'drill') &&
    typeof v.ok === 'boolean' &&
    isInt(v.started_at) &&
    isInt(v.finished_at) &&
    (v.manifest === undefined || (typeof v.manifest === 'string' && MANIFEST_NAME.test(v.manifest))) &&
    (v.bytes === undefined || isInt(v.bytes)) &&
    (v.files === undefined || isInt(v.files)) &&
    (v.code === undefined || (typeof v.code === 'string' && REPORT_CODE.test(v.code)));
  if (!valid) fail(400, 'invalid_request');
  return v as BackupReport;
}

/**
 * The statements that give every active owner one `system` item `<code>:<n>` at `now`, then move
 * those owners' `inbox_seq` (found through `notifications_unread`: their unread item of this batch).
 * `only` limits it to these owners (the watch's choice); null: every active owner.
 */
export function systemNoticeStatements(db: D1Database, code: SystemCode, n: string | number, now: number, only: string[] | null = null): D1PreparedStatement[] {
  const snippet = `${code}:${n}`;
  const who = only === null ? ACTIVE_OWNERS : `${ACTIVE_OWNERS} AND id IN (SELECT value FROM json_each(?3))`;
  const binds = only === null ? [snippet, now] : [snippet, now, JSON.stringify(only)];
  return [
    db.prepare(
      `INSERT INTO notifications (id, user_id, kind, page_id, thread_id, comment_id, block_id, property_id, actor_id, snippet, created_at, via)
       SELECT ${UUID_V4_SQL}, u.id, 'system', '', NULL, NULL, NULL, NULL, 'system', ?1, ?2, NULL FROM (${who}) u`,
    ).bind(...binds),
    db.prepare(
      `UPDATE users SET inbox_seq = inbox_seq + 1 WHERE id IN (
         SELECT n.user_id FROM notifications n INDEXED BY notifications_unread
         WHERE n.user_id IN (${who}) AND n.archived_at IS NULL AND n.read_at IS NULL AND n.created_at = ?2 AND n.kind = 'system' AND n.snippet = ?1)`,
    ).bind(...binds),
  ];
}

/**
 * POST /api/backup/report: one `backup_runs` row; a failed nightly also tells every active owner
 * (`backup_failed:<code>`, `backup_failed` when the tool sent no code). One D1 call.
 */
export async function recordReport(db: D1Database, r: BackupReport, now: number): Promise<void> {
  const insert = db
    .prepare('INSERT INTO backup_runs (kind, ok, started_at, finished_at, manifest, bytes, files, code) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)')
    .bind(r.kind, r.ok ? 1 : 0, r.started_at, r.finished_at, r.manifest ?? null, r.bytes ?? null, r.files ?? null, r.code ?? null);
  const tell = r.kind === 'nightly' && !r.ok ? systemNoticeStatements(db, 'backup_failed', r.code ?? 'backup_failed', now) : [];
  await db.batch([insert, ...tell]);
}

/**
 * GET /api/backup/status as JSON text built by D1: `{ configured, last_ok, last_failure, last_drill,
 * time_travel_days }`, each `last_*` the newest such row through `backup_runs_kind`. One D1 call.
 */
export const BACKUP_STATUS_SQL = `SELECT json_object(
    'configured', json(CASE WHEN EXISTS (SELECT 1 FROM backup_runs) THEN 'true' ELSE 'false' END),
    'last_ok', json((SELECT json_object('at', finished_at, 'manifest', manifest, 'bytes', bytes, 'files', files)
      FROM backup_runs WHERE kind = 'nightly' AND ok = 1 ORDER BY finished_at DESC LIMIT 1)),
    'last_failure', json((SELECT json_object('at', finished_at, 'code', code)
      FROM backup_runs WHERE kind = 'nightly' AND ok = 0 ORDER BY finished_at DESC LIMIT 1)),
    'last_drill', json((SELECT json_object('at', finished_at, 'ok', json(CASE ok WHEN 1 THEN 'true' ELSE 'false' END))
      FROM backup_runs WHERE kind = 'drill' ORDER BY finished_at DESC LIMIT 1)),
    'time_travel_days', ${TIME_TRAVEL_DAYS}) AS status`;

export async function backupStatus(db: D1Database): Promise<string> {
  return (await db.prepare(BACKUP_STATUS_SQL).first<string>('status'))!;
}

type WatchRead = {
  configured: number;
  nightly: number | null;
  drill: number | null;
  first: number | null;
  owners: string;
};

/**
 * The daily cron's backup watch (F23): two D1 calls at most. Call 1 reads the last ok nightly, the
 * last ok drill, the first report (whether any `backup_runs` row exists: "configured"), and for
 * every active owner their newest unread `backup_stale` item of the last day and their newest
 * `drill_due` item of the last week (unarchived, read or not). Only when configured, call 2 is one
 * batch: the new items with their `inbox_seq` moves, and the delete of rows older than 400 days.
 * - no ok nightly for 36 h (none yet: since the first report) → `backup_stale:<hours>`;
 * - no ok drill for 35 days (none yet: since the first nightly) → `drill_due:<days>`.
 * Answers the owners told, once per item.
 */
export async function backupWatch(env: Pick<Env, 'DB'>, now: number): Promise<{ notified: string[] }> {
  const db = env.DB;
  const read = await db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM backup_runs) AS configured,
         (SELECT MAX(finished_at) FROM backup_runs WHERE kind = 'nightly' AND ok = 1) AS nightly,
         (SELECT MAX(finished_at) FROM backup_runs WHERE kind = 'drill' AND ok = 1) AS drill,
         (SELECT MIN(finished_at) FROM backup_runs WHERE kind = 'nightly') AS first,
         (SELECT json_group_array(json_object('id', o.id,
            'stale', (SELECT MAX(n.created_at) FROM notifications n INDEXED BY notifications_unread
              WHERE n.user_id = o.id AND n.archived_at IS NULL AND n.read_at IS NULL AND n.created_at > ?2
                AND n.kind = 'system' AND n.snippet LIKE 'backup\\_stale:%' ESCAPE '\\'),
            'drill', (SELECT MAX(n.created_at) FROM notifications n INDEXED BY notifications_user
              WHERE n.user_id = o.id AND n.archived_at IS NULL AND n.created_at > ?3
                AND n.kind = 'system' AND n.snippet LIKE 'drill\\_due:%' ESCAPE '\\')))
          FROM (${ACTIVE_OWNERS}) o) AS owners`,
    )
    .bind(now, now - STALE_REPEAT_MS, now - DRILL_REPEAT_MS)
    .first<WatchRead>();
  if (!read?.configured) return { notified: [] };
  const owners = JSON.parse(read.owners) as { id: string; stale: number | null; drill: number | null }[];
  const stmts: D1PreparedStatement[] = [];
  const notified: string[] = [];

  const staleSince = read.nightly ?? read.first;
  if (staleSince !== null && now - staleSince > STALE_AFTER_MS) {
    const to = owners.filter((o) => o.stale === null).map((o) => o.id);
    if (to.length) {
      stmts.push(...systemNoticeStatements(db, 'backup_stale', Math.floor((now - staleSince) / HOUR), now, to));
      notified.push(...to);
    }
  }
  const drillSince = read.drill ?? read.first;
  if (drillSince !== null && now - drillSince > DRILL_AFTER_MS) {
    const to = owners.filter((o) => o.drill === null).map((o) => o.id);
    if (to.length) {
      stmts.push(...systemNoticeStatements(db, 'drill_due', Math.floor((now - drillSince) / DAY), now, to));
      notified.push(...to);
    }
  }
  stmts.push(db.prepare('DELETE FROM backup_runs WHERE finished_at < ?1').bind(now - RUNS_KEEP_MS));
  await db.batch(stmts);
  return { notified };
}
