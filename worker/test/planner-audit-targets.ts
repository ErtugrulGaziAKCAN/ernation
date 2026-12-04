// Target selection of the planner-trap audit (test/planner-audit.test.ts), pure so it is tested on its own
// (planner-audit-targets.test.ts). Real workspaces are not shaped like the invented fixture (rehearsal
// 2026-12-04: no subtree of 5-200 pages, no database with a unique-ID prefix among the largest), so every
// target has fallbacks, in order, and a missing address is seeded by the audit instead of failing it.

export type DbCandidate = { id: string; prefix: string | null; n: number };
export type TreeCandidate = { id: string; n: number };

/** The smallest database that says something about a scan: at least `min` rows, at most `max`, not the big one. */
export function pickSmallDb(dbs: DbCandidate[], big: string, min: number, max: number): DbCandidate | null {
  const others = dbs.filter((d) => d.id !== big && d.n > 0);
  const byAsc = [...others].sort((a, b) => a.n - b.n || (a.id < b.id ? -1 : 1));
  return byAsc.find((d) => d.n >= min && d.n <= max) ?? byAsc.find((d) => d.n >= min) ?? byAsc[0] ?? null;
}

/** The databases to look an address in: the largest with a prefix first. */
export function pickAddressDb(dbs: DbCandidate[]): DbCandidate | null {
  return [...dbs].filter((d) => d.prefix && d.n > 0).sort((a, b) => b.n - a.n || (a.id < b.id ? -1 : 1))[0] ?? null;
}

/**
 * The small subtree the tree paths run on first. Preferred: the smallest of 5..`floor` pages. Then the largest
 * of 2..`floor`; then the smallest subtree at all (a page with nothing under it). `exclude`: the page the
 * duplicate path uses. Null only when there is no page to audit.
 */
export function pickSmallTree(trees: TreeCandidate[], floor: number, exclude: string): TreeCandidate | null {
  const list = trees.filter((t) => t.id !== exclude && t.n >= 1);
  const asc = [...list].sort((a, b) => a.n - b.n || (a.id < b.id ? -1 : 1));
  return asc.find((t) => t.n >= 5 && t.n <= floor) ?? [...asc].reverse().find((t) => t.n >= 2 && t.n <= floor) ?? asc[0] ?? null;
}
