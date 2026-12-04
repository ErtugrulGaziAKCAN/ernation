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
 * New ids of page `pageId`, inserted only while the page exists. The first owner of an id keeps it
 * (P7-R104): an id another page holds is never moved (block ids are unique per document, not per
 * workspace: a paste across pages, a client's own blocks or an old duplicate can share one); the room
 * learns it from `ownedStmt` and gives its own block a new id. Rows already right cost no write.
 */
function insertStmt(db: D1Database, pageId: string, ids: string[], guard = '', ...binds: unknown[]): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO block_index (block_id, page_id) SELECT value, ?1 FROM json_each(?2) WHERE EXISTS (SELECT 1 FROM pages WHERE id = ?1)${guard}
       ON CONFLICT (block_id) DO NOTHING`,
    )
    .bind(pageId, JSON.stringify(ids), ...binds);
}

/** Which of `ids` another page owns, read after the insert in the same batch: `{ block_id }` rows (P7-R104). */
const ownedStmt = (db: D1Database, pageId: string, ids: string[]): D1PreparedStatement =>
  db.prepare(`SELECT block_id FROM block_index WHERE block_id IN (SELECT value FROM json_each(?2)) AND page_id <> ?1`).bind(pageId, JSON.stringify(ids));

// ---------- the daily budget of filling the index (P7-R98 F7) ----------
//
// Every path that fills the index (the Workspace DO's backfill pass, a page room's baseline: its first
// copy or first /v1/blocks read since deploy) spends one daily budget of container rows, kept in D1
// (`meta.block_index_day` = '<UTC day> <containers> <nonce>'), so all of them together write at most
// BLOCK_INDEX_DAY_CONTAINERS containers (~3 rows each) a day. A batch claims its share with a guarded
// upsert carrying its own nonce; its other statements run only while the nonce is there, so a batch
// past the budget writes no index row (and its caller learns it from `budgetCheckStmt`). A room's
// later diffs (an edit that adds or removes a container) are not budgeted: they are what an edit
// costs, as the copy itself.

/** Container rows the index fill paths write in one UTC day at most (~3 rows written each: ~30,000 of D1's 100,000 a day). */
export const BLOCK_INDEX_DAY_CONTAINERS = 10_000;
/** The `meta` key of the day's budget: '<YYYY-MM-DD> <containers spent> <nonce of the last claim>'. */
export const BLOCK_INDEX_DAY_KEY = 'block_index_day';

/** A claim on the day's budget: `n` containers, today, under `nonce` (statements below run only if it held). */
export type BudgetClaim = { n: number; day: string; nonce: string; cap: number };

export const newClaim = (n: number, cap = BLOCK_INDEX_DAY_CONTAINERS, now = Date.now()): BudgetClaim =>
  ({ n, cap, day: new Date(now).toISOString().slice(0, 10), nonce: crypto.randomUUID() });

/** The containers spent today, in SQL over `meta.value` (`?d` the day). */
const spentSql = (d: string) =>
  `(CASE WHEN substr(value, 1, 10) = ${d} THEN CAST(substr(value, 12, instr(substr(value, 12) || ' ', ' ') - 1) AS INTEGER) ELSE 0 END)`;

/**
 * The guarded upsert of a claim: it adds `n` to today's spend while that stays within `cap` (or
 * while nothing was spent today: one page larger than the whole budget still gets in, alone) and
 * leaves the claim's nonce; otherwise it changes nothing.
 */
export function budgetClaimStmt(db: D1Database, c: BudgetClaim): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO meta (key, value) SELECT ?1, ?2 || ' ' || ?3 || ' ' || ?4 WHERE true
       ON CONFLICT (key) DO UPDATE SET value = ?2 || ' ' || (${spentSql('?2')} + ?3) || ' ' || ?4
       WHERE ${spentSql('?2')} = 0 OR ${spentSql('?2')} + ?3 <= ?5`,
    )
    .bind(BLOCK_INDEX_DAY_KEY, c.day, c.n, c.nonce, c.cap);
}

/**
 * Gives back to today's spend the part of claim `c` its write did not use: placed right after that one
 * write (SQLite's `changes()` is its row count), it lowers the spend by `n - changes()` while the claim
 * holds. A pass that may write fewer rows than it claimed (a room wrote some meanwhile) is charged only
 * for the rows it wrote (Task 9c review round 2).
 */
export function budgetRefundStmt(db: D1Database, c: BudgetClaim): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE meta SET value = substr(value, 1, 10) || ' ' || MAX(0, ${spentSql('substr(value, 1, 10)')} - (?2 - changes())) || ' ' || ?3
       WHERE key = ?1 AND value LIKE '% ' || ?3 AND ?2 > changes()`,
    )
    .bind(BLOCK_INDEX_DAY_KEY, c.n, c.nonce);
}

/** SQL true while claim `?p` (its nonce) holds: the statements that write index rows guard on it. */
export const claimHeldSql = (p: string) => `EXISTS (SELECT 1 FROM meta WHERE key = '${BLOCK_INDEX_DAY_KEY}' AND value LIKE '% ' || ${p})`;

/** The claim's outcome, read in the same batch: `{ held: 1 | 0 }`. */
export const budgetCheckStmt = (db: D1Database, c: BudgetClaim): D1PreparedStatement =>
  db.prepare(`SELECT ${claimHeldSql('?1')} AS held`).bind(c.nonce);

/** What today's budget leaves (`meta.block_index_day` as read; null: nothing spent yet). */
export function budgetLeft(value: string | null | undefined, cap = BLOCK_INDEX_DAY_CONTAINERS, now = Date.now()): number {
  const day = new Date(now).toISOString().slice(0, 10);
  if (!value || value.slice(0, 10) !== day) return cap;
  return Math.max(0, cap - (Number.parseInt(value.slice(11), 10) || 0));
}

/**
 * The statements one D1 copy of page `pageId` adds for its container ids `next` (sorted), given what
 * the last landed copy wrote (`prev`):
 * - `prev` known: the ids that went are deleted and the new ones inserted; nothing changed, nothing;
 * - `prev` null (a baseline): every row of the page not in `next` is deleted and `next` inserted
 *   (rows the backfill or an earlier copy already wrote cost no write), within the day's budget
 *   (P7-R98 F7): the claim, the guarded rows, and the check whose `held` says whether the baseline
 *   landed. A baseline past the budget writes nothing and the room stays unindexed until its next
 *   copy or read.
 * Either way an inserted id another page owns stays that page's (P7-R104); `owned` reads which.
 */
export function blockIndexStatements(db: D1Database, pageId: string, next: string[], prev: IndexState, cap = BLOCK_INDEX_DAY_CONTAINERS): IndexStatements {
  if (prev === null) {
    const del = db.prepare(`DELETE FROM block_index WHERE page_id = ?1 AND block_id NOT IN (SELECT value FROM json_each(?2))`).bind(pageId, JSON.stringify(next));
    if (next.length === 0) return { statements: [del], check: -1, owned: -1 };
    const claim = newClaim(next.length, cap);
    return {
      statements: [budgetClaimStmt(db, claim), del, insertStmt(db, pageId, next, ` AND ${claimHeldSql('?3')}`, claim.nonce), budgetCheckStmt(db, claim), ownedStmt(db, pageId, next)],
      check: 3,
      owned: 4,
    };
  }
  if (sameList(prev, next)) return { statements: [], check: -1, owned: -1 };
  const gone = minus(prev, next);
  const added = minus(next, prev);
  return {
    statements: [
      ...(gone.length ? [db.prepare(`DELETE FROM block_index WHERE page_id = ?1 AND block_id IN (SELECT value FROM json_each(?2))`).bind(pageId, JSON.stringify(gone))] : []),
      ...(added.length ? [insertStmt(db, pageId, added), ownedStmt(db, pageId, added)] : []),
    ],
    check: -1,
    owned: added.length ? (gone.length ? 2 : 1) : -1,
  };
}

/**
 * A copy's index statements (`blockIndexStatements`) and where their answers are among them: `check`,
 * the baseline's budget check (P7-R98 F7; -1: none), and `owned`, the ids the insert found owned by
 * another page (P7-R104; -1: none inserted).
 */
export type IndexStatements = { statements: D1PreparedStatement[]; check: number; owned: number };

/** What a batch holding `idx` (from position `at`) says: whether its baseline landed, and the ids another page owns. */
export function indexOutcome(results: D1Result[], idx: IndexStatements, at: number): { held: boolean; owned: string[] } {
  const held = idx.check < 0 || (results[at + idx.check]?.results[0] as { held?: number } | undefined)?.held === 1;
  const owned = idx.owned < 0 || !held ? [] : ((results[at + idx.owned]?.results ?? []) as { block_id: string }[]).map((r) => r.block_id);
  return { held, owned };
}

/** True when `next` must be stored after its copy landed. */
export const indexStateChanged = (prev: IndexState, next: string[]): boolean => prev === null || !sameList(prev, next);

/** Whether a batch whose last result is a budget check (`budgetCheckStmt`) held its claim. */
export const claimHeld = (results: D1Result[]): boolean => (results.at(-1)?.results[0] as { held?: number } | undefined)?.held === 1;
