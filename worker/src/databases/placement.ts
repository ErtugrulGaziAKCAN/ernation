import { EMBEDDED_LOAD_LIMIT } from '@ernation/shared';
import { rankOf, rankOnPageSql, UUID } from '../acl/acl';
import { insertChangesSql } from '../changes';
import type { Env } from '../env';
import { roomStub } from '../rooms/page-room';
import { ok, refuse, type DbResult } from './result';
import { guardWritable } from '../import/lock';
import type { DbCacheStore } from './cache';
import type { Caller } from './stub';

// Inline ↔ full page (Plan 5 Task 10, F13; spec §4): a database under a page is shown either
// inside the page's body (`databases.inline` = 1, its ref block a `database` block with no link) or
// as a page of its own (its ref block a `subpage` block). POST /api/databases/:id/placement turns
// one into the other: the flag in D1 (one guarded batch), then one `writeContent` `swap_ref` call to
// the parent page's room, which swaps every ref block of the database in one Yjs transaction
// (connected editors see it live; D1 is copied at once), then one 'schema' change on the database
// (a second D1 call). A room that refuses puts the flag back instead (the second call) and the
// refusal is the answer: no change row is left for a change that did not happen.

const EDIT = rankOf('edit');
const EDIT_CONTENT = rankOf('edit_content');

type Placed = {
  kind: string; trashed_at: number | null; locked: number; r: number; title: string; inline: number;
  parent_kind: string; parent_id: string; pr: number | null; p_trashed: number | null; p_locked: number | null;
  import_run: string | null; p_import_run: string | null;
};

/**
 * Turns database `dbId` inline (`inline: true`) or into a full page: `edit` on the database
 * (unlocked, live) and `edit_content` on its parent, which must be a live page (400 `not_in_page`
 * otherwise) and unlocked (409 `page_locked`, as a content write; review M3). A parent the caller
 * cannot see answers 403 whether or not it is in the trash. Answers `{ inline }`. Two D1 calls and
 * one room call.
 */
export async function placeDatabase(env: Env, d1: D1Database, by: Caller, dbId: string, inline: boolean, store?: DbCacheStore): Promise<DbResult<{ inline: boolean }>> {
  if (!UUID.test(dbId)) return refuse(404, 'page_not_found');
  const now = Date.now();
  const guard = `EXISTS (SELECT 1 FROM pages g WHERE g.id = ?1 AND g.kind = 'database' AND g.trashed_at IS NULL AND g.locked = 0 AND ${rankOnPageSql('g', '?2')} >= ${EDIT}
      AND g.parent_kind = 'page' AND EXISTS (SELECT 1 FROM pages pp WHERE pp.id = g.parent_id AND pp.trashed_at IS NULL AND pp.locked = 0 AND ${rankOnPageSql('pp', '?2')} >= ${EDIT_CONTENT}))`;
  const res = await d1.batch([
    d1.prepare(
      `SELECT p.kind, p.trashed_at, p.locked, p.title, p.import_run, ${rankOnPageSql('p', '?2')} AS r, d.inline, p.parent_kind, p.parent_id,
              (SELECT pp.import_run FROM pages pp WHERE pp.id = p.parent_id AND p.parent_kind = 'page') AS p_import_run,
              (SELECT ${rankOnPageSql('pp', '?2')} FROM pages pp WHERE pp.id = p.parent_id AND p.parent_kind = 'page') AS pr,
              (SELECT pp.trashed_at FROM pages pp WHERE pp.id = p.parent_id AND p.parent_kind = 'page') AS p_trashed,
              (SELECT pp.locked FROM pages pp WHERE pp.id = p.parent_id AND p.parent_kind = 'page') AS p_locked
       FROM pages p JOIN databases d ON d.page_id = p.id WHERE p.id = ?1`,
    ).bind(dbId, by.id),
    d1.prepare(`UPDATE databases SET inline = ?3 WHERE page_id = ?1 AND ${guard}`).bind(dbId, by.id, inline ? 1 : 0),
  ]);
  const p = res[0]?.results[0] as Placed | undefined;
  if (!p || p.r <= 0) return refuse(404, 'page_not_found');
  if (p.trashed_at !== null) return refuse(404, 'page_not_found');
  // The database or the page whose body shows it, of the open import run (Plan 8 F6).
  const locked = guardWritable(store, [dbId], [], [p, { import_run: p.p_import_run }]);
  if (locked) return locked;
  if (p.r < EDIT) return refuse(403, 'forbidden');
  if (p.locked) return refuse(409, 'page_locked');
  if (p.parent_kind !== 'page') return refuse(400, 'not_in_page');
  // The parent's rights before its state: a hidden parent answers alike, trashed or not (review M3).
  if ((p.pr ?? 0) < EDIT_CONTENT) return refuse(403, 'forbidden');
  if (p.p_trashed !== null) return refuse(400, 'not_in_page');
  if (p.p_locked) return refuse(409, 'page_locked');
  if ((res[1]?.meta.changes ?? 0) === 0) return refuse(409, 'page_conflict');

  const to = inline ? 'database' : 'subpage';
  let refusal: string | null = null;
  try {
    const r = await roomStub(env, p.parent_id).writeContent({ pageId: p.parent_id, mode: 'swap_ref', ref: { childId: dbId, to, label: p.title }, actor: by.id });
    if (!r.ok) refusal = r.code;
  } catch (e) {
    console.warn('PLACEMENT_SWAP_FAILED', p.parent_id, e instanceof Error ? e.name : typeof e);
    refusal = 'content_save_retry';
  }
  if (refusal !== null) {
    // The body kept its blocks: the flag goes back to what the blocks say.
    if (p.inline !== (inline ? 1 : 0)) await d1.prepare('UPDATE databases SET inline = ?2 WHERE page_id = ?1').bind(dbId, p.inline).run();
    if (refusal === 'page_content_full') return refuse(413, 'page_content_full');
    if (refusal === 'page_content_frozen') return refuse(409, 'page_content_frozen');
    return refuse(503, 'content_save_retry');
  }
  // One 'schema' change, only when the flag moved and the body followed. A database turned inline
  // loads 25 rows in its first view, as one made inline does, unless that view chose its own limit
  // ("Tümü" stored as null cannot be told from never chosen: set, as Notion does; re-review N2).
  if (p.inline !== (inline ? 1 : 0)) {
    await d1.batch([
      d1.prepare(insertChangesSql(`SELECT p.id AS page_id, 'schema' AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at FROM pages p WHERE p.id = ?1`, by)).bind(dbId, by.id, now),
      ...(inline
        ? [
            d1
              .prepare(
                `UPDATE databases SET views = json_set(views, '$[0].load_limit', ?2), views_version = views_version + 1
                 WHERE page_id = ?1 AND json_type(views, '$[0]') = 'object' AND coalesce(json_type(views, '$[0].load_limit'), 'null') = 'null'`,
              )
              .bind(dbId, EMBEDDED_LOAD_LIMIT),
          ]
        : []),
    ]);
  }
  return ok({ inline });
}
