import type { Env } from '../env';

/** Rooms emptied per cron run: each is one Durable Object call, and the free plan allows 50 subrequests. */
export const ROOM_PURGES_PER_RUN = 40;

/**
 * The daily cron's second half of a trash purge: pages deleted for good were queued in
 * `room_purge_queue` (purgeTrash); their rooms' storage is emptied here and the rows of
 * the rooms that succeeded are dropped. A failing room stays queued for the next run.
 * The stub is used directly (not `room()`): purging needs no `onLoad`, which would read D1.
 */
export async function drainRoomPurges(env: Env, now: number): Promise<number> {
  const rows = (await env.DB.prepare('SELECT page_id FROM room_purge_queue WHERE queued_at <= ? ORDER BY queued_at LIMIT ?')
    .bind(now, ROOM_PURGES_PER_RUN).all<{ page_id: string }>()).results;
  if (rows.length === 0) return 0;
  const results = await Promise.allSettled(rows.map(({ page_id }) => env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(page_id)).purge()));
  const done = rows.filter((_, i) => results[i]!.status === 'fulfilled').map((r) => r.page_id);
  for (const [i, r] of results.entries()) if (r.status === 'rejected') console.error('ROOM_PURGE_FAILED', rows[i]!.page_id);
  if (done.length > 0) {
    await env.DB.prepare(`DELETE FROM room_purge_queue WHERE page_id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(done)).run();
  }
  return done.length;
}
