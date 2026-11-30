import type { Env } from '../env';
import { filesStub } from '../files/files-do';

/** Rooms emptied per cron run: each is one Durable Object call (plus one Files call a run), and the free plan allows 50 subrequests. */
export const ROOM_PURGES_PER_RUN = 40;

/**
 * The daily cron's second half of a trash purge: pages deleted for good were queued in
 * `room_purge_queue` (purgeTrash, which already dropped their `files` rows and gave their
 * bytes back to `files_bytes` and `file_shards`); their rooms' storage and their file chunks
 * (`Files.deleteForPages`, one call per shard ever used: the rows no longer say which shard held
 * what) are emptied here, and the rows of the pages whose room succeeded are dropped. A failing
 * room stays queued for the next run; a failing file delete in any shard keeps them all.
 * The stub is used directly (not `room()`): purging needs no `onLoad`, which would read D1.
 */
export async function drainRoomPurges(env: Env, now: number, maxRooms = ROOM_PURGES_PER_RUN): Promise<number> {
  const [queue, used] = await env.DB.batch([
    env.DB.prepare('SELECT page_id FROM room_purge_queue WHERE queued_at <= ? ORDER BY queued_at LIMIT ?').bind(now, Math.max(0, maxRooms)),
    env.DB.prepare('SELECT shard FROM file_shards ORDER BY shard'),
  ]);
  const rows = queue!.results as { page_id: string }[];
  if (rows.length === 0) return 0;
  const shards = (used!.results as { shard: number }[]).map((r) => r.shard);
  if (!shards.includes(0)) shards.unshift(0);
  const ids = rows.map((r) => r.page_id);
  const settled = await Promise.allSettled([
    ...shards.map((n) => filesStub(env, n).deleteForPages(ids)),
    ...rows.map(({ page_id }) => env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(page_id)).purge()),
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
    await env.DB.prepare(`DELETE FROM room_purge_queue WHERE page_id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(done)).run();
  }
  return done.length;
}
