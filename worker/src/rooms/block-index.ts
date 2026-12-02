// The container block index (Plan 7 Task 5, migration 0030): which page holds a block that has
// children (`containerIds`), so /v1/blocks/:id finds the block's page room. The page room keeps the
// sorted list its last D1 copy that landed wrote (`IndexState`, the room's `containers` table) and
// appends the difference to the copy's batch, so the rows land with the body or not at all (Plan 6's
// refs pattern). Most edits change no container and add no statement.

/** What the last landed copy of a page indexed: its container ids, sorted. null: unknown (a room stored before migration 0030, or never copied): the next write is a baseline. */
export type IndexState = string[] | null;

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The ids in sorted `a` that sorted `b` lacks. */
function minus(a: string[], b: string[]): string[] {
  const out: string[] = [];
  let j = 0;
  for (const x of a) {
    while (j < b.length && b[j]! < x) j++;
    if (b[j] !== x) out.push(x);
  }
  return out;
}

/**
 * New ids of page `pageId`, inserted only while the page exists; an id another page held moves to
 * this one (a block id is unique per document, not per workspace: a duplicated page shares its
 * source's ids until edited, and the page copied last answers for them). Rows already right cost no write.
 */
function insertStmt(db: D1Database, pageId: string, ids: string[]): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO block_index (block_id, page_id) SELECT value, ?1 FROM json_each(?2) WHERE EXISTS (SELECT 1 FROM pages WHERE id = ?1)
       ON CONFLICT (block_id) DO UPDATE SET page_id = excluded.page_id WHERE page_id <> excluded.page_id`,
    )
    .bind(pageId, JSON.stringify(ids));
}

/**
 * The statements one D1 copy of page `pageId` adds for its container ids `next` (sorted), given what
 * the last landed copy wrote (`prev`):
 * - `prev` known: the ids that went are deleted and the new ones inserted; nothing changed, nothing;
 * - `prev` null (a baseline): every row of the page not in `next` is deleted and `next` inserted
 *   (rows the backfill or an earlier copy already wrote cost no write).
 */
export function blockIndexStatements(db: D1Database, pageId: string, next: string[], prev: IndexState): D1PreparedStatement[] {
  if (prev === null) {
    return [
      db.prepare(`DELETE FROM block_index WHERE page_id = ?1 AND block_id NOT IN (SELECT value FROM json_each(?2))`).bind(pageId, JSON.stringify(next)),
      ...(next.length ? [insertStmt(db, pageId, next)] : []),
    ];
  }
  if (sameList(prev, next)) return [];
  const gone = minus(prev, next);
  const added = minus(next, prev);
  return [
    ...(gone.length ? [db.prepare(`DELETE FROM block_index WHERE page_id = ?1 AND block_id IN (SELECT value FROM json_each(?2))`).bind(pageId, JSON.stringify(gone))] : []),
    ...(added.length ? [insertStmt(db, pageId, added)] : []),
  ];
}

/** True when `next` must be stored after its copy landed. */
export const indexStateChanged = (prev: IndexState, next: string[]): boolean => prev === null || !sameList(prev, next);
