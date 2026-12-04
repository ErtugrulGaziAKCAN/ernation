// Plan 5b Task 5: the grant cap. A people property with `row_access` turns every listed person into
// a row grant, kept by 0036's triggers, so one statement can write thousands of `row_access` rows
// (about 2 D1 rows written per (row, person) pair, plus one `row_granted` flip per row). Every path
// that can create many grants at once counts the pairs it would create BEFORE writing and refuses
// past `ROW_ACCESS_MAX_GRANTS` (or, for copies, past the hour's duplicate budget). Spec §4, §12.
import { rowAccessSpec, type Schema } from '@ernation/shared';
import { refuse, type DbResult } from './result';

/**
 * The most (row, person) pairs one operation may grant (O): at most 2 writes a pair and 1 a row,
 * so ≤ 10,000 + the rows' flips, a tenth of the free plan's 100,000 rows a day (P5b-R15/F10).
 */
export const ROW_ACCESS_MAX_GRANTS = 2000;

/** The refusal: 400 `too_many_steps { steps, max }` (P5b-R32: the code's existing status). */
export const tooManyGrants = (steps: number) => refuse(400, 'too_many_steps', { steps, max: ROW_ACCESS_MAX_GRANTS });

/**
 * SQL: one `n` = the (row, spec property, person) triples `spec` (a JSON `[[propId, level], …]`)
 * grants over the rows `where` selects (alias `r`), an upper bound of the grants: the person must be
 * an account, and templates and pages under one grant nothing (0036's derivation).
 */
const pairsSql = (where: string, spec: string) =>
  `SELECT COUNT(*) AS n FROM pages r JOIN json_each(${spec}) s
     JOIN json_each(r.props, '$."' || (s.value ->> 0) || '"') u
     JOIN users gu ON gu.id = u.value
   WHERE ${where} AND r.kind = 'row' AND r.template = 0 AND r.under_template = 0 AND u.type = 'text'`;

/**
 * `SELECT COUNT(*)` over database `dbId`'s rows × `json_each(spec)` × the listed people: the upper
 * bound of the pairs `spec` grants there (schema ops, restores). `spec` is `JSON.stringify(rowAccessSpec(schema))`.
 */
export function rowAccessPairsStatement(d1: D1Database, dbId: string, spec: string): D1PreparedStatement {
  return d1.prepare(pairsSql('r.parent_id = ?1', '?2')).bind(dbId, spec);
}

/**
 * The same bound for databases that already hold their `row_access_spec` (a copy's sources: the
 * copy repeats each row's values under the same spec). `ids`: database page ids. Rows under a
 * template count too: their copy lands outside it and grants (a source row that is template content
 * grants nothing itself).
 */
export function rowAccessPairsOfDatabasesStatement(d1: D1Database, ids: string[]): D1PreparedStatement {
  return d1
    .prepare(
      `SELECT COUNT(*) AS n FROM databases d JOIN pages r ON r.parent_id = d.page_id
         JOIN json_each(d.row_access_spec) s
         JOIN json_each(r.props, '$."' || (s.value ->> 0) || '"') u
         JOIN users gu ON gu.id = u.value
       WHERE d.page_id IN (SELECT value FROM json_each(?1)) AND d.row_access_spec IS NOT NULL
         AND r.kind = 'row' AND r.template = 0 AND u.type = 'text'`,
    )
    .bind(JSON.stringify(ids));
}

/**
 * The pairs that start to count when page `rootId` leaves a template's tree: the rows below it
 * (at any depth, inline databases included) that are template content now (`under_template = 1`)
 * and list people in their database's granting properties. Their `under_template` flips to 0 in one
 * walk, and 0036's `row_access_au` grants every pair in that statement.
 */
export function rowAccessPairsLeavingTemplateStatement(d1: D1Database, rootId: string): D1PreparedStatement {
  return d1
    .prepare(
      `WITH RECURSIVE sub(id) AS (
         SELECT ?1
         UNION SELECT c.id FROM pages c JOIN sub ON c.parent_id = sub.id AND c.parent_kind IN ('page', 'database'))
       SELECT COUNT(*) AS n FROM pages r JOIN databases d ON d.page_id = r.parent_id
         JOIN json_each(d.row_access_spec) s
         JOIN json_each(r.props, '$."' || (s.value ->> 0) || '"') u
         JOIN users gu ON gu.id = u.value
       WHERE r.id IN (SELECT id FROM sub) AND r.kind = 'row' AND r.template = 0 AND r.under_template = 1 AND u.type = 'text'`,
    )
    .bind(rootId);
}

/** The pairs a `rowAccessPairs…Statement` answered. */
export const pairsOf = (r: D1Result | undefined): number => (r?.results[0] as { n?: number } | undefined)?.n ?? 0;

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/**
 * The grants a write of `values` adds on one row under `schema`: the people listed in a granting
 * property that `before` (the row's values until now; none for a new row) did not list there. An
 * upper bound (a person who is no account, or listed twice, grants less).
 */
export function newGrantPairs(schema: Schema, values: Record<string, unknown>, before?: Record<string, unknown>): number {
  const spec = rowAccessSpec(schema);
  if (!spec) return 0;
  let n = 0;
  for (const [prop] of spec) {
    const had = new Set(before ? ids(before[prop]) : []);
    for (const id of new Set(ids(values[prop]))) if (!had.has(id)) n++;
  }
  return n;
}

/** D1 rows one (row, person) grant writes: the `row_access` row and its `row_access_user` index entry (the cap's "≤ 10,000 writes"). */
export const GRANT_ROWS_PER_PAIR = 2;

/**
 * The person's duplicate budget (the Workspace DO's `duplicateRefusal`) asked about `extraRows` D1
 * rows more than the hour's log holds: 429 `duplicate_limited` when the hour has no room.
 */
export type GrantBudget = (extraRows: number) => DbResult<never> | null;

/**
 * A copy of databases whose schema grants row access makes `pairs` grants (the triggers derive them
 * from the copied rows); they count against DUPLICATE_ROWS_PER_HOUR before the copy runs, at
 * GRANT_ROWS_PER_PAIR rows a pair (`countWrites` charges what the copy then wrote, grants included).
 * Past ROW_ACCESS_MAX_GRANTS pairs the copy is refused (400 `too_many_steps`) before the budget is asked.
 */
export function grantRefusal(budget: GrantBudget | undefined, pairs: number): DbResult<never> | null {
  // The hard cap (P5b-R39) first, whether or not a budget is asked: one copy never makes more than ROW_ACCESS_MAX_GRANTS grants.
  if (pairs > ROW_ACCESS_MAX_GRANTS) return tooManyGrants(pairs);
  return budget && pairs > 0 ? budget(GRANT_ROWS_PER_PAIR * pairs) : null;
}
