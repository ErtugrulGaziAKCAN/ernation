import { cursorJson, isObj, parseSearchQuery, SEARCH_KINDS, type SearchInput, type SearchKind, type SearchSort } from '@ernation/shared';
import { parentBlockSql } from '../rooms/db-parent';
import { levelOfRankSql, myAclsSql, pageRankInSql, pageSeenSql, UUID } from '../acl/acl';
import { fail } from '../auth/http';
import type { AuthUser } from '../auth/session';
import { spaceVisibleSql } from '../pages/tree';

// Workspace search (Plan 6 Task 1, spec §12, parity §2.18): one module for REST `POST /api/search`
// and the MCP `search` tool. FTS5 matches the folded copies (`search_title`, `search_body`,
// `search_props`).
//
// Visibility is part of the FTS5 query (P6-R61): `pages_fts.search_acl` holds each live page's ACL
// as one token (NULL in the trash, migration 0022), and every query ANDs the reader's ACLs
// (`myAclsSql`, unchanged) as `{search_acl} : ("t…" OR "c…" …)`. D1 counts a row for each row FTS5
// returns, so a page the reader cannot see is never read, counted, ranked or capped: results,
// order, `truncated` and the cursor are the same as if it did not exist, and so is the read cost.
// The materialized `my_acl` also guards every page row read (`visibleSql`).
//
// Read budget (P6-R61): every query reads at most ~SEARCH_READ_BUDGET rows (plus the reader's own
// ACLs), and what stops it early depends on visible pages only:
// - `best` without filters (one D1 call): phase 1 is the title matches, newest first; phase 2 the
//   matches over the three text columns (a query split between title and body matches) minus
//   phase 1 (FTS5 `NOT`; F15). The phases are the arms of one UNION ALL under one LIMIT: SQLite
//   runs the arms in order and stops at the limit, so phase 2 runs only while phase 1 left room
//   (an assumption about SQLite's compound SELECT, pinned by search.test.ts's paging test). Every
//   row read is a result, so it reads ~limit rows.
// - `best` with filters and the date sorts (two D1 calls) read at most SEARCH_SCAN_CAP visible
//   matches, newest first, with whether each one passes the filters (and the date keys); the
//   Worker picks or sorts the page (a D1 sorter counts each row again), then D1 builds its JSON.
//   `best` continues after the last match read (its cursor); a date sort says `truncated` when a
//   visible match older than the ones read exists.
// - `in` (one D1 call): the listed pages the reader can see and their descendants, walked down the
//   reader's own tree (a hidden or trashed page stops the walk, P6-R62; at most SEARCH_SUBTREE_CAP
//   pages, else `truncated`), each tested against FTS5 by rowid (no row counted), then sorted.
//
// `kinds` (Plan 7 Task 6) is a filter like the others: a `best` narrowed by it takes the filtered
// path. Shapes: 'rest' (POST /api/search), 'mcp' (the MCP tool; `hit` and `snippet` unless
// title_only) and 'v1' (the columns /v1/search builds Notion's page and data source objects from,
// v1ItemSql). `listRecent` is /v1/search's empty query: the visible pages by edit time.
//
// Bodies are indexed without page-reference labels (F1), and a page's body is searched only once
// it was written so (0022 cleared every `search_body`; the backfill or the room's next copy writes
// it, P6-R63). D1 builds each result's JSON; the Worker joins the rows' strings (F16).

/** Visible matches a date sort, or a filtered `best`, reads at most per request. */
export const SEARCH_SCAN_CAP = 1000;
/**
 * Pages an `in` walk reads at most: each costs ~5 rows to walk (~2), test, sort and count, and ~6 when the
 * filters or a date sort read its row (~1,600 / ~1,900 rows at the cap, measured), leaving room for the
 * reader's own ACLs (~10 rows each to read, outside the budget; spec §12).
 */
export const SEARCH_SUBTREE_CAP = 300;
/** The rows any search reads at most, besides the reader's ACLs (checked by quota.test.ts on adversarial data). */
export const SEARCH_READ_BUDGET = 2500;
export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 50;
/** Characters a body snippet shows, and how many of them come before the word found. */
const SNIPPET_CHARS = 180;
const SNIPPET_BEFORE = 60;
const MAX_CURSOR_CHARS = 200;

type Shape = 'rest' | 'mcp' | 'v1';
/** `best`: the phase and the id of the last page returned or read (never a rowid); date sorts: an offset. */
type Cursor = { p: 1 | 2; id: string } | { o: number };

/**
 * Templates (Task 8, `pages.template = 1`) and every page under one (`under_template = 1`) are left out
 * like trashed pages: the condition over the page row aliased `p`. The index leaves them out already
 * (`search_acl` NULL, 0026); this guards every page row a search reads.
 */
export function notTemplate(p: string): string {
  return `${p}.template = 0 AND ${p}.under_template = 0`;
}

/**
 * The page row aliased `a` is live and the reader's (`my_acl` in scope), with its template rule.
 * `walk`: inside a recursive walk, where `+` keeps SQLite on the walk's own lookups, not
 * idx_pages_trashed (P4-R83 I2).
 */
function liveVisibleSql(a: string, walk = false): string {
  return [`${walk ? '+' : ''}${a}.trashed_at IS NULL`, pageSeenSql(a, 'my_acl'), notTemplate(a)].join(' AND ');
}

/**
 * The 'v1' item of the page row aliased `p` (`my_acl` in scope): what /v1/search needs for Notion's
 * page or data source object (v1/search.ts). `parent_id` only when the reader sees the parent (else
 * null: a workspace parent, P7-R12/F5); a row's title property name only then too; a database's
 * schema and the schemas of the databases its relations point at that the reader can see (`related`;
 * a hidden one is left out, so its relations are masked). Data source ids are Task 3's
 * (`COALESCE(databases.data_source_id, page_id)`, P7-R14/F7): a database's own (`db.ds`), each
 * related database's, and a row's database's (`parent_ds`, only with its parent). A database's columns
 * (`db`) are the ones Task 3's data source builder takes (`DatabaseRow`: the schema as text), with
 * `parent_block` (Task 9c: the block holding it in its parent page's body; v1/search.ts shows it
 * only with `parent_id`, i.e. to a reader who sees that page).
 */
export function v1ItemSql(): string {
  const parent = `(SELECT pp.id FROM pages pp WHERE p.parent_kind IN ('page', 'database') AND pp.id = p.parent_id AND ${liveVisibleSql('pp')})`;
  return `json_object('id', p.id, 'kind', p.kind, 'title', p.title, 'icon', p.icon, 'cover', p.cover, 'locked', p.locked,
    'parent_kind', p.parent_kind, 'parent_id', ${parent},
    'created_at', p.created_at, 'created_by', p.created_by, 'edited_at', p.edited_at, 'edited_by', p.edited_by,
    'space_kind', p.space_kind,
    'title_name', CASE WHEN p.kind = 'row' AND ${parent} IS NOT NULL THEN (SELECT j.value ->> '$.name' FROM databases d, json_each(d.schema, '$.properties') j
      WHERE d.page_id = p.parent_id AND j.value ->> '$.type' = 'title' LIMIT 1) END,
    'parent_ds', CASE WHEN p.kind = 'row' AND ${parent} IS NOT NULL THEN (SELECT COALESCE(d.data_source_id, d.page_id) FROM databases d WHERE d.page_id = p.parent_id) END,
    'db', CASE WHEN p.kind = 'database' THEN (SELECT json_object('schema', d.schema, 'ds', COALESCE(d.data_source_id, d.page_id), 'inline', d.inline, 'description', d.description,
      'parent_block', CASE WHEN p.parent_kind = 'page' AND d.parent_block IS NOT NULL THEN ${parentBlockSql('d.parent_block', 'p.parent_id')} END) FROM databases d WHERE d.page_id = p.id) END,
    'related', CASE WHEN p.kind = 'database' THEN (SELECT json_group_object(r.id, json_object('ds', r.ds, 'schema', json(r.schema))) FROM (
      SELECT DISTINCT t.page_id AS id, COALESCE(t.data_source_id, t.page_id) AS ds, t.schema AS schema FROM databases y, json_each(y.schema, '$.properties') x
        JOIN databases t ON t.page_id = x.value ->> '$.config.target' JOIN pages tp ON tp.id = t.page_id
      WHERE y.page_id = p.id AND x.value ->> '$.type' = 'relation' AND t.page_id <> p.id AND ${liveVisibleSql('tp')}) r) END)`;
}

/** `kinds` as a list to filter by, or null when it filters nothing (absent, empty, or every kind). */
function kindsOf(kinds: readonly SearchKind[] | undefined): SearchKind[] | null {
  const set = SEARCH_KINDS.filter((k) => kinds?.includes(k));
  return set.length === 0 || set.length === SEARCH_KINDS.length ? null : set;
}

/**
 * The expression of the generated column `pages.search_acl`: the page's ACL as one FTS5 token, NULL in
 * the trash (0022) and on templates and the pages under them (0026, after Task 8's 0025), so none of
 * them is a result or takes a place in a search's caps; a row with a grant (`row_granted`, Plan 5b's
 * 0041) adds its own token `r<id>` (`ACL_CLAUSE` builds the same from `r:<id>`). `templates`: whether
 * the database has 0025's columns (search.test.ts checks the stored column against it).
 */
export function searchAclSql(templates: boolean): string {
  if (!templates) return `CASE WHEN trashed_at IS NULL THEN replace(replace(acl_id, ':', ''), '-', '') END`;
  return `CASE WHEN trashed_at IS NULL AND template = 0 AND under_template = 0 THEN replace(replace(acl_id, ':', ''), '-', '') || CASE WHEN kind = 'row' AND row_granted = 1 THEN ' r' || replace(id, '-', '') ELSE '' END END`;
}

/** An FTS5 string: the folded word or phrase in double quotes (a quote inside is doubled). */
const lit = (t: string) => `"${t.replace(/"/g, '""')}"`;
const TEXT = '{search_title search_body search_props}';

/** The FTS5 expressions of a parsed query: every word and phrase in the text, in the title, and any of them in the body. */
function expressions(terms: string[], phrases: string[]) {
  const parts = [...terms.map((t) => `${lit(t)}*`), ...phrases.map(lit)];
  const each = `(${parts.join(' AND ')})`;
  const all = `(${TEXT} : ${each})`;
  const title = `({search_title} : ${each})`;
  return { all, title, rest: `(${all} NOT ${title})`, body: `({search_body} : (${parts.join(' OR ')}))` };
}

/** The reader's ACLs as an FTS5 clause, from `my_acl` (the token migration 0022 indexes: ':' and '-' dropped). */
const ACL_CLAUSE = `(SELECT '{search_acl} : (' || group_concat('"' || replace(replace(acl_id, ':', ''), '-', '') || '"', ' OR ') || ')' FROM my_acl)`;

export function encodeSearchCursor(c: Cursor | RecentCursor): string {
  let bin = '';
  for (const b of new TextEncoder().encode(JSON.stringify(c))) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A cursor of this sort's kind, or 400 `invalid_cursor`. */
function decodeCursor(raw: string | undefined, best: boolean): Cursor | null {
  if (raw === undefined) return null;
  if (raw.length > MAX_CURSOR_CHARS || !/^[A-Za-z0-9_-]+$/.test(raw)) fail(400, 'invalid_cursor');
  const c = cursorJson(raw);
  if (!isObj(c)) fail(400, 'invalid_cursor');
  if (best) {
    if ((c.p === 1 || c.p === 2) && typeof c.id === 'string' && UUID.test(c.id) && Object.keys(c).length === 2) return { p: c.p, id: c.id };
  } else if (Number.isSafeInteger(c.o) && (c.o as number) > 0 && (c.o as number) <= SEARCH_SCAN_CAP && Object.keys(c).length === 1) {
    return { o: c.o as number };
  }
  fail(400, 'invalid_cursor');
}

/** Bound parameters in order: `p(v)` binds `v` and gives its `?N`. */
class Params {
  readonly values: unknown[] = [];
  p(v: unknown): string {
    this.values.push(v);
    return `?${this.values.length}`;
  }
}

type Keyed = { e: number; c: number; rid: number };
const KEYS: Record<Exclude<SearchSort, 'best'>, (a: Keyed, b: Keyed) => number> = {
  edited_desc: (a, b) => b.e - a.e || b.rid - a.rid,
  edited_asc: (a, b) => a.e - b.e || b.rid - a.rid,
  created_desc: (a, b) => b.c - a.c || b.rid - a.rid,
  created_asc: (a, b) => a.c - b.c || b.rid - a.rid,
};
const SQL_KEYS: Record<Exclude<SearchSort, 'best'>, string> = {
  edited_desc: 'e DESC, rid DESC',
  edited_asc: 'e ASC, rid DESC',
  created_desc: 'c DESC, rid DESC',
  created_asc: 'c ASC, rid DESC',
};

const EMPTY = '{"results":[],"next_cursor":null,"truncated":false}';

/**
 * Searches the pages `me` can see (see the header). Returns JSON text: `SearchResult` for 'rest';
 * for 'mcp' the MCP tool's `{ results: [{ id, title, icon, kind, level, url }] }`, with `origin`
 * (bound) making the links. Refusals: 400 `search_too_short`, 400 `invalid_cursor`.
 */
export async function searchPages(db: D1Database, me: AuthUser, input: SearchInput, shape: Shape, origin: string): Promise<string> {
  const parsed = parseSearchQuery(input.q);
  if (!parsed.ok) fail(400, 'search_too_short');
  const sort = input.sort ?? 'best';
  const best = sort === 'best';
  const limit = input.limit ?? SEARCH_DEFAULT_LIMIT;
  const cursor = decodeCursor(input.cursor, best);
  const x = expressions(parsed.terms, parsed.phrases);
  const titleOnly = input.title_only === true;
  const within = (input.in?.length ?? 0) > 0;
  const kinds = kindsOf(input.kinds);
  const filtered = !!(input.created_by?.length || input.teamspaces?.length || input.date || kinds);
  const anchors = [...parsed.terms, ...parsed.phrases];

  /**
   * The page row aliased `a` is live and the reader's (with its template rule). `walk`: inside a
   * recursive walk, where `+` keeps SQLite on the walk's own lookups, not idx_pages_trashed (P4-R83 I2).
   */
  const visibleSql = liveVisibleSql;
  /** The filters over columns named by `col` (a page row, or the `in` walk's copy of them). */
  const filtersSql = (q: Params, col: (name: 'created_by' | 'space_kind' | 'space_id' | 'edited_at' | 'created_at' | 'kind') => string) => {
    const conds: string[] = [];
    if (kinds) conds.push(`${col('kind')} IN (SELECT value FROM json_each(${q.p(JSON.stringify(kinds))}))`);
    if (input.created_by?.length) conds.push(`${col('created_by')} IN (SELECT value FROM json_each(${q.p(JSON.stringify(input.created_by))}))`);
    if (input.teamspaces?.length) conds.push(`${col('space_kind')} = 'teamspace' AND ${col('space_id')} IN (SELECT value FROM json_each(${q.p(JSON.stringify(input.teamspaces))}))`);
    if (input.date) {
      const c = input.date.field === 'created' ? col('created_at') : col('edited_at');
      if (input.date.from !== undefined) conds.push(`${c} >= ${q.p(input.date.from)}`);
      if (input.date.to !== undefined) conds.push(`${c} <= ${q.p(input.date.to)}`);
    }
    return conds.length ? conds.join(' AND ') : '1';
  };
  /**
   * The reader's ACLs (`acl_id`, `r`): read through myAclsSql, or, in a request's second D1 call,
   * taken from the first one's answer (`acls`: [[acl_id, r], …]), so they are read once a request
   * (their rows grow with the reader's grants, spec §12).
   */
  const head = (q: Params, acls?: string) =>
    acls === undefined
      ? `WITH RECURSIVE my_acl AS MATERIALIZED (${myAclsSql(q.p(me.id))})`
      : `WITH RECURSIVE my_acl AS MATERIALIZED (SELECT a.value ->> '$[0]' AS acl_id, a.value ->> '$[1]' AS r FROM json_each(${q.p(acls)}) a)`;
  /** A visible FTS5 match of `expr` (the reader's ACLs ANDed in). */
  const visibleMatch = (q: Params, expr: string) => `'(' || ${q.p(expr)} || ') AND ' || ${ACL_CLAUSE}`;
  /**
   * The rowid of the cursor's page while it is a live page the reader sees, not template content (else
   * none: an unknown, hidden, trashed or template id reads the same; review F5, P7-R68).
   */
  const cursorRid = (q: Params, id: string) => `(SELECT cr.rid FROM pages cr WHERE cr.id = ${q.p(id)} AND ${liveVisibleSql('cr')})`;

  /** A result's JSON over the page row aliased p; for 'rest' its hit column, snippet and visible parent (F3). */
  const result = (q: Params, hit: string) => {
    if (shape === 'v1') return v1ItemSql();
    if (shape === 'mcp') {
      // Title-only answers keep the tool's first shape (no hit, no snippet).
      const found = titleOnly ? '' : `, 'hit', h.hit, 'snippet', ${snippetSql(q)}`;
      const obj = `json_object('id', p.id, 'title', p.title, 'icon', p.icon, 'kind', p.kind,
        'level', ${levelOfRankSql(`MAX(1, ${pageRankInSql('p', 'my_acl')})`)},
        'url', ${q.p(origin)} || '/p/' || p.id${found})`;
      return titleOnly ? obj : `(SELECT ${obj} FROM (SELECT ${hit} AS hit) h)`;
    }
    return `(SELECT json_object('id', p.id, 'title', p.title, 'icon', p.icon, 'kind', p.kind,
        'parent', (SELECT json_object('id', pp.id, 'title', pp.title, 'kind', pp.kind) FROM pages pp
          WHERE p.parent_kind IN ('page', 'database') AND pp.id = p.parent_id AND ${visibleSql('pp')}),
        'space_kind', p.space_kind, 'space_id', CASE WHEN ${spaceVisibleSql('p', q.p(me.id))} THEN p.space_id END,
        'hit', h.hit, 'snippet', ${snippetSql(q)},
        'created_at', p.created_at, 'created_by', p.created_by, 'edited_at', p.edited_at)
      FROM (SELECT ${hit} AS hit) h)`;
  };
  /** A body hit's snippet over the page row aliased p and the hit aliased h.hit (null for other hits). */
  const snippetSql = (q: Params) => {
    // Where the snippet starts: the first word found in the body as written (lower-cased; a CJK word
    // recomposed), else its place in the folded copy (the same length for Turkish and Latin). SQLite's
    // lower() folds ASCII only, on purpose: an upper-case Turkish or other non-ASCII word is not found
    // by the first lookup and takes the second, whose position is right because folding keeps their length.
    const shown = q.p(JSON.stringify(anchors.map((a) => a.normalize('NFC'))));
    const folded = q.p(JSON.stringify(anchors));
    const at = `COALESCE(
        (SELECT MIN(instr(lower(p.content_text), t.value)) FROM json_each(${shown}) t WHERE instr(lower(p.content_text), t.value) > 0),
        (SELECT MIN(instr(p.search_body, t.value)) FROM json_each(${folded}) t WHERE instr(p.search_body, t.value) > 0), 1)`;
    return `CASE WHEN h.hit = 'body' THEN substr(p.content_text, max(1, ${at} - ${SNIPPET_BEFORE}), ${SNIPPET_CHARS}) END`;
  };
  /** Whether the page row aliased p matches `expr` (an FTS5 lookup by rowid: D1 counts no row for it). */
  const has = (q: Params, expr: string) => `EXISTS (SELECT 1 FROM pages_fts m WHERE m.pages_fts MATCH ${q.p(expr)} AND m.rowid = p.rid)`;
  /** `ph`: 1 a title match, 2 not one, 0 not known yet (a date sort: tested here). */
  const hitSql = (q: Params, ph: string) =>
    titleOnly ? `'title'` : `CASE WHEN ${ph} = 1 OR (${ph} = 0 AND ${has(q, x.title)}) THEN 'title' WHEN ${has(q, x.body)} THEN 'body' ELSE 'props' END`;

  /** D1 builds the JSON of these pages (in this order); `t` rides along (a date sort's `truncated`). */
  const build = async (acls: string, picked: { ph: number; rid: number }[], truncated?: { expr: string; below: number }) => {
    const q = new Params();
    const t = truncated
      ? `EXISTS (SELECT 1 FROM pages_fts WHERE pages_fts MATCH ${visibleMatch(q, truncated.expr)} AND rowid < ${q.p(truncated.below)})`
      : '0';
    const list = q.p(JSON.stringify(picked.map((r) => [r.rid, r.ph])));
    const rows = (
      await db.prepare(
        `${head(q, acls)}
         SELECT tt.v AS t, k.key AS k, p.rid AS rid, ${result(q, hitSql(q, `(k.value ->> '$[1]')`))} AS j
         FROM (SELECT ${t} AS v) tt LEFT JOIN json_each(${list}) k
           LEFT JOIN pages p ON p.rid = (k.value ->> '$[0]') AND ${visibleSql('p')}
         ORDER BY k.key`,
      ).bind(...q.values).all<{ t: number; k: number | null; rid: number | null; j: string }>()
    ).results;
    return { truncated: rows[0]?.t === 1, items: rows.filter((r) => r.rid !== null).map((r) => r.j) };
  };
  const answer = (items: string[], next: Cursor | null, truncated: boolean) =>
    shape === 'mcp'
      ? `{"results":[${items.join(',')}]}`
      : `{"results":[${items.join(',')}],"next_cursor":${next ? JSON.stringify(encodeSearchCursor(next)) : 'null'},"truncated":${truncated}}`;

  // --- in: the reader's own subtree, each page tested by rowid ------------------------------------
  if (within) {
    const q = new Params();
    // A child either inherits its parent's ACL or has its own ('c:<its id>'): the walk seeks a node's
    // children under the node's ACL in idx_pages_acl (0022, 0026: pages by ACL, parent, trash state,
    // template flag and id; the walk never steps into a template, so never reaches a page under one),
    // and takes the children with their own ACL from `own`, the reader's 'c:' ACLs read once (scanned only
    // under a node that is the parent of one: the IN test runs on a Bloom filter first). Hidden and
    // trashed children are never read, and a node costs the same however many ACLs the reader holds, so
    // the cost and the cap count visible pages only (P6-R61). INDEXED BY makes a plan without the index
    // an error rather than a slow walk. (No `acl_id IN my_acl` there: SQLite would seek once per ACL;
    // the parent's ACL is the reader's already. A child's parent_kind is not read either: only pages and
    // databases have page ids.) A page's row is read only when it matches and the filters or the date
    // sort need it.
    // `via_acl` (R6/F1): a page reached through its ACL (1) hands that ACL to its same-ACL children; a row
    // reached only through the reader's grant on it (`r:`, 0) hands nothing, so no sub-page of a granted
    // row is walked: each child needs the reader's own ACL on it (`own`). `own` also takes the rows of a
    // walked database that the reader holds only through a grant (an ACL-seen row is a same-ACL child).
    const own = `own(id, rid, acl, parent, via) AS MATERIALIZED (
        SELECT o.id, o.rid, o.acl_id, o.parent_id, a.acl_id LIKE 'c:%' FROM my_acl a CROSS JOIN pages o ON o.id = substr(a.acl_id, 3)
        WHERE ((a.acl_id LIKE 'c:%' AND o.acl_id = a.acl_id)
            OR (a.acl_id LIKE 'r:%' AND +o.kind = 'row' AND +o.acl_id NOT IN (SELECT acl_id FROM my_acl)))
          AND ${visibleSql('o', true)})`;
    const sub = `sub(id, rid, acl, via) AS (
        SELECT r.id, r.rid, r.acl_id, +r.acl_id IN (SELECT acl_id FROM my_acl) FROM pages r
        WHERE r.id IN (SELECT value FROM json_each(${q.p(JSON.stringify(input.in))})) AND ${visibleSql('r', true)}
        UNION SELECT c.id, c.rid, c.acl_id, 1
        FROM sub CROSS JOIN pages c INDEXED BY idx_pages_acl ON c.acl_id = sub.acl AND c.parent_id = sub.id
        WHERE sub.via = 1 AND c.trashed_at IS NULL AND c.template = 0
        UNION SELECT k.id, k.rid, k.acl, k.via FROM sub CROSS JOIN own k ON k.parent = sub.id WHERE sub.id IN (SELECT parent FROM own)
        LIMIT ${SEARCH_SUBTREE_CAP + 1})`;
    // Filters and date keys read the matching pages' rows; a plain best needs their rowids only.
    const rowsNeeded = filtered || !best;
    const match = titleOnly ? x.title : x.all;
    const phase = titleOnly ? '1' : `CASE WHEN EXISTS (SELECT 1 FROM pages_fts m WHERE m.pages_fts MATCH ${q.p(x.title)} AND m.rowid = s.rid) THEN 1 ELSE 2 END`;
    const after =
      best && cursor && 'id' in cursor
        ? ` AND (h.ph > ${q.p(cursor.p)} OR (h.ph = ${q.p(cursor.p)} AND h.rid < COALESCE(${cursorRid(q, cursor.id)}, 0)))`
        : '';
    const order = best ? 'h.ph ASC, h.rid DESC' : SQL_KEYS[sort as Exclude<SearchSort, 'best'>].replace(/\b(e|c|rid)\b/g, 'h.$1');
    const offset = !best && cursor && 'o' in cursor ? cursor.o : 0;
    const out = (
      await db.prepare(
        `${head(q)}, ${own}, ${sub},
         hits AS (SELECT s.rid AS rid, ${rowsNeeded ? 'pr.edited_at' : 'NULL'} AS e, ${rowsNeeded ? 'pr.created_at' : 'NULL'} AS c, ${phase} AS ph
           FROM sub s${rowsNeeded ? ' CROSS JOIN pages pr ON pr.rid = s.rid' : ''}
           WHERE EXISTS (SELECT 1 FROM pages_fts m WHERE m.pages_fts MATCH ${q.p(match)} AND m.rowid = s.rid)
             AND ${rowsNeeded ? filtersSql(q, (n) => `pr.${n}`) : '1'}),
         pick AS MATERIALIZED (SELECT h.rid, h.ph, h.e, h.c FROM hits h WHERE 1${after} ORDER BY ${order} LIMIT ${q.p(limit + 1)} OFFSET ${q.p(offset)})
         SELECT tt.v AS t, pick.ph AS ph, pick.e AS e, pick.c AS c, p.id AS id, p.rid AS rid, ${result(q, hitSql(q, 'pick.ph'))} AS j
         FROM (SELECT (SELECT COUNT(*) FROM sub) > ${SEARCH_SUBTREE_CAP} AS v) tt LEFT JOIN pick ON 1 LEFT JOIN pages p ON p.rid = pick.rid`,
      ).bind(...q.values).all<{ t: number; ph: number | null; e: number; c: number; id: string; rid: number | null; j: string }>()
    ).results;
    // The walk was cut (its pages past the cap were not searched): said even when no row matched.
    const truncated = out[0]?.t === 1;
    const rows = out.filter((r): r is typeof r & { ph: number; rid: number } => r.rid !== null);
    rows.sort(best ? (a, b) => a.ph - b.ph || b.rid - a.rid : KEYS[sort as Exclude<SearchSort, 'best'>]);
    const shown = rows.slice(0, limit);
    const more = rows.length > limit;
    const last = shown[shown.length - 1];
    const next: Cursor | null = !more || !last ? null : best ? { p: last.ph as 1 | 2, id: last.id } : { o: offset + limit };
    return answer(shown.map((r) => r.j), next, truncated);
  }

  // --- best without filters: every row read is a result ------------------------------------------
  if (best && !filtered) {
    const q = new Params();
    const n = shape === 'mcp' ? limit : limit + 1;
    const after = cursor && 'id' in cursor ? cursor : null;
    const arm = (ph: 1 | 2, expr: string) => {
      const below = after && after.p === ph ? ` AND f.rowid < COALESCE(${cursorRid(q, after.id)}, 0)` : '';
      return `SELECT ${ph} AS ph, p.id AS id, p.rid AS rid, ${result(q, hitSql(q, String(ph)))} AS j
        FROM pages_fts f CROSS JOIN pages p ON p.rid = f.rowid
        WHERE pages_fts MATCH ${visibleMatch(q, expr)}${below} AND ${visibleSql('p')}
        ORDER BY f.rowid DESC LIMIT ${q.p(n)}`;
    };
    const arms: string[] = [];
    if (!(after && after.p === 2)) arms.push(arm(1, x.title));
    if (!titleOnly) arms.push(arm(2, x.rest));
    if (arms.length === 0) return shape === 'mcp' ? '{"results":[]}' : EMPTY;
    // CROSS JOIN keeps the FTS scan the outer loop. No ORDER BY over the arms: SQLite would merge
    // them and run both; under one LIMIT the compound stops when phase 1 fills the page.
    const sql = arms.length === 1 ? `${head(q)} ${arms[0]}` : `${head(q)} ${arms.map((a) => `SELECT * FROM (${a})`).join(' UNION ALL ')} LIMIT ${q.p(n)}`;
    const rows = (await db.prepare(sql).bind(...q.values).all<{ ph: number; id: string; rid: number; j: string }>()).results;
    rows.sort((a, b) => a.ph - b.ph || b.rid - a.rid);
    const shown = rows.slice(0, limit);
    const last = shown[shown.length - 1];
    return answer(shown.map((r) => r.j), rows.length > limit && last ? { p: last.ph as 1 | 2, id: last.id } : null, false);
  }

  // --- best with filters, and the date sorts: the visible matches read, then the page built ------
  const q = new Params();
  const expr = titleOnly || !best ? (titleOnly ? x.title : x.all) : null;
  const after = best && cursor && 'id' in cursor ? cursor : null;
  const stream = (ph: 1 | 2, e: string) => {
    const below = after && after.p === ph ? ` AND rowid < COALESCE(${cursorRid(q, after.id)}, 0)` : '';
    return `SELECT ${ph} AS ph, rowid AS r FROM pages_fts WHERE pages_fts MATCH ${visibleMatch(q, e)}${below} ORDER BY rowid DESC LIMIT ${SEARCH_SCAN_CAP}`;
  };
  const arms = expr !== null ? [stream(1, expr)] : [...(after && after.p === 2 ? [] : [stream(1, x.title)]), stream(2, x.rest)];
  // The first row carries the reader's ACLs for the second call; the others are the matches read.
  const answerRows = (
    await db.prepare(
      `${head(q)}
       SELECT NULL AS ph, NULL AS rid, NULL AS id, NULL AS e, NULL AS c, NULL AS ok, (SELECT json_group_array(json_array(acl_id, r)) FROM my_acl) AS acls
       UNION ALL
       SELECT * FROM (SELECT m.ph AS ph, m.r AS rid, p.id AS id, p.edited_at AS e, p.created_at AS c,
              CASE WHEN ${visibleSql('p')} AND ${filtersSql(q, (n) => `p.${n}`)} THEN 1 ELSE 0 END AS ok, NULL AS acls
       FROM (${arms.map((a) => `SELECT * FROM (${a})`).join(' UNION ALL ')} LIMIT ${SEARCH_SCAN_CAP}) m
       CROSS JOIN pages p ON p.rid = m.r)`,
    ).bind(...q.values).all<{ ph: number; rid: number; id: string; e: number; c: number; ok: number; acls: string | null }>()
  ).results;
  const acls = answerRows[0]?.acls ?? '[]';
  const found = answerRows.slice(1);
  if (best) {
    found.sort((a, b) => a.ph - b.ph || b.rid - a.rid);
    const ok = found.filter((r) => r.ok === 1);
    const picked = ok.slice(0, limit);
    // More to read: past the last result shown, or (all read and too few passed) past the last match read.
    const lastRead = found[found.length - 1];
    const next: Cursor | null =
      ok.length > limit ? { p: picked[picked.length - 1]!.ph as 1 | 2, id: picked[picked.length - 1]!.id }
      : found.length === SEARCH_SCAN_CAP && lastRead ? { p: lastRead.ph as 1 | 2, id: lastRead.id }
      : null;
    if (picked.length === 0) return answer([], next, false);
    const built = await build(acls, picked);
    return answer(built.items, next, false);
  }
  const offset = cursor && 'o' in cursor ? cursor.o : 0;
  const ok = found.filter((r) => r.ok === 1).sort(KEYS[sort]);
  const picked = ok.slice(offset, offset + limit);
  const next: Cursor | null = ok.length > offset + limit ? { o: offset + limit } : null;
  // Visible matches past the ones read (an FTS5 seek below the oldest one; hidden pages are not in it).
  const lowest = found.length === SEARCH_SCAN_CAP ? Math.min(...found.map((r) => r.rid)) : null;
  if (picked.length === 0 && lowest === null) return answer([], null, false);
  const built = await build(acls, picked.map((r) => ({ ph: 0, rid: r.rid })), lowest === null ? undefined : { expr: expr!, below: lowest });
  return answer(built.items, next, built.truncated);
}

/** listRecent's cursor: the edit time and id of the last page returned. */
type RecentCursor = { e: number; id: string };

function decodeRecentCursor(raw: string | undefined): RecentCursor | null {
  if (raw === undefined) return null;
  if (raw.length > MAX_CURSOR_CHARS || !/^[A-Za-z0-9_-]+$/.test(raw)) fail(400, 'invalid_cursor');
  const c = cursorJson(raw);
  if (isObj(c) && Number.isSafeInteger(c.e) && typeof c.id === 'string' && UUID.test(c.id) && Object.keys(c).length === 2) return { e: c.e as number, id: c.id };
  return fail(400, 'invalid_cursor');
}

export type RecentInput = { kinds?: SearchKind[]; limit: number; cursor?: string; direction?: 'descending' | 'ascending' };

/**
 * The pages and databases `me` can see by `edited_at` (newest first, or oldest with `direction:
 * 'ascending'`; then id), of `kinds` only, never database rows (read through their data source's
 * query; P7-R80's index leaves them out to spare their writes): /v1/search's empty query. JSON text
 * `{ results: [v1 items], next_cursor }` (v1ItemSql). One D1 call. Visibility is the tree's: the
 * reader's ACLs (`my_acl`); a hidden page is never read. Paged by a keyset cursor over
 * (edited_at, id) backed by pages_recent (0031, P7-R80): every page of results costs the same, about
 * limit + 1 index entries per ACL and kind, not the number of visible pages. Trashed pages, templates
 * and the pages under them are not in that index, so never listed.
 */
export async function listRecent(db: D1Database, me: AuthUser, input: RecentInput): Promise<string> {
  // Pages and databases only: rows are not in pages_recent (0031), and are read through their data source.
  const kinds = (kindsOf(input.kinds) ?? [...SEARCH_KINDS]).filter((k) => k !== 'row');
  if (kinds.length === 0) return '{"results":[],"next_cursor":null}';
  const limit = Math.max(1, Math.min(SEARCH_MAX_LIMIT, Math.trunc(input.limit)));
  const cursor = decodeRecentCursor(input.cursor);
  const asc = input.direction === 'ascending';
  const q = new Params();
  const dir = asc ? 'ASC' : 'DESC';
  const after = cursor ? ` AND (x.edited_at, x.id) ${asc ? '>' : '<'} (${q.p(cursor.e)}, ${q.p(cursor.id)})` : '';
  const n = q.p(limit + 1);
  // Per ACL of the reader and per kind, the newest (or oldest) limit + 1 pages after the cursor: one
  // seek in pages_recent each (covering: no page row is read), gathered as JSON and merged here. A
  // page read costs at most limit + 1 index entries per ACL and kind, whatever the page number
  // (P7-R80), then the reader's ACLs and the pages answered.
  const rows = (
    await db.prepare(
      `WITH RECURSIVE my_acl AS MATERIALIZED (${myAclsSql(q.p(me.id), 'none')}),
       kinds(k) AS MATERIALIZED (SELECT value FROM json_each(${q.p(JSON.stringify(kinds))})),
       cand AS (
         SELECT j.value ->> '$[0]' AS e, j.value ->> '$[1]' AS id FROM my_acl a CROSS JOIN kinds k CROSS JOIN json_each((
           SELECT json_group_array(json_array(x.edited_at, x.id)) FROM (
             SELECT x.edited_at, x.id FROM pages x INDEXED BY pages_recent
             WHERE x.acl_id = a.acl_id AND x.kind = k.k AND x.kind <> 'row' AND x.trashed_at IS NULL AND x.template = 0 AND x.under_template = 0${after}
             ORDER BY x.edited_at ${dir}, x.id ${dir} LIMIT ${n}) x)) j),
       pick AS MATERIALIZED (SELECT id, e FROM cand ORDER BY e ${dir}, id ${dir} LIMIT ${n})
       SELECT pick.id AS id, pick.e AS e, ${v1ItemSql()} AS j
       FROM pick CROSS JOIN pages p ON p.id = pick.id ORDER BY pick.e ${dir}, pick.id ${dir}`,
    ).bind(...q.values).all<{ id: string; e: number; j: string }>()
  ).results;
  const shown = rows.slice(0, limit);
  const last = shown[shown.length - 1];
  const next = rows.length > limit && last ? encodeSearchCursor({ e: last.e, id: last.id }) : null;
  return `{"results":[${shown.map((r) => r.j).join(',')}],"next_cursor":${next ? JSON.stringify(next) : 'null'}}`;
}
