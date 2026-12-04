/** Page permission levels, narrowest first (spec §7). */
export const LEVELS = ['none', 'view', 'comment', 'edit_content', 'edit', 'full'] as const;
export type Level = (typeof LEVELS)[number];

export const isLevel = (v: unknown): v is Level => typeof v === 'string' && (LEVELS as readonly string[]).includes(v);

/** A level something can grant (Plan 5b, a people property's `row_access`): every level but `none`. */
export type GrantLevel = Exclude<Level, 'none'>;
export const isGrantLevel = (v: unknown): v is GrantLevel => v !== 'none' && isLevel(v);

const rank = (l: Level) => LEVELS.indexOf(l);

/** True when `have` is `need` or wider. */
export function atLeast(have: Level, need: Level): boolean {
  return rank(have) >= rank(need);
}

/**
 * A person's level on an ACL: the widest level among the grants whose
 * principal is one of theirs (`u:<id>`, `w`, `tm:<teamspace>`, `to:<teamspace>`);
 * `none` when no grant matches.
 */
export function effectiveLevel(grants: readonly { principal: string; level: Level }[], principals: readonly string[]): Level {
  let best: Level = 'none';
  for (const g of grants) if (principals.includes(g.principal) && rank(g.level) > rank(best)) best = g.level;
  return best;
}
