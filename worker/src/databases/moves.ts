import {
  betweenRandom,
  groupChange,
  isObj,
  isPositionKey,
  MAX_MOVES,
  MAX_POSITION_KEY,
  STATUS_GROUP_PREFIX,
  type PropertyDef,
  type RowMove,
} from '@ernation/shared';
import { rankOnPageSql, UUID } from '../acl/acl';
import { parentItemOf, type CachedRow } from './cache';
import { ok, refuse, type DbResult } from './result';
import {
  answerAcls,
  answerPeople,
  applyValues,
  catching,
  commit,
  complete,
  EDIT_CONTENT,
  knownRanks,
  present,
  read,
  reconcileSets,
  refStatements,
  refsOf,
  SchemaDraft,
  stageMirrors,
  stop,
  storedValue,
  type KnownPeople,
  type RowsCtx,
  type Txn,
} from './rows';
import type { Caller } from './stub';

// Row moves (Plan 5 Task 2, F23), inside the Workspace DO's lock: POST /api/databases/:id/rows/move.
// A move places a row after another in database order (a fractional key between that row and the
// next one) and, across board columns, writes the (sub-)grouped property through the normal value
// path (rows.ts `applyValues`: options, people the writer may name, relation targets they can see,
// relation mirrors, formulas and rollups recomputed). The call reads in one D1 batch (the database,
// every moved row with the caller's rank on it, the referenced pages and people) and writes in one
// batch guarded per row by the same rule (`edit_content`, unlocked, live, in this database). One
// refused move refuses the call: nothing is written.

/** A moved row as the read batch gives it: the caller's rank on it, and what the refusals read. */
type RowAccess = { id: string; kind: string; parent_id: string | null; trashed_at: number | null; locked: number; acl_id: string; r: number };

const groupOf = (v: unknown): RowMove['group'] => {
  if (v === undefined) return undefined;
  if (!isObj(v) || typeof v.property !== 'string') return stop(refuse(400, 'invalid_request'));
  const key = (k: unknown) => (k === null || k === undefined ? null : typeof k === 'string' ? k : stop(refuse(400, 'invalid_request')));
  return { property: v.property, from: key(v.from), to: key(v.to) };
};

/** The moves of a call: 1..MAX_MOVES, each row once. */
function movesOf(raw: unknown): RowMove[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_MOVES) return stop(refuse(400, 'invalid_request'));
  const seen = new Set<string>();
  return raw.map((m): RowMove => {
    if (!isObj(m) || typeof m.id !== 'string' || !UUID.test(m.id) || seen.has(m.id)) return stop(refuse(400, 'invalid_request'));
    seen.add(m.id);
    if (!(m.after === null || (typeof m.after === 'string' && UUID.test(m.after)))) return stop(refuse(400, 'invalid_position'));
    const group = groupOf(m.group);
    const sub = groupOf(m.sub_group);
    return { id: m.id, after: m.after as string | null, ...(group ? { group } : {}), ...(sub ? { sub_group: sub } : {}) };
  });
}

/** The group changes of a move, group first. */
const changesOf = (m: RowMove) => [m.group, m.sub_group].filter((g): g is NonNullable<RowMove['group']> => g !== undefined);

/**
 * Workspace.moveRows: `moves` on rows of database `dbId`, in order (each sees the positions the
 * ones before it gave). Answers `{ rows: RowOut[] }`, the moved rows as the caller sees them.
 */
export function moveRows(ctx: RowsCtx, by: Caller, dbId: string, raw: unknown): Promise<DbResult<string>> {
  return catching(async () => {
    if (!UUID.test(dbId)) return refuse(404, 'page_not_found');
    const moves = movesOf(raw);
    const ids = moves.map((m) => m.id);
    const cachedDb = ctx.store.get(dbId);
    const cachedRows = cachedDb ? ids.flatMap((id) => cachedDb.rows.get(id) ?? []) : [];
    // The pages the moves name (their `after` rows and the pages or people they move into) and,
    // for a relation group, the targets the moved rows hold now (those the writer cannot see stay).
    const named = new Set<string>();
    for (const m of moves) {
      if (m.after) named.add(m.after);
      for (const g of changesOf(m)) {
        if (g.to && UUID.test(g.to)) named.add(g.to);
        const prop = cachedDb?.schema.properties.find((p) => p.id === g.property);
        const row = cachedDb?.rows.get(m.id);
        if (prop?.type === 'relation' && row) for (const id of relationIds(row, prop)) named.add(id);
      }
    }
    const refIds = [...named];
    const people = cachedDb ? answerPeople(ctx.store, cachedRows, refIds) : [];
    const access = ctx.d1
      .prepare(`SELECT p.id, p.kind, p.parent_id, p.trashed_at, p.locked, p.acl_id, ${rankOnPageSql('p', '?2')} AS r FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1))`)
      .bind(JSON.stringify(ids), by.id);
    const acls = cachedDb ? answerAcls(ctx.store, cachedRows.map((row) => ({ row, schema: cachedDb.schema })), refIds, cachedDb.page.acl_id) : [];
    const r = await read(ctx, by, dbId, [dbId], [access, ...refStatements(ctx.d1, by, refIds, undefined, undefined, people)], acls);
    const dbAccess = r.access;
    if (!dbAccess || dbAccess.r <= 0 || dbAccess.trashed_at !== null) return refuse(404, 'page_not_found');
    if (dbAccess.kind !== 'database') return refuse(400, 'not_a_database');
    // Every row, then the refusal of the first that fails: unseen or elsewhere, then below edit_content, then locked.
    const rowsAccess = new Map(((r.others[0]?.results ?? []) as RowAccess[]).map((a) => [a.id, a]));
    const list = ids.map((id) => rowsAccess.get(id));
    if (list.some((a) => !a || a.r <= 0 || a.trashed_at !== null || a.kind !== 'row' || a.parent_id !== dbId)) return refuse(404, 'page_not_found');
    if (list.some((a) => a!.r < EDIT_CONTENT)) return refuse(403, 'forbidden');
    if (list.some((a) => a!.locked)) return refuse(409, 'page_locked');

    const full = await complete(ctx, r.ensured, r.comp, [dbId]);
    const db = ctx.store.get(dbId);
    if (!db) return refuse(400, 'not_a_database');
    const refs = refsOf(r.others.slice(1));
    // A cold cache did not know the moved rows' relation targets: they are read now (one more call, cold only).
    const unread = new Set<string>();
    for (const m of moves) {
      const row = db.rows.get(m.id);
      for (const g of changesOf(m)) {
        const prop = db.schema.properties.find((p) => p.id === g.property);
        if (prop?.type === 'relation' && row) for (const id of relationIds(row, prop)) if (!refs.pages.has(id)) unread.add(id);
      }
    }
    if (unread.size > 0) {
      const more = refsOf(await ctx.d1.batch(refStatements(ctx.d1, by, [...unread])));
      for (const [id, p] of more.pages) refs.pages.set(id, p);
    }

    const now = Date.now();
    const draft = new SchemaDraft(db);
    const guard = `NOT EXISTS (SELECT 1 FROM json_each(?1) m WHERE NOT EXISTS (
      SELECT 1 FROM pages g WHERE g.id = m.value AND g.kind = 'row' AND g.parent_id = ?4 AND g.trashed_at IS NULL AND g.locked = 0
        AND ${rankOnPageSql('g', '?2')} >= ${EDIT_CONTENT}))`;
    const txn: Txn = { by, now, guard, subject: JSON.stringify(ids), staged: new Map(), schemas: new Map(), uid: new Map() };
    const keys = new Map([...db.rows.values()].map((row) => [row.id, row.position]));
    for (const m of moves) {
      const row: CachedRow | undefined = txn.staged.get(m.id)?.row ?? db.rows.get(m.id);
      if (!row) return refuse(404, 'page_not_found');
      const position = positionAfter(keys, m, refs.pages);
      keys.set(m.id, position);
      // The (sub-)grouped values; a second change of the same property starts from the first's result.
      const input: Record<string, unknown> = {};
      for (const g of changesOf(m)) {
        const prop = draft.prop(g.property);
        if (!prop) return refuse(404, 'property_not_found', { property: g.property.slice(0, 200) });
        const mode = g.to?.startsWith(STATUS_GROUP_PREFIX) ? 'group' : undefined;
        const current = Object.hasOwn(input, prop.id) ? input[prop.id] : row.values[prop.id];
        const change = groupChange(prop, mode, current, g.from, g.to);
        if (!change.ok) return refuse(400, 'group_not_writable', { property: prop.name });
        input[prop.id] = change.value;
      }
      const relations: { prop: PropertyDef; before: string[]; after: string[] }[] = [];
      const applied = Object.keys(input).length ? applyValues(draft, row, input, refs, relations, storedValue) : { values: row.values, title: row.title };
      const changed = JSON.stringify(applied.values) !== JSON.stringify(row.values);
      txn.staged.set(m.id, {
        db: dbId, insert: false, values: true, title: false,
        // A move that changed no value keeps the row's edit stamps (rows.ts `commit`).
        row: { ...row, values: applied.values, position, parent_item: parentItemOf(draft.schema, applied.values), ...(changed ? { edited_at: now, edited_by: by.id, props_edited_at: now } : {}) },
      });
      if (draft.changed) txn.schemas.set(dbId, draft.schema);
      await stageMirrors(ctx, txn, m.id, relations);
    }
    const { changed, stale } = reconcileSets(ctx.store, ctx.computer, r.ensured, full);
    const out = await commit(ctx, txn, changed, stale, full);
    if (!out.ok) return out;
    const after = ids.map((id) => ctx.store.get(dbId)?.rows.get(id) ?? txn.staged.get(id)!.row);
    // The answer is masked as the caller sees it: the read batch gave the rank on every moved row's ACL.
    const known = knownRanks(r.ranks, refs);
    for (const a of list) if (!known.has(a!.acl_id)) known.set(a!.acl_id, a!.r);
    const asked: KnownPeople = { asked: [...refIds, ...people], listable: refs.users };
    const shown = await present(ctx, by, ctx.store.get(dbId) ?? db, after, { acl: db.page.acl_id, rank: dbAccess.r }, known, asked, draft.schema);
    return ok(`{"rows":[${shown.map((x) => JSON.stringify(x)).join(',')}]}`);
  });
}

/** The relation targets a row holds for `prop`. */
function relationIds(row: CachedRow, prop: PropertyDef): string[] {
  const v = row.values[prop.id];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * A key between row `m.after` (null: before every row) and the next row in database order (the
 * moved row itself left out). `after` must be another live row of this database the writer can see.
 */
function positionAfter(keys: Map<string, string>, m: RowMove, pages: ReadonlyMap<string, { r: number }>): string {
  let prev: string | null = null;
  if (m.after !== null) {
    const k = keys.get(m.after);
    if (m.after === m.id || k === undefined || (pages.get(m.after)?.r ?? 0) <= 0) return stop(refuse(400, 'invalid_position'));
    prev = k;
  }
  let next: string | null = null;
  for (const [id, k] of keys) if (id !== m.id && (prev === null || k > prev) && (next === null || k < next)) next = k;
  if ((prev !== null && prev.length > MAX_POSITION_KEY) || (next !== null && next.length > MAX_POSITION_KEY)) return stop(refuse(400, 'position_full'));
  const position = betweenRandom(prev !== null && isPositionKey(prev) ? prev : null, next !== null && isPositionKey(next) ? next : null);
  if (position.length > MAX_POSITION_KEY) return stop(refuse(400, 'position_full'));
  return position;
}
