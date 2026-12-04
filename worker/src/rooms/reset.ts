import type { Env } from '../env';
import { ROOM_RESET, type PageRoom } from './page-room';

/** Pages whose rooms one call of the room reset empties (one Durable Object call each: the free plan's 50 subrequests). */
export const ROOM_RESET_BATCH = 40;

/**
 * One step of the room reset after a D1 rewind or restore (Plan 8 Task 12 P8-R97, factored here by Plan 9
 * Task 2, P9-R59; mounted twice: the owner's `POST /api/workspace/rooms/reset` and the backup key's
 * `POST /api/backup/rooms/reset`). Empties the stored state of the next ROOM_RESET_BATCH pages' rooms after
 * `cursor` (a page id; null: from the start), in `pages.id` order: a room in memory ends itself and seeds
 * from D1 when next opened, and its sockets close with 4410 `stale` (devices drop their copy and reload).
 * `reset` counts the rooms emptied before the first that failed; `cursor` is the place reached (a retry
 * resumes there; null when `done`). Files and the Workspace DO are not touched here.
 */
export async function resetRoomsStep(env: Env, cursor: string | null): Promise<{ done: boolean; cursor: string | null; reset: number }> {
  const ids = (await env.DB.prepare(`SELECT id FROM pages WHERE id > ?1 ORDER BY id LIMIT ?2`).bind(cursor ?? '', ROOM_RESET_BATCH).all<{ id: string }>()).results.map((r) => r.id);
  const settled = await Promise.allSettled(
    ids.map((id) =>
      (env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(id)) as DurableObjectStub<PageRoom>).purge({ reset: true, stale: true }).catch((e: unknown) => {
        // A room in memory ends itself after emptying its storage: that answer means done.
        if (!String(e).includes(ROOM_RESET)) throw e;
      }),
    ),
  );
  const failed = settled.findIndex((r) => r.status === 'rejected');
  // The place after the last room emptied (before the first that failed: the next call tries it again).
  const reached = failed >= 0 ? (failed === 0 ? cursor : ids[failed - 1]!) : (ids.at(-1) ?? cursor);
  const done = failed < 0 && ids.length < ROOM_RESET_BATCH;
  if (failed >= 0) console.error('ROOM_RESET_FAILED', ids[failed]);
  return { done, cursor: done ? null : reached, reset: failed >= 0 ? failed : ids.length };
}
