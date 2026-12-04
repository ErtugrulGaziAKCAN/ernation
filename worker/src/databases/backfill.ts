import { blockRefs, blocksToSearchText, containerIds, MAX_CONTENT_JSON_BYTES, nestedOwnBlocks, MAX_SEARCH_BODY, normalizeForSearch, searchPropsText, type Block, type Schema } from '@ernation/shared';
import { CHUNK_JSON, chunks } from './schema-ops';
import { claimHeld, BLOCK_INDEX_DAY_CONTAINERS, BLOCK_INDEX_DAY_KEY, budgetCheckStmt, budgetClaimStmt, budgetLeft, budgetRefundStmt, claimHeldSql, newClaim } from '../rooms/block-index';

// The search backfill (Plan 6 Task 1, F17): one resumable job of the Workspace DO that brings every
// page written before migration 0022 to what the write paths now keep. Per page it rewrites
// `content_text` and `search_body` from `blocksToSearchText` (no page-reference labels, F1), and
// for database rows `search_props` from the values and the schema. It reads pages in `rid` order
// in batches whose bodies add up to BACKFILL_BATCH_BYTES (a page larger than that comes alone),
// keeps the last `rid` done in `meta.backfill`, and writes `'done'` there when no page is left.
// Pages written since by the new code are rewritten to the same text, so nothing changes for them
// (the UPDATE skips a row whose columns already hold it). Migration 0022 cleared every
// `search_body`, so a page's body is searched only once this job (or the room's next copy) wrote
// it without labels (P6-R63). The daily cron starts the job; the DO's alarm runs the steps (F18).
// From Task 6 (migration 0024, which starts the job again) it also writes each page's baseline
// `page_links` from `blockRefs` (F17): the links a body holds, never a notification, only while the
// body is still the one read (a room copy written meanwhile keeps its own); links already there cost
// no write.
//
// It shares the daily index budget of the block_index and parent_block passes (P7-R98 F7, final
// review F6 / P7-R113: on a live database where Plan 6 and Plan 7 deploy close together, all three
// passes run on the same day): a page with a body or values costs one unit (its row and its two FTS
// rows, ~3 row writes, as a container) plus one per three links it writes; one with neither, none. A step takes whole pages in rid order while
// they fit what today leaves, claims them, and writes them and the watermark only while its claim
// held; past the budget it pauses until the next daily cron (a fresh day takes at least one page).

/** When the next backfill step is due (DO storage): one more input to the Workspace DO's `schedule()`. */
export const BACKFILL_AT_KEY = 'backfill_at';
/**
 * The last migration that started the backfill again (0024: baseline `page_links`; 0030: the block_index
 * pass, Plan 7 Task 5; 0038: the parent_block pass, Task 9c). The Workspace DO
 * keeps the one it already kicked under BACKFILL_KICK_KEY, so after the deploy that brings a new one
 * its first wake starts the job (`kickBackfill`) instead of waiting for the daily cron (Task 6 review m7).
 */
export const BACKFILL_KICK = '0038';
export const BACKFILL_KICK_KEY = 'backfill_kick';
/** Failed steps in a row (the alarm retries with the pending recompute's backoff). */
export const BACKFILL_TRIES_KEY = 'backfill_tries';
/** Bytes of page bodies (`content_json`, UTF-8) one step reads at most (a BLOB length: SQLite reads only the header). */
export const BACKFILL_BATCH_BYTES = 4_000_000;
/** Pages one step looks at at most (the body-size window reads their lengths). */
export const BACKFILL_MAX_PAGES = 500;
/** The wait between two steps: the DO's lock is free for other calls between them. */
export const BACKFILL_STEP_MS = 1000;

type PageRead = { rid: number; id: string; kind: string; parent_id: string | null; json: string | null; md: number; props: string | null; ce: number | null };

/** True when the copied columns (json, markdown, text, search body) stay within one D1 row (rooms/flush.ts's rule). */
function fits(json: string, mdChars: number, text: string, search: string): boolean {
  const chars = json.length + mdChars + text.length + search.length;
  if (chars * 3 <= MAX_CONTENT_JSON_BYTES) return true;
  const enc = new TextEncoder();
  // The markdown's bytes are not read: counted at 3 per character, the most UTF-8 takes.
  return enc.encode(json).byteLength + mdChars * 3 + enc.encode(text).byteLength + enc.encode(search).byteLength <= MAX_CONTENT_JSON_BYTES;
}

/** What one step did: the pages it read, whether the job is done, and (the block_index pass) the container rows it wrote at most. */
export type BackfillStep = { done: boolean; pages: number; containers?: number };


const parse = (text: string | null): unknown => {
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

/**
 * One step: one D1 read batch (the progress, the day's budget, the next pages up to `batchBytes` of
 * bodies, the schemas of their databases, the highest rid) and one write batch (the claim, the
 * changed pages, the progress, the claim's check). Rows' `search_props` are written under the DO's
 * lock, which every value write takes; a body is rewritten only while `content_edited_at` is still
 * the one read (a room copy written meanwhile already holds the new text). Within the day's budget
 * (`cap`, shared with the index passes and the rooms' baselines): `paused` when it stopped short.
 */
export async function backfillStep(d1: D1Database, batchBytes = BACKFILL_BATCH_BYTES, cap = BLOCK_INDEX_DAY_CONTAINERS): Promise<BackfillStep & { paused?: boolean }> {
  const after = `(SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'backfill' AND value <> 'done')`;
  const [progress, budget, pages, schemas, top] = await d1.batch([
    d1.prepare(`SELECT value FROM meta WHERE key = 'backfill'`),
    d1.prepare(`SELECT value FROM meta WHERE key = ?1`).bind(BLOCK_INDEX_DAY_KEY),
    // The window holds only rids and lengths (not the bodies); the bodies are read for the rows kept.
    d1.prepare(
      `WITH w AS (SELECT rid, SUM(len) OVER (ORDER BY rid ROWS UNBOUNDED PRECEDING) AS run, row_number() OVER (ORDER BY rid) AS k
                  FROM (SELECT rid, COALESCE(length(CAST(content_json AS BLOB)), 0) AS len FROM pages WHERE rid > ${after} ORDER BY rid LIMIT ?2))
       SELECT p.rid, p.id, p.kind, p.parent_id, p.content_json AS json, COALESCE(length(p.content_md), 0) AS md, p.props, p.content_edited_at AS ce
       FROM w CROSS JOIN pages p ON p.rid = w.rid WHERE w.k = 1 OR w.run <= ?1 ORDER BY p.rid`,
    ).bind(batchBytes, BACKFILL_MAX_PAGES),
    d1.prepare(
      `SELECT page_id, schema FROM databases WHERE page_id IN (
         SELECT parent_id FROM (SELECT parent_id FROM pages WHERE rid > ${after} AND kind = 'row' ORDER BY rid LIMIT ?1))`,
    ).bind(BACKFILL_MAX_PAGES),
    d1.prepare(`SELECT MAX(rid) AS top FROM pages`),
  ]);
  const state = (progress?.results[0] as { value?: string } | undefined)?.value;
  if (state === undefined || state === 'done') return { done: true, pages: 0 };
  const read = (pages?.results ?? []) as PageRead[];
  const schemaOf = new Map(((schemas?.results ?? []) as { page_id: string; schema: string }[]).map((s) => [s.page_id, parse(s.schema) as Schema | null]));
  const highest = (top?.results[0] as { top: number | null } | undefined)?.top ?? 0;
  const left = budgetLeft((budget?.results[0] as { value?: string } | undefined)?.value, cap);
  const fresh = left === cap;

  const small: [string, unknown][] = [];
  /** Per page whose body links to pages: its content time when read and those pages. */
  const links: [string, unknown][] = [];
  const large: { id: string; v: { t: string; s: string; sp: string | null; ce: number | null } }[] = [];
  let units = 0;
  let taken = 0;
  let stopped = false;
  for (const p of read) {
    const blocks = parse(p.json);
    const to = Array.isArray(blocks) ? blockRefs(blocks as Block[], p.id).pages : [];
    const schema = p.kind === 'row' && p.parent_id ? schemaOf.get(p.parent_id) : null;
    const values = schema ? parse(p.props) : null;
    // Whole pages only, within today's budget; a fresh day always takes the first. A page with neither
    // a body nor values (most rows) writes nothing and costs nothing.
    const cost = (p.json !== null || values !== null ? 1 : 0) + Math.ceil(to.length / 3);
    if (cost > 0 && units + cost > left && !(fresh && units === 0)) {
      stopped = true;
      break;
    }
    units += cost;
    taken++;
    const text = Array.isArray(blocks) ? blocksToSearchText(blocks as Block[]) : '';
    if (to.length) links.push([p.id, { ce: p.ce, to }]);
    const sp = schema && values && typeof values === 'object' ? searchPropsText(schema, values as Record<string, unknown>) || null : null;
    const search = normalizeForSearch(text).slice(0, MAX_SEARCH_BODY);
    // A body that is not block JSON, or whose new copy would not fit its row, keeps its text (`ce` -1
    // matches no edit time).
    const keep = p.json !== null && (!Array.isArray(blocks) || !fits(p.json, p.md, text, search));
    // Its old text stays until the room's next copy (its body is not searched meanwhile: 0022 cleared it).
    if (keep) console.warn(JSON.stringify({ event: 'BACKFILL_BODY_KEPT', page: p.id, reason: Array.isArray(blocks) ? 'too_large' : 'not_blocks' }));
    // A page without a body (most rows) has nothing to rewrite there: only its values are written,
    // when they change (0022 left its search_body as it was).
    const v = { t: text, s: search, sp, ce: keep || p.json === null ? -1 : p.ce };
    // A body whose text alone nears a chunk goes in a statement of its own (D1: 2 MB a value).
    if (v.t.length + v.s.length > CHUNK_JSON / 2) large.push({ id: p.id, v });
    else small.push([p.id, v]);
  }
  const last = taken ? read[taken - 1]!.rid : null;
  if (stopped && last === null) return { done: false, pages: 0, paused: true };
  const done = !stopped && (last === null || last >= highest);
  // The claim on today's budget; every write below runs only while it holds (`held`, its nonce last).
  const claim = units > 0 ? newClaim(units, cap) : null;
  const held = (p: string) => (claim ? ` AND ${claimHeldSql(p)}` : '');
  const nonce = claim ? [claim.nonce] : [];
  // Only rows whose columns change are written; a room copy written since the read keeps its body.
  const set = (v: (k: string) => string) => `content_text = CASE WHEN content_edited_at IS ${v('ce')} THEN ${v('t')} ELSE content_text END,
       search_body = CASE WHEN content_edited_at IS ${v('ce')} THEN ${v('s')} ELSE search_body END,
       search_props = ${v('sp')}`;
  const changed = (v: (k: string) => string) =>
    `((content_edited_at IS ${v('ce')} AND (content_text IS NOT ${v('t')} OR search_body IS NOT ${v('s')})) OR search_props IS NOT ${v('sp')})`;
  const fromJson = (k: string) => `(j.value ->> '$.${k}')`;
  const stmts: D1PreparedStatement[] = claim ? [budgetClaimStmt(d1, claim)] : [];
  for (const chunk of chunks(small)) {
    stmts.push(d1.prepare(`UPDATE pages SET ${set(fromJson)} FROM json_each(?1) j WHERE pages.id = j.key AND ${changed(fromJson)}${held('?2')}`).bind(chunk, ...nonce));
  }
  const bound: Record<string, string> = { t: '?2', s: '?3', sp: '?4', ce: '?5' };
  for (const { id, v } of large) {
    stmts.push(d1.prepare(`UPDATE pages SET ${set((k) => bound[k]!)} WHERE id = ?1 AND ${changed((k) => bound[k]!)}${held('?6')}`).bind(id, v.t, v.s, v.sp, v.ce, ...nonce));
  }
  // The links a body holds, only while the body is the one read. Nothing removes links here: a page
  // whose body changed since its links were written has a newer content time (the room's copy wrote
  // both), and a copy made D1-side starts with its source's links, so the only links a page lacks are
  // its baseline ones. Pages without links cost no statement.
  for (const chunk of chunks(links)) {
    stmts.push(
      d1.prepare(
        `INSERT OR IGNORE INTO page_links (from_id, to_id) SELECT j.key, t.value FROM json_each(?1) j, json_each(j.value, '$.to') t
         WHERE EXISTS (SELECT 1 FROM pages lp WHERE lp.id = j.key AND lp.content_edited_at IS (j.value ->> '$.ce'))
           AND t.value IN (SELECT id FROM pages)${held('?2')}`,
      ).bind(chunk, ...nonce),
    );
  }
  // The last rid done, or 'done' (a 'done' is never moved back here).
  stmts.push(d1.prepare(`UPDATE meta SET value = ?1 WHERE key = 'backfill' AND value <> 'done'${held('?2')}`).bind(done ? 'done' : String(last), ...nonce));
  if (claim) stmts.push(budgetCheckStmt(d1, claim));
  const results = await d1.batch(stmts);
  // Rooms or another pass spent the budget between the read and the write: nothing was written.
  if (claim && !claimHeld(results)) return { done: false, pages: 0, paused: true };
  return { done, pages: taken, ...(stopped ? { paused: true } : {}) };
}

// ---------- the block_index pass (Plan 7 Task 5, P7-R25/F18) ----------
//
// Migration 0030 starts the container index empty. A page room writes its page's rows with its next
// D1 copy (rooms/block-index.ts); this second pass of the same job writes them for pages no room
// copied since: their D1 body's container ids (`containerIds`), in `rid` order, BLOCK_INDEX_PAGES
// pages (and at most BACKFILL_BATCH_BYTES of bodies) a step, from the DO's one alarm. Its own
// watermark is `meta.block_index_backfill` (the last rid done, then 'done'); it runs once the search
// pass is done. Plan 6 is not live before Plan 7 deploys (P7-R55), so on the first live days the
// search pass runs first and all three passes share one daily budget (P7-R113).

/** Pages one block_index step reads at most. */
export const BLOCK_INDEX_PAGES = 200;
// The day's budget of index rows is shared with the page rooms' baselines (P7-R98 F7): rooms/block-index.ts.
export { BLOCK_INDEX_DAY_CONTAINERS, BLOCK_INDEX_DAY_KEY } from '../rooms/block-index';

type IndexRead = { rid: number; id: string; json: string | null; ce: number | null };

/** A page's container ids from its D1 body; null for a body that is not block JSON (P7-R98 F6: skipped, logged, the pass goes on). */
function bodyContainers(p: IndexRead): string[] | null {
  // Only bodies with blocks that hold others (most pages have none, rows rarely a body).
  if (p.json === null || !/"children"\s*:\s*\[\s*\{|"tableContent"|"columnList"/.test(p.json)) return [];
  try {
    const blocks = JSON.parse(p.json) as unknown;
    if (!Array.isArray(blocks)) throw new TypeError('not blocks');
    return containerIds(blocks as Block[]);
  } catch (e) {
    console.warn(JSON.stringify({ event: 'BLOCK_INDEX_BODY_SKIPPED', page: p.id, reason: e instanceof Error ? e.name : typeof e }));
    return null;
  }
}

/**
 * One block_index step: one read batch (the watermark, the day's budget, the next pages' bodies, the
 * highest rid) and one write batch (their container rows and the watermark). Within the day's budget
 * (`cap`, shared with the page rooms' baselines, P7-R98 F7): the step takes whole pages in rid order
 * while their containers fit what is left, claims them (a guarded upsert) and writes their rows and
 * the watermark only while its claim held; a step that stopped short or lost its claim answers
 * `paused` (the next daily cron resumes it). A page's rows are written only while its body is still
 * the one read (`content_edited_at`): a room that copied a newer body meanwhile wrote its own rows.
 * A row already there is left alone (a room's copy is newer than this read). A body that is not
 * block JSON is skipped and logged (BLOCK_INDEX_BODY_SKIPPED).
 */
export async function blockIndexStep(d1: D1Database, batchBytes = BACKFILL_BATCH_BYTES, cap = BLOCK_INDEX_DAY_CONTAINERS): Promise<BackfillStep & { paused?: boolean }> {
  const after = `(SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'block_index_backfill' AND value <> 'done')`;
  const [progress, budget, pages, top] = await d1.batch([
    d1.prepare(`SELECT value FROM meta WHERE key = 'block_index_backfill'`),
    d1.prepare(`SELECT value FROM meta WHERE key = ?1`).bind(BLOCK_INDEX_DAY_KEY),
    d1.prepare(
      `WITH w AS (SELECT rid, SUM(len) OVER (ORDER BY rid ROWS UNBOUNDED PRECEDING) AS run, row_number() OVER (ORDER BY rid) AS k
                  FROM (SELECT rid, COALESCE(length(CAST(content_json AS BLOB)), 0) AS len FROM pages WHERE rid > ${after} ORDER BY rid LIMIT ?2))
       SELECT p.rid, p.id, p.content_json AS json, p.content_edited_at AS ce
       FROM w CROSS JOIN pages p ON p.rid = w.rid WHERE w.k = 1 OR w.run <= ?1 ORDER BY p.rid`,
    ).bind(batchBytes, BLOCK_INDEX_PAGES),
    d1.prepare(`SELECT MAX(rid) AS top FROM pages`),
  ]);
  const state = (progress?.results[0] as { value?: string } | undefined)?.value;
  if (state === undefined || state === 'done') return { done: true, pages: 0 };
  const read = (pages?.results ?? []) as IndexRead[];
  const highest = (top?.results[0] as { top: number | null } | undefined)?.top ?? 0;
  const left = budgetLeft((budget?.results[0] as { value?: string } | undefined)?.value, cap);
  const fresh = left === cap;
  const rows: { b: string; p: string; ce: number | null }[] = [];
  let taken = 0;
  let stopped = false;
  for (const p of read) {
    const ids = bodyContainers(p) ?? [];
    // Whole pages only; a page larger than a whole day's budget still goes in alone, on a fresh day.
    if (rows.length + ids.length > left && !(fresh && rows.length === 0)) {
      stopped = true;
      break;
    }
    for (const b of ids) rows.push({ b, p: p.id, ce: p.ce });
    taken++;
  }
  const last = taken ? read[taken - 1]!.rid : null;
  if (stopped && last === null) return { done: false, pages: 0, containers: 0, paused: true };
  const done = !stopped && (last === null || last >= highest);
  const claim = rows.length ? newClaim(rows.length, cap) : null;
  const held = claim ? ` AND ${claimHeldSql('?2')}` : '';
  const stmts: D1PreparedStatement[] = claim ? [budgetClaimStmt(d1, claim)] : [];
  for (const chunk of chunks(rows.map((r) => [r.b, r] as [string, unknown]))) {
    stmts.push(
      d1.prepare(
        `INSERT INTO block_index (block_id, page_id) SELECT j.key, j.value ->> '$.p' FROM json_each(?1) j
         WHERE (SELECT content_edited_at FROM pages WHERE id = j.value ->> '$.p') IS (j.value ->> '$.ce')${held}
         ON CONFLICT (block_id) DO NOTHING`,
      ).bind(chunk, ...(claim ? [claim.nonce] : [])),
    );
  }
  stmts.push(d1.prepare(`UPDATE meta SET value = ?1 WHERE key = 'block_index_backfill' AND value <> 'done'${held}`).bind(done ? 'done' : String(last), ...(claim ? [claim.nonce] : [])));
  if (claim) stmts.push(budgetCheckStmt(d1, claim));
  const results = await d1.batch(stmts);
  // Rooms spent the budget between the read and the write: nothing was written, the next cron goes on.
  if (claim && !claimHeld(results)) return { done: false, pages: 0, containers: 0, paused: true };
  return { done, pages: taken, containers: rows.length, ...(stopped ? { paused: true } : {}) };
}

// ---------- the parent_block pass (Plan 7 Task 9c, P7-R111; review round 2) ----------
//
// Migration 0038 adds `databases.parent_block` with NULL ("not known") everywhere; a move clears it
// to NULL again (pages/write.ts). This third pass gives every database still NULL its place from its
// parent page's D1 body (`nestedOwnBlocks`): the holding block's id, or '' (at the top of the body,
// not in it, or a parent that is no page). It is driven by those rows (the partial index
// `databases_unplaced`), not by a cursor, so it also revisits databases moved or copied after a
// first run; the daily cron starts it while any is left. It shares the block_index pass's daily
// budget (P7-R98 F7) and charges it only for the rows it writes (a refund in the same batch for the
// ones a room wrote meanwhile). A row is written only while still NULL, its parent unchanged and that
// parent's body still the one read (`content_edited_at`): a room copy landing between the read and
// the write keeps its own value.

/** Databases one parent_block step looks at at most. */
export const PARENT_BLOCK_DATABASES = 200;

type Unplaced = { id: string; pk: string; parent: string | null; has_body: number };
type ParentBody = { id: string; json: string | null; ce: number | null };

/** SQL: whether a database waits for its place (one index probe). */
export const UNPLACED_SQL = `EXISTS (SELECT 1 FROM databases INDEXED BY databases_unplaced WHERE parent_block IS NULL)`;

/**
 * One parent_block step: one read batch (the day's budget, the next unplaced databases, their parent
 * pages' bodies in a window of `batchBytes`) and one write batch (the claim, the rows, the refund of
 * rows not written, the check). `placed`: rows written; `done` once none is left.
 */
export async function parentBlockStep(d1: D1Database, batchBytes = BACKFILL_BATCH_BYTES, cap = BLOCK_INDEX_DAY_CONTAINERS): Promise<{ done: boolean; placed: number; paused?: boolean }> {
  const cand = `SELECT d.page_id AS id, p.parent_kind AS pk, p.parent_id AS parent,
      EXISTS (SELECT 1 FROM pages q WHERE q.id = p.parent_id AND p.parent_kind = 'page') AS has_body
    FROM databases d INDEXED BY databases_unplaced JOIN pages p ON p.id = d.page_id
    WHERE d.parent_block IS NULL ORDER BY d.page_id LIMIT ${PARENT_BLOCK_DATABASES}`;
  const [budget, unplaced, bodies] = await d1.batch([
    d1.prepare(`SELECT value FROM meta WHERE key = ?1`).bind(BLOCK_INDEX_DAY_KEY),
    d1.prepare(cand),
    d1.prepare(
      `WITH c AS (${cand}), par AS (SELECT DISTINCT parent AS id FROM c WHERE has_body = 1),
            w AS (SELECT pp.id, SUM(COALESCE(length(CAST(pp.content_json AS BLOB)), 0)) OVER (ORDER BY pp.id ROWS UNBOUNDED PRECEDING) AS run,
                         row_number() OVER (ORDER BY pp.id) AS k FROM par JOIN pages pp ON pp.id = par.id)
       SELECT pp.id, pp.content_json AS json, pp.content_edited_at AS ce FROM w JOIN pages pp ON pp.id = w.id WHERE w.k = 1 OR w.run <= ?1`,
    ).bind(batchBytes),
  ]);
  const list = (unplaced?.results ?? []) as Unplaced[];
  if (list.length === 0) return { done: true, placed: 0 };
  const read = new Map(((bodies?.results ?? []) as ParentBody[]).map((b) => [b.id, b]));
  const placeOf = new Map<string, { block: string; ce: number | null } | null>();
  for (const b of read.values()) {
    let pairs: [string, string][] = [];
    try {
      const blocks = b.json === null ? [] : (JSON.parse(b.json) as unknown);
      if (!Array.isArray(blocks)) throw new TypeError('not blocks');
      pairs = nestedOwnBlocks(blocks as Block[]);
    } catch (e) {
      // An unreadable body: its databases are at no known block ('').
      console.warn(JSON.stringify({ event: 'PARENT_BLOCK_BODY_SKIPPED', page: b.id, reason: e instanceof Error ? e.name : typeof e }));
    }
    for (const [db, block] of pairs) placeOf.set(`${b.id}:${db}`, { block, ce: b.ce });
  }
  const left = budgetLeft((budget?.results[0] as { value?: string } | undefined)?.value, cap);
  const rows: Record<string, { v: string; p: string | null; ce: number | null; body: number }> = {};
  let n = 0;
  let stopped = false;
  for (const d of list) {
    // A parent page's body outside this step's window waits for a later step (the window always takes one).
    if (d.has_body === 1 && !read.has(d.parent!)) continue;
    if (n >= left) {
      stopped = true;
      break;
    }
    const at = d.has_body === 1 ? placeOf.get(`${d.parent}:${d.id}`) : undefined;
    rows[d.id] = { v: at?.block ?? '', p: d.parent, ce: d.has_body === 1 ? read.get(d.parent!)!.ce : null, body: d.has_body };
    n++;
  }
  if (n === 0) return { done: false, placed: 0, ...(stopped ? { paused: true } : {}) };
  const claim = newClaim(n, cap);
  const [, written, , check] = await d1.batch([
    budgetClaimStmt(d1, claim),
    d1.prepare(
      `UPDATE databases SET parent_block = j.value ->> '$.v' FROM json_each(?1) j
       WHERE databases.page_id = j.key AND databases.parent_block IS NULL
         AND (SELECT parent_id FROM pages WHERE id = j.key) IS (j.value ->> '$.p')
         AND (j.value ->> '$.body' = 0 OR (SELECT content_edited_at FROM pages WHERE id = j.value ->> '$.p') IS (j.value ->> '$.ce'))
         AND ${claimHeldSql('?2')}`,
    ).bind(JSON.stringify(rows), claim.nonce),
    budgetRefundStmt(d1, claim),
    budgetCheckStmt(d1, claim),
  ]);
  if (!claimHeld([check!])) return { done: false, placed: 0, paused: true };
  const placed = written?.meta.changes ?? 0;
  return { done: false, placed, ...(stopped ? { paused: true } : {}) };
}
