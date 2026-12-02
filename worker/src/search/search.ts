import { cursorJson, isObj, parseSearchQuery, type SearchInput, type SearchSort } from '@ernation/shared';
import { myAclsSql } from '../acl/acl';
import { fail } from '../auth/http';
import type { AuthUser } from '../auth/session';
import { spaceVisibleSql } from '../pages/tree';

// Workspace search (Plan 6 Task 1, spec §12, parity §2.18): one module for REST `POST /api/search`
// and the MCP `search` tool. FTS5 matches the folded copies (`search_title`, `search_body`,
// `search_props`); visibility is the caller's materialized `my_acl` (myAclsSql, unchanged; F4),
// checked inside the scan, so a hidden page is never returned, counted or named, and never
// crowds a visible one out. Bodies are indexed without page-reference labels (F1), so a hidden
// page's title is neither matched nor shown in a snippet. D1 builds each result's JSON; the
// Worker joins the rows' strings and adds the cursor (F16).
//
// Orders:
// - `best` (one D1 call): phase 1 is the title matches, newest `rid` first; phase 2 the matches over
//   every column (title, body and values together, so a query split between title and body
//   matches) minus phase 1's rows (FTS5 `NOT`; F15). The phases are the two arms of a UNION ALL
//   under one LIMIT, so phase 2 runs only while phase 1 left room; both stop at `limit` visible
//   results. The cursor is `{ p: phase, r: last rid }`.
// - the date sorts (two D1 calls) read at most SEARCH_SCAN_CAP matches, newest first, with the keys
//   and whether each one is visible and passes the filters; the Worker sorts the visible ones (D1
//   counts every row a sorter takes as read: sorting there would read the matches twice), then D1
//   builds the page of results. The cursor is `{ o: offset }`; `truncated` says matches past the
//   cap were left unread.
// - `in`: a match counts when walking up its parents reaches a listed page the caller can see
//   (a short recursive walk per match, stopped at the first hit), so the cost follows the matches
//   read, not the size of the subtree (F47).
//
// Read cost (D1 counts each FTS match read as a row): the matches scanned until `limit` visible
// results (hidden ones on the way included), the caller's ACLs, and a few rows per result
// (its parent, its space). Measured in test/quota.test.ts and spec §12.

/** Matches a date sort reads at most. */
export const SEARCH_SCAN_CAP = 1000;
export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 50;
/** Characters a body snippet shows, and how many of them come before the word found. */
const SNIPPET_CHARS = 180;
const SNIPPET_BEFORE = 60;
const MAX_CURSOR_CHARS = 200;
/** Parents an `in` walk climbs at most (as deep as any page tree goes in practice). */
const MAX_WALK = 64;

type Shape = 'rest' | 'mcp';
type Cursor = { p: 1 | 2; r: number } | { o: number };

/** An FTS5 string: the folded word or phrase in double quotes (a quote inside is doubled). */
const lit = (t: string) => `"${t.replace(/"/g, '""')}"`;

/** The FTS5 expressions of a parsed query: every word and phrase, in the title, and any of them in the body. */
function expressions(terms: string[], phrases: string[]) {
  const parts = [...terms.map((t) => `${lit(t)}*`), ...phrases.map(lit)];
  const all = `(${parts.join(' AND ')})`;
  const title = `{search_title} : ${all}`;
  return { all, title, rest: `${all} NOT ${title}`, body: `{search_body} : (${parts.join(' OR ')})` };
}

export function encodeSearchCursor(c: Cursor): string {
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
    if ((c.p === 1 || c.p === 2) && Number.isSafeInteger(c.r) && (c.r as number) > 0 && Object.keys(c).length === 2) return { p: c.p, r: c.r as number };
  } else if (Number.isSafeInteger(c.o) && (c.o as number) > 0 && (c.o as number) < SEARCH_SCAN_CAP && Object.keys(c).length === 1) {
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

type Candidate = { rid: number; e: number; c: number; ok: number };
const KEYS: Record<Exclude<SearchSort, 'best'>, (a: Candidate, b: Candidate) => number> = {
  edited_desc: (a, b) => b.e - a.e || b.rid - a.rid,
  edited_asc: (a, b) => a.e - b.e || b.rid - a.rid,
  created_desc: (a, b) => b.c - a.c || b.rid - a.rid,
  created_asc: (a, b) => a.c - b.c || b.rid - a.rid,
};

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

  /** The caller's ACLs, and with `in` the listed pages they can see (one they cannot is no match, like an unknown id; F3). */
  const ctes = (q: Params, uid: string, roots: boolean) => {
    const out = [`my_acl AS MATERIALIZED (${myAclsSql(uid)})`];
    // `+r.trashed_at` keeps SQLite on the id lookups, not idx_pages_trashed (every live page).
    if (roots) {
      out.push(`roots AS MATERIALIZED (SELECT r.id FROM pages r WHERE r.id IN (SELECT value FROM json_each(${q.p(JSON.stringify(input.in))}))
        AND +r.trashed_at IS NULL AND r.acl_id IN (SELECT acl_id FROM my_acl))`);
    }
    return `WITH RECURSIVE ${out.join(',\n')}`;
  };
  const within = (input.in?.length ?? 0) > 0;
  /** Visible, not trashed, and through every filter (over the row aliased p). */
  const passes = (q: Params) => {
    const conds = [`p.trashed_at IS NULL`, `p.acl_id IN (SELECT acl_id FROM my_acl)`];
    if (input.created_by?.length) conds.push(`p.created_by IN (SELECT value FROM json_each(${q.p(JSON.stringify(input.created_by))}))`);
    if (input.teamspaces?.length) conds.push(`p.space_kind = 'teamspace' AND p.space_id IN (SELECT value FROM json_each(${q.p(JSON.stringify(input.teamspaces))}))`);
    if (input.date) {
      const col = input.date.field === 'created' ? 'p.created_at' : 'p.edited_at';
      if (input.date.from !== undefined) conds.push(`${col} >= ${q.p(input.date.from)}`);
      if (input.date.to !== undefined) conds.push(`${col} <= ${q.p(input.date.to)}`);
    }
    // The page or one of its parents is a listed page (the walk stops at the first one found).
    if (within) {
      conds.push(`EXISTS (WITH RECURSIVE up(id, parent, kind, n) AS (
          SELECT p.id, p.parent_id, p.parent_kind, 0
          UNION ALL SELECT u.id, u.parent_id, u.parent_kind, up.n + 1 FROM up JOIN pages u ON u.id = up.parent
            WHERE up.kind IN ('page', 'database') AND up.n < ${MAX_WALK})
        SELECT 1 FROM up WHERE up.id IN (SELECT id FROM roots))`);
    }
    return conds.join(' AND ');
  };

  /** A result's JSON (over p): for 'rest' its hit column, its snippet and its parent when visible (F3). */
  const result = (q: Params, uid: string, hit: (q: Params) => string) => {
    if (shape === 'mcp') {
      return `json_object('id', p.id, 'title', p.title, 'icon', p.icon, 'kind', p.kind,
        'level', (CASE (SELECT a.r FROM my_acl a WHERE a.acl_id = p.acl_id)
          WHEN 5 THEN 'full' WHEN 4 THEN 'edit' WHEN 3 THEN 'edit_content' WHEN 2 THEN 'comment' ELSE 'view' END),
        'url', ${q.p(origin)} || '/p/' || p.id)`;
    }
    // The first place in the body where a word or phrase starts (approximate where folding changed the length).
    const at = `COALESCE((SELECT MIN(instr(p.search_body, t.value)) FROM json_each(${q.p(JSON.stringify([...parsed.terms, ...parsed.phrases]))}) t
      WHERE instr(p.search_body, t.value) > 0), 1)`;
    // The hit is tested once in the FROM and read twice (hit and snippet).
    return `(SELECT json_object('id', p.id, 'title', p.title, 'icon', p.icon, 'kind', p.kind,
        'parent', (SELECT json_object('id', pp.id, 'title', pp.title, 'kind', pp.kind) FROM pages pp
          WHERE p.parent_kind IN ('page', 'database') AND pp.id = p.parent_id AND pp.trashed_at IS NULL AND pp.acl_id IN (SELECT acl_id FROM my_acl)),
        'space_kind', p.space_kind, 'space_id', CASE WHEN ${spaceVisibleSql('p', uid)} THEN p.space_id END,
        'hit', h.hit, 'snippet', CASE WHEN h.hit = 'body' THEN substr(p.content_text, max(1, ${at} - ${SNIPPET_BEFORE}), ${SNIPPET_CHARS}) END,
        'created_at', p.created_at, 'created_by', p.created_by, 'edited_at', p.edited_at)
      FROM (SELECT ${hit(q)} AS hit) h)`;
  };
  const match = (q: Params, expr: string) => `EXISTS (SELECT 1 FROM pages_fts m WHERE m.pages_fts MATCH ${q.p(expr)} AND m.rowid = p.rid)`;
  const bodyHit = (q: Params) => `CASE WHEN ${match(q, x.body)} THEN 'body' ELSE 'props' END`;

  let rows: { ph: number; rid: number; j: string }[];
  let truncated = false;
  let more = false;
  if (best) {
    const q = new Params();
    const uid = q.p(me.id);
    const head = ctes(q, uid, within);
    // One row past the limit tells whether a next page exists (MCP has no cursor).
    const n = shape === 'mcp' ? limit : limit + 1;
    const arms: string[] = [];
    const phase = (ph: 1 | 2, expr: string, hit: (q: Params) => string) => {
      const after = cursor && 'p' in cursor && cursor.p === ph ? cursor.r : null;
      // CROSS JOIN keeps the FTS scan the outer loop: with a plain JOIN SQLite may walk every live
      // page and run MATCH per row (measured: 234 ms vs 0.1 ms for 3,000 matches).
      return `SELECT ${ph} AS ph, p.rid AS rid, ${result(q, uid, hit)} AS j
        FROM pages_fts f CROSS JOIN pages p ON p.rid = f.rowid
        WHERE pages_fts MATCH ${q.p(expr)}${after !== null ? ` AND f.rowid < ${q.p(after)}` : ''} AND ${passes(q)}
        ORDER BY f.rowid DESC LIMIT ${q.p(n)}`;
    };
    if (!(cursor && 'p' in cursor && cursor.p === 2)) arms.push(phase(1, x.title, () => `'title'`));
    if (!titleOnly) arms.push(phase(2, x.rest, bodyHit));
    if (arms.length === 0) return shape === 'mcp' ? '{"results":[]}' : '{"results":[],"next_cursor":null,"truncated":false}';
    // No ORDER BY over the arms: a merge would run both; the compound's LIMIT stops after phase 1 when it fills the page.
    const sql = arms.length === 1 ? `${head} ${arms[0]}` : `${head} ${arms.map((a) => `SELECT * FROM (${a})`).join(' UNION ALL ')} LIMIT ${q.p(n)}`;
    rows = (await db.prepare(sql).bind(...q.values).all<{ ph: number; rid: number; j: string }>()).results;
    rows.sort((a, b) => a.ph - b.ph || b.rid - a.rid);
    more = rows.length > limit;
  } else {
    // The candidates: the newest matches up to the cap, with their keys and whether they pass (every
    // match comes back, so the oldest one read tells whether more were left; as a CASE, D1 counts no
    // row for the ACL probe).
    const q = new Params();
    const uid = q.p(me.id);
    const expr = titleOnly ? x.title : x.all;
    const found = (
      await db.prepare(
        `${ctes(q, uid, within)}
         SELECT m.r AS rid, p.edited_at AS e, p.created_at AS c, CASE WHEN ${passes(q)} THEN 1 ELSE 0 END AS ok
         FROM (SELECT f.rowid AS r FROM pages_fts f WHERE pages_fts MATCH ${q.p(expr)} ORDER BY f.rowid DESC LIMIT ${SEARCH_SCAN_CAP}) m
         CROSS JOIN pages p ON p.rid = m.r`,
      ).bind(...q.values).all<Candidate>()
    ).results;
    const offset = cursor && 'o' in cursor ? cursor.o : 0;
    const page = found.filter((r) => r.ok === 1).sort(KEYS[sort]).slice(offset, offset + limit + 1);
    // Matches past the cap: one more below the oldest read (an FTS rowid seek).
    const lowest = found.length === SEARCH_SCAN_CAP ? Math.min(...found.map((r) => r.rid)) : null;
    if (page.length === 0 && lowest === null) return '{"results":[],"next_cursor":null,"truncated":false}';
    const b = new Params();
    const buid = b.p(me.id);
    const t = lowest === null ? '0' : `EXISTS (SELECT 1 FROM pages_fts WHERE pages_fts MATCH ${b.p(expr)} AND rowid < ${b.p(lowest)})`;
    const hit = titleOnly ? () => `'title'` : (q: Params) => `CASE WHEN ${match(q, x.title)} THEN 'title' ELSE ${bodyHit(q)} END`;
    const out = (
      await db.prepare(
        `${ctes(b, buid, false)}
         SELECT t.v AS t, k.key AS ph, p.rid AS rid, ${result(b, buid, hit)} AS j
         FROM (SELECT ${t} AS v) t LEFT JOIN json_each(${b.p(JSON.stringify(page.map((r) => r.rid)))}) k
           LEFT JOIN pages p ON p.rid = k.value AND p.trashed_at IS NULL AND p.acl_id IN (SELECT acl_id FROM my_acl)
         ORDER BY k.key`,
      ).bind(...b.values).all<{ t: number; ph: number | null; rid: number | null; j: string }>()
    ).results;
    truncated = out[0]?.t === 1;
    rows = out.filter((r): r is { t: number; ph: number; rid: number; j: string } => r.rid !== null);
    more = page.length > limit;
  }

  const shown = rows.slice(0, limit);
  const items = `[${shown.map((r) => r.j).join(',')}]`;
  if (shape === 'mcp') return `{"results":${items}}`;
  let next: string | null = null;
  if (more && shown.length > 0) {
    const last = shown[shown.length - 1]!;
    next = best ? encodeSearchCursor({ p: last.ph as 1 | 2, r: last.rid }) : encodeSearchCursor({ o: (cursor && 'o' in cursor ? cursor.o : 0) + limit });
  }
  return `{"results":${items},"next_cursor":${next === null ? 'null' : JSON.stringify(next)},"truncated":${truncated}}`;
}
