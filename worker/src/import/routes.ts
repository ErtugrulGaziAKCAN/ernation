import { blocksToSearchText, IMPORT_MAX_BATCH_BYTES, notionChildren, refIdsOf, toNotionBlock, type Block, type BlockCtx, type NotionBlock } from '@ernation/shared';
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { randomToken, sha256Hex } from '../auth/crypto';
import { errorBody, fail, jsonBody, requireJson, UUID } from '../auth/http';
import { bumpEpoch, bumpRoomsEpoch } from '../changes';
import { unwrap } from '../databases/result';
import { workspace } from '../databases/stub';
import { isZone } from '../databases/compute';
import { filePart } from '../files/multipart';
import { claimImported, cleanMime, fileName, IMPORTED_FILE_SQL, MB, storeImportFile, typeOfName, type ImportedFile } from '../files/routes';
import type { AppEnv } from '../env';
import { importUsers, parseImportUsers } from './users';
import { CRON_SUBREQUESTS } from '../cron-budget';
import { PURGE_MAX_PAGES, purgeStatements, type PurgedRow } from '../pages/write';
import { drainRoomPurges } from '../rooms/purge';
import { IMPORT_KEY_MS, IMPORT_KEY_PREFIX, importBearer, requireImportKey, requireOwnerSession, requireRunItems, type ImportCaller } from './door';

// /api/import (Plan 8 Task 1, spec §11): one import run, resumable over days and closed for good
// at cutover (P8-R3). The owner's web session opens it (with its first key), makes new keys and
// closes it; the `tools/migrate` CLI reads with an import key, only the run's own items (F7).
// Opening a run locks nothing by itself: only what the run writes (Tasks 3–4, through
// Workspace.importBatch) carries `pages.import_run` and is read-only until close (import/lock.ts).
// Every answer is `Cache-Control: no-store` (a key is a secret).

export const importRoutes = new Hono<AppEnv>();

importRoutes.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});

/**
 * `closing`: the close started and a retry finishes it (P8-R73). `discarding`/`discarded`: the owner
 * threw the open run away (Plan 8 Task 12, P8-R97); a discarded run never reopens, a new run may start.
 */
type RunRow = { id: string; state: 'open' | 'closing' | 'closed' | 'discarding' | 'discarded'; created_at: number; closed_at: number | null };

/** The import counts by item kind (import_items.kind → the key status answers). */
/** `teamspace_existing`: an ErNation teamspace the run maps (Task 3, P8-R81), counted with the teamspaces it made. */
const KINDS = {
  user: 'users', teamspace: 'teamspaces', teamspace_existing: 'teamspaces', page: 'pages', database: 'databases', row: 'rows', thread: 'threads', file: 'files',
} as const;

/** A 409 whose body carries the open run too (the Settings panel shows it). */
function openRunConflict(run: RunRow): never {
  throw new HTTPException(409, {
    res: new Response(JSON.stringify({ ...errorBody('import_open'), run: { id: run.id, state: run.state, created_at: run.created_at } }), {
      status: 409,
      headers: { 'content-type': 'application/json; charset=UTF-8' },
    }),
  });
}

/**
 * A new key for run `runId`: its secret (shown once) and the statement storing its SHA-256 while
 * the run is open and `ownerId` is still the enabled owner (checked in the same statement).
 */
async function newKey(db: D1Database, runId: string, ownerId: string, now: number) {
  const key = `${IMPORT_KEY_PREFIX}${randomToken()}`;
  const expiresAt = now + IMPORT_KEY_MS;
  const stmt = db
    .prepare(`INSERT INTO import_keys (key_hash, run_id, created_at, expires_at) SELECT ?1, ?2, ?3, ?4 WHERE ${OPEN_RUN('?2', '?5')}`)
    .bind(await sha256Hex(key), runId, now, expiresAt, ownerId);
  return { key, expiresAt, stmt };
}

/** SQL true while ?<run> is open and ?<owner> is still the enabled owner. */
const OPEN_RUN = (run: string, owner: string) =>
  `EXISTS (SELECT 1 FROM import_runs WHERE id = ${run} AND state = 'open')
   AND EXISTS (SELECT 1 FROM users WHERE id = ${owner} AND role = 'owner' AND disabled_at IS NULL)`;

/** A small JSON body (CSRF: a cross-site form cannot send application/json). */
const body = (c: Context<AppEnv>) => {
  requireJson(c);
  return jsonBody(c, 1024);
};

/**
 * POST /api/import/runs (the owner's web session): the run, opened once, and its first key (shown
 * once). An open run → 409 import_open with it; a closed one → 409 import_closed (spec §11 "bir
 * kez"). One D1 call.
 */
importRoutes.post('/runs', async (c) => {
  const me = await requireOwnerSession(c);
  await body(c);
  const db = c.env.DB;
  const id = crypto.randomUUID();
  const now = Date.now();
  const { key, expiresAt, stmt } = await newKey(db, id, me.id, now);
  const [ins, , existing] = await db.batch([
    db.prepare(
      `INSERT INTO import_runs (id, source, state, created_by, created_at)
       SELECT ?1, 'notion', 'open', ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM import_runs WHERE state <> 'discarded')
         AND EXISTS (SELECT 1 FROM users WHERE id = ?2 AND role = 'owner' AND disabled_at IS NULL)`,
    ).bind(id, me.id, now),
    stmt,
    db.prepare(`SELECT id, state, created_at, closed_at FROM import_runs WHERE id <> ?1 AND state <> 'discarded' ORDER BY created_at DESC LIMIT 1`).bind(id),
  ]);
  if (!ins?.meta.changes) {
    const run = existing?.results[0] as RunRow | undefined;
    // A closing run is still the one run: its close is finished, never a new run opened; so is one being discarded.
    if (run?.state === 'open' || run?.state === 'closing' || run?.state === 'discarding') openRunConflict(run);
    if (run?.state === 'closed') fail(409, 'import_closed');
    fail(403, 'forbidden');
  }
  return c.json({ run: { id, state: 'open', created_at: now }, key, key_expires_at: expiresAt }, 201);
});

/** The run `id` names (404 not_found when there is none), for the owner's routes. */
function runId(c: Context<AppEnv>): string {
  const id = c.req.param('id') ?? '';
  if (!UUID.test(id)) fail(404, 'not_found');
  return id;
}

/**
 * After a guarded write changed nothing: 409 import_closed for a run that is closed or closing (no
 * new key for it), 403 forbidden while the caller is no enabled owner, 404 not_found for an unknown run.
 */
async function refuseRun(db: D1Database, id: string): Promise<never> {
  const run = await db.prepare('SELECT state FROM import_runs WHERE id = ?').bind(id).first<{ state: string }>();
  if (run?.state === 'closed' || run?.state === 'closing') fail(409, 'import_closed');
  if (run?.state === 'discarded' || run?.state === 'discarding') fail(409, 'import_discarded');
  if (run) fail(403, 'forbidden');
  fail(404, 'not_found');
}

/** POST /api/import/runs/:id/keys (the owner's web session): a new key; the run's older keys are revoked. One D1 call. */
importRoutes.post('/runs/:id/keys', async (c) => {
  const me = await requireOwnerSession(c);
  await body(c);
  const id = runId(c);
  const db = c.env.DB;
  const now = Date.now();
  const { key, expiresAt, stmt } = await newKey(db, id, me.id, now);
  const [, ins] = await db.batch([
    db.prepare(`UPDATE import_keys SET revoked_at = ?1 WHERE run_id = ?2 AND revoked_at IS NULL AND ${OPEN_RUN('?2', '?3')}`).bind(now, id, me.id),
    stmt,
  ]);
  if (!ins?.meta.changes) await refuseRun(db, id);
  return c.json({ key, key_expires_at: expiresAt }, 201);
});

/**
 * GET /api/import/status (the owner's web session, or the import key: its own run): the run (null
 * before one is opened), the run's items by kind, the bytes of its files and the pages it holds
 * read-only now, and after close the relation ids it dropped (`relations_dropped`, kept on the run;
 * null before). One D1 call; rows read grow with the run's items, never with the rest.
 */
importRoutes.get('/status', async (c) => {
  let run: string | null = null;
  if (importBearer(c.req.header('authorization')) !== null) {
    run = (await requireImportKey(c)).runId;
  } else {
    await requireOwnerSession(c);
  }
  const db = c.env.DB;
  const pick = run === null ? `(SELECT id FROM import_runs ORDER BY created_at DESC LIMIT 1)` : '?1';
  const binds = run === null ? [] : [run];
  const [runRes, kinds, totals] = await db.batch([
    db.prepare(`SELECT id, state, created_at, closed_at, relations_dropped FROM import_runs WHERE id = ${pick}`).bind(...binds),
    db.prepare(`SELECT kind, COUNT(*) AS n FROM import_items WHERE run_id = ${pick} GROUP BY kind`).bind(...binds),
    db.prepare(
      `SELECT (SELECT COUNT(*) FROM pages WHERE import_run = ${pick}) AS locked,
              (SELECT COALESCE(SUM(f.size), 0) FROM import_files f
                WHERE EXISTS (SELECT 1 FROM import_items i WHERE i.target_id = f.page_id AND +i.run_id = ${pick})) AS bytes`,
    ).bind(...binds),
  ]);
  const row = (runRes?.results[0] as (RunRow & { relations_dropped: string | null }) | undefined) ?? null;
  const { relations_dropped: droppedText = null, ...found } = row ?? ({} as Partial<RunRow & { relations_dropped: string | null }>);
  const counts: Record<string, number> = Object.fromEntries(Object.values(KINDS).map((k) => [k, 0]));
  for (const r of (kinds?.results ?? []) as { kind: string; n: number }[]) {
    const k = KINDS[r.kind as keyof typeof KINDS];
    if (k) counts[k] = (counts[k] ?? 0) + r.n;
  }
  const t = totals?.results[0] as { locked: number; bytes: number } | undefined;
  // What the close dropped (relation ids that never arrived, P8-R92 F3), kept on the run (review round 2): Settings shows it.
  const relationsDropped = droppedText ? (JSON.parse(droppedText) as unknown) : null;
  return c.json({ run: row ? found : null, counts, files_bytes: t?.bytes ?? 0, locked_pages: t?.locked ?? 0, relations_dropped: relationsDropped });
});

/**
 * POST /api/import/runs/:id/close (the owner's web session), in this order (F8), each step safe to
 * run again (P8-R73): (1) one D1 batch clears `import_run` on the run's pages (about 2 rows written
 * each: the row and its index entry), revokes its keys and marks the run 'closing'; (2) the
 * Workspace DO clears the marker in its cache, tells the open tables and writes one baseline version
 * per imported database (F9; a database already at its baseline is skipped); open rooms learn at
 * their next access recheck (ROOM_RECHECK_MS); (3) one D1 batch moves the change-log epoch (every
 * client and the Web Atlas read their tree again once) and the rooms epoch (device copies and open
 * pages of the old one are refused by the rooms) and marks the run 'closed'. A step
 * that fails leaves the run 'closing' (an error answer); the owner's retry runs the steps again and
 * finishes. A closed run answers 409 import_closed. No `workspace` change row (F10).
 */
importRoutes.post('/runs/:id/close', async (c) => {
  const me = await requireOwnerSession(c);
  await body(c);
  const id = runId(c);
  const db = c.env.DB;
  const now = Date.now();
  const owner = `EXISTS (SELECT 1 FROM users WHERE id = ?2 AND role = 'owner' AND disabled_at IS NULL)`;
  const going = `EXISTS (SELECT 1 FROM import_runs WHERE id = ?1 AND state IN ('open', 'closing')) AND ${owner}`;
  const [pages, , marked] = await db.batch([
    db.prepare(`UPDATE pages SET import_run = NULL WHERE import_run = ?1 AND ${going}`).bind(id, me.id),
    db.prepare(`UPDATE import_keys SET revoked_at = ?3 WHERE run_id = ?1 AND revoked_at IS NULL AND ${going}`).bind(id, me.id, now),
    db.prepare(`UPDATE import_runs SET state = 'closing' WHERE id = ?1 AND state IN ('open', 'closing') AND ${owner}`).bind(id, me.id),
  ]);
  if (!marked?.meta.changes) await refuseRun(db, id);
  const out = await workspace(c.env).importClose(id);
  const closing = `EXISTS (SELECT 1 FROM import_runs WHERE id = ?2 AND state = 'closing')`;
  await db.batch([
    bumpEpoch(db, closing, [id]),
    // The rooms epoch (Plan 8 Task 5, P8-R86): in this batch, so a retry from 'closing' that bumped nothing
    // bumps it now and a closed run never does; a room refuses sockets of the old epoch (4410).
    bumpRoomsEpoch(db, closing, [id]),
    db.prepare(`UPDATE import_runs SET state = 'closed', closed_at = ?2 WHERE id = ?1 AND state = 'closing'`).bind(id, now),
  ]);
  return c.json({ run: { id, state: 'closed', closed_at: now }, pages: pages?.meta.changes ?? 0, ...out });
});

/** The rooms left a discard answer counts at most (`rooms_left`; `rooms_more` when more are left). */
export const DISCARD_ROOMS_COUNTED = 500;
/** Pages one discard call deletes at most (as one "Kalıcı olarak sil"). */
export const DISCARD_BATCH = PURGE_MAX_PAGES;
/**
 * The D1 rows discard calls may write and read in one UTC day (D1's free plan: 100,000 written and
 * 5,000,000 read a day, reset at 00:00 UTC; P8-R105). A call starts only while the day's tally is under
 * these, and one call writes ~20,000 rows at most (1,000 content-bearing pages), so the team keeps
 * ≥ 20,000 writes for its own work on a discard day. Past them a call answers `paused`; the next call
 * after 00:00 UTC goes on where it stopped.
 */
export const DISCARD_DAY_WRITES = 60_000;
export const DISCARD_DAY_READS = 2_500_000;
/** Where the day's tally is kept: `{ day: 'YYYY-MM-DD' (UTC), read, written }`. */
const DISCARD_DAY_KEY = 'discard_day';
/**
 * A discard call's own subrequests besides its drain (≤ 50 in all, P8-R101): the session and the run
 * batch; the purge batch and the Workspace DO's relation cleanup when it deletes pages; after the
 * drain, the count, and at the end the run's databases, the DO's `forget` and the last batch.
 */
const DISCARD_CALLS = { always: 2, purging: 2, after: 4 };

type DayTally = { day: string; read: number; written: number };
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** 00:00 UTC after `ms`: when D1's daily limits reset. */
const nextUtcMidnight = (ms: number) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
};
/** Adds a call's rows to the day's tally (a new day starts from them). */
const tallyStatement = (db: D1Database, day: string, read: number, written: number) =>
  db.prepare(
    `INSERT INTO meta (key, value) VALUES ('${DISCARD_DAY_KEY}', json_object('day', ?1, 'read', ?2, 'written', ?3))
     ON CONFLICT (key) DO UPDATE SET value = CASE WHEN json_extract(meta.value, '$.day') = ?1
       THEN json_object('day', ?1, 'read', json_extract(meta.value, '$.read') + ?2, 'written', json_extract(meta.value, '$.written') + ?3)
       ELSE excluded.value END`,
  ).bind(day, read, written);

/**
 * POST /api/import/runs/:id/discard (the owner's web session; Plan 8 Task 12, P8-R97): the open run
 * thrown away before close, for good. The first call marks the run 'discarding' (its keys revoked,
 * the start kept in `closed_at`, the stamp every page of the run is queued under). Each call then
 * deletes up to DISCARD_BATCH of the run's pages (rows first) through the trash purge's own
 * statements (`purgeStatements`, as "Kalıcı olarak sil": tombstones in `purged_rows`, files, threads,
 * links, history; the Workspace DO drops the deleted rows from other rows' relations) with their
 * import items and file records, and drains their rooms and file chunks with the subrequests left;
 * once no page is left, the rest of the queue. When both are empty, one batch deletes what is left of
 * the run's items, moves the change-log epoch and the rooms epoch and marks the run 'discarded': it
 * never reopens, a new run may start (the Notion objects are new to it). Resumable: the owner's next
 * call continues; Settings calls until `done` or `paused`. Each call adds the D1 rows it read and
 * wrote to the day's tally (`meta.discard_day`); past DISCARD_DAY_WRITES or DISCARD_DAY_READS a call
 * deletes nothing and answers `paused` with `resume_at` (00:00 UTC, P8-R105). Answers
 * `{ done, pages_left, rooms_left, rooms_more, deleted, drained }` (`run` when done). 409
 * import_closed for a closed or closing run, import_discarded for a discarded one.
 */
importRoutes.post('/runs/:id/discard', async (c) => {
  const me = await requireOwnerSession(c);
  await body(c);
  const id = runId(c);
  const db = c.env.DB;
  const now = Date.now();
  const day = utcDay(now);
  let read = 0;
  let written = 0;
  const count = (results: D1Result[]) => {
    for (const r of results) {
      read += r.meta.rows_read ?? 0;
      written += r.meta.rows_written ?? 0;
    }
    return results;
  };
  const owner = `EXISTS (SELECT 1 FROM users WHERE id = ?2 AND role = 'owner' AND disabled_at IS NULL)`;
  const going = `EXISTS (SELECT 1 FROM import_runs WHERE id = ?1 AND state IN ('open', 'discarding')) AND ${owner}`;
  const size = Math.min(DISCARD_BATCH, Number(c.env.IMPORT_DISCARD_BATCH) || DISCARD_BATCH);
  const [, marked, runRes, rowsRes, othersRes, tallyRes] = count(await db.batch([
    db.prepare(`UPDATE import_keys SET revoked_at = ?3 WHERE run_id = ?1 AND revoked_at IS NULL AND ${going}`).bind(id, me.id, now),
    db.prepare(
      `UPDATE import_runs SET state = 'discarding', closed_at = CASE WHEN state = 'discarding' THEN closed_at ELSE ?3 END
       WHERE id = ?1 AND state IN ('open', 'discarding') AND ${owner}`,
    ).bind(id, me.id, now),
    db.prepare('SELECT closed_at FROM import_runs WHERE id = ?1').bind(id),
    // Rows first: a database goes after its rows, so their relation cleanup still finds it.
    db.prepare(`SELECT id FROM pages WHERE import_run = ?1 AND kind = 'row' LIMIT ?2`).bind(id, size),
    db.prepare(`SELECT id FROM pages WHERE import_run = ?1 AND kind <> 'row' LIMIT ?2`).bind(id, size),
    db.prepare(`SELECT value FROM meta WHERE key = '${DISCARD_DAY_KEY}'`),
  ]));
  if (!marked?.meta.changes) await refuseRun(db, id);
  const stamp = (runRes?.results[0] as { closed_at: number }).closed_at;
  const stored = (tallyRes?.results[0] as { value: string } | undefined)?.value;
  const tally = stored ? (JSON.parse(stored) as DayTally) : null;
  const cap = {
    written: Number(c.env.IMPORT_DISCARD_DAY_WRITES) || DISCARD_DAY_WRITES,
    read: Number(c.env.IMPORT_DISCARD_DAY_READS) || DISCARD_DAY_READS,
  };
  const spent = tally?.day === day && (tally.written >= cap.written || tally.read >= cap.read);
  const rowIds = ((rowsRes?.results ?? []) as { id: string }[]).map((r) => r.id);
  const ids = spent ? [] : rowIds.length > 0 ? rowIds : ((othersRes?.results ?? []) as { id: string }[]).map((r) => r.id);
  const budget = CRON_SUBREQUESTS - DISCARD_CALLS.always - (ids.length > 0 ? DISCARD_CALLS.purging : 0) - DISCARD_CALLS.after;
  if (ids.length > 0) {
    const set = `SELECT p.id AS id FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1)) AND +p.import_run = ?2`;
    const results = count(await db.batch([
      // Tombstones, as "Kalıcı olarak sil" writes them (a database version restore never re-creates these
      // rows), only for rows whose database stays: the run's own databases go too, and their tombstones
      // would be written now and deleted with them (~12k rows written over a 6,000-row run).
      db.prepare(
        `INSERT OR IGNORE INTO purged_rows (row_id, database_id, purged_at)
         SELECT p.id, p.parent_id, ?3 FROM pages p WHERE p.id IN (${set}) AND p.kind = 'row' AND p.parent_id NOT IN (${set})
           AND NOT EXISTS (SELECT 1 FROM pages dp WHERE dp.id = p.parent_id AND dp.import_run = ?2)`,
      ).bind(JSON.stringify(ids), id, stamp),
      ...purgeStatements(db, set, [JSON.stringify(ids), id], stamp),
      // The pages' import items and file records go with them (spread over the calls, P8-R105: in the
      // last batch they were ~18,000 writes at once); the run's databases' items stay for `forget`.
      db.prepare(`DELETE FROM import_files WHERE page_id IN (SELECT value FROM json_each(?1)) AND NOT EXISTS (SELECT 1 FROM pages WHERE id = import_files.page_id)`).bind(JSON.stringify(ids)),
      db.prepare(
        `DELETE FROM import_items WHERE run_id = ?2 AND kind NOT IN ('database', 'data_source') AND target_id IN (SELECT value FROM json_each(?1))
           AND NOT EXISTS (SELECT 1 FROM pages WHERE id = import_items.target_id)`,
      ).bind(JSON.stringify(ids), id),
    ]));
    const rows = (results[1]?.results ?? []) as PurgedRow[];
    if (rows.length) {
      try {
        await workspace(c.env).purgedRows(rows);
      } catch (e) {
        console.error('DISCARD_RELATIONS_FAILED', e);
      }
    }
  }
  let drained = 0;
  if (!spent) {
    try {
      // With `reset`: a room still in memory ends itself, so a re-import of the same id starts afresh.
      drained = await drainRoomPurges(c.env, now, budget, stamp, { reset: true, tally: count });
    } catch (e) {
      console.error('DISCARD_DRAIN_FAILED', e);
    }
  }
  // The rooms left are counted up to DISCARD_ROOMS_COUNTED (a full count read the whole queue on every
  // call: ~450k rows over a 6,000-page discard); `deleted` and `drained` say whether the call moved on.
  // The call's rows go to the day's tally in the same batch.
  const [pagesLeft, roomsLeft] = await db.batch([
    db.prepare('SELECT COUNT(*) AS n FROM pages WHERE import_run = ?1').bind(id),
    db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM room_purge_queue WHERE queued_at = ?1 LIMIT ${DISCARD_ROOMS_COUNTED + 1})`).bind(stamp),
    tallyStatement(db, day, read, written),
  ]);
  const rooms = (roomsLeft?.results[0] as { n: number }).n;
  const left = {
    pages_left: (pagesLeft?.results[0] as { n: number }).n,
    rooms_left: Math.min(rooms, DISCARD_ROOMS_COUNTED),
    rooms_more: rooms > DISCARD_ROOMS_COUNTED,
    deleted: ids.length,
    drained,
  };
  if (spent) return c.json({ done: false, paused: true, resume_at: nextUtcMidnight(now), ...left });
  if (left.pages_left > 0 || left.rooms_left > 0) return c.json({ done: false, ...left });
  const discarding = `EXISTS (SELECT 1 FROM import_runs WHERE id = ?2 AND state = 'discarding')`;
  // The Workspace DO forgets the run's databases (deleted now), so nothing stale is served or reused.
  const dbIds = ((await db.prepare(`SELECT target_id FROM import_items WHERE run_id = ?1 AND kind IN ('database', 'data_source')`).bind(id).all<{ target_id: string }>()).results).map((r) => r.target_id);
  if (dbIds.length > 0) {
    try {
      await workspace(c.env).forget([...new Set(dbIds)]);
    } catch (e) {
      console.error('DISCARD_FORGET_FAILED', e);
    }
  }
  await db.batch([
    db.prepare(`DELETE FROM import_files WHERE page_id IN (SELECT target_id FROM import_items WHERE run_id = ?1) AND NOT EXISTS (SELECT 1 FROM pages WHERE id = import_files.page_id)`).bind(id),
    db.prepare(`DELETE FROM import_items WHERE run_id = ?1 AND EXISTS (SELECT 1 FROM import_runs WHERE id = ?1 AND state = 'discarding')`).bind(id),
    bumpEpoch(db, discarding, [id]),
    bumpRoomsEpoch(db, discarding, [id]),
    db.prepare(`UPDATE import_runs SET state = 'discarded' WHERE id = ?1 AND state = 'discarding'`).bind(id),
  ]);
  return c.json({ done: true, ...left, run: { id, state: 'discarded' } });
});

// --- the import key's reads (F7: run items only) ------------------------------------------------

/** The run of the request's import key. */
const keyRun = (c: Context<AppEnv>): Promise<ImportCaller> => requireImportKey(c);

/** At most this many items per manifest page. */
const MANIFEST_PAGE = 1000;

/**
 * GET /api/import/manifest?cursor= (import key): the run's items by Notion id, 1,000 a page, as D1
 * builds them (`{ items: [{ source_id, kind, hash, content_chars, threads, comments, files, bytes,
 * views, target_id }], next }`), run items only (F7). `views`: a database's or linked view's view count
 * (Task 11 review 13), null for the other kinds. For a page, database or row: `content_chars` is the
 * length of its body's plain text as stored (`content_text`: `blocksToSearchText`, so the verify
 * report compares the same text), `threads` and `comments` its live comment threads and comments,
 * `files` and `bytes` its files; null for the other kinds. One D1 call (besides the key's); rows read:
 * the page's items and what they count.
 */
importRoutes.get('/manifest', async (c) => {
  const { runId: run } = await keyRun(c);
  const cursor = c.req.query('cursor') ?? '';
  const paged = `CASE WHEN kind IN ('page', 'database', 'row') THEN`;
  const row = await c.env.DB.prepare(
    `WITH page AS MATERIALIZED (SELECT source_id, kind, target_id, hash FROM import_items WHERE run_id = ?1 AND source_id > ?2 ORDER BY source_id LIMIT ?3)
     SELECT json_group_array(json_object('source_id', source_id, 'kind', kind, 'hash', hash,
              'content_chars', ${paged} (SELECT length(COALESCE(content_text, '')) FROM pages WHERE id = target_id) END,
              'threads', ${paged} (SELECT COUNT(*) FROM comment_threads WHERE page_id = target_id AND deleted_at IS NULL) END,
              'comments', ${paged} (SELECT COUNT(*) FROM comments WHERE page_id = target_id AND deleted_at IS NULL) END,
              'files', ${paged} (SELECT COUNT(*) FROM files WHERE page_id = target_id) END,
              'bytes', ${paged} (SELECT COALESCE(SUM(size), 0) FROM files WHERE page_id = target_id) END,
              'views', CASE WHEN kind = 'database' THEN (SELECT json_array_length(views) FROM databases WHERE page_id = target_id)
                            WHEN kind = 'linked_view' THEN (SELECT json_array_length(views) FROM linked_views WHERE id = target_id) END,
              'target_id', target_id) ORDER BY source_id) AS items,
            CASE WHEN COUNT(*) = ?3 THEN MAX(source_id) END AS next FROM page`,
  ).bind(run, cursor, MANIFEST_PAGE).first<{ items: string; next: string | null }>();
  return c.body(`{"items":${row?.items ?? '[]'},"next":${JSON.stringify(row?.next ?? null)}}`, 200, { 'content-type': 'application/json; charset=UTF-8' });
});

/** A database of the run (F7), else 404 page_not_found. */
async function runDatabase(c: Context<AppEnv>): Promise<{ run: string; db: string }> {
  const { runId: run } = await keyRun(c);
  const dbId = c.req.param('dbId') ?? '';
  if (!UUID.test(dbId)) fail(404, 'page_not_found');
  await requireRunItems(c.env.DB, run, [dbId]);
  return { run, db: dbId };
}

/**
 * GET /api/import/values/:dbId?cursor=&at=<ms>&tz=<zone> (import key, a database of the run): its
 * rows, 200 a page, in the trash too (`Workspace.importValues`: `{ rows: [{ id, title, values,
 * computed, unique_num, created_by, created_at, edited_by, edited_at, content_chars, trashed }],
 * next }`); with `at`, volatile formulas (now() and what reads it) are computed at that time in `tz`
 * (default the workspace's) for the verify report (F31). Two D1 calls in the Worker (the key, the run item).
 */
importRoutes.get('/values/:dbId', async (c) => {
  const { run, db } = await runDatabase(c);
  const cursor = c.req.query('cursor') ?? '';
  if (cursor !== '' && !UUID.test(cursor)) fail(400, 'invalid_cursor');
  const atRaw = c.req.query('at');
  const at = atRaw === undefined ? null : /^\d{1,15}$/.test(atRaw) ? Number(atRaw) : fail(400, 'invalid_request');
  const tz = c.req.query('tz');
  if (tz !== undefined && !isZone(tz)) fail(400, 'invalid_request');
  const text = unwrap(await workspace(c.env).importValues(run, db, { cursor, at, tz: tz ?? null }));
  return c.body(text, 200, { 'content-type': 'application/json; charset=UTF-8' });
});

/**
 * POST /api/import/settle/:dbId { cursor? } (import key, a database of the run): one settle step
 * (`Workspace.importSettle`, import/settle.ts): `{ done, cursor, rows_written, steps_used, wall_ms,
 * problems }`; the CLI calls again with `cursor` until `done`.
 */
importRoutes.post('/settle/:dbId', async (c) => {
  const { run, db } = await runDatabase(c);
  requireJson(c);
  const b = await jsonBody(c, 1024);
  const cursor = b.cursor === undefined || b.cursor === null ? null : typeof b.cursor === 'string' && b.cursor.length <= 200 ? b.cursor : fail(400, 'invalid_cursor');
  const text = unwrap(await workspace(c.env).importSettle(run, db, cursor));
  return c.body(text, 200, { 'content-type': 'application/json; charset=UTF-8' });
});

/** Items one Notion-shaped read-back answers at most (a page's whole body each). */
const NOTION_READ_MAX = 25;

type NotionReadRow = {
  source_id: string; target_id: string; kind: string; title: string | null; parent_kind: string | null; parent_id: string | null; space_kind: string | null;
  space_id: string | null; content_json: string | null; created_at: number; created_by: string; edited_at: number; edited_by: string; schema: string | null;
};
type NotionTree = NotionBlock & { children?: NotionTree[] };

/**
 * POST /api/import/notion { ids } (import key; at most 25 of the run's items by Notion id): each item
 * as Notion's API would show it (P8-R103), for the verify report: `{ items: [{ source_id, id, kind,
 * title, parent: { kind, id }, blocks, schema, comments }] }`. `blocks` is the page's body as Plan
 * 7's /v1 renderer gives it (`toNotionBlock`, a table's rows through `notionChildren`), every block's
 * children nested under `children`, built from D1's copy of the body; `schema` a database's
 * properties; `comments` the live comments with their thread, block, author and text. Two D1 calls
 * besides the key's (the items with their pages, databases and comments; the referenced titles, limited to the run's own pages: a reference to any other page renders as the neutral unresolved label).
 * Bodies hold page references by id only (P5b-R45): sub-page blocks and page mentions read the run
 * page's current title from that second call.
 */
importRoutes.post('/notion', async (c) => {
  const { runId: run } = await requireImportKey(c);
  requireJson(c);
  const b = await jsonBody(c, 64 * 1024);
  const ids = Array.isArray(b.ids) && b.ids.length > 0 && b.ids.length <= NOTION_READ_MAX && b.ids.every((x) => typeof x === 'string' && UUID.test(x)) ? (b.ids as string[]) : fail(400, 'invalid_request');
  const db = c.env.DB;
  const [rows, comments] = await db.batch([
    db.prepare(
      `SELECT i.source_id, i.target_id, p.kind, p.title, p.parent_kind, p.parent_id, p.space_kind, p.space_id, p.content_json,
              p.created_at, p.created_by, p.edited_at, p.edited_by, d.schema
       FROM import_items i JOIN pages p ON p.id = i.target_id LEFT JOIN databases d ON d.page_id = p.id
       WHERE i.source_id IN (SELECT value FROM json_each(?1)) AND +i.run_id = ?2 AND i.kind IN ('page', 'database', 'row')`,
    ).bind(JSON.stringify(ids), run),
    db.prepare(
      `SELECT c.page_id, c.thread_id, c.block_id, c.author_id, c.body, c.body_text FROM comments c
       WHERE c.page_id IN (SELECT i.target_id FROM import_items i WHERE i.source_id IN (SELECT value FROM json_each(?1)) AND +i.run_id = ?2) AND c.deleted_at IS NULL
       ORDER BY c.created_at, c.id`,
    ).bind(JSON.stringify(ids), run),
  ]);
  const found = (rows?.results ?? []) as NotionReadRow[];
  if (new Set(found.map((r) => r.source_id)).size !== new Set(ids).size) fail(404, 'page_not_found');
  const origin = new URL(c.req.url).origin;
  const bodies = new Map(found.map((r) => [r.target_id, r.content_json ? (JSON.parse(r.content_json) as Block[]) : []]));
  const refIds = [...new Set([...bodies.values()].flatMap((blocks) => refIdsOf(blocks, origin)))];
  const refs = new Map<string, { title: string; kind: string; has_body: boolean }>();
  if (refIds.length > 0) {
    const r = await db.prepare(`SELECT id, title, kind, COALESCE(length(CAST(content_json AS BLOB)), 0) > 2 AS has_body FROM pages WHERE id IN (SELECT value FROM json_each(?1)) AND id IN (SELECT target_id FROM import_items WHERE +run_id = ?2 AND kind IN ('page', 'database', 'row'))`)
      .bind(JSON.stringify(refIds), run).all<{ id: string; title: string; kind: string; has_body: number }>();
    for (const x of r.results) refs.set(x.id, { title: x.title, kind: x.kind, has_body: x.has_body === 1 });
  }
  const byPage = new Map<string, Record<string, unknown>[]>();
  for (const x of (comments?.results ?? []) as { page_id: string; thread_id: string; block_id: string | null; author_id: string; body: string; body_text: string }[]) {
    let text = x.body_text;
    if (!text) {
      try {
        text = blocksToSearchText(JSON.parse(x.body) as Block[]);
      } catch {
        text = '';
      }
    }
    byPage.set(x.page_id, [...(byPage.get(x.page_id) ?? []), { thread: x.thread_id, block: x.block_id, author: x.author_id, text }]);
  }
  const items = found.map((r) => {
    const ctx: BlockCtx = {
      origin, now: Date.now(), tz: c.env.WORKSPACE_TZ ?? 'UTC', lang: 'en', dataSourceOf: (id) => id,
      visible: (id) => id === r.target_id || refs.has(id), ref: (id) => refs.get(id) ?? null,
      // A body names pages by id only (P5b-R45): a page mention reads its run page's title here.
      titleOf: (id) => refs.get(id)?.title,
      pageId: r.target_id, times: { created_at: r.created_at, edited_at: r.edited_at, created_by: r.created_by, edited_by: r.edited_by },
    };
    const tree = (list: Block[], parentId: string | null): NotionTree[] =>
      list.map((blk) => {
        const nb: NotionTree = toNotionBlock(blk, { ...ctx, parentId });
        if (nb.has_children && nb.id === blk.id) nb.children = blk.type === 'table' ? notionChildren(blk, { ...ctx, parentId }) : tree(blk.children ?? [], blk.id);
        return nb;
      });
    const parent = r.parent_kind === 'page' || r.parent_kind === 'database' ? { kind: r.parent_kind, id: r.parent_id } : { kind: r.space_kind, id: r.space_id };
    return {
      source_id: r.source_id, id: r.target_id, kind: r.kind, title: r.title ?? '', parent,
      ...(r.kind === 'database' ? { schema: r.schema ? (JSON.parse(r.schema) as unknown) : null } : { blocks: tree(bodies.get(r.target_id) ?? [], null) }),
      comments: byPage.get(r.target_id) ?? [],
    };
  });
  return c.json({ items });
});

/** The highest `max_file_mb` a workspace may set (workspace.ts): a body over it is refused before it is read. */
const MAX_FILE_LIMIT_MB = 100;
/** The envelope of a multipart upload around its file, at most. */
const ENVELOPE_BYTES = 65_536;
const SOURCE_KEY = /^[0-9a-f]{64}$/;

/**
 * POST /api/import/file?page=<id>&source_key=<64 hex> (import key; a multipart body: the field
 * `name`, the file's name, then the part `file`, its bytes; P8-R90: names travel in the body, never
 * the query string): a file of a page of the run, stored once per (page, source key)
 * (`storeImportFile`). 201 `{ file: { id, url, ref }, rows_written }`; 409 import_file_pending while
 * an upload of that (page, key) is in flight (one that died is released and started again, P8-R92); 200 with the file that (page,
 * key) already holds, its body cancelled unread; 404 page_not_found for a page that is no run item or
 * is in the trash (as /api/files); 413 file_too_large over `max_file_mb`, storage_full; 400
 * invalid_file without `Content-Length`, a name or a file part. The bytes stream, never buffered.
 */
importRoutes.post('/file', (c) => {
  // Under waitUntil from the start, as POST /api/files: a client that goes away cannot stop a rollback.
  const work = importFile(c);
  c.executionCtx.waitUntil(work.catch(() => {}));
  return work;
});

async function importFile(c: Context<AppEnv>): Promise<Response> {
  const { runId: run, ownerId } = await keyRun(c);
  const page = c.req.query('page') ?? '';
  const sourceKey = c.req.query('source_key') ?? '';
  const body = c.req.raw.body;
  const drop = async () => {
    await body?.cancel().catch(() => {});
  };
  if (!UUID.test(page)) {
    await drop();
    fail(404, 'page_not_found');
  }
  if (!SOURCE_KEY.test(sourceKey) || c.req.query('name') !== undefined) {
    await drop();
    fail(400, 'invalid_request');
  }
  const declared = c.req.header('content-length');
  if (declared === undefined || !/^\d{1,15}$/.test(declared)) {
    await drop();
    fail(400, 'invalid_file');
  }
  // One D1 call: the page is a run item (F7), what the (page, key) already holds, and the file limit.
  const [item, existing, limit] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT 1 AS here FROM import_items WHERE target_id = ?1 AND +run_id = ?2 LIMIT 1`).bind(page, run),
    c.env.DB.prepare(IMPORTED_FILE_SQL).bind(page, sourceKey),
    c.env.DB.prepare(`SELECT CAST(value AS INTEGER) AS max FROM meta WHERE key = 'max_file_mb'`),
  ]);
  if (!item!.results.length) {
    await drop();
    fail(404, 'page_not_found');
  }
  // Stored: that file, the body unread; in flight: pending; a reservation that died: released, then uploaded again (P8-R92 F2).
  const held = await claimImported(c.env, page, sourceKey, existing!.results[0] as ImportedFile | undefined);
  if (held.kind === 'stored') {
    await drop();
    return c.json({ file: { id: held.id, url: `/api/files/${page}/${held.id}`, ref: `file:${page}/${held.id}` }, rows_written: 0 }, 200);
  }
  if (held.kind === 'pending') {
    await drop();
    fail(409, 'import_file_pending');
  }
  // Over the workspace's limit by its declared size: refused unread, naming that limit (P8-R92 F10).
  const max = (limit!.results[0] as { max: number } | undefined)?.max ?? MAX_FILE_LIMIT_MB;
  if (Number(declared) > max * MB + ENVELOPE_BYTES) {
    await drop();
    fail(413, 'file_too_large', { params: { max } });
  }
  const part = await filePart(c.req.raw, Number(declared));
  if (part === null) fail(400, 'invalid_file');
  const name = fileName(part.fields.name);
  if (name === null) {
    await part.body.stream.cancel().catch(() => {});
    fail(400, 'invalid_file');
  }
  const named = part.type && part.type !== 'application/octet-stream' ? cleanMime(part.type) : null;
  const mime = named ?? typeOfName(name) ?? 'application/octet-stream';
  const out = await storeImportFile(c.env, page, sourceKey, name, part.size, part.body, { owner: ownerId, mime, run });
  return c.json({ file: out.file, rows_written: out.rows_written }, out.created ? 201 : 200);
}

/** 100 people records with names, emails and Notion's avatar URLs fit well under this. */
const MAX_USERS_BODY = 200_000;

/** POST /api/import/users (import key) {users: ImportUserIn[] (≤ 100), dry_run?}: the people map (Task 2, users.ts). */
importRoutes.post('/users', async (c) => {
  await requireImportKey(c);
  requireJson(c);
  const b = await jsonBody(c, MAX_USERS_BODY);
  const people = parseImportUsers(b.users);
  return c.json({ map: await importUsers(c.env.DB, people, b.dry_run === true) });
});

/**
 * POST /api/import/batch (import key; `Content-Type: application/x-ndjson`, at most
 * IMPORT_MAX_BATCH_BYTES by its Content-Length or as the DO reads it, else 413 import_batch_too_large): one batch of
 * import records (Task 3, import/apply.ts). The Worker only checks the key (one D1 call) and hands
 * the request body stream to `Workspace.importBatch` unread (F41: no text read, no JSON parse within
 * its 10 ms); the answer is the DO's JSON text as it is. The records' scope (F7: parents are run
 * items or the run's space roots) is the DO's check: the ids are in the body.
 */
importRoutes.post('/batch', async (c) => {
  const { runId: run } = await keyRun(c);
  if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/x-ndjson')) fail(415, 'json_required');
  // A declared size over the limit is refused here; a chunked body (no Content-Length) is counted by the DO as it reads.
  const declared = c.req.header('content-length');
  if (declared !== undefined && !(Number(declared) <= IMPORT_MAX_BATCH_BYTES)) fail(413, 'import_batch_too_large', { params: { max: IMPORT_MAX_BATCH_BYTES } });
  const body = c.req.raw.body;
  if (body === null) fail(400, 'invalid_request');
  const text = unwrap(await workspace(c.env).importBatch(run, body));
  return c.body(text, 200, { 'content-type': 'application/json; charset=UTF-8' });
});
