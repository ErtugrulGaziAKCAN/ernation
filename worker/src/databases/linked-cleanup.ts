import type { Env } from '../env';

// The weekly cleanup of linked views (Plan 5 Task 10, F15; spec §4): a linked view block deleted
// in the editor deletes its `linked_views` row (DELETE /api/linked-views/:id), but a block can
// leave a body other ways (a cut never pasted, an agent's replace, an undone paste, a version
// restore). On Mondays the daily cron deletes the rows whose host body (the D1 copy, at most 30 s
// behind the room) no longer holds their block. One D1 call (CRON_D1_CALLS.linkedViews).

/** A link younger than this is never removed: its block may not have reached the D1 copy yet. */
export const LINKED_CLEANUP_GRACE_MS = 24 * 3_600_000;
/** The D1 calls the cleanup makes (cron-budget.ts). */
export const LINKED_CLEANUP_D1_CALLS = 1;

/** Whether the daily cron run at `now` is the weekly one (Monday, UTC). */
export const isCleanupDay = (now: number) => new Date(now).getUTCDay() === 1;

/**
 * Deletes the `linked_views` rows older than a day whose host page's body no longer holds their
 * block (`"id":"<block>"` in `content_json`; a page with no body holds none). The number deleted.
 */
export async function cleanupLinkedViews(env: Pick<Env, 'DB'>, now: number): Promise<number> {
  const r = await env.DB.prepare(
    `DELETE FROM linked_views WHERE created_at < ?1
       AND NOT EXISTS (SELECT 1 FROM pages h WHERE h.id = linked_views.host_id AND instr(h.content_json, '"id":"' || linked_views.block_id || '"') > 0)`,
  )
    .bind(now - LINKED_CLEANUP_GRACE_MS)
    .run();
  return r.meta.changes ?? 0;
}
