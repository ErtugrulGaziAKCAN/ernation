import { THIN_D1_CALLS } from './history/thin';
import { DRAIN_D1_CALLS } from './rooms/purge';
import { LINKED_CLEANUP_D1_CALLS } from './databases/linked-cleanup';
import { UPLOAD_PURGE_D1_CALLS } from './v1/file-uploads';
import { BACKUP_WATCH_D1_CALLS } from './backup/report';

// The daily cron's subrequest budget (F5). Its own module: the Worker's entry (index.ts) may
// export only handlers and Durable Object classes.

/** Subrequests one invocation may make on the Free plan; the daily cron's jobs share one invocation. */
export const CRON_SUBREQUESTS = 50;
/**
 * D1 calls each cron job makes at most (cron.test.ts holds a whole run to their sum). D1 counts
 * among the "Cloudflare services" subrequests, so the room purges get what these leave.
 */
export const CRON_D1_CALLS = {
  // The trash purge: its D1 batch and the Workspace DO call that drops its rows from relations.
  // The owner's maintenance flag (P8-R105): read first; while it is on no job runs.
  maintenance: 1,
  trash: 2, auth: 1, register: 1, grants: 1, signups: 1, handoffs: 1, files: 1, thinning: THIN_D1_CALLS, rooms: DRAIN_D1_CALLS,
  // The weekly linked-view cleanup (Mondays; counted every day, so a Monday run fits too).
  linkedViews: LINKED_CLEANUP_D1_CALLS,
  // The search backfill (P6-R63): one Workspace DO call that starts or resumes it (the DO's own D1 calls are not the cron's).
  backfill: 1,
  // Notifications archived more than 180 days ago (Plan 6 Task 7, F48): one DELETE.
  notifications: 1,
  // Expired staged uploads (/v1/file_uploads, Plan 7 Task 7): its read and write batches. Its Files
  // calls (one per shard holding an expired upload, at most FILES_MAX_SHARDS) come out of the same 50:
  // index.ts takes the number it made off the room purges' share.
  uploads: UPLOAD_PURGE_D1_CALLS,
  // The backup watch (Plan 9 Task 3, F23): its read, then one batch with the owners' new items and
  // the delete of old backup_runs rows.
  backup: BACKUP_WATCH_D1_CALLS,
};
export const cronD1Calls = () => Object.values(CRON_D1_CALLS).reduce((a, b) => a + b, 0);

