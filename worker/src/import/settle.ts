import type { Computed, Schema } from '@ernation/shared';
import { isRow, rowOf, type CachedRow, type PageRowOut } from '../databases/cache';
import { FORMULA_CALL_STEPS, sameComputed } from '../databases/compute';
import { ok, refuse, type DbResult } from '../databases/result';
import { complete, type RowsCtx } from '../databases/rows';

// Settle and read-back of the Notion import (Plan 8 Task 4, F16, F31, P8-R80). The import writes
// rows with `computed` NULL and no recompute (F9); settle computes their formulas and rollups row by
// row with Plan 4's engine (the Workspace DO's `Computer`, the same plans, cycles and per-run budget
// `reconcile` uses), in steps the CLI calls until `done`. Plan 4's read-time catch-up skips the open
// run's databases (P8-R80: rows.ts `reconcileSets`), so nothing computes them before settle.
//
// One step (one DO call):
// - reads the database and every database it reaches into the cache (one D1 batch when cold) and, for
//   the rows it may take, which relation ids name no page at all (one D1 read);
// - takes rows in id order after the cursor until SETTLE_STEPS formula steps were spent (the call's
//   budget: each run still gets min(100,000, what is left)), SETTLE_ROWS rows were taken, or
//   SETTLE_WALL_MS passed (Workers' clock moves only across I/O, so the step and row caps are what
//   bound its CPU);
// - a row whose formula the call's budget cut is not stored: the next step starts with it (never
//   stored as too_complex); a run that used its own 100,000 steps is genuinely too_complex: stored
//   and listed;
// - a relation id whose page does not exist (not even in the trash) leaves the stored value and is
//   listed (`relation_target_missing`); rollups count without it;
// - writes, in one D1 batch, `computed` (and the cleaned relation values) of the rows whose values
//   differ from D1's, only while the row is the run's and the run is open; the DO's cache takes them
//   in place.
// A pass over every row is followed by another (at most SETTLE_PASSES) when a row's values changed
// and the database's formulas read computed values of its own rows (a self relation), so a value that
// read a row computed later in the pass is caught up. At the end of the last pass, when nothing wrote
// the database meanwhile, `databases.synced` records that its computed values reflect its rows and
// the databases it reads: the catch-up after close finds nothing to do. Settling again changes and
// writes nothing. Resumable and retry-safe: the cursor names the pass and the last row done, and a
// repeated step recomputes and writes only differences.

/** Formula steps one settle step may spend (F16): a third of FORMULA_CALL_STEPS, about 2.5 s at worst. */
export const SETTLE_STEPS = 5_000_000;
/** Wall time after which a step stops between rows (F16). */
export const SETTLE_WALL_MS = 2_000;
/** Rows one step takes at most (bounds its D1 write and its CPU besides formula steps: rollups, relations). */
export const SETTLE_ROWS = 1_000;
/** Passes over a database at most (a value reading rows computed after it). */
export const SETTLE_PASSES = 3;
/** Rows one values page holds. */
export const VALUES_PAGE = 200;

export type SettleProblem = { row: string; property: string; code: 'relation_target_missing' | 'too_complex' };
export type SettleAnswer = { done: boolean; cursor: string | null; rows_written: number; steps_used: number; wall_ms: number; problems: SettleProblem[] };

/** A step's position: the database version when the pass started, the pass, whether it changed a row yet, the last row done. */
type Cursor = { version: number; pass: number; changed: boolean; last: string };

const CURSOR = /^s1\.(\d{1,12})\.(\d)\.([01])\.([0-9a-f-]{0,36})$/;
const cursorText = (c: Cursor) => `s1.${c.version}.${c.pass}.${c.changed ? 1 : 0}.${c.last}`;
function parseCursor(text: string | null): Cursor | null | 'bad' {
  if (text === null || text === '') return null;
  const m = CURSOR.exec(text);
  return m ? { version: Number(m[1]), pass: Number(m[2]), changed: m[3] === '1', last: m[4]! } : 'bad';
}

/** Parameters of at most ~900 KB (D1: 2 MB a bound value). */
function parts(list: unknown[]): string[] {
  const out: string[] = [];
  let part: string[] = [];
  let size = 2;
  for (const x of list) {
    const text = JSON.stringify(x);
    if (part.length > 0 && size + text.length * 3 > 900_000) {
      out.push(`[${part.join(',')}]`);
      part = [];
      size = 2;
    }
    part.push(text);
    size += text.length * 3 + 1;
  }
  if (part.length > 0) out.push(`[${part.join(',')}]`);
  return out;
}

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/**
 * One settle step of database `dbId` of run `run` (inside the Workspace DO's lock). `opts.steps`,
 * `opts.rows`: the caps (tests lower them); `opts.started`: when the call began.
 */
export async function settleStep(
  ctx: RowsCtx,
  run: string,
  dbId: string,
  cursorText0: string | null,
  opts: { steps: number; rows: number; started: number },
): Promise<DbResult<string>> {
  const { store, computer, d1 } = ctx;
  const parsed = parseCursor(cursorText0);
  if (parsed === 'bad') return refuse(400, 'invalid_cursor');
  if (!store.hasEdges()) store.setEdges((await store.edgesStatement(d1).all()).results as { src: string; type: string; dst: string | null }[]);
  await complete(ctx, { changed: new Map(), fresh: new Set() }, new Set(), [dbId]);
  const db = store.get(dbId);
  if (!db || db.page.import_run !== run) return refuse(404, 'page_not_found');
  computer.beginCall(opts.steps);
  const cursor: Cursor = parsed ?? { version: db.version, pass: 0, changed: false, last: '' };
  const rows = [...db.rows.values()].filter(isRow).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const from = cursor.last === '' ? 0 : rows.findIndex((r) => r.id > cursor.last);
  const slice = from < 0 ? [] : rows.slice(from, from + opts.rows);

  // Relation ids that name no row of their target: asked once whether a page with that id exists at all.
  const relations = db.schema.properties.filter((p): p is Extract<Schema['properties'][number], { type: 'relation' }> => p.type === 'relation');
  const unknown = new Set<string>();
  for (const r of slice) {
    for (const p of relations) {
      const target = store.get(p.config.target);
      for (const id of ids(r.values[p.id])) if (!target?.rows.has(id)) unknown.add(id);
    }
  }
  const missing = new Set<string>();
  if (unknown.size > 0) {
    const found = await d1.prepare('SELECT id FROM pages WHERE id IN (SELECT value FROM json_each(?1))').bind(JSON.stringify([...unknown])).all<{ id: string }>();
    const there = new Set(found.results.map((x) => x.id));
    for (const id of unknown) if (!there.has(id)) missing.add(id);
  }

  const problems: SettleProblem[] = [];
  const writes: { id: string; c: Record<string, Computed>; p?: Record<string, unknown> }[] = [];
  const now = Date.now();
  let last = cursor.last;
  let changed = cursor.changed;
  let taken = 0;
  let stopped = false;
  /** Steps spent before a budget reset (the first row's second try). */
  let before = 0;
  for (const row of slice) {
    let values = row.values;
    for (const p of relations) {
      const list = ids(row.values[p.id]);
      const kept = list.filter((id) => !missing.has(id));
      if (kept.length === list.length) continue;
      if (values === row.values) values = { ...row.values };
      if (kept.length > 0) values[p.id] = kept;
      else delete values[p.id];
      problems.push({ row: row.id, property: p.id, code: 'relation_target_missing' });
    }
    const subject: CachedRow = values === row.values ? row : { ...row, values };
    const cut = new Set<string>();
    let out = computer.evaluate(dbId, subject, { now, tz: computer.tz, cut });
    // A row that alone needs more than a step's budget (many heavy formulas): once with a whole DO
    // call's budget (FORMULA_CALL_STEPS), so settle always moves on.
    const alone = cut.size > 0 && taken === 0;
    if (alone) {
      before += computer.callSpent;
      computer.beginCall(FORMULA_CALL_STEPS);
      cut.clear();
      out = computer.evaluate(dbId, subject, { now, tz: computer.tz, cut });
    }
    // The call's budget ran out inside this row: the next step computes it (never stored too_complex).
    if (cut.size > 0 && taken > 0) {
      problems.splice(problems.length - problems.filter((x) => x.row === row.id).length);
      stopped = true;
      break;
    }
    for (const [prop, v] of Object.entries(out.computed)) if (v.t === 'error' && v.code === 'too_complex') problems.push({ row: row.id, property: prop, code: 'too_complex' });
    if (values !== row.values || !sameComputed(out.computed, store.storedComputed(row))) {
      writes.push({ id: row.id, c: out.computed, ...(values !== row.values ? { p: values } : {}) });
      changed = true;
    }
    store.setRow(db, { ...subject, computed: out.computed });
    last = row.id;
    taken++;
    if (alone || Date.now() - opts.started > SETTLE_WALL_MS) {
      stopped = true;
      break;
    }
  }
  const passEnded = from < 0 || from + taken >= rows.length;
  // Cleaned relation values move the database's version once (the rows take it as `dbv`, so the 0018
  // trigger stays off and readers see the change); the pass's start version follows this own write.
  const cleaned = writes.filter((w) => w.p !== undefined);
  const version = db.version + (cleaned.length > 0 ? 1 : 0);
  const startVersion = cursor.version === db.version ? version : cursor.version;
  let next: Cursor | null = !passEnded ? { ...cursor, version: startVersion, changed, last } : null;
  // Another pass when this one changed values and the database reads its own rows' computed values.
  if (next === null && changed && cursor.pass + 1 < SETTLE_PASSES && computer.readsOwnRows(dbId)) next = { version, pass: cursor.pass + 1, changed: false, last: '' };

  const OPEN = `pages.import_run = ?3 AND EXISTS (SELECT 1 FROM import_runs WHERE id = ?3 AND state = 'open')`;
  const stmts: D1PreparedStatement[] = [];
  if (cleaned.length > 0) {
    stmts.push(
      d1.prepare(`UPDATE databases SET version = version + 1 WHERE page_id = ?1 AND EXISTS (SELECT 1 FROM pages WHERE id = ?1 AND import_run = ?2)
        AND EXISTS (SELECT 1 FROM import_runs WHERE id = ?2 AND state = 'open')`).bind(dbId, run),
    );
    for (const part of parts(cleaned)) {
      stmts.push(
        d1.prepare(
          `UPDATE pages SET computed = json(j.value -> '$.c'), props = json(j.value -> '$.p'), dbv = (SELECT version FROM databases WHERE page_id = ?2)
           FROM json_each(?1) j WHERE pages.id = (j.value ->> '$.id') AND +pages.parent_id = ?2 AND +pages.kind = 'row' AND ${OPEN}`,
        ).bind(part, dbId, run),
      );
    }
  }
  // Computed values only: `computed` is no column of the rows' version trigger, so no version moves.
  for (const part of parts(writes.filter((w) => w.p === undefined))) {
    stmts.push(
      d1.prepare(
        `UPDATE pages SET computed = json(j.value -> '$.c') FROM json_each(?1) j
         WHERE pages.id = (j.value ->> '$.id') AND +pages.parent_id = ?2 AND +pages.kind = 'row' AND ${OPEN} AND pages.computed IS NOT json(j.value -> '$.c')`,
      ).bind(part, dbId, run),
    );
  }
  // Done, and nothing else wrote the database since the pass began: its computed values reflect its rows and what it reads.
  const targets = Object.fromEntries([...store.forward(dbId)].map((t) => [t, store.get(t)?.version ?? 0]));
  const synced = next === null && version === startVersion;
  const already = db.synced.self === version && JSON.stringify(db.synced.targets) === JSON.stringify(targets);
  if (synced && !already) {
    stmts.push(
      d1.prepare(`UPDATE databases SET synced = json_set(COALESCE(synced, '{}'), '$.self', ?2, '$.targets', json(?3)) WHERE page_id = ?1 AND version = ?2
        AND EXISTS (SELECT 1 FROM pages WHERE id = ?1 AND import_run = ?4)`).bind(dbId, version, JSON.stringify(targets), run),
    );
  }
  let written = 0;
  if (stmts.length > 0) {
    try {
      for (const r of await d1.batch(stmts)) written += r.meta.rows_written ?? 0;
    } catch (e) {
      // The cache took values D1 does not hold: it reads the database again next time.
      store.evict(dbId);
      throw e;
    }
  }
  if (cleaned.length > 0) {
    db.version = version;
    for (const w of cleaned) {
      const r = db.rows.get(w.id);
      if (r) store.setRow(db, { ...r, dbv: version });
    }
  }
  if (synced) db.synced = { self: version, targets };
  const answer: SettleAnswer = {
    done: next === null, cursor: next === null ? null : cursorText(next), rows_written: written, steps_used: before + computer.callSpent, wall_ms: Date.now() - opts.started, problems,
  };
  return ok(JSON.stringify(answer));
}

/**
 * One page of database `dbId`'s rows for the verify report (F31), live and in the trash, by id after
 * `cursor`: their stored values and computed values, numbers, authors, times, body length
 * (`content_chars`: the characters of `content_text`) and trash state. With `at`, volatile formulas
 * (now() and what reads it) are computed at `at` in `tz` (the workspace's by default) from the cache
 * (read in when cold, without a catch-up: P8-R80). One D1 read, plus the cache's when `at` is given.
 */
export async function valuesPage(ctx: RowsCtx, dbId: string, opts: { cursor: string; at: number | null; tz: string | null }): Promise<DbResult<string>> {
  const { store, computer, d1 } = ctx;
  const found = await d1.prepare(
    `SELECT id, title, icon, cover, position, created_at, created_by, edited_at, edited_by, unique_num, props, computed, acl_id, props_edited_at, trashed_at, dbv,
            length(COALESCE(content_text, '')) AS chars
     FROM pages WHERE parent_id = ?1 AND kind = 'row' AND id > ?2 ORDER BY id LIMIT ?3`,
  ).bind(dbId, opts.cursor, VALUES_PAGE + 1).all<PageRowOut & { chars: number }>();
  const list = found.results.slice(0, VALUES_PAGE);
  const more = found.results.length > VALUES_PAGE;
  let volatile = new Set<string>();
  if (opts.at !== null && list.length > 0) {
    if (!store.hasEdges()) store.setEdges((await store.edgesStatement(d1).all()).results as { src: string; type: string; dst: string | null }[]);
    await complete(ctx, { changed: new Map(), fresh: new Set() }, new Set(), [dbId]);
    if (store.get(dbId)) volatile = computer.volatileProps(dbId);
  }
  const db = store.get(dbId);
  const rows = list.map((r) => {
    const values = r.props ? (JSON.parse(r.props) as Record<string, unknown>) : {};
    let computed = r.computed ? (JSON.parse(r.computed) as Record<string, Computed>) : {};
    if (volatile.size > 0 && db) {
      const cached = store.findRow(r.id)?.row ?? rowOf(r, db.schema);
      computed = { ...computed, ...computer.evaluate(dbId, cached, { now: opts.at!, tz: opts.tz ?? computer.tz, only: volatile }).computed };
    }
    return {
      id: r.id, title: r.title, values, computed, unique_num: r.unique_num, created_by: r.created_by, created_at: r.created_at, edited_by: r.edited_by,
      edited_at: r.edited_at, content_chars: r.chars, trashed: r.trashed_at !== null,
    };
  });
  return ok(JSON.stringify({ rows, next: more ? list[list.length - 1]!.id : null }));
}
