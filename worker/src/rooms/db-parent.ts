import { nestedOwnBlocks, type Block } from '@ernation/shared';

// Which block holds a database in its parent page's body (Plan 7 Task 9c, migration 0038):
// `databases.parent_block`, Notion's `database_parent: { type: 'block_id' }` (and the database
// object's `parent`) for a database inside a column or a toggle. Its values: NULL unknown (never
// computed, or cleared by a move), '' known to sit at the top of its parent's body (or nowhere in
// it), else the holding block's id. Written by:
// - the page room with its D1 copy, as it writes the container index (block-index.ts): it keeps the
//   pairs its last landed copy wrote (`PlacementState`, the room's `placements` table) and adds one
//   statement to the copy's batch only when they change, so most edits cost nothing;
// - a duplicate or a template apply, with the copies' rewritten bodies (`copyPlacementStatements`);
// - `movePage`, which clears it (NULL) in the move's batch: the database's old column says nothing
//   about its new place;
// - the Workspace DO's parent_block pass (databases/backfill.ts), for every database still NULL.
// A read trusts a block id only while it is in that page's container index (`parentBlockSql`).
// No change-log entry is written: a placement changes no row, title, schema or access, Atlas reads
// no `database_parent`, and Notion does not bump a database whose block moved either.

/** What the last landed copy wrote: `[database or page id, holding block id]`, sorted (`nestedOwnBlocks`). null: unknown (a baseline is due). */
export type PlacementState = [string, string][] | null;

export const placementChanged = (prev: PlacementState, next: [string, string][]) => prev === null || JSON.stringify(prev) !== JSON.stringify(next);

/**
 * The statement that brings page `pageId`'s child databases' `parent_block` to `next`, or null when
 * nothing changed since `prev`. It touches only databases whose parent is this page: those `next`
 * names, those `prev` named and `next` does not (back to the top: ''), and on a baseline (`prev`
 * null) every child database of the page. Rows already right cost no write.
 */
export function placementStatement(db: D1Database, pageId: string, next: [string, string][], prev: PlacementState): D1PreparedStatement | null {
  if (!placementChanged(prev, next)) return null;
  const named = new Set(next.map(([id]) => id));
  const left = prev === null ? [] : prev.map(([id]) => id).filter((id) => !named.has(id));
  const block = `COALESCE((SELECT j.value ->> '$[1]' FROM json_each(?2) j WHERE j.value ->> '$[0]' = databases.page_id), '')`;
  const baseline = prev === null ? ` UNION SELECT id FROM pages WHERE parent_id = ?1 AND kind = 'database'` : '';
  return db
    .prepare(
      `UPDATE databases SET parent_block = ${block}
       WHERE page_id IN (SELECT j.value ->> '$[0]' FROM json_each(?2) j UNION SELECT value FROM json_each(?3)${baseline})
         AND EXISTS (SELECT 1 FROM pages p WHERE p.id = databases.page_id AND p.parent_id = ?1 AND p.parent_kind = 'page')
         AND parent_block IS NOT ${block}`,
    )
    .bind(pageId, JSON.stringify(next), JSON.stringify(left));
}

/**
 * SQL: the stored `databases.parent_block` (`stored`, an SQL expression) when that block is in the
 * container index of the database's parent page `parent` (an SQL expression), else NULL (the top of
 * the body, unknown, or stale). One index row. The caller shows it only to a reader who sees the
 * parent page.
 */
export const parentBlockSql = (stored: string, parent: string) =>
  `(SELECT bi.block_id FROM block_index bi WHERE ${stored} <> '' AND bi.block_id = ${stored} AND bi.page_id = ${parent})`;

/**
 * A copy's (duplicate, template apply) nested databases, from the copies' rewritten bodies (`bodies`:
 * copy page → its blocks' JSON): each copied database whose own block sits inside another block of
 * its parent's body gets that block (`nestedOwnBlocks`), and the block its container-index row (the
 * copy's own new ids, P7-R93), so `/v1` names the copy's column before its room ever wakes. A copied
 * database at the top stays unknown (NULL, the copy's insert) and reads as its page until the
 * parent_block pass writes ''. Guarded by the copy's `mark`; none when no body nests a database.
 */
export function copyPlacementStatements(d1: D1Database, bodies: Map<string, string>, mark: string): D1PreparedStatement[] {
  const pairs: [string, string, string][] = [];
  for (const [page, json] of bodies) {
    // Only a body that nests a page or database block (most do not) is parsed.
    if (!json.includes('"subpage"') && !json.includes('"database"')) continue;
    let blocks: unknown;
    try {
      blocks = JSON.parse(json);
    } catch {
      continue;
    }
    if (!Array.isArray(blocks)) continue;
    for (const [db, block] of nestedOwnBlocks(blocks as Block[])) pairs.push([db, block, page]);
  }
  if (pairs.length === 0) return [];
  const json = JSON.stringify(pairs);
  return [
    d1.prepare(
      `UPDATE databases SET parent_block = j.value ->> '$[1]' FROM json_each(?1) j
       WHERE databases.page_id = j.value ->> '$[0]' AND (SELECT parent_id FROM pages WHERE id = databases.page_id) = j.value ->> '$[2]' AND ${mark}`,
    ).bind(json),
    d1.prepare(
      `INSERT INTO block_index (block_id, page_id) SELECT DISTINCT j.value ->> '$[1]', j.value ->> '$[2]' FROM json_each(?1) j
       WHERE EXISTS (SELECT 1 FROM pages WHERE id = j.value ->> '$[2]') AND ${mark} ON CONFLICT (block_id) DO NOTHING`,
    ).bind(json),
  ];
}
