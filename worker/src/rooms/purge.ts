import { ROOM_RESET } from './page-room';
import type { Env } from '../env';
import { filesStub } from '../files/files-do';

/** D1 calls one `drainRoomPurges` makes at most: the queue and shards batch, and the delete of the done rows. */
export const DRAIN_D1_CALLS = 2;

/**
 * The daily cron's second half of a trash purge: pages deleted for good were queued in
 * `room_purge_queue` (purgeTrash, which already dropped their `files` rows and gave their
 * bytes back to `files_bytes` and `file_shards`); their rooms' storage and their file chunks
 * (`Files.deleteForPages`, one call per shard ever used: the rows no longer say which shard held
 * what) are emptied here, and the rows of the pages whose room succeeded are dropped. A failing
 * room stays queued for the next run; a failing file delete in any shard keeps them all.
 * The stub is used directly (not `room()`): purging needs no `onLoad`, which would read D1.
 *
 * `subrequests` is what this run may spend (the free plan allows 50 an invocation, shared by
 * every cron job: index.ts passes what the others leave): its own D1 calls (DRAIN_D1_CALLS), one
 * Files call per shard, and one call per room, so the rooms taken are what remains.
 * `queuedAt` takes only the rows queued at that moment: "Kalıcı olarak sil" (pages/routes.ts)
 * drains what it just deleted, as far as its own request's subrequests reach.
 */
export async function drainRoomPurges(
  env: Env,
  now: number,
  subrequests = 50,
  queuedAt: number | null = null,
  opts: { reset?: boolean; tally?: (results: D1Result[]) => unknown } = {},
): Promise<number> {
  const tally = opts.tally ?? (() => undefined);
  const batch = await env.DB.batch([
    env.DB.prepare(
      `SELECT page_id FROM room_purge_queue WHERE queued_at <= ?1 AND (?3 IS NULL OR queued_at = ?3) ORDER BY queued_at
       LIMIT max(0, ?2 - max(1, (SELECT COUNT(*) FROM file_shards)))`,
    ).bind(now, subrequests - DRAIN_D1_CALLS, queuedAt),
    env.DB.prepare('SELECT shard FROM file_shards ORDER BY shard'),
  ]);
  tally(batch);
  const [queue, used] = batch;
  const rows = queue!.results as { page_id: string }[];
  if (rows.length === 0) return 0;
  const shards = (used!.results as { shard: number }[]).map((r) => r.shard);
  if (!shards.includes(0)) shards.unshift(0);
  const ids = rows.map((r) => r.page_id);
  const settled = await Promise.allSettled([
    ...shards.map((n) => filesStub(env, n).deleteForPages(ids)),
    // `reset` (an import discard, P8-R101): a room still in memory ends itself, so its next use (a re-import
    // of the same id) starts afresh instead of staying purged until evicted; its ROOM_RESET answer means done.
    ...rows.map(({ page_id }) => {
      const stub = env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(page_id));
      return opts.reset ? stub.purge({ reset: true }).catch((e: unknown) => { if (!String(e).includes(ROOM_RESET)) throw e; }) : stub.purge();
    }),
  ]);
  const chunks = settled.slice(0, shards.length);
  const results = settled.slice(shards.length);
  if (chunks.some((r) => r.status === 'rejected')) {
    console.error('FILES_PURGE_FAILED', rows.length);
    return 0;
  }
  const done = rows.filter((_, i) => results[i]!.status === 'fulfilled').map((r) => r.page_id);
  for (const [i, r] of results.entries()) if (r.status === 'rejected') console.error('ROOM_PURGE_FAILED', rows[i]!.page_id);
  if (done.length > 0) {
    tally([await env.DB.prepare(`DELETE FROM room_purge_queue WHERE page_id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(done)).run()]);
  }
  return done.length;
}
