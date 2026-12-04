import { atLeast, effectiveLevel, LEVELS, type Level } from '@ernation/shared';
import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { fail, UUID, type Role } from '../auth/http';
import { requireUser } from '../auth/session';
import { bumpDatabasesSql, STAMP_ROWS } from '../databases/bypass';
import { importCapSql, requireNotImported } from '../import/lock';

// The permission engine (spec §7). Every page carries an acl_id:
//   t:<teamspace>  pages inheriting from a teamspace,
//   p:<user>       pages in that user's private section,
//   c:<page>       a page with its own permissions and its inheriting descendants.
// acl_grants(acl_id, principal, level) holds the grants; principals are
//   u:<user>, w (every non-guest), tm:<teamspace> (members), to:<teamspace> (owners).
// A person's level is the widest grant that matches one of their principals, except:
//   - a private page is `full` for the owner of that private section; while it
//     inherits the implicit p:<owner> ACL it is `none` for everyone else, whatever
//     rows acl_grants holds (the workspace owner included). Its owner may share it
//     with people (R13): it then gets a c: ACL where only u: grants count;
//   - a page of an archived (or missing) teamspace is `none` for everyone;
//   - a page, database or row of the open Notion import run (`pages.import_run`, Plan 8 F6) is at
//     most `view` in SQL (`rankOnPageSql`, `hasFullSql`), and `checkLevel` refuses anything above
//     `view` on it with 409 import_locked: it is read-only for everyone until the run closes.
// Row grants (Plan 5b): a database row's page also takes the level its people properties grant
// the caller (`row_access`, derived by migration 0036's triggers). The level is the higher of the
// ACL level and the grant, then the import cap (R8/F3). A grant applies only to the row page
// itself (its sub-pages keep the database's ACL), only on a live teamspace page or a private page
// with its own c: ACL (never under p:, P5b-R1), never on a template or under one (R22/F17), and
// never for a disabled account (`rowGrantAppliesSql`, `rowGrantApplies`). In a set of ACLs
// (`myAclsSql`) a grant is the synthetic id `r:<row>`, never stored in `pages.acl_id` or
// `acl_grants`; a page-set query tests a page with `pageSeenSql` / `pageRankInSql`. A grant never
// shares, moves, trashes, restores or purges: `hasFullSql` and those guards stay ACL-only (R10/F5).
// An invisible page is a 404 on every route, never a 403.

/** `via` (an AuthUser's): which credential proved the caller; absent or 'session' for the web session. */
export type Caller = { id: string; role: Role; via?: 'session' | 'token' | 'oauth' };

/**
 * Template content and token callers (P7-R68): a template page and everything under it
 * (`template`, `under_template`, P6-R68) do not exist for an access token or an AI connection
 * (`/v1`, MCP, `/api` with a bearer token): every lookup by id answers as for a missing page (404,
 * or left out), never 403. The web session keeps Plan 6's rules (owners and editors work on
 * templates in the app). `pageAccess` applies it to every route and tool that names a page by
 * id; SQL that lists or checks pages for such a caller adds `templateFreeSql`.
 */
export const hidesTemplates = (user: { via?: string }): boolean => user.via !== undefined && user.via !== 'session';

/** SQL true when page alias `p` is no template content (`+`: never drives an index walk). */
export const templateFreeSql = (p: string) => `(+${p}.template = 0 AND +${p}.under_template = 0)`;

export { UUID };

export type PageRow = {
  id: string;
  parent_id: string | null;
  parent_kind: 'teamspace' | 'private' | 'page' | 'database';
  kind: 'page' | 'database' | 'row';
  space_kind: 'teamspace' | 'private';
  space_id: string;
  acl_id: string;
  perm_custom: number;
  locked: number;
  title: string;
  icon: string | null;
  trashed_at: number | null;
  /** A database template (Plan 6 Task 8): it follows its database's sharing (F43). */
  template?: number;
  /** A page under a template page (P6-R68): template content, written as the template is. */
  under_template?: number;
  /** The open Notion import run that created it (Plan 8): read-only until that run closes. */
  import_run: string | null;
};

/** The page's row plus what the share menu needs about its teamspace, parent and ACL source. */
export type PageInfo = PageRow & {
  ts_name: string | null;
  ts_access: 'open' | 'closed' | 'private' | null;
  ts_archived_at: number | null;
  ts_exists: number;
  parent_acl_id: string | null;
  /** The parent page's import run (Plan 8): nothing moves out of an imported parent. */
  parent_import_run: string | null;
  src_id: string | null;
  src_title: string | null;
};

export type Grant = { principal: string; level: Level; name: string | null };

/**
 * `level`: what the caller may do; a page of the open import run is at most `view` (Plan 8 F6, the
 * cap applied once here). `readLevel`: the same without that cap, for reads gated on a level (the
 * history of a page, a guest's export, what a query shows): the lock caps writes only (P8-R74).
 * Both include the row grant (the higher of ACL and grant, then the cap, R8/F3); `aclLevel` does not.
 */
export type PageAccess = {
  page: PageInfo;
  level: Level;
  readLevel: Level;
  /**
   * The ACL-only level, uncapped (no row grant): what sharing, invites, moves, trash, restore and
   * purge go by, as `hasFullSql` and the ACL-only guards do (R10/F5), and the share menu's `full` branch.
   */
  aclLevel: Level;
  /** The caller's row grant on this page when it applies (`rowGrantApplies`), else null. */
  rowGrant: Level | null;
  grants: Grant[];
  principals: string[];
};

/**
 * SQL that is true when principal column `col` is one of user `uid`'s
 * principals (`uid` is an SQL expression). A guest matches only `u:<id>`.
 */
export function principalMatchSql(col: string, uid: string): string {
  return `(${col} = 'u:' || ${uid} OR (
    (SELECT role FROM users WHERE id = ${uid}) <> 'guest' AND (
      ${col} = 'w'
      OR ${col} IN (SELECT 'tm:' || teamspace_id FROM teamspace_members WHERE user_id = ${uid})
      OR ${col} IN (SELECT 'to:' || teamspace_id FROM teamspace_members WHERE user_id = ${uid} AND role = 'owner'))))`;
}

/**
 * SQL that is true while enabled user `uid` has `full` on page `page` (SQL
 * expressions). `full` is the widest level, so one matching `full` grant is
 * enough. A private page is full for its section's owner; anyone else needs a
 * `u:` grant on its own `c:` ACL (R13). A teamspace page needs a live teamspace.
 * With `change` (SQL for a principal and a level about to be written), it is
 * true when `uid` still has `full` after that grant is replaced: a write
 * guarded by it cannot take the caller's own `full` away, even when two
 * requests race. Trashed pages count only with `allowTrashed`. A page of the open import run is
 * never `full` (Plan 8 F6). ACL-only: a row grant never shares, moves, trashes or purges, so a
 * `full` row grant never makes this true (R10/F5).
 */
export function hasFullSql(page: string, uid: string, opts: { change?: { principal: string; level: string }; allowTrashed?: boolean } = {}): string {
  const match = (col: string) => `CASE WHEN fp.space_kind = 'private' THEN ${col} = 'u:' || ${uid} ELSE ${principalMatchSql(col, uid)} END`;
  const ch = opts.change;
  const viaGrant = `EXISTS (SELECT 1 FROM acl_grants fg WHERE fg.acl_id = fp.acl_id AND fg.level = 'full'
      ${ch ? `AND fg.principal <> ${ch.principal}` : ''} AND ${match('fg.principal')})`;
  const viaChange = ch ? ` OR (${ch.level} = 'full' AND ${match(ch.principal)})` : '';
  return `EXISTS (SELECT 1 FROM pages fp LEFT JOIN teamspaces ft ON fp.space_kind = 'teamspace' AND ft.id = fp.space_id
    WHERE fp.id = ${page} ${opts.allowTrashed ? '' : 'AND fp.trashed_at IS NULL'}
      AND EXISTS (SELECT 1 FROM users fu WHERE fu.id = ${uid} AND fu.disabled_at IS NULL)
      AND fp.import_run IS NULL
      AND ((fp.space_kind = 'private' AND fp.space_id = ${uid})
        OR (((fp.space_kind = 'private' AND substr(fp.acl_id, 1, 2) = 'c:')
             OR (fp.space_kind = 'teamspace' AND ft.id IS NOT NULL AND ft.archived_at IS NULL))
            AND (${viaGrant}${viaChange}))))`;
}

/**
 * The statements that give page ?1 its own ACL c:<?1> while it still inherits
 * and `guard` (SQL over ?1 and the caller's other parameters) holds: clear any
 * leftover c:<?1> rows (so revoked grants cannot come back), copy the inherited
 * grants (a private page's implicit p: ACL is never copied; its owner is seeded
 * with `full` instead), move the inheriting descendants (a page with its own
 * permissions stops the walk; its subtree keeps its ACL), then the page itself.
 * Database rows among them move with their database's version once, not one
 * trigger per row (databases/bypass.ts, P4-R83 I2). The `+` keeps SQLite off
 * the acl_id index: driven by it, the planner built an automatic index for the
 * walk and read ~4,500 rows per row (3,000 rows: 13.4 M read; now ~15,000).
 */
export function customizeSql(guard: string): string[] {
  const root = `p.id = ?1 AND p.perm_custom = 0 AND p.acl_id <> 'c:' || ?1`;
  return [
    `DELETE FROM acl_grants WHERE acl_id = 'c:' || ?1 AND EXISTS (SELECT 1 FROM pages p WHERE ${root}) AND (${guard})`,
    `INSERT OR IGNORE INTO acl_grants (acl_id, principal, level)
     SELECT 'c:' || ?1, g.principal, g.level FROM pages p JOIN acl_grants g ON g.acl_id = p.acl_id
     WHERE ${root} AND substr(p.acl_id, 1, 2) <> 'p:' AND (${guard})`,
    `INSERT INTO acl_grants (acl_id, principal, level)
     SELECT 'c:' || ?1, 'u:' || p.space_id, 'full' FROM pages p WHERE ${root} AND p.space_kind = 'private' AND (${guard})
     ON CONFLICT (acl_id, principal) DO UPDATE SET level = 'full'`,
    `WITH RECURSIVE sub(id) AS (
       SELECT ?1
       UNION ALL
       SELECT p.id FROM pages p JOIN sub ON p.parent_id = sub.id WHERE p.perm_custom = 0)
     ${bumpDatabasesSql('SELECT id FROM sub', `EXISTS (SELECT 1 FROM pages p WHERE ${root}) AND (${guard})`)}`,
    `WITH RECURSIVE sub(id) AS (
       SELECT c.id FROM pages c WHERE c.parent_id = ?1 AND c.perm_custom = 0
       UNION ALL
       SELECT p.id FROM pages p JOIN sub ON p.parent_id = sub.id WHERE p.perm_custom = 0)
     UPDATE pages SET acl_id = 'c:' || ?1, ${STAMP_ROWS}
     WHERE id IN (SELECT id FROM sub)
       AND +acl_id = (SELECT p.acl_id FROM pages p WHERE ${root})
       AND (${guard})`,
    `UPDATE pages AS p SET acl_id = 'c:' || ?1, perm_custom = 1 WHERE ${root} AND (${guard})`,
  ];
}

/** True once page ?1 has its own ACL. */
export const OWN_ACL = `EXISTS (SELECT 1 FROM pages WHERE id = ?1 AND perm_custom = 1 AND acl_id = 'c:' || ?1)`;

/**
 * The join-time grant of a guest invite tied to a page, for the batch that
 * inserts guest ?2 from invite ?3: it applies only while the invite is unused,
 * the new account is a guest and the inviter still has `full` on the page;
 * otherwise the guest joins without it. Run after the user insert and before
 * the invite is marked used.
 */
export function inviteGrantStatements(db: D1Database, inviteHash: string, pageId: string, userId: string): D1PreparedStatement[] {
  const guard = `EXISTS (SELECT 1 FROM users WHERE id = ?2 AND role = 'guest')
    AND EXISTS (SELECT 1 FROM invites WHERE token_hash = ?3 AND used_at IS NULL AND role = 'guest' AND page_id = ?1)
    AND ${hasFullSql('?1', '(SELECT created_by FROM invites WHERE token_hash = ?3)')}`;
  const grant = `INSERT INTO acl_grants (acl_id, principal, level)
    SELECT 'c:' || ?1, 'u:' || ?2, level FROM invites WHERE token_hash = ?3 AND level IS NOT NULL AND ${OWN_ACL} AND ${guard}
    ON CONFLICT (acl_id, principal) DO UPDATE SET level = excluded.level`;
  return [...customizeSql(guard), grant].map((sql) => db.prepare(sql).bind(pageId, userId, inviteHash));
}

type Membership = { teamspace_id: string; role: 'owner' | 'member' };

function principalsFrom(user: Caller, memberships: Membership[]): string[] {
  if (user.role === 'guest') return [`u:${user.id}`];
  const out = [`u:${user.id}`, 'w'];
  for (const m of memberships) {
    out.push(`tm:${m.teamspace_id}`);
    if (m.role === 'owner') out.push(`to:${m.teamspace_id}`);
  }
  return out;
}

const membershipsStmt = (db: D1Database, userId: string) =>
  db.prepare('SELECT teamspace_id, role FROM teamspace_members WHERE user_id = ?').bind(userId);

/** `u:<id>`, and for non-guests `w` plus `tm:`/`to:` of every teamspace they belong to. One D1 call (none for a guest). */
export async function principalsOf(db: D1Database, user: Caller): Promise<string[]> {
  if (user.role === 'guest') return principalsFrom(user, []);
  const r = await membershipsStmt(db, user.id).all<Membership>();
  return principalsFrom(user, r.results);
}

/**
 * The page, the caller's level on it, its ACL's grants (with names), the caller's principals and
 * their row grant on it (`row_access`), in one batched D1 round trip. `extra` statements ride in
 * the same batch; their results come back in `extra`. Null when the page does not exist. The row
 * grant costs one primary-key probe (a row read only when the caller holds one).
 */
export async function pageAccess(
  db: D1Database,
  user: Caller,
  pageId: string,
  extra: D1PreparedStatement[] = [],
): Promise<{ access: PageAccess | null; extra: D1Result[] }> {
  if (!UUID.test(pageId)) {
    return { access: null, extra: extra.length ? await db.batch(extra) : [] };
  }
  const [pageRes, grantRes, memberRes, rowGrantRes, ...rest] = await db.batch<Record<string, unknown>>([
    db.prepare(
      `SELECT p.id, p.parent_id, p.parent_kind, p.kind, p.space_kind, p.space_id, p.acl_id, p.perm_custom, p.locked, p.title, p.icon, p.trashed_at, p.template, p.under_template, p.import_run,
              t.name AS ts_name, t.access AS ts_access, t.archived_at AS ts_archived_at, (t.id IS NOT NULL) AS ts_exists,
              pp.acl_id AS parent_acl_id, pp.import_run AS parent_import_run, src.id AS src_id, src.title AS src_title
       FROM pages p
       LEFT JOIN teamspaces t ON p.space_kind = 'teamspace' AND t.id = p.space_id
       LEFT JOIN pages pp ON p.parent_kind IN ('page', 'database') AND pp.id = p.parent_id
       LEFT JOIN pages src ON substr(p.acl_id, 1, 2) = 'c:' AND src.id = substr(p.acl_id, 3)
       WHERE p.id = ?1`,
    ).bind(pageId),
    db.prepare(
      `SELECT g.principal, g.level, COALESCE(u.name, t.name) AS name
       FROM acl_grants g
       LEFT JOIN users u ON substr(g.principal, 1, 2) = 'u:' AND u.id = substr(g.principal, 3)
       LEFT JOIN teamspaces t ON substr(g.principal, 1, 3) IN ('tm:', 'to:') AND t.id = substr(g.principal, 4)
       WHERE g.acl_id = (SELECT acl_id FROM pages WHERE id = ?1)
       ORDER BY g.principal`,
    ).bind(pageId),
    membershipsStmt(db, user.id),
    // The caller's row grant (Plan 5b): applied below only where `rowGrantApplies` says so.
    db.prepare('SELECT level FROM row_access WHERE page_id = ?1 AND user_id = ?2 AND database_id = (SELECT parent_id FROM pages WHERE id = ?1)').bind(pageId, user.id),
    ...extra,
  ]);
  const page = pageRes?.results[0] as PageInfo | undefined;
  if (!page) return { access: null, extra: rest };
  // A token caller finds no template content (P7-R68): as a missing page. Writes riding in `extra`
  // keep their own SQL guard (agentTemplateRule and the like), so none lands on one.
  if (hidesTemplates(user) && (page.template || page.under_template)) return { access: null, extra: rest };
  const principals = principalsFrom(user, (memberRes?.results ?? []) as Membership[]);
  const stored = (rowGrantRes?.results[0] as { level: Level } | undefined)?.level ?? null;
  const rowGrant = stored !== null && rowGrantApplies(page) ? stored : null;
  // The higher of the ACL level and the grant (`readLevel`), then the import cap (`level`, R8/F3).
  const { level: readLevel, aclLevel, grants } = levelFrom(page, user, (grantRes?.results ?? []) as Grant[], principals, rowGrant);
  // A page of the open import run is at most `view` (Plan 8 F6); `readLevel` keeps the reader's own.
  const capped = page.import_run !== null && rankOf(readLevel) > rankOf('view') ? 'view' : readLevel;
  return { access: { page, level: capped, readLevel, aclLevel, rowGrant, grants, principals }, extra: rest };
}

/**
 * Whether a row grant counts on `page` (the TypeScript twin of `rowGrantAppliesSql`): a database
 * row, no template and not under one (R22/F17), not under an implicit `p:` ACL (P5b-R1), and a
 * private page whose database is shared too (its ACL no `p:`: a row shared alone in a never-shared
 * private database grants only through its own ACL, final review H2) or a page of a live teamspace.
 * A disabled account never gets here (`requireUser` refuses it).
 */
export function rowGrantApplies(page: {
  kind: string;
  template?: number;
  under_template?: number;
  acl_id: string;
  /** The ACL of the row's parent (its database); null when it is missing. */
  parent_acl_id: string | null;
  space_kind: string;
  ts_exists: number;
  ts_archived_at: number | null;
}): boolean {
  return (
    page.kind === 'row' &&
    page.template === 0 &&
    page.under_template === 0 &&
    !page.acl_id.startsWith('p:') &&
    (page.space_kind === 'private'
      ? page.parent_acl_id !== null && !page.parent_acl_id.startsWith('p:')
      : !!page.ts_exists && page.ts_archived_at === null)
  );
}

/**
 * `pageAccess`'s rule: the caller's level on a page from its space, ACL, teamspace state, the ACL's
 * grants and the caller's principals; and the grants that apply (an implicit `p:` ACL has its
 * owner's only). Also for a route that reads these in its own statement (Plan 7 Task 5's blocks).
 * `rowGrant`: the caller's stored row grant on the page (`row_access`); the level is the higher of
 * the ACL level and it where `rowGrantApplies` (never lower). `aclLevel`: the ACL level alone.
 * The import cap is the caller's to apply after (`pageAccess`).
 */
export function levelFrom<G extends { principal: string; level: Level; name?: string | null }>(
  page: { kind: string; template?: number; under_template?: number; space_kind: string; space_id: string; acl_id: string; parent_acl_id: string | null; ts_exists: number; ts_archived_at: number | null },
  user: { id: string },
  stored: G[],
  principals: string[],
  rowGrant: Level | null = null,
): { level: Level; aclLevel: Level; grants: (G | Grant)[] } {
  const { level: aclLevel, grants } = aclLevelFrom(page, user, stored, principals);
  const level = rowGrant !== null && rowGrantApplies(page) && rankOf(rowGrant) > rankOf(aclLevel) ? rowGrant : aclLevel;
  return { level, aclLevel, grants };
}

function aclLevelFrom<G extends { principal: string; level: Level; name?: string | null }>(
  page: { space_kind: string; space_id: string; acl_id: string; ts_exists: number; ts_archived_at: number | null },
  user: { id: string },
  stored: G[],
  principals: string[],
): { level: Level; grants: (G | Grant)[] } {
  if (page.space_kind === 'private') {
    // Shared by its owner (R13): the owner stays full; anyone else only through a u: grant.
    if (page.acl_id.startsWith('c:')) return { level: page.space_id === user.id ? 'full' : effectiveLevel(stored, [`u:${user.id}`]), grants: stored };
    // Implicit p: ACL: only the section's owner, always full; stored rows are ignored.
    return { level: page.space_id === user.id ? 'full' : 'none', grants: [{ principal: `u:${page.space_id}`, level: 'full', name: null }] };
  }
  if (!page.ts_exists || page.ts_archived_at !== null) return { level: 'none', grants: stored };
  return { level: effectiveLevel(stored, principals), grants: stored };
}

/** The caller's principals from their teamspace memberships (`teamspace_id`, `role`), as pageAccess reads them. */
export const principalsOfMemberships = (user: Caller, memberships: { teamspace_id: string; role: string }[]): string[] =>
  principalsFrom(user, memberships as Membership[]);

/** The caller's level on a page; `none` for a missing page. One batched D1 call. */
export async function levelOn(db: D1Database, user: Caller, pageId: string): Promise<Level> {
  return (await pageAccess(db, user, pageId)).access?.level ?? 'none';
}

/** SQL rank (0 none .. 5 full, the order of LEVELS) of the level in column `col`. */
export const rankSql = (col: string) =>
  `(CASE ${col} WHEN 'view' THEN 1 WHEN 'comment' THEN 2 WHEN 'edit_content' THEN 3 WHEN 'edit' THEN 4 WHEN 'full' THEN 5 ELSE 0 END)`;

/** SQL level name of rank expression `expr`. */
export const levelOfRankSql = (expr: string) =>
  `(CASE ${expr} WHEN 5 THEN 'full' WHEN 4 THEN 'edit' WHEN 3 THEN 'edit_content' WHEN 2 THEN 'comment' WHEN 1 THEN 'view' ELSE 'none' END)`;

/** The rank of a level, as `rankSql` gives it. */
export const rankOf = (l: Level) => LEVELS.indexOf(l);

/**
 * Which row grants `myAclsSql` adds as `r:<row>` entries: every one of the caller's (`'all'`),
 * none (`'none'`: the ACL set alone, for readers that never list rows, such as the tree), or only
 * those in the databases of `databases`, an SQL expression of a JSON array of database ids.
 */
export type RowGrantScope = 'all' | 'none' | { databases: string };

/**
 * The `('r:' || row, rank)` entries of user `uid`'s row grants that apply (`rowGrantAppliesSql`),
 * alone: `myAclsSql`'s row-grant arm, for a reader that asks only for grants (a warm read that has
 * every ACL rank it needs reads no other arm). `databases`: an SQL expression of a JSON array of
 * database ids to limit them to, or null for every database. Columns `acl_id`, `r`.
 */
export function rowGrantEntriesSql(uid: string, databases: string | null): string {
  return `SELECT 'r:' || ra.page_id AS acl_id, ${rankSql('ra.level')} AS r FROM row_access ra JOIN pages rp ON rp.id = ra.page_id
    WHERE ra.user_id = ${uid} AND ra.database_id = rp.parent_id${databases === null ? '' : ` AND ra.database_id IN (SELECT value FROM json_each(${databases}))`}
      AND ${rowGrantAppliesSql('rp')} AND ${enabledSql(uid)}`;
}

/**
 * The ACLs whose pages user `uid` (SQL expression) can see, each with the
 * caller's rank on it: `SELECT acl_id, r`. Their own private section and the
 * c: ACLs of their own private pages are `full`; any other ACL needs a grant
 * above `none` to one of their principals and a live teamspace (t:, and c: of
 * a teamspace page); a c: ACL of someone else's private page counts only its
 * u: grant to the caller (R13). The same rule as `pageAccess`. With `rows`
 * (default `'all'`), also `('r:' || page_id, rank)` for each of the caller's row
 * grants that applies (`rowGrantAppliesSql`): a page is in the set when its
 * `acl_id` or its `r:<id>` is (`pageSeenSql`, `pageRankInSql`), never by `acl_id` alone.
 *
 * Read cost (R23): the grants are found from the caller's principals
 * (idx_acl_grants_principal) and their own shared private pages through
 * idx_pages_private_custom, so it reads rows in proportion to what the caller
 * can see, never every grant or page of the workspace; plus ≤ 3 rows per grant
 * in the scoped databases (its `row_access_user` entry, the row page, its teamspace).
 */
export function myAclsSql(uid: string, rows: RowGrantScope = 'all'): string {
  const grants = rows === 'none' ? '' : `\n    UNION ALL\n    ${rowGrantEntriesSql(uid, typeof rows === 'object' ? rows.databases : null)}`;
  return `SELECT acl_id, MAX(r) AS r FROM (
    SELECT 'p:' || ${uid} AS acl_id, 5 AS r
    UNION ALL
    SELECT op.acl_id, 5 FROM pages op
    WHERE op.space_kind = 'private' AND op.perm_custom = 1 AND op.space_id = ${uid} AND op.acl_id = 'c:' || op.id
    UNION ALL
    SELECT g.acl_id, ${rankSql('g.level')} FROM acl_grants g
    WHERE g.principal IN (${myPrincipalsSql(uid)}) AND g.level <> 'none' AND CASE substr(g.acl_id, 1, 2)
      WHEN 't:' THEN EXISTS (SELECT 1 FROM teamspaces t WHERE t.id = substr(g.acl_id, 3) AND t.archived_at IS NULL)
      WHEN 'c:' THEN EXISTS (
        SELECT 1 FROM pages cp LEFT JOIN teamspaces ct ON cp.space_kind = 'teamspace' AND ct.id = cp.space_id
        WHERE cp.id = substr(g.acl_id, 3)
          AND ((cp.space_kind = 'teamspace' AND ct.id IS NOT NULL AND ct.archived_at IS NULL)
            OR (cp.space_kind = 'private' AND g.principal = 'u:' || ${uid})))
      ELSE 0 END${grants}
  ) GROUP BY acl_id`;
}

/** The principals of user `uid` as `SELECT k`: u:<id>, and for non-guests w, tm:/to: of their teamspaces. */
export function myPrincipalsSql(uid: string): string {
  const notGuest = `(SELECT role FROM users WHERE id = ${uid}) <> 'guest'`;
  return `SELECT 'u:' || ${uid} AS k
    UNION ALL SELECT 'w' WHERE ${notGuest}
    UNION ALL SELECT 'tm:' || teamspace_id FROM teamspace_members WHERE user_id = ${uid} AND ${notGuest}
    UNION ALL SELECT 'to:' || teamspace_id FROM teamspace_members WHERE user_id = ${uid} AND role = 'owner' AND ${notGuest}`;
}

/**
 * SQL true when page alias `p` is seen in `set`, a CTE of `(acl_id, r)` built from `myAclsSql`:
 * its ACL is in the set, or (a row only) its `r:<id>`. Both arms keep the `+`, and the `r:` arm is
 * tested only for a row (`CASE`), so a walk's pinned seek never turns into a scan (R30/F25).
 */
export function pageSeenSql(p: string, set: string): string {
  return `(+${p}.acl_id IN (SELECT acl_id FROM ${set})
      OR CASE WHEN +${p}.kind = 'row' THEN 'r:' || ${p}.id IN (SELECT acl_id FROM ${set}) ELSE 0 END)`;
}

/**
 * SQL true when user `uid` sees page alias `p` (a `pages` row), given `set`, a CTE of `(acl_id, r)`
 * built from `myAclsSql(uid, 'none')`: its ACL is in the set, or else (a row only) the user's row
 * grant on it applies (`rowGrantRankSql`: a primary-key probe of `row_access`). For readers that
 * test a few pages (a poll's new entries, a page's backlinks, a list of ids): they read the grants
 * of the pages they test, never every grant the caller holds (final review I1), and a page the
 * ACL shows never probes `row_access`. Equal to `pageSeenSql` over `myAclsSql(uid)`.
 */
export function pageSeenProbeSql(p: string, set: string, uid: string): string {
  return `(+${p}.acl_id IN (SELECT acl_id FROM ${set}) OR ${rowGrantRankSql(p, uid)} > 0)`;
}

/**
 * SQL true when user `uid` holds at least `rank` (an SQL expression, 1 … 5) on page alias `p`, given
 * `set`, a CTE of `(acl_id, r)` built from `myAclsSql(uid, 'none')`: its ACL's rank in the set, or
 * else (a row only) the user's row grant on it at that rank (`rowGrantRankSql`: one primary-key probe,
 * final review I1). Uncapped, as `pageRankInSql`: for reads gated on a level (an export: a guest
 * needs `full`, P6-R78), never for write guards. With rank 1 it equals `pageSeenProbeSql`.
 */
export function pageRankAtLeastProbeSql(p: string, set: string, uid: string, rank: string): string {
  return `(+${p}.acl_id IN (SELECT acl_id FROM ${set} WHERE r >= ${rank}) OR ${rowGrantRankSql(p, uid)} >= ${rank})`;
}

/**
 * The caller's rank on page alias `p` from `set` (a CTE of `(acl_id, r)` from `myAclsSql`): the
 * higher of its ACL's and, for a row only, its `r:<id>`'s; 0 when neither is in the set. The
 * uncapped rank (`rankOnPageSql` before the import cap).
 */
export function pageRankInSql(p: string, set: string): string {
  return `MAX(COALESCE((SELECT MAX(ps.r) FROM ${set} ps WHERE ps.acl_id = +${p}.acl_id), 0),
      CASE WHEN +${p}.kind = 'row' THEN COALESCE((SELECT MAX(ps.r) FROM ${set} ps WHERE ps.acl_id = 'r:' || ${p}.id), 0) ELSE 0 END)`;
}

/**
 * SQL true when a row grant counts on page alias `p` (`rowGrantApplies` is its TypeScript twin): a
 * database row, no template and not under one (R22/F17), not under an implicit `p:` ACL (P5b-R1),
 * and a private page (then shared: c:) or a page of a live teamspace. It does not check the user.
 */
export function rowGrantAppliesSql(p: string): string {
  return `(+${p}.kind = 'row' AND +${p}.template = 0 AND +${p}.under_template = 0 AND substr(${p}.acl_id, 1, 2) <> 'p:'
    AND ${rowGrantSpaceSql(p)})`;
}

/**
 * SQL true when the space of row alias `p` lets a row grant count (`rowGrantApplies`'s last term):
 * a private row whose database is shared (its ACL no `p:`, P5b-R1: a row shared alone in a
 * never-shared private database grants only through its own ACL, final review H2), or a row of a
 * live teamspace. One primary-key read: the database for a private row, the teamspace otherwise.
 */
function rowGrantSpaceSql(p: string): string {
  return `(CASE WHEN ${p}.space_kind = 'private'
      THEN EXISTS (SELECT 1 FROM pages gd WHERE gd.id = ${p}.parent_id AND substr(gd.acl_id, 1, 2) <> 'p:')
      ELSE EXISTS (SELECT 1 FROM teamspaces gt WHERE gt.id = ${p}.space_id AND gt.archived_at IS NULL) END)`;
}

/** The rank of `uid`'s stored row grant on page alias `p` (0 without one), not checking whether it applies. */
const rowGrantProbeSql = (p: string, uid: string) =>
  `COALESCE((SELECT ${rankSql('ga.level')} FROM row_access ga WHERE ga.page_id = ${p}.id AND ga.user_id = ${uid} AND ga.database_id = ${p}.parent_id), 0)`;

/** SQL true while user `uid` exists and is enabled. */
const enabledSql = (uid: string) => `EXISTS (SELECT 1 FROM users ru WHERE ru.id = ${uid} AND ru.disabled_at IS NULL)`;

/**
 * The rank (0 … 5) of user `uid`'s row grant on page alias `p`: 0 where no grant applies
 * (`rowGrantAppliesSql`) or the account is disabled. It equals
 * `CASE WHEN <rowGrantAppliesSql(p)> AND <uid enabled> THEN <the stored grant's rank> ELSE 0 END`,
 * ordered for cost: a page that is no row (or a template, or under `p:`) never probes `row_access`
 * (R14/F9), and the teamspace and account are read only for a grant that exists, so a row without
 * one costs the primary-key probe alone.
 */
export function rowGrantRankSql(p: string, uid: string): string {
  return `(CASE WHEN +${p}.kind = 'row' AND +${p}.template = 0 AND +${p}.under_template = 0 AND substr(${p}.acl_id, 1, 2) <> 'p:'
    THEN COALESCE((SELECT CASE WHEN ${rowGrantSpaceSql(p)}
        AND ${enabledSql(uid)} THEN ${rankSql('ga.level')} ELSE 0 END
      FROM row_access ga WHERE ga.page_id = ${p}.id AND ga.user_id = ${uid} AND ga.database_id = ${p}.parent_id), 0)
    ELSE 0 END)`;
}

/**
 * The rank of user `uid` on the page row aliased `p` (trashed or not): the
 * per-row form of `myAclsSql` and of `pageAccess`, for write guards and lists
 * of a few pages. The higher of the ACL rank (`aclRankSql`) and the row grant
 * (`rowGrantRankSql`), then the import cap: a page of the open import run is at
 * most `view` (1), and every write guard over this rank refuses it (Plan 8 F6,
 * R8/F3). A disabled user has rank 0. `p` must be a `pages` row (it reads `id`,
 * `kind`, `template`, `under_template`); over a set of ACL tuples use `aclRankSql`.
 *
 * Written as one CASE equal to `importCapSql(p, CASE WHEN <disabled> THEN 0 ELSE
 * MAX(aclRankSql(p, uid), rowGrantRankSql(p, uid)) END)` that reads the user and the
 * teamspace once: a page that is no row reads exactly what `aclRankSql` reads.
 */
export function rankOnPageSql(p: string, uid: string): string {
  const max = (where: string) => `COALESCE((SELECT MAX(${rankSql('rg.level')}) FROM acl_grants rg WHERE rg.acl_id = ${p}.acl_id AND ${where}), 0)`;
  // The row grant once the space is known to allow one (rowGrantAppliesSql's other terms).
  const grant = `CASE WHEN +${p}.kind = 'row' AND +${p}.template = 0 AND +${p}.under_template = 0 AND substr(${p}.acl_id, 1, 2) <> 'p:'
      THEN ${rowGrantProbeSql(p, uid)} ELSE 0 END`;
  // In a private section, the grant counts only once the database is shared too (P5b-R1, final
  // review H2); the database is read only for a row that holds a grant.
  const privateGrant = `CASE WHEN +${p}.kind = 'row' AND +${p}.template = 0 AND +${p}.under_template = 0 AND substr(${p}.acl_id, 1, 2) <> 'p:'
      THEN COALESCE((SELECT CASE WHEN EXISTS (SELECT 1 FROM pages gd WHERE gd.id = ${p}.parent_id AND substr(gd.acl_id, 1, 2) <> 'p:')
          THEN ${rankSql('ga.level')} ELSE 0 END
        FROM row_access ga WHERE ga.page_id = ${p}.id AND ga.user_id = ${uid} AND ga.database_id = ${p}.parent_id), 0)
      ELSE 0 END`;
  return importCapSql(
    p,
    `(CASE
    WHEN NOT ${enabledSql(uid)} THEN 0
    WHEN ${p}.space_kind = 'private' THEN CASE
      WHEN ${p}.space_id = ${uid} THEN 5
      WHEN substr(${p}.acl_id, 1, 2) = 'c:' THEN MAX(${max(`rg.principal = 'u:' || ${uid}`)}, ${privateGrant})
      ELSE 0 END
    WHEN EXISTS (SELECT 1 FROM teamspaces rt WHERE rt.id = ${p}.space_id AND rt.archived_at IS NULL)
      THEN MAX(${max(principalMatchSql('rg.principal', uid))}, ${grant})
    ELSE 0 END)`,
  );
}

/**
 * The ACL-only rank, uncapped: no row grant and no import cap. Over a row aliased `p` that carries
 * only `acl_id`, `space_kind` and `space_id` (a set of ACLs, not pages: the rank is the same for
 * every page of an ACL; a caller that ranks rows adds each row's own `rowGrantRankSql`), for reads
 * gated on a level (the trash list, a database version's preview; the lock caps writes only,
 * P8-R74), and, under `importCapSql`, for the rights a row grant never gives (trash, restore,
 * purge: R10/F5). Its write callers check the import lock on the pages themselves.
 */
export function aclRankSql(p: string, uid: string): string {
  const max = (where: string) => `COALESCE((SELECT MAX(${rankSql('rg.level')}) FROM acl_grants rg WHERE rg.acl_id = ${p}.acl_id AND ${where}), 0)`;
  return `(CASE
    WHEN NOT ${enabledSql(uid)} THEN 0
    WHEN ${p}.space_kind = 'private' THEN CASE
      WHEN ${p}.space_id = ${uid} THEN 5
      WHEN substr(${p}.acl_id, 1, 2) = 'c:' THEN ${max(`rg.principal = 'u:' || ${uid}`)}
      ELSE 0 END
    WHEN EXISTS (SELECT 1 FROM teamspaces rt WHERE rt.id = ${p}.space_id AND rt.archived_at IS NULL)
      THEN ${max(principalMatchSql('rg.principal', uid))}
    ELSE 0 END)`;
}

/**
 * SQL true when teamspace `ts` is visible to user `uid` at all (listed for
 * them): never for a guest, a private one only for its members.
 */
export function teamspaceVisibleSql(ts: string, uid: string): string {
  return `EXISTS (SELECT 1 FROM teamspaces vt WHERE vt.id = ${ts} AND (SELECT role FROM users WHERE id = ${uid}) <> 'guest'
    AND (vt.access <> 'private' OR EXISTS (SELECT 1 FROM teamspace_members vm WHERE vm.teamspace_id = vt.id AND vm.user_id = ${uid})))`;
}

/** The rank of user `uid` on teamspace `ts`'s own ACL t:<ts> while it is live (0 otherwise). */
export function teamspaceRankSql(ts: string, uid: string): string {
  return `(CASE WHEN EXISTS (SELECT 1 FROM teamspaces rt WHERE rt.id = ${ts} AND rt.archived_at IS NULL)
      AND EXISTS (SELECT 1 FROM users ru WHERE ru.id = ${uid} AND ru.disabled_at IS NULL)
    THEN COALESCE((SELECT MAX(${rankSql('rg.level')}) FROM acl_grants rg WHERE rg.acl_id = 't:' || ${ts} AND ${principalMatchSql('rg.principal', uid)}), 0)
    ELSE 0 END)`;
}

/**
 * Which of `ids` (pages, databases, rows) user `uid` can see: the ones that exist and on which
 * they hold a level above none (trashed or not). A missing id is never returned, so a missing page
 * reads exactly as a hidden one (P7-R12/F5). Content reads mask, and content writes refuse, the
 * references outside this set (Plan 7 Task 4). Template content is left out, as a missing page, unless
 * the caller opts in with `templates: true` (P7-R113: fail closed; only the web session sees templates,
 * `templatesFor`), so a token-reachable caller that forgets the option still hides it (P7-R68). With
 * each one's title: a body names pages by id only (P5b-R45), and a read fills in the titles of the
 * pages its reader sees.
 */
export function visibleIdsStmt(db: D1Database, ids: string[], uid: string, opts: { templates?: boolean } = {}): D1PreparedStatement {
  return db
    .prepare(`SELECT p.id, p.title FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1)) AND ${rankOnPageSql('p', '?2')} > 0${opts.templates === true ? '' : ` AND ${templateFreeSql('p')}`}`)
    .bind(JSON.stringify(ids), uid);
}

/** The opt-in of `visibleIdsStmt` / `visibleTitlesStmt` for `user`: templates only for the web session (`hidesTemplates`). */
export const templatesFor = (user: { via?: string }): { templates: boolean } => ({ templates: !hidesTemplates(user) });

/**
 * `visibleIdsStmt` with each visible page's title, kind and whether it has a body (Plan 7 Task 5: a
 * sub-page, page link or inline database block shows its target's current title, a link names a page
 * or a database, and a sub-page shows children when its page has a body). Templates as `visibleIdsStmt`.
 */
export function visibleTitlesStmt(db: D1Database, ids: string[], uid: string, opts: { templates?: boolean } = {}): D1PreparedStatement {
  return db
    .prepare(
      `SELECT p.id, p.title, p.kind, COALESCE(length(CAST(p.content_json AS BLOB)), 0) > 2 AS has_body
       FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1)) AND ${rankOnPageSql('p', '?2')} > 0${opts.templates === true ? '' : ` AND ${templateFreeSql('p')}`}`,
    )
    .bind(JSON.stringify(ids), uid);
}

/**
 * 404 when the level is `none` (invisible), 409 import_locked for anything above `view` on a page
 * of the open import run (Plan 8 F6), 403 when visible but below `need`.
 */
export function checkLevel(access: PageAccess | null, need: Level): PageAccess {
  if (!access || access.level === 'none') fail(404, 'page_not_found');
  if (need !== 'view' && need !== 'none') requireNotImported(access.page);
  if (!atLeast(access.level, need)) fail(403, 'forbidden');
  return access;
}

/**
 * A read gated on a level (a page's history, P8-R74): 404 when invisible, 403 when `readLevel` is
 * below `need`. The import lock caps writes only, so it never answers 409 here.
 */
export function checkReadLevel(access: PageAccess | null, need: Level): PageAccess {
  if (!access || access.level === 'none') fail(404, 'page_not_found');
  if (!atLeast(access.readLevel, need)) fail(403, 'forbidden');
  return access;
}

/** The page with the caller's level on it, or a 404 / 403 as `checkLevel` says. */
export async function requireLevel(c: Context<AppEnv>, pageId: string, need: Level): Promise<PageRow & { level: Level }> {
  const user = await requireUser(c);
  const { page, level } = checkLevel((await pageAccess(c.env.DB, user, pageId)).access, need);
  return { ...page, level };
}
