import { atLeast, betweenRandom, COVER_COLORS, COVER_GRADIENT_COUNT, ICON_COLORS, isPositionKey, MAX_POSITION_KEY, MAX_TITLE, normalizeForSearch, TEMPLATE_MAX_SUBPAGES, type Level } from '@ernation/shared';
import { pairsOf, ROW_ACCESS_MAX_GRANTS, rowAccessPairsLeavingTemplateStatement } from '../databases/row-access';
import { cleanLabel, fail } from '../auth/http';
import type { ErrorCode } from '@ernation/shared';
import { isAgent, type AuthUser } from '../auth/session';
import {
  aclRankSql, checkLevel, hasFullSql, pageAccess, rankOf, rankOnPageSql, teamspaceRankSql, templateFreeSql, UUID, type PageAccess,
} from '../acl/acl';
import { bumpSeq, bumpSeqUnlessRow, changeRows, insertChangesSql, SEQ_BASE } from '../changes';
import { bumpDatabasesSql, databasesChangedSql, STAMP_ROWS } from '../databases/bypass';
import { unwrap } from '../databases/result';
import { callerOf, workspace } from '../databases/stub';
import type { Env } from '../env';
import { pageDetailJson, pageJson } from './tree';
import { importCapSql, requireNotImported } from '../import/lock';
import { pageDetailWithBacklinksSql } from './backlinks';

// Page tree writes (spec §4, §7). Each route reads what it needs and writes in
// as few D1 round trips as it can (one when no position has to be computed
// here, two otherwise). Every write is guarded in SQL by the same permission
// rule the read used (rankOnPageSql / hasFullSql), so a grant revoked between
// the read and the write cannot slip through; a guard that fails gives 409.
// Every write appends its change rows in the same batch (changes.ts).

const MAX_ICON = 100;
const MAX_COVER = 2048;
const EDIT = rankOf('edit');
const FULL = rankOf('full');

type ParentRef = { kind: 'teamspace' | 'private' | 'page'; id: string };
/** undefined: at the end; null: first; an id: right after that sibling. */
type After = undefined | null | string;

/** True when a write statement changed rows (D1 also counts the FTS trigger's writes, so not `=== 1`). */
const wrote = (r: D1Result | undefined) => (r?.meta.changes ?? 0) > 0;

/** Statement with only the parameters its SQL uses (?1..?max) bound. */
function prep(db: D1Database, sql: string, params: unknown[]): D1PreparedStatement {
  let max = 0;
  for (const m of sql.matchAll(/\?(\d+)/g)) max = Math.max(max, Number(m[1]));
  return db.prepare(sql).bind(...params.slice(0, max));
}

function parseParent(v: unknown): ParentRef {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(400, 'invalid_parent');
  const { kind, id } = v as Record<string, unknown>;
  if ((kind !== 'teamspace' && kind !== 'private' && kind !== 'page') || typeof id !== 'string') fail(400, 'invalid_parent');
  if (!UUID.test(id)) fail(404, kind === 'teamspace' ? 'teamspace_not_found' : 'page_not_found');
  return { kind, id };
}

function parseAfter(v: unknown): After {
  if (v === undefined || v === null) return v;
  if (typeof v !== 'string' || !UUID.test(v)) fail(400, 'invalid_position');
  return v;
}

/** A title: emoji and Turkish letters kept as typed, control characters dropped, '' allowed. */
function cleanTitle(v: unknown): string {
  if (typeof v !== 'string') fail(400, 'invalid_title');
  if (!v.trim()) return '';
  return cleanLabel(v, MAX_TITLE) ?? fail(400, 'title_too_long', { params: { max: MAX_TITLE } });
}

const optional = (v: unknown, max: number, code: ErrorCode): string | null =>
  v === null ? null : cleanLabel(v, max) ?? fail(400, code);

// Page icon and cover values (Plan 3 Task 9; web/src/page/icons.ts and covers.ts read them):
// an icon is an emoji (any short label, at most MAX_ICON), `icon:<lucide name>:<colour>`, an
// uploaded file `file:<page id>/<file id>` or an address `url:https://…`; a cover is
// `color:<name>`, `gradient:<n>`, a file or an https address. The file and address forms may
// reach MAX_COVER; anything else with one of these prefixes is refused.
const UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const FILE_REF = new RegExp(`^file:${UUID_RE}/${UUID_RE}$`);
const LUCIDE = new RegExp(`^icon:[a-z0-9]+(?:-[a-z0-9]+)*:(?:${ICON_COLORS.join('|')})$`);
const COVER_COLOR = new RegExp(`^color:(?:${COVER_COLORS.join('|')})$`);
const isGradient = (v: string) => {
  const n = Number(/^gradient:([1-9]\d{0,2})$/.exec(v)?.[1] ?? 0);
  return n >= 1 && n <= COVER_GRADIENT_COUNT;
};

/** `url:` followed by an absolute https address without spaces or control characters. */
function httpsRef(v: string): boolean {
  if (!v.startsWith('url:https://') || /[\s\p{Cc}]/u.test(v)) return false;
  try {
    const u = new URL(v.slice(4));
    return u.protocol === 'https:' && !!u.hostname;
  } catch {
    return false;
  }
}

/** A page icon value, or null (removes it); 400 invalid_icon otherwise. */
export function pageIcon(v: unknown): string | null {
  return iconOf(v);
}

/** A page cover value, or null (removes it); 400 invalid_cover otherwise (callers that check a write before making it, Plan 7 P7-R64; the Notion import checks its covers with it). */
export function pageCover(v: unknown): string | null {
  return coverOf(v);
}

/** A page title as a write keeps it; 400 invalid_title / title_too_long otherwise (as pageCover). */
export function pageTitle(v: unknown): string {
  return cleanTitle(v);
}

function iconOf(v: unknown): string | null {
  if (v === null) return null;
  if (typeof v !== 'string') fail(400, 'invalid_icon');
  if (/^(url|file|icon):/.test(v)) {
    const ok = v.length <= MAX_COVER && (v.startsWith('url:') ? httpsRef(v) : v.startsWith('file:') ? FILE_REF.test(v) : LUCIDE.test(v));
    return ok ? v : fail(400, 'invalid_icon');
  }
  return optional(v, MAX_ICON, 'invalid_icon');
}

/** A cover value, or null (removes it); 400 invalid_cover otherwise. */
function coverOf(v: unknown): string | null {
  if (v === null) return null;
  const ok = typeof v === 'string' && v.length <= MAX_COVER && (COVER_COLOR.test(v) || isGradient(v) || FILE_REF.test(v) || httpsRef(v));
  return ok ? v : fail(400, 'invalid_cover');
}

/**
 * The keys around a slot among the live children of ?1 (the moving page ?2
 * excluded): `prev`, `next`, and a row only when `after` (?3) is a sibling the
 * caller (?4) can see.
 */
function slotStmt(db: D1Database, parentId: string, after: After, self: string | null, uid: string, notUnderDatabase = false): D1PreparedStatement {
  const sib = `FROM pages s WHERE s.parent_id = ?1 AND s.trashed_at IS NULL AND s.id IS NOT ?2`;
  // `notUnderDatabase`: no row (and no read of the siblings) when ?1 is a database.
  const skip = notUnderDatabase ? `NOT EXISTS (SELECT 1 FROM pages k WHERE k.id = ?1 AND k.kind = 'database')` : '1';
  if (after === undefined) return db.prepare(`SELECT (SELECT MAX(s.position) ${sib}) AS prev, NULL AS next WHERE ${skip}`).bind(parentId, self);
  if (after === null) return db.prepare(`SELECT NULL AS prev, (SELECT MIN(s.position) ${sib}) AS next WHERE ${skip}`).bind(parentId, self);
  return db.prepare(
    `SELECT a.position AS prev, (SELECT MIN(s.position) ${sib} AND s.position > a.position) AS next
     FROM pages a WHERE ${skip} AND a.id = ?3 AND a.parent_id = ?1 AND a.trashed_at IS NULL AND a.id IS NOT ?2 AND ${rankOnPageSql('a', '?4')} > 0`,
  ).bind(parentId, self, after, uid);
}

/**
 * A fresh key for the slot a slot statement read; 400 when `after` was not a
 * visible sibling, or when a neighbour's key or the new one would be longer
 * than MAX_POSITION_KEY (a long key is never treated as "no neighbour").
 */
function positionFrom(slot: D1Result | undefined): string {
  return positionsFrom(slot, 1)[0]!;
}

/** `count` increasing fresh keys inside the slot a slot statement read (the rules of `positionFrom`). */
export function positionsFrom(slot: D1Result | undefined, count: number): string[] {
  const row = slot?.results[0] as { prev: unknown; next: unknown } | undefined;
  if (!row) fail(400, 'invalid_position');
  const tooLong = (v: unknown) => typeof v === 'string' && v.length > MAX_POSITION_KEY;
  if (tooLong(row.prev) || tooLong(row.next)) fail(400, 'position_full');
  let prev = isPositionKey(row.prev) ? row.prev : null;
  let next = isPositionKey(row.next) ? row.next : null;
  if (prev !== null && next !== null && next <= prev) next = null;
  const keys: string[] = [];
  for (let i = 0; i < count; i++) {
    const key = betweenRandom(prev, next);
    if (key.length > MAX_POSITION_KEY) fail(400, 'position_full');
    keys.push(key);
    prev = key;
  }
  return keys;
}

const pageSelect = (db: D1Database, id: string, uid: string) =>
  db.prepare(`SELECT ${pageJson('p', rankOnPageSql('p', '?2'), '?2')} AS j FROM pages p WHERE p.id = ?1`).bind(id, uid);

const pageDetailSelect = (db: D1Database, id: string, uid: string) =>
  db.prepare(`SELECT ${pageDetailJson('p', rankOnPageSql('p', '?2'), '?2')} AS j FROM pages p WHERE p.id = ?1`).bind(id, uid);

const pageBody = (r: D1Result | undefined) => `{"page":${(r?.results[0] as { j: string } | undefined)?.j ?? 'null'}}`;

/**
 * A database template's own columns and body, and every page under it (P6-R68), are the
 * database's to change (Plan 6 Task 8, P6-R65 I1, F26): `edit` on it (403 forbidden below) and the
 * web session. For an access token or an AI connection template content does not exist (P7-R68:
 * 404 page_not_found, as `pageAccess` already answers). Any other page passes.
 */
export function requireTemplateWrite(me: Pick<AuthUser, 'via'>, access: PageAccess): void {
  if (!access.page.template && !access.page.under_template) return;
  if (isAgent(me)) fail(404, 'page_not_found');
  if (!atLeast(access.level, 'edit')) fail(403, 'forbidden');
}

/** The page must be live and the caller at `need`: 404 when invisible or trashed, 403 when below. */
export function requireLive(access: PageAccess | null, need: Level): PageAccess {
  if (access && access.level !== 'none' && access.page.trashed_at !== null) fail(404, 'page_not_found');
  return checkLevel(access, need);
}

/** SQL true while the user ?<uid> may add pages at the top of teamspace ?<ts>: a member with `edit` on it. */
export const teamspaceWriteSql = (ts: string, uid: string, need = EDIT) =>
  `(EXISTS (SELECT 1 FROM teamspace_members wm WHERE wm.teamspace_id = ${ts} AND wm.user_id = ${uid})
    AND (SELECT role FROM users WHERE id = ${uid}) <> 'guest' AND ${teamspaceRankSql(ts, uid)} >= ${need})`;

type TeamspaceTarget = { access: string; archived_at: number | null; member: number; r: number };

/** 404 / 409 / 403 for a teamspace the caller wants to add a page to. */
function checkTeamspaceTarget(me: Pick<AuthUser, 'role'>, t: TeamspaceTarget | undefined, need = EDIT) {
  if (!t || me.role === 'guest' || (t.access === 'private' && !t.member)) fail(404, 'teamspace_not_found');
  if (t.archived_at !== null) fail(409, 'teamspace_archived');
  if (!t.member || t.r < need) fail(403, 'forbidden');
}

const teamspaceTargetStmt = (db: D1Database, ts: string, uid: string) =>
  db.prepare(
    `SELECT t.access, t.archived_at, (m.user_id IS NOT NULL) AS member, ${teamspaceRankSql('t.id', '?2')} AS r
     FROM teamspaces t LEFT JOIN teamspace_members m ON m.teamspace_id = t.id AND m.user_id = ?2 WHERE t.id = ?1`,
  ).bind(ts, uid);

/**
 * `pages.under_row` of a new child of ?2 (parent kind ?3): 1 below a database row at any depth
 * (spec §17, P4-R35), so /api/tree leaves it out without a lookup per page.
 */
const UNDER_ROW_OF_PARENT = `COALESCE((SELECT CASE WHEN up.kind = 'row' OR up.under_row = 1 THEN 1 ELSE 0 END
    FROM pages up WHERE up.id = ?2 AND ?3 IN ('page', 'database')), 0)`;

/** SQL 1 when a child of page `p` is template content (P6-R68): `p` is a template or under one; else 0. */
export const UNDER_TEMPLATE_SQL = (p: string) => `(CASE WHEN ${p}.template = 1 OR ${p}.under_template = 1 THEN 1 ELSE 0 END)`;

/**
 * The sub-page tree of the database template page ?1 is in or under (Plan 6 Task 8, F12): one row
 * `{ tpl, n }` (the template, its live pages below it) when ?1 is a template or one of its pages,
 * else none. The walk up stops at the first row (a template or not), so a page under an ordinary
 * row reads its few ancestors and nothing below.
 */
export const templateRoomStmt = (db: D1Database, pageId: string) => db.prepare(`${templateRoomCtes('?1')} SELECT tt.id AS tpl, (SELECT COUNT(*) FROM ts) AS n FROM tt`).bind(pageId);

/** templateRoomStmt for the page parent of page ?1 (none when its parent is no page): where its copy would go. */
export const templateRoomOfParentStmt = (db: D1Database, pageId: string) =>
  db.prepare(`${templateRoomCtes(`(SELECT parent_id FROM pages WHERE id = ?1 AND parent_kind = 'page')`)} SELECT tt.id AS tpl, (SELECT COUNT(*) FROM ts) AS n FROM tt`).bind(pageId);

/** templateRoomStmt's CTEs from the page `start` (an SQL expression): `tt` the template (none or one), `ts` its live pages below it. */
const templateRoomCtes = (start: string) => `WITH RECURSIVE tu(id, parent_id, parent_kind, kind, template, depth) AS (
       SELECT id, parent_id, parent_kind, kind, template, 0 FROM pages WHERE id = ${start}
       UNION ALL SELECT p.id, p.parent_id, p.parent_kind, p.kind, p.template, tu.depth + 1 FROM pages p JOIN tu ON p.id = tu.parent_id
         WHERE tu.parent_kind IN ('page', 'database') AND tu.kind <> 'row' AND tu.depth < 64),
     tt(id) AS (SELECT id FROM tu WHERE template = 1 LIMIT 1),
     ts(id) AS (
       SELECT c.id FROM pages c WHERE c.parent_id IN (SELECT id FROM tt) AND c.parent_kind = 'page' AND +c.trashed_at IS NULL
       UNION ALL SELECT c.id FROM pages c JOIN ts ON c.parent_id = ts.id AND c.parent_kind IN ('page', 'database') WHERE +c.trashed_at IS NULL)`;

/**
 * SQL true while restoring page ?1 with the pages trashed with it keeps the template sub-page tree
 * its parent is in (if any) within TEMPLATE_MAX_SUBPAGES (F12). A row's parent is its database: always true.
 */
const RESTORE_ROOM_OK = `NOT EXISTS (${templateRoomCtes(`(SELECT parent_id FROM pages WHERE id = ?1 AND parent_kind = 'page')`)},
     tr(id) AS (SELECT ?1 UNION SELECT c.id FROM pages c JOIN tr ON c.parent_id = tr.id AND c.parent_kind IN ('page', 'database')
       WHERE +c.trashed_at = (SELECT trashed_at FROM pages WHERE id = ?1))
     SELECT 1 FROM tt WHERE (SELECT COUNT(*) FROM ts) + (SELECT COUNT(*) FROM tr) > ${TEMPLATE_MAX_SUBPAGES})`;

/** 413 template_too_large when `adding` pages would take a template's sub-page tree (`templateRoomStmt`'s row) past TEMPLATE_MAX_SUBPAGES. */
export function checkTemplateRoom(room: D1Result | undefined, adding: number, already?: string | null): void {
  const r = room?.results[0] as { tpl: string; n: number } | undefined;
  if (!r || r.tpl === already) return;
  if (r.n + adding > TEMPLATE_MAX_SUBPAGES) fail(413, 'template_too_large', { params: { max: TEMPLATE_MAX_SUBPAGES } });
}

/** `pages.under_template` of a new child of ?2 (parent kind ?3): 1 under a template page or a page under one (P6-R68). */
const UNDER_TEMPLATE_OF_PARENT = `COALESCE((SELECT ${UNDER_TEMPLATE_SQL('ut')} FROM pages ut WHERE ut.id = ?2 AND ?3 IN ('page', 'database')), 0)`;

/** At most this many pages in one create-pages call (one write batch: two D1 calls in all). */
export const MAX_CREATE = 20;

/**
 * POST /api/pages: a new page at the top of a teamspace (member with `edit`
 * there), of the caller's own private section, or under a page (`edit` on it;
 * under a database, a row, which needs `edit_content`). It inherits the
 * parent's ACL. Two D1 calls (a row: one, then the Workspace DO).
 */
export async function createPage(env: Env, db: D1Database, me: AuthUser, body: Record<string, unknown>): Promise<string> {
  const [page] = await createPages(db, me, body.parent, [{ title: body.title, icon: body.icon }], body.after, { env });
  return `{"page":${page}}`;
}

/**
 * Several sibling pages in a row under one parent (the MCP create-pages tool;
 * the REST route makes one): the same rules as `createPage`, placed at the end
 * (or first, or after a visible sibling) in the order given. Each comes back as
 * the JSON text of its page. Two D1 calls whatever the count (at most MAX_CREATE).
 */
/** A database page's `databases` row, inserted in the page's own batch (POST /api/databases). */
/**
 * `views`: the database's first view set (createDatabase: shared `defaultView('table', …)`); `inline`: shown inside its parent's body (Plan 5);
 * `description`: its description's JSON (P7-R78), null for none.
 */
export type NewDatabase = {
  kind: 'database'; schema: string; views: string; uid_prefix: string | null; inline?: boolean; description?: string | null;
  /** The schema grants row access (a people property's `row_access`, Plan 5b): creating it needs `full` on the parent (P5b-R3). */
  grants?: boolean;
};

/**
 * `env`: the Workspace DO a database parent hands its rows to (P4-R25: REST and MCP alike, so
 * every row gets its unique id, its status defaults and the DO's cache); `database`: the new
 * page is a database with this `databases` row. `rows` (MCP, Task 8): the parent must be a
 * database (400 not_a_database), and the items' `properties` are an agent's values by property
 * name, written with the rows (`origin`: the links they hold).
 */
export async function createPages(
  db: D1Database,
  me: AuthUser,
  parentRef: unknown,
  items: { title?: unknown; icon?: unknown; properties?: Record<string, unknown> }[],
  afterRef?: unknown,
  opts: { env?: Env; database?: NewDatabase; rows?: { origin: string } } = {},
): Promise<string[]> {
  const { database } = opts;
  const parent = parseParent(parentRef);
  if (opts.rows && parent.kind !== 'page') fail(400, 'not_a_database');
  if (items.length < 1 || items.length > MAX_CREATE || (database && items.length !== 1)) fail(400, 'invalid_request');
  const fields = items.map((it) => {
    const title = it.title === undefined ? '' : cleanTitle(it.title);
    const icon = it.icon === undefined ? null : iconOf(it.icon);
    return { title, icon };
  });
  const after = parseAfter(afterRef);
  // Under a database the Workspace DO places the rows: the slot is not read there.
  const slot = slotStmt(db, parent.id, after, null, me.id, parent.kind === 'page');

  let parentKind: 'teamspace' | 'private' | 'page' | 'database';
  let kind: 'page' | 'row' | 'database' = database ? 'database' : 'page';
  let spaceKind: 'teamspace' | 'private';
  let spaceId: string;
  let aclId: string;
  let guard: string; // over ?2 parent, ?5 space kind, ?6 space id, ?7 acl, ?12 caller
  let slotRes: D1Result | undefined;
  if (parent.kind === 'page') {
    // The slot is read only for a page parent: a database's rows are placed by the Workspace DO.
    const { access, extra } = await pageAccess(db, me, parent.id, [slot, templateRoomStmt(db, parent.id)]);
    const isDb = access?.page.kind === 'database';
    const parentAccess = requireLive(access, isDb ? 'edit_content' : 'edit');
    // Under a template (or a database in one): template content, `edit` and the web session (P6-R68).
    requireTemplateWrite(me, parentAccess);
    // A row grant never adds children: the child lands under the database's ACL, which the holder is not on (R10, Task 2 ruling).
    requireAclLevel(parentAccess, isDb ? 'edit_content' : 'edit');
    // A database that hands out row access is made by someone who could share the page it sits under (P5b-R3).
    if (database?.grants) requireAclLevel(parentAccess, 'full');
    const { page } = parentAccess;
    // A database is a page, never a row of another database.
    if (isDb && database) fail(400, 'invalid_parent');
    if (!isDb && opts.rows) fail(400, 'not_a_database');
    // Rows are created by the Workspace DO (unique ids, status defaults, its cache): one call.
    if (isDb) {
      if (!opts.env) throw new Error('createPages: a database parent needs env');
      // Every row names the same slot: the DO puts each one after the one before it.
      const rows = fields.map((f, i) => ({
        title: f.title, icon: f.icon, ...(after !== undefined ? { after } : {}), ...(opts.rows && items[i]!.properties ? { values: items[i]!.properties } : {}),
      }));
      const text = unwrap(await workspace(opts.env).createRows(callerOf(me), parent.id, rows, { pages: true, ...(opts.rows ? { agent: { origin: opts.rows.origin } } : {}) }));
      const made = JSON.parse(text) as { pages: Record<string, unknown>[]; rows: { unique_id?: string | null }[] };
      // An agent learns each new row's address (GOREV-12) from the answer (Task 8 M5).
      return made.pages.map((p, i) => JSON.stringify(opts.rows ? { ...p, unique_id: made.rows[i]?.unique_id ?? null } : p));
    }
    // A template's sub-page tree holds at most TEMPLATE_MAX_SUBPAGES pages (F12).
    checkTemplateRoom(extra[1], fields.length);
    [parentKind, kind, spaceKind, spaceId, aclId] = [isDb ? 'database' : 'page', isDb ? 'row' : kind, page.space_kind, page.space_id, page.acl_id];
    guard = `EXISTS (SELECT 1 FROM pages pp WHERE pp.id = ?2 AND pp.trashed_at IS NULL AND pp.acl_id = ?7 AND pp.space_kind = ?5 AND pp.space_id = ?6
      AND ${importCapSql('pp', aclRankSql('pp', '?12'))} >= ${rankOf(isDb ? 'edit_content' : database?.grants ? 'full' : 'edit')})`;
    slotRes = extra[0];
  } else if (parent.kind === 'teamspace') {
    const [t, s] = await db.batch([teamspaceTargetStmt(db, parent.id, me.id), slot]);
    const need = database?.grants ? rankOf('full') : EDIT;
    checkTeamspaceTarget(me, t?.results[0] as TeamspaceTarget | undefined, need);
    [parentKind, spaceKind, spaceId, aclId] = ['teamspace', 'teamspace', parent.id, `t:${parent.id}`];
    guard = teamspaceWriteSql('?2', '?12', need);
    slotRes = s;
  } else {
    if (me.role === 'guest') fail(403, 'forbidden');
    if (parent.id !== me.id) fail(404, 'page_not_found');
    [parentKind, spaceKind, spaceId, aclId] = ['private', 'private', me.id, `p:${me.id}`];
    guard = `?2 = ?12 AND EXISTS (SELECT 1 FROM users WHERE id = ?12 AND disabled_at IS NULL AND role <> 'guest')`;
    [slotRes] = await db.batch([slot]);
  }
  // Keys in a row inside the slot: each new page goes between the previous one and the slot's next key.
  const keys = positionsFrom(slotRes, fields.length);
  const now = Date.now();
  const ids = fields.map(() => crypto.randomUUID());
  const stmts: D1PreparedStatement[] = [];
  fields.forEach(({ title, icon }, i) => {
    const id = ids[i]!;
    stmts.push(
      db.prepare(
        `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, icon, position,
           created_by, created_at, edited_by, edited_at, under_row, under_template)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, '', ?10, ?11, ?12, ?13, ?12, ?13, ${UNDER_ROW_OF_PARENT}, ${UNDER_TEMPLATE_OF_PARENT} WHERE ${guard}`,
      ).bind(id, parent.id, parentKind, kind, spaceKind, spaceId, aclId, title, normalizeForSearch(title), icon, keys[i], me.id, now),
      db.prepare(insertChangesSql(`SELECT id AS page_id, 'create' AS kind, acl_id, ?2 AS actor_id, ?3 AS at FROM pages WHERE id = ?1`, me))
        .bind(id, me.id, now),
    );
  });
  if (database) {
    stmts.push(
      db.prepare(
        // A new database's own block, if any, is appended at the top of its parent's body: its place is known ('', Task 9c).
        `INSERT INTO databases (page_id, schema, views, uid_prefix, inline, layout, views_version, description, parent_block)
         SELECT ?1, ?2, ?3, ?4, ?5, '{}', 0, ?6, '' WHERE EXISTS (SELECT 1 FROM pages WHERE id = ?1)`,
      ).bind(ids[0], database.schema, database.views, database.uid_prefix, database.inline ? 1 : 0, database.description ?? null),
    );
  }
  stmts.push(bumpSeq(db));
  const selects = stmts.length;
  stmts.push(...ids.map((id) => pageSelect(db, id, me.id)));
  const results = await db.batch(stmts);
  // The guard is the same for every insert in this one transaction: all or none.
  if (!wrote(results[0])) fail(409, 'page_conflict');
  return ids.map((_, i) => (results[selects + i]?.results[0] as { j: string } | undefined)?.j ?? 'null');
}

/** The page fields an open editor shows besides its content, and the write's time; PATCH reports them to the page's room. */
export type PageMetaOut = {
  cover: string | null; locked: boolean; font: string; small_text: boolean; full_width: boolean;
  comments_top: 'show' | 'off'; comments_inline: 'margin' | 'minimal'; backlinks: 'expanded' | 'popover' | 'off'; at: number;
};

const FONTS = new Set(['default', 'serif', 'mono']);
/** Page comment options (Plan 6 Task 3, F39): their allowed values. */
const COMMENT_OPTIONS = { comments_top: new Set(['show', 'off']), comments_inline: new Set(['margin', 'minimal']) } as const;
/** How a page shows its backlinks (Plan 6 Task 6, F39). */
const BACKLINK_MODES = new Set(['expanded', 'popover', 'off']);
/** The PATCH fields an open editor is told about (PageRoom.pageMeta). */
const META_KEYS = ['cover', 'locked', 'font', 'small_text', 'full_width', 'comments_top', 'comments_inline', 'backlinks'] as const;

/**
 * PATCH /api/pages/:id {title?, icon?, cover?, locked?, font?, small_text?, full_width?, comments_top?,
 * comments_inline?, backlinks?}: `edit`
 * (a database's `locked` needs `full`, P5-R71);
 * a locked page takes only unlocking and the view options (with or without other fields). One D1
 * call. The view options are not in the tree: a body of only those writes no `changes` row and
 * leaves meta.seq alone (spec §17). After a change to the cover, the lock or an option, `onMeta`
 * gets the page's new values (the caller tells the open editors, PageRoom.pageMeta).
 */
export async function patchPage(
  db: D1Database,
  me: AuthUser,
  id: string,
  body: Record<string, unknown>,
  onMeta?: (meta: PageMetaOut) => void,
  onRow?: (dbId: string) => void,
): Promise<string> {
  const sets: string[] = [];
  const params: unknown[] = [id, me.id, Date.now()];
  const set = (sql: string, ...v: unknown[]) => {
    sets.push(sql.replace(/\$(\d)/g, (_, i) => `?${params.length + Number(i)}`));
    params.push(...v);
  };
  if (body.title !== undefined) {
    const title = cleanTitle(body.title);
    set('title = $1, search_title = $2', title, normalizeForSearch(title));
  }
  if (body.icon !== undefined) set('icon = $1', iconOf(body.icon));
  if (body.cover !== undefined) set('cover = $1', coverOf(body.cover));
  if (body.locked !== undefined) {
    if (typeof body.locked !== 'boolean') fail(400, 'invalid_lock');
    set('locked = $1', body.locked ? 1 : 0);
  }
  if (body.font !== undefined) {
    if (typeof body.font !== 'string' || !FONTS.has(body.font)) fail(400, 'invalid_font');
    set('font = $1', body.font);
  }
  for (const key of ['small_text', 'full_width'] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'boolean') fail(400, 'invalid_request');
    set(`${key} = $1`, body[key] ? 1 : 0);
  }
  for (const key of ['comments_top', 'comments_inline'] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'string' || !COMMENT_OPTIONS[key].has(body[key])) fail(400, 'invalid_request');
    set(`${key} = $1`, body[key]);
  }
  if (body.backlinks !== undefined) {
    if (typeof body.backlinks !== 'string' || !BACKLINK_MODES.has(body.backlinks)) fail(400, 'invalid_request');
    set('backlinks = $1', body.backlinks);
  }
  if (!sets.length) fail(400, 'nothing_to_change');
  const touches = body.title !== undefined || body.icon !== undefined || body.cover !== undefined;
  const logged = touches || body.locked !== undefined;
  const unlocking = body.locked === false;
  // A database's lock needs full access (Plan 5 Task 9, P5-R71): it freezes the schema and views
  // `edit` may otherwise change. Pages and rows keep Plan 3's rule (`edit` locks them).
  const lockRule = body.locked !== undefined ? ` AND (pages.kind <> 'database' OR ${rankOnPageSql('pages', '?2')} >= ${FULL})` : '';
  // A database template's page needs the web session (P6-R65, F26): an agent's write never lands on one.
  const templateRule = isAgent(me) ? ' AND pages.template = 0 AND pages.under_template = 0' : '';
  const guard = `pages.id = ?1 AND pages.trashed_at IS NULL AND ${rankOnPageSql('pages', '?2')} >= ${EDIT}
    AND (pages.locked = 0 OR ${touches && !unlocking ? 0 : 1})${lockRule}${templateRule}`;
  const update = prep(db, `UPDATE pages SET ${sets.join(', ')}, edited_by = ?2, edited_at = ?3 WHERE ${guard}`, params);
  const { access, extra } = await pageAccess(
    db,
    me,
    id,
    logged
      ? [
        // A row's change is 'row': it is not in the sidebar tree (spec §4).
        prep(db, insertChangesSql(`SELECT id AS page_id, CASE WHEN kind = 'row' THEN 'row' ELSE 'update' END AS kind, acl_id, ?2 AS actor_id, ?3 AS at FROM pages WHERE ${guard}`, me), params),
        update,
        bumpSeqUnlessRow(db, id),
        pageDetailSelect(db, id, me.id),
      ]
      : [update, pageDetailSelect(db, id, me.id)],
  );
  const checked = requireLive(access, 'edit');
  requireTemplateWrite(me, checked);
  const { page, level } = checked;
  if (body.locked !== undefined && page.kind === 'database' && level !== 'full') fail(403, 'forbidden');
  if (page.locked && touches && !unlocking) fail(409, 'page_locked');
  if (!wrote(extra[logged ? 1 : 0])) fail(409, 'page_conflict');
  const text = pageBody(extra[logged ? 3 : 1]);
  // A row's title, icon or lock: its database's open tables read it again.
  if (onRow && page.kind === 'row' && page.parent_id && (touches || body.locked !== undefined)) onRow(page.parent_id);
  if (onMeta && META_KEYS.some((k) => body[k] !== undefined)) {
    // The answer's `backlinks` is `{ mode }` (pageDetailJson); the editors are told the mode.
    const out = (JSON.parse(text) as { page: (Omit<PageMetaOut, 'backlinks'> & { backlinks: { mode: PageMetaOut['backlinks'] } }) | null }).page;
    if (out) {
      onMeta({
        cover: out.cover, locked: out.locked, font: out.font, small_text: out.small_text, full_width: out.full_width,
        comments_top: out.comments_top, comments_inline: out.comments_inline, backlinks: out.backlinks.mode, at: params[2] as number,
      });
    }
  }
  return text;
}

/**
 * GET /api/pages/:id: the page with its cover, lock, view options and the body's own edit time
 * (pageDetailJson), and its backlinks (`{ mode, count, first }`, pages/backlinks.ts, F35). `view`;
 * a trashed page stays readable (its `trashed_at` says so, and the editor stays read-only). One D1 batch.
 */
export async function pageDetail(db: D1Database, me: AuthUser, id: string): Promise<string> {
  const { access, extra } = await pageAccess(db, me, id, [db.prepare(pageDetailWithBacklinksSql()).bind(id, me.id)]);
  checkLevel(access, 'view');
  return pageBody(extra[0]);
}

/** Descendants of ?1 (not ?1 itself) through page and database parents. */
const DESCENDANTS = `WITH RECURSIVE sub(id) AS (
    SELECT id FROM pages WHERE parent_id = ?1 AND parent_kind IN ('page', 'database')
    UNION SELECT c.id FROM pages c JOIN sub ON c.parent_id = sub.id AND c.parent_kind IN ('page', 'database'))`;

/** ?1 and its descendants. */
const SUBTREE = `WITH RECURSIVE sub(id) AS (
    SELECT ?1
    UNION SELECT c.id FROM pages c JOIN sub ON c.parent_id = sub.id AND c.parent_kind IN ('page', 'database'))`;

/**
 * SQL true when a page below ?1 (trashed or not) with its own permissions gives
 * the caller ?2 less than `full`. Its inheriting descendants share its ACL, and
 * the rest of the subtree shares ?1's, so this covers every page below ?1. ACL-only (the import
 * cap kept): a row grant never moves a subtree (R10/F5).
 */
const BELOW_NOT_FULL = `EXISTS (${SUBTREE} SELECT 1 FROM pages d WHERE d.id IN (SELECT id FROM sub) AND d.id <> ?1 AND d.perm_custom = 1
    AND ${importCapSql('d', aclRankSql('d', '?2'))} < 5)`;

/**
 * SQL true while user ?2 may trash or restore the non-row page ?1: ACL `full` (`hasFullSql`). Both
 * statements that use it leave `kind = 'row'` out: a row's trash and restore go through the
 * Workspace DO, guarded by `rowRightSql` (`edit_content` on an unlocked row, `full` on a locked
 * one; ACL-only, so a row grant never trashes or restores: R10/F5, D10, P4-R14, P4-R60 M6).
 */
const TRASH_RIGHT = (allowTrashed: boolean) => hasFullSql('?1', '?2', { allowTrashed });

/**
 * The rights a row grant never gives (sharing, moves, trash, restore, purge: R10/F5): 403 when the
 * caller's ACL-only level (`aclLevel`) is below `need`, as the SQL guard (`hasFullSql`, the ACL rank)
 * refuses it. After `checkLevel`/`requireLive`, so a hidden page stays 404 and an imported one 409.
 */
function requireAclLevel(access: PageAccess, need: Level): PageAccess {
  if (!atLeast(access.aclLevel, need)) fail(403, 'forbidden');
  return access;
}

/** SQL (over page ?1) that keeps an agent's write off a template's tree (P6-R68): its batch writes before the check reads. */
const agentTemplateRule = (me: AuthUser) =>
  isAgent(me) ? ` AND NOT EXISTS (SELECT 1 FROM pages tt WHERE tt.id = ?1 AND (tt.template = 1 OR tt.under_template = 1))` : '';

/** A row below `full` (ACL-only: a grant never trashes) cannot trash or restore it while it is locked (409 page_locked). */
function checkRowLock(access: PageAccess): void {
  if (access.page.kind === 'row' && access.page.locked && access.aclLevel !== 'full') fail(409, 'page_locked');
}

/**
 * DELETE /api/pages/:id: the page and its whole subtree (rows and pages with
 * their own permissions included) go to the trash with one timestamp; grants
 * are untouched. `full`; a row needs `edit_content` (P4-R14). One D1 call.
 * A row goes through the Workspace DO (`trashRow`: its sub-items go with it,
 * Plan 4 Task 9), so this batch leaves rows alone. The rows of a database in
 * the subtree move with its version once and log one `row` change per
 * database, not one per row (databases/bypass.ts, P4-R83 I2).
 */
export async function trashPage(db: D1Database, me: AuthUser, id: string, env?: Env) {
  const now = Date.now();
  const { access, extra } = await pageAccess(db, me, id, [
    db.prepare(`UPDATE pages SET trashed_at = ?3 WHERE id = ?1 AND trashed_at IS NULL AND kind <> 'row' AND ${TRASH_RIGHT(false)}${agentTemplateRule(me)}`).bind(id, me.id, now),
    db.prepare(`${SUBTREE} ${bumpDatabasesSql('SELECT id FROM sub', 'EXISTS (SELECT 1 FROM pages r WHERE r.id = ?1 AND r.trashed_at = ?2)')}`).bind(id, now),
    db.prepare(
      `${DESCENDANTS} UPDATE pages SET trashed_at = ?2, ${STAMP_ROWS} WHERE id IN (SELECT id FROM sub) AND +trashed_at IS NULL
         AND EXISTS (SELECT 1 FROM pages r WHERE r.id = ?1 AND r.trashed_at = ?2)`,
    ).bind(id, now),
    db.prepare(`${SUBTREE} ${insertChangesSql(
      `SELECT p.id AS page_id, 'trash' AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at FROM pages p WHERE p.id IN (SELECT id FROM sub) AND p.trashed_at = ?3 AND p.kind <> 'row'
       UNION ALL ${databasesChangedSql('SELECT id FROM sub', '?2', '?3', 'd.trashed_at = ?3')}`,
      me,
    )}`).bind(id, me.id, now),
    bumpSeqUnlessRow(db, id),
  ]);
  const need = access?.page.kind === 'row' ? 'edit_content' : 'full';
  const checked = requireLive(access, need);
  requireTemplateWrite(me, checked);
  requireAclLevel(checked, need);
  checkRowLock(checked);
  if (checked.page.kind === 'row') {
    if (!env) throw new Error('trashPage: a row needs env');
    return unwrap(await workspace(env).trashRow(callerOf(me), id));
  }
  if (!wrote(extra[0])) fail(409, 'page_conflict');
  return { ok: true };
}

/**
 * POST /api/pages/:id/restore: the page and everything trashed with it come
 * back where they were, with their permissions. `full` (a row: `edit_content`,
 * P4-R14); the parent must not be in the trash. Restoring a live page changes
 * nothing. One D1 call. A row comes back through the Workspace DO
 * (`restoreRow`, with the sub-items trashed with it), so this batch leaves rows alone.
 * A database's rows come back as they went (databases/bypass.ts, P4-R83 I2).
 */
export async function restorePage(
  db: D1Database,
  me: AuthUser,
  id: string,
  onRestored?: (page: { id: string; title: string; kind: string; parent: { kind: string; id: string | null } }) => void,
  env?: Env,
) {
  const stamp = `(SELECT trashed_at FROM pages WHERE id = ?1)`;
  const parentTrashed = (r: string) =>
    `(${r}.parent_kind IN ('page', 'database') AND EXISTS (SELECT 1 FROM pages pp WHERE pp.id = ${r}.parent_id AND pp.trashed_at IS NOT NULL))`;
  const guard = `EXISTS (SELECT 1 FROM pages r WHERE r.id = ?1 AND r.kind <> 'row' AND r.trashed_at IS NOT NULL AND NOT ${parentTrashed('r')})
    AND ${TRASH_RIGHT(true)} AND ${RESTORE_ROOM_OK}${agentTemplateRule(me)}`;
  // `+c.trashed_at` keeps the walk on the parent index: on the trashed_at index it read every page of
  // the stamp per page (a 3,000-row database: 9 M rows read per statement, P4-R83 I2).
  const trashedWith = `WITH RECURSIVE sub(id) AS (
      SELECT ?1
      UNION SELECT c.id FROM pages c JOIN sub ON c.parent_id = sub.id AND c.parent_kind IN ('page', 'database') WHERE +c.trashed_at = ${stamp})`;
  const now = Date.now();
  const { access, extra } = await pageAccess(db, me, id, [
    // Read before the writes: whether the restore fits its template's sub-page tree (the guard holds it too).
    db.prepare(`SELECT ${parentTrashed('p')} AS parent_trashed, ${RESTORE_ROOM_OK} AS room FROM pages p WHERE p.id = ?1`).bind(id),
    db.prepare(`${trashedWith} ${insertChangesSql(
      `SELECT p.id AS page_id, 'restore' AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at FROM pages p
       WHERE p.id IN (SELECT id FROM sub) AND p.trashed_at = ${stamp} AND p.kind <> 'row' AND ${guard}
       UNION ALL ${databasesChangedSql('SELECT id FROM sub', '?2', '?3', `d.trashed_at = ${stamp} AND ${guard}`)}`,
      me,
    )}`).bind(id, me.id, now),
    db.prepare(`${trashedWith} ${bumpDatabasesSql('SELECT id FROM sub', guard)}`).bind(id, me.id),
    db.prepare(`${trashedWith} UPDATE pages SET trashed_at = NULL, ${STAMP_ROWS} WHERE id IN (SELECT id FROM sub) AND id <> ?1 AND trashed_at = ${stamp} AND ${guard}`)
      .bind(id, me.id),
    // A restore moves the page's edit time, as an edit does (Notion parity, P7-R107).
    db.prepare(`UPDATE pages SET trashed_at = NULL, edited_at = ?3, edited_by = ?2 WHERE id = ?1 AND ${guard}`).bind(id, me.id, now),
    bumpSeqUnlessRow(db, id),
  ]);
  const need = access?.page.kind === 'row' ? 'edit_content' : 'full';
  const checked = checkLevel(access, need);
  requireTemplateWrite(me, checked);
  requireAclLevel(checked, need);
  const { page } = checked;
  if (page.trashed_at === null) return { ok: true };
  checkRowLock(checked);
  if ((extra[0]?.results[0] as { parent_trashed: number } | undefined)?.parent_trashed) fail(409, 'parent_trashed');
  if ((extra[0]?.results[0] as { room: number } | undefined)?.room === 0) fail(413, 'template_too_large', { params: { max: TEMPLATE_MAX_SUBPAGES } });
  if (page.kind === 'row') {
    if (!env) throw new Error('restorePage: a row needs env');
    return unwrap(await workspace(env).restoreRow(callerOf(me), id));
  }
  if (!wrote(extra[4])) fail(409, 'page_conflict');
  onRestored?.({ id: page.id, title: page.title, kind: page.kind, parent: { kind: page.parent_kind, id: page.parent_id } });
  return { ok: true };
}

type PageTarget = {
  under_tpl: number;
  import_run: string | null;
  kind: string; acl_id: string; space_kind: 'teamspace' | 'private'; space_id: string; trashed_at: number | null; r: number; ar: number; ts_access: string | null;
};

/** Who moves a page: the AuthUser, or the plain copy of it the Workspace DO gets over RPC (`moverOf`). */
export type Mover = Pick<AuthUser, 'id' | 'role' | 'via'> & { connection?: { id: string } };

/** The caller as plain data for the Workspace DO's `movePage` (an AuthUser holds more than RPC should carry). */
export const moverOf = (me: Mover): Mover => ({ id: me.id, role: me.role, via: me.via, ...(me.connection ? { connection: { id: me.connection.id } } : {}) });

/** A moved page as relinkSubpage reads it: its kind after the move decides whether a subpage block follows. */
export type Moved = { id: string; title: string; kind: string; from: { kind: string; id: string | null }; to: { kind: string; id: string } };

/**
 * A move into or out of a database (Plan 7 Task 4b), as the Workspace DO hands it to movePage
 * inside its lock (databases/page-rows.ts). `into`: the database the page becomes a row of, with
 * what the DO worked out from its schema: the stored values a new row starts with (status
 * defaults), their search text, the row's key among the rows the mover sees, and whether it takes
 * a unique id. `out`: the database the page leaves (it is that database's row now).
 */
export type RowMove = {
  into?: { db: string; props: string; search: string | null; position: string; unique: boolean };
  out?: { db: string };
};

/** The page's database, when it is a row, with the caller's (?2) rank on it: moving a row out needs `edit` there. */
const sourceDbStmt = (db: D1Database, id: string, uid: string) =>
  db.prepare(
    `SELECT sd.id, ${rankOnPageSql('sd', '?2')} AS r FROM pages sd
     WHERE sd.id = (SELECT parent_id FROM pages WHERE id = ?1 AND kind = 'row' AND parent_kind = 'database') AND sd.kind = 'database'`,
  ).bind(id, uid);

/**
 * POST /api/pages/:id/move {parent, after?}: `full` on the page, `edit` on the
 * target (or membership with `edit` for a teamspace, or the caller's own
 * private section). Never under itself or a descendant (409). A page leaves
 * or enters a private section only through that section's owner. An
 * inheriting page and its inheriting descendants take the target's ACL; a page
 * with its own permissions keeps c:<id>. Entering the owner's private
 * section takes everyone else's access away on that page (its c: grants
 * become the owner's) and leaves only people's grants on descendants with
 * their own permissions; entering a closed or private teamspace takes
 * "everyone" away. The whole subtree takes the target's space. Two D1 calls.
 *
 * Into or out of a database (Plan 7 Task 4b, as Notion): a page moved under a database (a page
 * parent naming a database) becomes one of its rows, and a row moved under a page, a teamspace or
 * a private section becomes a page; a row moved under another database becomes that one's row. The
 * page keeps its id, body, comments, history and sub-pages; an inheriting page takes the database's
 * access (rows inherit it), one with its own permissions keeps them. A new row's title is its page
 * title, its other values start empty or at their defaults (status), it gets the next unique id
 * and lands at the end of the rows the mover sees (or after `after`, one of them). A row that
 * leaves loses its values (its title stays); the relations naming it leave the other rows'
 * values, as a deleted row's do (the Workspace DO's purge cleanup). A database moved under a
 * database cannot be a row: it goes under a new row of that database named after it (its rows and
 * views come along). Moving a row out also needs `edit` on its database; a template stays in its
 * database (400 template_not_movable). These moves run inside the Workspace DO's lock (its cache,
 * its relation cleanup, its open views): the Worker reads, then hands the move to the DO
 * (`env`), which runs this function again with `rows`. One D1 read and one write batch in the DO.
 */
export async function movePage(
  db: D1Database,
  me: Mover,
  id: string,
  body: Record<string, unknown>,
  onMoved?: (moved: Moved) => void,
  opts: { env?: Env; rows?: RowMove; expect?: 'page' | 'database' } = {},
): Promise<string> {
  const parent = parseParent(body.parent);
  const after = parseAfter(body.after);
  const targetStmt =
    parent.kind === 'page'
      ? db.prepare(
          `SELECT tp.kind, tp.acl_id, tp.space_kind, tp.space_id, tp.trashed_at, tp.import_run, ${rankOnPageSql('tp', '?2')} AS r, ${importCapSql('tp', aclRankSql('tp', '?2'))} AS ar, ${UNDER_TEMPLATE_SQL('tp')} AS under_tpl,
                  (SELECT access FROM teamspaces WHERE id = tp.space_id AND tp.space_kind = 'teamspace') AS ts_access
           FROM pages tp WHERE tp.id = ?1`,
        ).bind(parent.id, me.id)
      : teamspaceTargetStmt(db, parent.id, me.id);
  const cycleStmt = db.prepare(
    `WITH RECURSIVE up(id, parent_id, parent_kind) AS (
       SELECT id, parent_id, parent_kind FROM pages WHERE id = ?1
       UNION SELECT p.id, p.parent_id, p.parent_kind FROM pages p JOIN up ON p.id = up.parent_id AND up.parent_kind IN ('page', 'database'))
     SELECT EXISTS (SELECT 1 FROM up WHERE id = ?2) AS cyc`,
  ).bind(parent.id, id);
  const blockedStmt = db.prepare(`SELECT ${BELOW_NOT_FULL} AS blocked`).bind(id, me.id);
  // Into or under a template's sub-page tree (F12): the room there, the moved pages, and the template the page is under now.
  const room =
    parent.kind === 'page'
      ? [
          templateRoomStmt(db, parent.id),
          db.prepare(`${SUBTREE} SELECT COUNT(*) AS n FROM pages WHERE id IN (SELECT id FROM sub) AND +trashed_at IS NULL`).bind(id),
          templateRoomStmt(db, id),
        ]
      : [];
  // Under a database the DO places the row (rows.ts' rule: only rows the mover sees): no read of its rows here.
  const { access, extra } = await pageAccess(db, me, id, [
    targetStmt, cycleStmt, slotStmt(db, parent.id, after, id, me.id, true), blockedStmt, sourceDbStmt(db, id, me.id), ...room,
  ]);
  const moving = requireLive(access, 'full');
  // Out of a template's tree or into one: template content, never an agent's (P6-R68).
  requireTemplateWrite(me, moving);
  // ACL `full`, as the write's guard (hasFullSql): a row grant never moves a page (R10/F5).
  requireAclLevel(moving, 'full');
  const { page } = moving;
  // Nothing moves out of a page of the open import run (Plan 8 F6) …
  requireNotImported({ import_run: page.parent_import_run });
  // A template belongs to its database (Plan 6 Task 8): it never leaves it.
  if (page.kind === 'row' && page.template) fail(400, 'template_not_movable');
  const t = parent.kind === 'page' ? (extra[0]?.results[0] as PageTarget | undefined) : undefined;
  if (parent.kind === 'page') {
    if (!t || t.r === 0 || t.trashed_at !== null) fail(404, 'page_not_found');
    // Into a template's tree: no such target for a token caller (P7-R68).
    if (t.under_tpl && isAgent(me)) fail(404, 'page_not_found');
    // … nor into one (its rank is capped at view: the lock answers first).
    requireNotImported(t);
    if (t.ar < EDIT) fail(403, 'forbidden');
  }
  // Out of a template's tree into ordinary pages: the rows of its inline databases stop being template
  // content in one walk, and each person they list in a granting property becomes a row grant. The
  // pairs are counted first and a move past ROW_ACCESS_MAX_GRANTS is refused (P5b-R15/F10, review F1).
  if (page.under_template && !(parent.kind === 'page' && t!.under_tpl)) {
    const [counted] = await db.batch([rowAccessPairsLeavingTemplateStatement(db, id)]);
    const steps = pairsOf(counted);
    if (steps > ROW_ACCESS_MAX_GRANTS) fail(400, 'too_many_steps', { params: { steps, max: ROW_ACCESS_MAX_GRANTS } });
  }
  const into = parent.kind === 'page' && t!.kind === 'database';
  // A caller that named the parent's kind (MCP move-pages' `type`): a page parent that is a
  // database, or a database parent that is not one, is refused rather than taken as the other.
  if (parent.kind === 'page' && opts.expect !== undefined && into !== (opts.expect === 'database')) fail(400, 'invalid_parent');
  const out = page.kind === 'row';
  // A row moved into its own database stays where it is.
  if (into && out && page.parent_id === parent.id) return pageBody((await db.batch([pageSelect(db, id, me.id)]))[0]);
  if (out) {
    // Moving a row out takes it from its database: `edit` there (P7 Task 4b), as for the target.
    const src = extra[4]?.results[0] as { id: string; r: number } | undefined;
    if (!src || src.id !== page.parent_id || src.r < EDIT) fail(403, 'forbidden');
  }
  if ((into || out) && !opts.rows) {
    // The Workspace DO runs the move in its lock (databases/page-rows.ts): it checks everything again.
    if (!opts.env) throw new Error('movePage: a move into or out of a database needs env');
    const r = unwrap(await workspace(opts.env).movePage(moverOf(me), id, body, { into: into ? parent.id : null, out: out ? page.parent_id : null }));
    if (r.moved) onMoved?.(r.moved);
    return r.text;
  }
  // The DO's plan must still be what D1 holds (another write may have moved either page since).
  if (opts.rows) {
    const ok = (into ? opts.rows.into?.db === parent.id : !opts.rows.into) && (out ? opts.rows.out?.db === page.parent_id : !opts.rows.out);
    if (!ok) fail(409, 'page_conflict');
  }
  const intoRows = into ? opts.rows!.into! : null;
  // A database cannot be a row: it goes under a new row of the target named after it.
  const wrap = into && page.kind === 'database' ? crypto.randomUUID() : null;
  if (room.length) {
    const moving = (extra[6]?.results[0] as { n: number } | undefined)?.n ?? 1;
    checkTemplateRoom(extra[5], moving + (wrap ? 1 : 0), (extra[7]?.results[0] as { tpl: string } | undefined)?.tpl ?? null);
  }

  let to: { kind: 'teamspace' | 'private'; id: string };
  let targetAcl: string;
  let targetGuard: string; // over ?2 caller, ?9 / ?10 target space, ?13 target page, ?14 its ACL
  let closedTarget = false;
  let parentKind: 'teamspace' | 'private' | 'page' | 'database';
  if (parent.kind === 'page') {
    if ((extra[1]?.results[0] as { cyc: number } | undefined)?.cyc) fail(409, 'move_cycle');
    to = { kind: t!.space_kind, id: t!.space_id };
    targetAcl = t!.acl_id;
    closedTarget = t!.space_kind === 'teamspace' && t!.ts_access !== 'open';
    parentKind = into && !wrap ? 'database' : 'page';
    targetGuard = `EXISTS (SELECT 1 FROM pages tp WHERE tp.id = ?13 AND tp.trashed_at IS NULL AND tp.kind ${into ? `= 'database'` : `<> 'database'`} AND tp.acl_id = ?14
      AND tp.space_kind = ?9 AND tp.space_id = ?10 AND ${importCapSql('tp', aclRankSql('tp', '?2'))} >= ${EDIT})`;
  } else if (parent.kind === 'teamspace') {
    const ts = extra[0]?.results[0] as TeamspaceTarget | undefined;
    checkTeamspaceTarget(me, ts);
    to = { kind: 'teamspace', id: parent.id };
    targetAcl = `t:${parent.id}`;
    closedTarget = ts!.access !== 'open';
    parentKind = 'teamspace';
    targetGuard = teamspaceWriteSql('?10', '?2');
  } else {
    if (me.role === 'guest') fail(403, 'forbidden');
    if (parent.id !== me.id) fail(404, 'page_not_found');
    to = { kind: 'private', id: me.id };
    targetAcl = `p:${me.id}`;
    parentKind = 'private';
    targetGuard = `?10 = ?2 AND (SELECT role FROM users WHERE id = ?2) <> 'guest'`;
  }
  const crossSpace = to.kind !== page.space_kind || to.id !== page.space_id;
  // A private section is entered and left only by its owner, never by someone it was shared with.
  if (crossSpace && page.space_kind === 'private' && page.space_id !== me.id) fail(403, 'forbidden');
  if (crossSpace && to.kind === 'private' && to.id !== me.id) fail(403, 'forbidden');
  const enteringPrivate = crossSpace && to.kind === 'private';
  // The owner of a private section has full on everything in it: a page below
  // that gives the mover less than full cannot come along (it would open it to them).
  if (enteringPrivate && (extra[3]?.results[0] as { blocked: number } | undefined)?.blocked) fail(403, 'forbidden');
  // A new row's key comes from the DO; a wrapped database is the only page under its new row.
  const position = intoRows ? (wrap ? betweenRandom(null, null) : intoRows.position) : positionFrom(extra[2]);

  const oldAcl = page.acl_id;
  const newAcl = page.perm_custom ? oldAcl : targetAcl;
  // ?15 the database a row leaves, ?16–?18 the new row's values, search text and unique-id flag,
  // ?19 the database it lands in, ?20–?23 the wrapping row (id, key, title, search title), ?24 its icon.
  const p = [
    id, me.id, Date.now(), wrap ?? parent.id, parentKind, position, oldAcl, newAcl, to.kind, to.id, page.space_kind, page.space_id,
    parent.kind === 'page' ? parent.id : null, parent.kind === 'page' ? targetAcl : null,
    out ? page.parent_id : null, intoRows?.props ?? null, intoRows?.search ?? null, intoRows?.unique ? 1 : 0, into ? parent.id : null,
    wrap, wrap ? intoRows!.position : null, wrap ? page.title : null, wrap ? normalizeForSearch(page.title) : null, wrap ? page.icon : null,
  ];
  const MARK = `EXISTS (SELECT 1 FROM pages mk WHERE mk.id = ?1 AND mk.position = ?6 AND mk.edited_at = ?3 AND mk.parent_id = ?4)`;
  const INH = `WITH RECURSIVE inh(id) AS (
      SELECT id FROM pages WHERE id = ?1 AND perm_custom = 0
      UNION SELECT c.id FROM pages c JOIN inh ON c.parent_id = inh.id AND c.parent_kind IN ('page', 'database') WHERE c.perm_custom = 0)`;
  const CUSTOM = `SELECT 'c:' || id FROM pages WHERE id IN (SELECT id FROM sub) AND perm_custom = 1 AND acl_id = 'c:' || id`;
  // Entering a private section: the page's own grants other than the owner's, and other grants than people's below it.
  const STRIP = (g: string) => `${g}.acl_id IN (${CUSTOM})
    AND ((${g}.acl_id = 'c:' || ?1 AND ${g}.principal <> 'u:' || ?2) OR (${g}.acl_id <> 'c:' || ?1 AND substr(${g}.principal, 1, 2) <> 'u:'))`;
  const changed = (select: string) => insertChangesSql(select, me);
  // Pages that are not rows, and the moved page itself when it became one (it leaves the sidebar).
  const listed = (a: string) => (into && !wrap ? `(${a}.kind <> 'row' OR ${a}.id = ?1)` : `${a}.kind <> 'row'`);
  // The moved page's own columns: a row's values and unique id come and go with its kind.
  const kindSet = into && !wrap
    ? `, kind = 'row', props = ?16, computed = NULL, search_props = ?17, props_edited_at = ?3,
       unique_num = CASE WHEN ?18 = 1 THEN (SELECT next_unique_id FROM databases WHERE page_id = ?19) END`
    : out
      ? `, kind = 'page', props = NULL, computed = NULL, search_props = NULL, props_edited_at = NULL, unique_num = NULL`
      : '';
  const kindGuard = out
    ? `AND kind = 'row' AND template = 0 AND parent_id = ?15
       AND EXISTS (SELECT 1 FROM pages sd WHERE sd.id = ?15 AND sd.kind = 'database' AND ${rankOnPageSql('sd', '?2')} >= ${EDIT})`
    : `AND kind ${into && !wrap ? `= 'page'` : `<> 'row'`}`;

  const stmts: D1PreparedStatement[] = [
    prep(db, `UPDATE pages SET parent_id = ?4, parent_kind = ?5, position = ?6, edited_by = ?2, edited_at = ?3${kindSet}
      WHERE id = ?1 AND trashed_at IS NULL AND acl_id = ?7 AND space_kind = ?11 AND space_id = ?12 ${kindGuard}
        AND ${hasFullSql('?1', '?2')} AND ${targetGuard}
        AND NOT EXISTS (
          WITH RECURSIVE up(id, parent_id, parent_kind) AS (
            SELECT id, parent_id, parent_kind FROM pages WHERE id = ${wrap ? '?13' : '?4'}
            UNION SELECT q.id, q.parent_id, q.parent_kind FROM pages q JOIN up ON q.id = up.parent_id AND up.parent_kind IN ('page', 'database'))
          SELECT 1 FROM up WHERE id = ?1)
        ${enteringPrivate ? `AND NOT ${BELOW_NOT_FULL}` : ''}`, p),
  ];
  if (wrap) {
    // The wrapping row, made only once the database moved under it: a refused move leaves no row.
    // Like every row it inherits its database's ACL and place; 0018's insert trigger stamps it.
    stmts.push(
      prep(db, `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, icon, position,
          created_by, created_at, edited_by, edited_at, under_row, under_template, props, search_props, props_edited_at, unique_num)
        SELECT ?20, d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, ?22, ?23, '', ?24, ?21, ?2, ?3, ?2, ?3, d.under_row, d.under_template, ?16, ?17, ?3,
               CASE WHEN ?18 = 1 THEN (SELECT next_unique_id FROM databases WHERE page_id = d.id) END
        FROM pages d WHERE d.id = ?19 AND ${MARK}`, p),
      prep(db, changed(`SELECT id AS page_id, 'row' AS kind, acl_id, ?2 AS actor_id, ?3 AS at FROM pages WHERE id = ?20 AND ${MARK}`), p),
    );
  }
  // A new row (or the wrapping one) took the database's next unique id.
  if (into) stmts.push(prep(db, `UPDATE databases SET next_unique_id = next_unique_id + 1 WHERE page_id = ?19 AND ?18 = 1 AND ${MARK}`, p));
  // The database a row left: its version moves (0018's trigger stays off for a page), so the DO and
  // open views read it again; and a `left` entry under the row's old ACL tells a rows=1 reader that
  // the row is no row of that data source any more (P7-R97: page_id "" when they cannot see it now).
  if (out) {
    stmts.push(
      prep(db, bumpDatabasesSql('?15', MARK), p),
      // The kind names the database it left (`left:<id>`): the rows=1 poll answers it as `left` with
      // that data source as `ds` and, for a row now in another database, that one as `to_ds` (changes.ts).
      prep(db, changed(`SELECT ?1 AS page_id, 'left:' || ?15 AS kind, ?7 AS acl_id, ?2 AS actor_id, ?3 AS at WHERE ${MARK}`), p),
    );
  }
  if (newAcl !== oldAcl) {
    // Rows move with their database's version once (databases/bypass.ts, P4-R83 I2); the sidebar
    // has no rows, so they get no `gone` or `move` rows of their own (one `row` row per database below).
    // `+acl_id` keeps SQLite on the walk, not the acl_id index (that plan read ~3,700 rows per row).
    stmts.push(
      prep(db, `${INH} ${changed(`SELECT id AS page_id, 'gone' AS kind, acl_id, ?2 AS actor_id, ?3 AS at FROM pages
        WHERE id IN (SELECT id FROM inh) AND +acl_id = ?7 AND ${listed('pages')} AND ${MARK}`)}`, p),
      prep(db, `${INH} ${bumpDatabasesSql('SELECT id FROM inh', MARK)}`, p),
      prep(db, `${INH} UPDATE pages SET acl_id = ?8, ${STAMP_ROWS} WHERE id IN (SELECT id FROM inh) AND +acl_id = ?7 AND ${MARK}`, p),
    );
  }
  if (crossSpace) stmts.push(prep(db, `${SUBTREE} UPDATE pages SET space_kind = ?9, space_id = ?10 WHERE id IN (SELECT id FROM sub) AND ${MARK}`, p));
  // Into or out of a row (spec §17): the subtree's `under_row` follows, each page 1 when the moved
  // page lands below a row or a row lies between it and the moved page. The new value is read from
  // the new parent here, inside the write (a concurrent move above it cannot leave a stale value).
  // Within the same kind of place nothing below changes: the walk starts only when the moved page's
  // own value changes, else it reads that one row; a page that became a row or stopped being one
  // (Task 4b) changes what its children get, so its walk always starts. A row's own value is its
  // database's (`d.under_row`, as rows.ts inserts it).
  const kindChanged = (into && !wrap) || out ? 1 : 0;
  stmts.push(
    // Into or out of a template's tree (P6-R68): `under_template` follows in the same walk, each page
    // 1 when the moved page lands under a template page or a page under one, or a template lies
    // between it and the moved page (one walk: its UPDATE … FROM reads the pages once, not twice).
    prep(db, `WITH RECURSIVE ur(id, kind, tpl, v, t) AS (
        SELECT id, kind, template, v, t FROM (
          SELECT m.id, m.kind, m.template, m.under_row, m.under_template,
                 COALESCE((SELECT CASE WHEN np.kind = 'row' OR np.under_row = 1 THEN 1 ELSE 0 END FROM pages np WHERE np.id = ?4 AND ?5 IN ('page', 'database')), 0) AS v,
                 COALESCE((SELECT ${UNDER_TEMPLATE_SQL('np')} FROM pages np WHERE np.id = ?4 AND ?5 IN ('page', 'database')), 0) AS t
          FROM pages m WHERE m.id = ?1) WHERE v <> under_row OR t <> under_template OR ${kindChanged} = 1
        UNION ALL SELECT c.id, c.kind, c.template, CASE WHEN ur.kind = 'row' OR ur.v = 1 THEN 1 ELSE 0 END, CASE WHEN ur.tpl = 1 OR ur.t = 1 THEN 1 ELSE 0 END
        FROM pages c JOIN ur ON c.parent_id = ur.id AND c.parent_kind IN ('page', 'database'))
      UPDATE pages SET under_row = ur.v, under_template = ur.t FROM ur
      WHERE pages.id = +ur.id AND (pages.under_row <> ur.v OR pages.under_template <> ur.t) AND ${MARK}`, p),
  );
  // A database leaving the pages (to a teamspace or a private section) is a full-page one, as in
  // Notion: its inline flag goes (Plan 5 Task 10, P5-R78), so a later move under a page links a
  // subpage block, not an inline database's.
  if (page.kind === 'database' && parentKind !== 'page') stmts.push(prep(db, `UPDATE databases SET inline = 0 WHERE page_id = ?1 AND inline = 1 AND ${MARK}`, p));
  // A moved database's holding block belongs to its old place (Task 9c review round 2): unknown (NULL)
  // until its new parent page's room or the backfill's parent_block pass names it (rooms/db-parent.ts).
  // A reorder under the same parent keeps it.
  if (page.kind === 'database' && ((wrap ?? parent.id) !== page.parent_id || parentKind !== page.parent_kind)) {
    stmts.push(prep(db, `UPDATE databases SET parent_block = NULL WHERE page_id = ?1 AND parent_block IS NOT NULL AND ${MARK}`, p));
  }
  if (enteringPrivate) {
    stmts.push(
      prep(db, `${SUBTREE} ${changed(`SELECT substr(g.acl_id, 3) AS page_id, 'acl' AS kind, g.principal AS acl_id, ?2 AS actor_id, ?3 AS at
        FROM acl_grants g WHERE g.level <> 'none' AND ${STRIP('g')} AND ${MARK}`)}`, p),
      prep(db, `${SUBTREE} DELETE FROM acl_grants AS g WHERE ${STRIP('g')} AND ${MARK}`, p),
      prep(db, `${SUBTREE} INSERT INTO acl_grants (acl_id, principal, level)
        SELECT 'c:' || id, 'u:' || ?2, 'full' FROM pages WHERE id IN (SELECT id FROM sub) AND perm_custom = 1 AND acl_id = 'c:' || id AND ${MARK}
        ON CONFLICT (acl_id, principal) DO UPDATE SET level = 'full'`, p),
    );
  }
  if (crossSpace && closedTarget) {
    // "Everyone" has no access to pages of a closed or private teamspace (as patchTeamspace keeps it).
    stmts.push(
      prep(db, `${SUBTREE} ${changed(`SELECT substr(g.acl_id, 3) AS page_id, 'acl' AS kind, 'w' AS acl_id, ?2 AS actor_id, ?3 AS at
        FROM acl_grants g WHERE g.principal = 'w' AND g.level <> 'none' AND g.acl_id IN (${CUSTOM}) AND ${MARK}`)}`, p),
      prep(db, `${SUBTREE} UPDATE acl_grants SET level = 'none' WHERE principal = 'w' AND level <> 'none' AND acl_id IN (${CUSTOM}) AND ${MARK}`, p),
    );
  }
  // A move row for every page whose place, ACL or space changed; one `row` row per database whose
  // rows did, the database a row left or landed in among them (Atlas's rows=1 sync reads them).
  const moved = crossSpace ? `${SUBTREE} SELECT id FROM sub` : newAcl !== oldAcl ? `${INH} SELECT id FROM inh` : `SELECT ?1 AS id`;
  const rowDbs = [...(into ? ['?19'] : []), ...(out ? ['?15'] : [])];
  const dbIds = crossSpace || newAcl !== oldAcl ? (rowDbs.length ? `${moved} UNION SELECT ${rowDbs.join(' UNION SELECT ')}` : moved) : rowDbs.length ? `SELECT ${rowDbs.join(' UNION SELECT ')}` : null;
  const rowsMoved = dbIds ? ` UNION ALL ${databasesChangedSql(dbIds, '?2', '?3', MARK)}` : '';
  // `moved` is a WITH query when it walks: the union of database ids reads it as one subquery.
  stmts.push(
    prep(db, changed(`SELECT p.id AS page_id, 'move' AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at FROM pages p
      WHERE p.id IN (${moved}) AND ${listed('p')} AND ${MARK}${rowsMoved}`), p),
    bumpSeq(db),
    pageSelect(db, id, me.id),
  );
  const results = await db.batch(stmts);
  if (!wrote(results[0])) fail(409, 'page_conflict');
  // A page that became a row leaves its parent page's body (its kind is still a page's for relinkSubpage);
  // a row that became a page gets a subpage block in its new parent page's.
  onMoved?.({ id, title: page.title, kind: out && !into ? 'page' : page.kind, from: { kind: page.parent_kind, id: page.parent_id }, to: { kind: parentKind, id: wrap ?? parent.id } });
  return pageBody(results.at(-1));
}

/** The keys around a slot among the caller's (?1) favorites, the page ?2 excluded; a row only when `after` (?3) is one of them. */
function favoriteSlotStmt(db: D1Database, uid: string, pageId: string, after: After): D1PreparedStatement {
  const fav = `FROM favorites s WHERE s.user_id = ?1 AND s.page_id <> ?2`;
  if (after === undefined) return db.prepare(`SELECT (SELECT MAX(s.position) ${fav}) AS prev, NULL AS next`).bind(uid, pageId);
  if (after === null) return db.prepare(`SELECT NULL AS prev, (SELECT MIN(s.position) ${fav}) AS next`).bind(uid, pageId);
  return db.prepare(
    `SELECT a.position AS prev, (SELECT MIN(s.position) ${fav} AND s.position > a.position) AS next
     FROM favorites a WHERE a.user_id = ?1 AND a.page_id = ?3 AND a.page_id <> ?2`,
  ).bind(uid, pageId, after);
}

/** PUT /api/favorites/:pageId {after?}: add or reorder a favorite of a page the caller sees. Two D1 calls. */
export async function putFavorite(db: D1Database, me: AuthUser, pageId: string, body: Record<string, unknown>) {
  if (!UUID.test(pageId)) fail(404, 'page_not_found');
  const after = parseAfter(body.after);
  // A token finds no template content (P7-R68, final review F2): as a missing page, and nothing written.
  const visible = `EXISTS (SELECT 1 FROM pages p WHERE p.id = ?2 AND p.trashed_at IS NULL AND ${rankOnPageSql('p', '?1')} > 0${isAgent(me) ? ` AND ${templateFreeSql('p')}` : ''})`;
  const isFavorite = `EXISTS (SELECT 1 FROM favorites WHERE user_id = ?1 AND page_id = ?2)`;
  const [vis, slot] = await db.batch([
    db.prepare(`SELECT ${visible} AS ok, ${isFavorite} AS fav`).bind(me.id, pageId),
    favoriteSlotStmt(db, me.id, pageId, after),
  ]);
  const state = vis?.results[0] as { ok: number; fav: number } | undefined;
  if (!state?.ok) fail(404, 'page_not_found');
  // Without `after`, an existing favorite stays where it is.
  const moving = after !== undefined ? 1 : 0;
  if (state.fav && !moving) return { ok: true };
  const position = positionFrom(slot);
  const [, ins] = await db.batch([
    changeRows(db, me, Date.now(), [[pageId, 'favorite', `u:${me.id}`]], `${visible} AND (?3 = 1 OR NOT ${isFavorite})`, [me.id, pageId, moving]),
    db.prepare(
      `INSERT INTO favorites (user_id, page_id, position) SELECT ?1, ?2, ?3 WHERE ${visible}
       ON CONFLICT (user_id, page_id) DO UPDATE SET position = excluded.position WHERE ?4 = 1`,
    ).bind(me.id, pageId, position, moving),
    bumpSeq(db),
  ]);
  if (!wrote(ins)) fail(404, 'page_not_found');
  return { ok: true };
}

/** DELETE /api/favorites/:pageId: removing a favorite that is not there changes nothing. One D1 call. */
export async function deleteFavorite(db: D1Database, me: AuthUser, pageId: string) {
  if (!UUID.test(pageId)) return { ok: true };
  // A token's favorite of template content does not exist for it (P7-R68, final review F2): left as it is.
  const free = isAgent(me) ? ` AND NOT EXISTS (SELECT 1 FROM pages t WHERE t.id = ?2 AND NOT ${templateFreeSql('t')})` : '';
  await db.batch([
    changeRows(db, me, Date.now(), [[pageId, 'favorite', `u:${me.id}`]],
      `EXISTS (SELECT 1 FROM favorites WHERE user_id = ?1 AND page_id = ?2)${free}`, [me.id, pageId]),
    db.prepare(`DELETE FROM favorites WHERE user_id = ?1 AND page_id = ?2${free}`).bind(me.id, pageId),
    bumpSeq(db),
  ]);
  return { ok: true };
}

/** Favorites one MCP update-favorites call may add and remove, each. */
export const MAX_FAVORITE_CHANGES = 20;

/** SQL true while page ?<p> is a live page caller ?1 sees and no template or template content (MCP's rule, P7-R57). */
const agentVisibleSql = (p: string) =>
  `EXISTS (SELECT 1 FROM pages v WHERE v.id = ${p} AND v.trashed_at IS NULL AND v.template = 0 AND v.under_template = 0 AND ${rankOnPageSql('v', '?1')} > 0)`;

/**
 * The caller's favorites as MCP list-favorites gives them (Plan 7 Task 7): live pages they see, in
 * their sidebar order; a favorite of a page they no longer see (or a template) is left out, as one
 * that does not exist. One D1 call.
 */
export async function listFavorites(db: D1Database, me: AuthUser, limit = 200): Promise<{ id: string; title: string; icon: string | null; kind: string }[]> {
  const r = await db.prepare(
    `SELECT p.id, p.title, p.icon, p.kind FROM favorites f JOIN pages p ON p.id = f.page_id
     WHERE f.user_id = ?1 AND ${agentVisibleSql('p.id')} ORDER BY f.position, p.id LIMIT ?2`,
  ).bind(me.id, limit).all<{ id: string; title: string; icon: string | null; kind: string }>();
  return r.results;
}

/**
 * MCP update-favorites (Plan 7 Task 7): adds pages at the end of the caller's favorites (one already
 * there stays where it is) and removes others, as PUT and DELETE /api/favorites/:pageId do, in two
 * D1 calls. Every page added must be live and visible to the caller and no template (else 404
 * page_not_found and nothing is written, P7-R64); removing one that is not a favorite changes
 * nothing. One change row per favorite added or removed.
 */
export async function updateFavorites(db: D1Database, me: AuthUser, add: string[], remove: string[]): Promise<void> {
  const adds = [...new Set(add)];
  const removes = [...new Set(remove)].filter((id) => UUID.test(id) && !adds.includes(id));
  if (adds.length > MAX_FAVORITE_CHANGES || removes.length > MAX_FAVORITE_CHANGES) fail(400, 'invalid_request');
  if (adds.some((id) => !UUID.test(id))) fail(404, 'page_not_found');
  const [state, slot] = await db.batch([
    db.prepare(
      `SELECT j.value AS id, ${agentVisibleSql('j.value')} AS ok, EXISTS (SELECT 1 FROM favorites WHERE user_id = ?1 AND page_id = j.value) AS fav
       FROM json_each(?2) j`,
    ).bind(me.id, JSON.stringify(adds)),
    favoriteSlotStmt(db, me.id, '', undefined),
  ]);
  const rows = (state?.results ?? []) as { id: string; ok: number; fav: number }[];
  if (rows.length !== adds.length || rows.some((r) => !r.ok)) fail(404, 'page_not_found');
  const fresh = rows.filter((r) => !r.fav).map((r) => r.id);
  if (fresh.length === 0 && removes.length === 0) return;
  const keys = fresh.length ? positionsFrom(slot, fresh.length) : [];
  const now = Date.now();
  const isFavorite = `EXISTS (SELECT 1 FROM favorites WHERE user_id = ?1 AND page_id = ?2)`;
  await db.batch([
    ...fresh.flatMap((id, i) => [
      changeRows(db, me, now, [[id, 'favorite', `u:${me.id}`]], `${agentVisibleSql('?2')} AND NOT ${isFavorite}`, [me.id, id]),
      db.prepare(`INSERT INTO favorites (user_id, page_id, position) SELECT ?1, ?2, ?3 WHERE ${agentVisibleSql('?2')} ON CONFLICT (user_id, page_id) DO NOTHING`).bind(me.id, id, keys[i]),
    ]),
    ...removes.flatMap((id) => [
      changeRows(db, me, now, [[id, 'favorite', `u:${me.id}`]], isFavorite, [me.id, id]),
      db.prepare('DELETE FROM favorites WHERE user_id = ?1 AND page_id = ?2').bind(me.id, id),
    ]),
    bumpSeq(db),
  ]);
}

export const TRASH_DAYS = 30;

/** A database row a purge deleted: its id and its database (for the relation cleanup, Workspace `purgedRows`). */
export type PurgedRow = { id: string; db: string };

/**
 * The statements that delete pages `set` for good (SQL yielding `id` over `binds`, ?1..?n). The
 * first one reads the database rows among them (PurgedRow, for the relation cleanup the caller
 * asks of the Workspace DO); then their room storage and file chunks are queued in
 * `room_purge_queue` for `drainRoomPurges` (rooms/purge.ts), their own ACLs (c:<id>), favorites,
 * database schemas (with their tombstones, `purged_rows`), the linked views they host or show
 * (Plan 5: `linked_views` rows whose host or database goes), comment threads, comments, notifications, their links both ways (`page_links`), history,
 * container block index rows (Plan 7 Task 5) and
 * `files` rows go (the files' sizes leave meta.files_bytes and their shards' bytes), and the pages
 * last; the FTS rows go with them (trigger). Shared by the daily cron (purgeTrash) and the trash's
 * "Kalıcı olarak sil" (purgePage), so both delete the same things.
 */
export function purgeStatements(db: D1Database, set: string, binds: unknown[], now: number): D1PreparedStatement[] {
  const s = (sql: string) => db.prepare(sql).bind(...binds);
  return [
    s(`SELECT id, parent_id AS db FROM pages WHERE kind = 'row' AND id IN (${set})`),
    db.prepare(`INSERT OR IGNORE INTO room_purge_queue (page_id, queued_at) SELECT id, ?${binds.length + 1} FROM (${set})`).bind(...binds, now),
    s(`DELETE FROM acl_grants WHERE acl_id IN (SELECT 'c:' || id FROM (${set}))`),
    s(`DELETE FROM favorites WHERE page_id IN (${set})`),
    s(`DELETE FROM purged_rows WHERE database_id IN (${set})`),
    s(`DELETE FROM databases WHERE page_id IN (${set})`),
    s(`DELETE FROM linked_views WHERE host_id IN (${set}) OR database_id IN (${set})`),
    s(`DELETE FROM comment_threads WHERE page_id IN (${set})`),
    s(`DELETE FROM comments WHERE page_id IN (${set})`),
    s(`DELETE FROM notifications WHERE page_id IN (${set})`),
    // Backlinks both ways (F37): what the pages linked to, and links to them from pages that stay.
    s(`DELETE FROM page_links WHERE from_id IN (${set}) OR to_id IN (${set})`),
    s(`DELETE FROM history WHERE page_id IN (${set})`),
    // Their container blocks (Plan 7 Task 5): /v1/blocks finds no block of a page deleted for good.
    s(`DELETE FROM block_index WHERE page_id IN (${set})`),
    // The files' bytes leave the quota (the total and each shard's) now; their chunks go with the room purge (drainRoomPurges).
    s(
      `UPDATE file_shards SET bytes = bytes - (SELECT COALESCE(SUM(size), 0) FROM files WHERE page_id IN (${set}) AND files.shard = file_shards.shard)
       WHERE shard IN (SELECT shard FROM files WHERE page_id IN (${set}))`,
    ),
    s(
      `UPDATE meta SET value = CAST(value AS INTEGER) - (SELECT SUM(size) FROM files WHERE page_id IN (${set}))
       WHERE key = 'files_bytes' AND EXISTS (SELECT 1 FROM files WHERE page_id IN (${set}))`,
    ),
    s(`DELETE FROM files WHERE page_id IN (${set})`),
    s(`DELETE FROM pages WHERE id IN (${set})`),
  ];
}

/**
 * The daily cron: pages trashed more than 30 days ago are deleted for good (purgeStatements). One
 * D1 call. It writes no tombstones: a database version restore may still re-create such a row
 * with an empty body (Plan 4 F9); only "Kalıcı olarak sil" is final. Answers the database rows it
 * deleted, whose ids the caller removes from other rows' relations (Workspace `purgedRows`).
 */
export async function purgeTrash(db: D1Database, now: number): Promise<{ rows: PurgedRow[] }> {
  const cutoff = now - TRASH_DAYS * 86_400_000;
  const results = await db.batch(purgeStatements(db, `SELECT id FROM pages WHERE trashed_at IS NOT NULL AND trashed_at < ?1`, [cutoff], now));
  return { rows: (results[0]?.results ?? []) as PurgedRow[] };
}

/**
 * Pages one "Kalıcı olarak sil" deletes at most (the page and its subtree). A larger subtree is
 * refused (413 purge_too_large) and stays for the cron, which deletes it 30 days after it was
 * trashed. Measured (worker/test/purge.test.ts, spec §12): 1,000 pages write ~5,050 rows (the
 * page, its index entries and FTS row, its queue row and its index entry; its history, files and
 * favorites add theirs) and read ~69,300 (each statement walks the set again; the "nothing below is live" check reads the subtree's own
 * pages, Plan 8 Task 12).
 */
export const PURGE_MAX_PAGES = 1000;
/** Rows a subtree walk yields at most: one past the cap, so an oversize subtree shows as such and nothing walks further. */
const WALK = PURGE_MAX_PAGES + 1;

/**
 * Trashed page ?1, when `rootIf` holds for it (SQL over the alias `r`), and what goes with it for
 * good: a row's sub-items trashed with it (the same stamp, the sub-item tree of its database's
 * schema) and every page below those, rows of a database included. Nothing is walked when the
 * root does not qualify, and every walk stops at WALK rows. `+` keeps the sub-item candidates on
 * the trashed_at index (the rows trashed at that moment), not on the database's whole row list.
 */
const purgeSubtree = (rootIf: string) => `WITH RECURSIVE
    root AS MATERIALIZED (SELECT r.id, r.kind, r.parent_id, r.trashed_at FROM pages r WHERE r.id = ?1 AND r.trashed_at IS NOT NULL AND ${rootIf}),
    sp(prop) AS MATERIALIZED (SELECT json_extract(d.schema, '$.sub_items.parent') FROM databases d, root WHERE root.kind = 'row' AND d.page_id = root.parent_id),
    item(id, up) AS MATERIALIZED (
      SELECT r.id, (SELECT json_extract(k.value, '$[0]') FROM json_each(r.props) k, sp WHERE k.key = sp.prop)
      FROM root CROSS JOIN pages r WHERE root.kind = 'row' AND r.trashed_at = root.trashed_at AND +r.parent_id = root.parent_id AND r.kind = 'row' AND r.id <> root.id
      LIMIT ${WALK}),
    items(id) AS (SELECT id FROM root UNION SELECT i.id FROM item i JOIN items ON i.up = items.id LIMIT ${WALK}),
    walk(id) AS (SELECT id FROM items UNION SELECT c.id FROM pages c JOIN walk ON c.parent_id = walk.id AND c.parent_kind IN ('page', 'database') LIMIT ${WALK}),
    sub AS MATERIALIZED (SELECT id FROM walk)`;

/**
 * DELETE /api/trash/:id ("Kalıcı olarak sil", PR8-R1): trashed page ?1 and its subtree
 * (purgeSubtree) deleted for good through the cron's statements (purgeStatements), final: its
 * database rows get tombstones (`purged_rows`), so a database version restore never brings them
 * back. Only a trash root (what the trash panel lists: its parent is not in the trash, else 409
 * parent_trashed). The caller needs `full` on the page before anything is walked (a private
 * page's owner has it): anyone else, and a page they cannot see, gets 404 page_not_found at the
 * cost of a missing page's. Then `full` on every page of the subtree as they have it (the ACLs
 * the subtree holds, a database's rows and sub-items included), else 403 purge_no_full_below; a
 * page below still live is 409 purge_not_whole; over PURGE_MAX_PAGES 413. The batch first queues
 * the page as its own marker (queued_at = now) under that guard, and every later statement holds
 * only while the marker is there, so a guard that fails writes nothing (deleting the grants would
 * otherwise change the guard's answer half way). Everyone who could see a page of the subtree gets
 * a `gone` change row (the id is masked once the page is gone). One D1 call; the caller drains the
 * queued rooms and file chunks and has the Workspace DO drop the rows from relations (`rows`).
 */
export async function purgePage(db: D1Database, me: AuthUser, id: string): Promise<{ queuedAt: number; rows: PurgedRow[] }> {
  if (!UUID.test(id)) fail(404, 'page_not_found');
  const now = Date.now();
  const parentTrashed = `(r.parent_kind IN ('page', 'database') AND EXISTS (SELECT 1 FROM pages pp WHERE pp.id = r.parent_id AND pp.trashed_at IS NOT NULL))`;
  // ACL-only, as every right a row grant never gives (R10/F5): the root needs ACL `full`
  // (hasFullSql) and `blocked` ranks the subtree's ACLs (aclRankSql), so a row's `full` grant never
  // purges it or a subtree. A token finds no template content (P7-R68): the statements below run in
  // the access check's own batch, so their SQL refuses a template root itself (final review F2: a
  // token's 404 had purged it).
  const tokenRule = isAgent(me) ? ` AND ${templateFreeSql('r')}` : '';
  const allowed = purgeSubtree(`NOT ${parentTrashed} AND ${hasFullSql('?1', '?3', { allowTrashed: true })}${tokenRule}`);
  const live = `EXISTS (SELECT 1 FROM pages s WHERE s.id IN (SELECT id FROM sub) AND +s.trashed_at IS NULL)`;
  // The caller's effective level on every ACL the subtree holds (rows inherit their database's).
  const blocked = `EXISTS (SELECT 1 FROM (SELECT d.acl_id, d.space_kind, d.space_id FROM pages d WHERE d.id IN (SELECT id FROM sub)
      GROUP BY d.acl_id, d.space_kind, d.space_id) d WHERE ${aclRankSql('d', '?3')} < ${rankOf('full')})`;
  // The subtree is walked twice at most (the check and the queueing); every later statement reads
  // the queue rows this batch wrote (queued_at = now), and only while the page itself is among them.
  const marked = `EXISTS (SELECT 1 FROM room_purge_queue mk WHERE mk.page_id = ?1 AND mk.queued_at = ?2)`;
  const set = `SELECT q.page_id AS id FROM room_purge_queue q WHERE q.queued_at = ?2 AND ${marked}`;
  const binds = [id, now, me.id];
  const { access, extra } = await pageAccess(db, me, id, [
    db.prepare(`SELECT r.trashed_at IS NOT NULL AND ${parentTrashed} AS parent_trashed FROM pages r WHERE r.id = ?1`).bind(id),
    // Over the cap, nothing else is looked at (the walk itself stopped one past it).
    db.prepare(
      `${allowed}, size(n) AS MATERIALIZED (SELECT COUNT(*) FROM sub)
       SELECT n, CASE WHEN n <= ${PURGE_MAX_PAGES} THEN ${live} ELSE 0 END AS live, CASE WHEN n <= ${PURGE_MAX_PAGES} THEN ${blocked} ELSE 0 END AS blocked FROM size`,
    ).bind(...binds),
    db.prepare(
      `${allowed} INSERT INTO room_purge_queue (page_id, queued_at) SELECT id, ?2 FROM sub
       WHERE (SELECT COUNT(*) FROM sub) <= ${PURGE_MAX_PAGES} AND EXISTS (SELECT 1 FROM root) AND NOT ${live} AND NOT ${blocked}
       ON CONFLICT (page_id) DO UPDATE SET queued_at = excluded.queued_at`,
    ).bind(...binds),
    db.prepare(insertChangesSql(
      `SELECT ?1 AS page_id, 'gone' AS kind, w.principal AS acl_id, ?3 AS actor_id, ?2 AS at FROM (
         SELECT DISTINCT g.principal FROM acl_grants g WHERE g.level <> 'none' AND g.acl_id IN (SELECT p.acl_id FROM pages p WHERE p.id IN (${set}))
         UNION SELECT 'u:' || p.space_id FROM pages p WHERE p.id = ?1 AND p.space_kind = 'private' AND ${marked}) w`,
      me,
    )).bind(...binds),
    db.prepare(`UPDATE meta SET value = CAST(${SEQ_BASE} AS TEXT) WHERE key = 'seq' AND ${marked}`).bind(id, now),
    // Tombstones: a database version restore never re-creates these rows (their database stays).
    db.prepare(
      `INSERT OR IGNORE INTO purged_rows (row_id, database_id, purged_at)
       SELECT p.id, p.parent_id, ?2 FROM pages p WHERE p.id IN (${set}) AND p.kind = 'row' AND p.parent_id NOT IN (${set})`,
    ).bind(id, now),
    ...purgeStatements(db, set, [id, now], now),
  ]);
  // The ACL level, uncapped (the root guard's hasFullSql): a `full` row grant gets the answer anyone below full gets.
  if (!access || access.aclLevel !== 'full') fail(404, 'page_not_found');
  // A page of the open import run is never deleted (Plan 8 F25): the batch's guard (hasFullSql) held it already.
  requireNotImported(access.page);
  if (access.page.trashed_at === null) fail(409, 'not_in_trash');
  if ((extra[0]?.results[0] as { parent_trashed: number } | undefined)?.parent_trashed) fail(409, 'parent_trashed');
  const check = extra[1]?.results[0] as { n: number; live: number; blocked: number } | undefined;
  if (check?.blocked) fail(403, 'purge_no_full_below');
  if ((check?.n ?? 0) > PURGE_MAX_PAGES) fail(413, 'purge_too_large', { params: { max: PURGE_MAX_PAGES } });
  if (check?.live) fail(409, 'purge_not_whole');
  if (!wrote(extra[2])) fail(409, 'page_conflict');
  return { queuedAt: now, rows: (extra[6]?.results ?? []) as PurgedRow[] };
}
