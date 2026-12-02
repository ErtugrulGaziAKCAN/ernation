import type { Env } from '../env';

// The weekly cleanup of linked views (Plan 5 Task 10, F15, P5-R77; spec §4): a linked view block
// deleted in the editor soft-deletes its `linked_views` row (DELETE /api/linked-views/:id; the block
// coming back revives it), and a block can leave a body other ways (an agent's replace, an undone
// paste, a version restore). On Mondays the daily cron purges rows soft-deleted over a day ago and
// rows over a day old whose host body (the D1 copy, at most 30 s behind the room) no longer holds
// their block: at most LINKED_CLEANUP_LIMIT a run, in one D1 call (CRON_D1_CALLS.linkedViews).

/** A link younger than this is never removed: its block may not have reached the D1 copy yet. */
export const LINKED_CLEANUP_GRACE_MS = 24 * 3_600_000;
/** Rows one run deletes at most (the rest wait for the next week's run). */
export const LINKED_CLEANUP_LIMIT = 500;
/** The D1 calls the cleanup makes (cron-budget.ts). */
export const LINKED_CLEANUP_D1_CALLS = 1;

/** Whether the daily cron run at `now` is the weekly one (Monday, UTC). */
export const isCleanupDay = (now: number) => new Date(now).getUTCDay() === 1;

/**
 * Deletes, at most `limit`, the `linked_views` rows soft-deleted over a day ago and those older
 * than a day whose host page's body no longer holds their block (`"id":"<block>"` in
 * `content_json`). Only a D1 copy written after the link was made can tell (final review M5): a
 * host whose copy is older, or that has none (a frozen room, a failing copy), keeps its links.
 * Block ids are `[A-Za-z0-9_-]` (linked.ts), so the JSON never escapes them. The number deleted.
 */
export async function cleanupLinkedViews(env: Pick<Env, 'DB'>, now: number, limit = LINKED_CLEANUP_LIMIT): Promise<number> {
  const r = await env.DB.prepare(
    `DELETE FROM linked_views WHERE id IN (
       SELECT l.id FROM linked_views l
       WHERE (l.deleted_at IS NOT NULL AND l.deleted_at < ?1)
          OR (l.created_at < ?1 AND NOT EXISTS (SELECT 1 FROM pages h WHERE h.id = l.host_id
                AND (instr(h.content_json, '"id":"' || l.block_id || '"') > 0 OR COALESCE(h.content_edited_at, 0) < l.created_at)))
       LIMIT ?2)`,
  )
    .bind(now - LINKED_CLEANUP_GRACE_MS, limit)
    .run();
  return r.meta.changes ?? 0;
}
