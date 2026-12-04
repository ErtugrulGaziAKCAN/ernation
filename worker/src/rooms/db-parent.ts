// Which block holds a database in its parent page's body (Plan 7 Task 9c, migration 0038):
// `databases.parent_block`, Notion's `database_parent: { type: 'block_id' }` (and the database
// object's `parent`) for a database inside a column or a toggle. The page room writes it with its D1
// copy, as it writes the container index (block-index.ts): it keeps the pairs its last landed copy
// wrote (`PlacementState`, the room's `placements` table) and adds one statement to the copy's batch
// only when they change, so most edits cost nothing. A read trusts the column only while the block
// is in that page's container index (`parentBlockSql`): a database moved elsewhere, or a block that
// left, reads as its page without any clean-up write.

/** What the last landed copy wrote: `[database or page id, holding block id]`, sorted (`nestedOwnBlocks`). null: unknown (a baseline is due). */
export type PlacementState = [string, string][] | null;

export const placementChanged = (prev: PlacementState, next: [string, string][]) => prev === null || JSON.stringify(prev) !== JSON.stringify(next);

/**
 * The statement that brings page `pageId`'s child databases' `parent_block` to `next`, or null when
 * nothing changed since `prev`. It touches only databases whose parent is this page: those `next`
 * names, those `prev` named and `next` does not (back to the top: NULL), and on a baseline (`prev`
 * null) every child database of the page. Rows already right cost no write.
 */
export function placementStatement(db: D1Database, pageId: string, next: [string, string][], prev: PlacementState): D1PreparedStatement | null {
  if (!placementChanged(prev, next)) return null;
  const named = new Set(next.map(([id]) => id));
  const left = prev === null ? [] : prev.map(([id]) => id).filter((id) => !named.has(id));
  const block = `(SELECT j.value ->> '$[1]' FROM json_each(?2) j WHERE j.value ->> '$[0]' = databases.page_id)`;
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
  `(SELECT bi.block_id FROM block_index bi WHERE bi.block_id = ${stored} AND bi.page_id = ${parent})`;
