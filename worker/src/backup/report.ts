import { fail } from '../auth/http';
import { UUID_V4_SQL } from '../comments/notify';
import type { Env } from '../env';

// Plan 9 Task 3: the backup tool's run reports, the owners' backup alerts and the owner's status.
// - POST /api/backup/report (backup key): one `backup_runs` row per nightly or drill; a failed
//   nightly tells every active owner at once. A run is identified by its kind and the tool's start
//   time (`backup_runs_run`): a retried report is recorded and told once.
// - Report times are checked against the server's clock: a finish before the start or more than
//   10 minutes ahead is refused, so a bad clock cannot hide a stale backup from the watch.
// - The daily cron's watch: a nightly not done for 36 h, or a restore drill not done for 35 days,
//   becomes an item in every active owner's Inbox (at most one a day while the last one is unread,
//   and one a week however the last one was handled).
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
/** How far ahead of the server's clock a report's finish may be (runner clock drift). */
export const REPORT_CLOCK_SLACK_MS = 10 * 60_000;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** No successful nightly for this long → `backup_stale`. */
export const STALE_AFTER_MS = 36 * HOUR;
/** An unread `backup_stale` item younger than this holds the next one back (at most one a day). */
export const STALE_REPEAT_MS = DAY;
/** No successful drill for this long (or, before the first drill, since the first nightly) → `drill_due`. */
export const DRILL_AFTER_MS = 35 * DAY;
/** A `drill_due` round younger than this holds the next one back (at most one a week, read, archived or not). */
export const DRILL_REPEAT_MS = 7 * DAY;
/**
 * `meta` key: when the watch last told the owners `drill_due` (ms). Kept outside `notifications`, so
 * archiving or deleting the item does not bring a new one the next day (review round 1, finding 1).
 */
export const DRILL_TOLD_KEY = 'backup_drill_due_at';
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

/**
 * A report body, or a 400 `invalid_request` (F39): exactly the known fields, each of its shape, and
 * times the watch can trust: `finished_at` not before `started_at` and at most REPORT_CLOCK_SLACK_MS
 * ahead of `now` (a future finish would make the last backup look fresh for ever).
 */
export function parseReport(v: Record<string, unknown>, now: number): BackupReport {
  const known = ['kind', 'ok', 'started_at', 'finished_at', 'manifest', 'bytes', 'files', 'code'];
  const valid =
    Object.keys(v).every((k) => known.includes(k)) &&
    (v.kind === 'nightly' || v.kind === 'drill') &&
    typeof v.ok === 'boolean' &&
    isInt(v.started_at) &&
    isInt(v.finished_at) &&
    (v.finished_at as number) >= (v.started_at as number) &&
    (v.finished_at as number) <= now + REPORT_CLOCK_SLACK_MS &&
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
 * `only` limits it to these owners (the watch's choice); null: every active owner. `guard`: an SQL
 * condition the insert also needs (the report's: the run row was new).
 */
export function systemNoticeStatements(db: D1Database, code: SystemCode, n: string | number, now: number, only: string[] | null = null, guard = '1'): D1PreparedStatement[] {
  const snippet = `${code}:${n}`;
  const who = only === null ? ACTIVE_OWNERS : `${ACTIVE_OWNERS} AND id IN (SELECT value FROM json_each(?3))`;
  const binds = only === null ? [snippet, now] : [snippet, now, JSON.stringify(only)];
  return [
    db.prepare(
      `INSERT INTO notifications (id, user_id, kind, page_id, thread_id, comment_id, block_id, property_id, actor_id, snippet, created_at, via)
       SELECT ${UUID_V4_SQL}, u.id, 'system', '', NULL, NULL, NULL, NULL, 'system', ?1, ?2, NULL FROM (${who}) u WHERE ${guard}`,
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
 * (`backup_failed:<code>`, `backup_failed` when the tool sent no code). A report of a run already
 * recorded (same kind and start: the tool's retry) writes nothing and tells nobody: the notices'
 * insert runs only when the run row was inserted (`changes()` of the statement before it, in the same
 * batch). Answers whether the run was new. One D1 call.
 */
export async function recordReport(db: D1Database, r: BackupReport, now: number): Promise<boolean> {
  const insert = db
    .prepare(
      `INSERT INTO backup_runs (kind, ok, started_at, finished_at, manifest, bytes, files, code) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT (kind, started_at) DO NOTHING`,
    )
    .bind(r.kind, r.ok ? 1 : 0, r.started_at, r.finished_at, r.manifest ?? null, r.bytes ?? null, r.files ?? null, r.code ?? null);
  const tell = r.kind === 'nightly' && !r.ok ? systemNoticeStatements(db, 'backup_failed', r.code ?? 'backup_failed', now, null, 'changes() = 1') : [];
  const [first] = await db.batch([insert, ...tell]);
  return (first?.meta.changes ?? 0) > 0;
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
  told: number | null;
  owners: string;
};

/**
 * The daily cron's backup watch (F23): two D1 calls at most. Call 1 reads the last ok nightly, the
 * last ok drill, the first nightly report, whether any `backup_runs` row exists ("configured"), when
 * `drill_due` was last told (`meta`, DRILL_TOLD_KEY), and for every active owner their newest unread
 * `backup_stale` item of the last day. Only when configured, call 2 is one batch: the new items with
 * their `inbox_seq` moves, the `drill_due` time, and the delete of rows older than 400 days.
 * - no ok nightly for 36 h (none yet: since the first nightly report) → `backup_stale:<hours>` to each
 *   owner without an unread one under a day old (one a day until a nightly succeeds);
 * - no ok drill for 35 days (none yet: since the first nightly report) → `drill_due:<days>` to every
 *   owner, unless the last round was under 7 days ago, whatever became of its items.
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
                AND n.kind = 'system' AND n.snippet LIKE 'backup\\_stale:%' ESCAPE '\\')))
          FROM (${ACTIVE_OWNERS}) o) AS owners,
         (SELECT CAST(value AS INTEGER) FROM meta WHERE key = ?3) AS told`,
    )
    .bind(now, now - STALE_REPEAT_MS, DRILL_TOLD_KEY)
    .first<WatchRead>();
  if (!read?.configured) return { notified: [] };
  const owners = JSON.parse(read.owners) as { id: string; stale: number | null }[];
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
  if (drillSince !== null && now - drillSince > DRILL_AFTER_MS && (read.told === null || now - read.told >= DRILL_REPEAT_MS)) {
    const to = owners.map((o) => o.id);
    if (to.length) {
      stmts.push(...systemNoticeStatements(db, 'drill_due', Math.floor((now - drillSince) / DAY), now, to));
      stmts.push(
        db.prepare(`INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(DRILL_TOLD_KEY, String(now)),
      );
      notified.push(...to);
    }
  }
  stmts.push(db.prepare('DELETE FROM backup_runs WHERE finished_at < ?1').bind(now - RUNS_KEEP_MS));
  await db.batch(stmts);
  return { notified };
}
