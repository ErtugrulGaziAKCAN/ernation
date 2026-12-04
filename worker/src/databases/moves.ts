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
import { aclRankSql, rankOnPageSql, rowGrantRankSql, UUID } from '../acl/acl';
import { isRow, parentItemOf, type CachedRow } from './cache';
import { ok, refuse, type DbResult } from './result';
import {
  answerScope,
  answerPeople,
  applyValues,
  catching,
  commit,
  complete,
  EDIT_CONTENT,
  knownRanks,
  present,
  read,
  rowAclsOf,
  rowRanks,
  reconcileSets,
  refStatements,
  templateContentRefusal,
  refsOf,
  SchemaDraft,
  schemaLock,
  stageMirrors,
  stop,
  storedValue,
  type KnownPeople,
  type RowsCtx,
  type Txn,
} from './rows';
import { guardWritable } from '../import/lock';
import type { Caller } from './stub';

// Row moves (Plan 5 Task 2, F23), inside the Workspace DO's lock: POST /api/databases/:id/rows/move.
// A move places a row after another in database order (a fractional key between that row and the
// next one) and, across board columns, writes the (sub-)grouped property through the normal value
// path (rows.ts `applyValues`: options, people the writer may name, relation targets they can see,
// relation mirrors, formulas and rollups recomputed). The call reads in one D1 batch (the database,
// every moved row with the caller's rank on it, the referenced pages and people, the ranks on the
// database's row ACLs) and writes in one batch guarded by the same rule (every row `edit_content`,
// unlocked, live, in this database). One refused move refuses the call: nothing is written. Only
// what the writer can see takes part: neighbour rows for positions, and relation targets, which a
// move can neither name nor test (a hidden one is refused like an unknown page, P5-R49).

/** A moved row as the refusals read it, with the caller's rank on it. */
type RowAccess = { id: string; kind: string; parent_id: string | null; trashed_at: number | null; locked: number; acl_id: string; r: number; template?: number | null };
/**
 * The moved rows (`?1`, a JSON id list) read once (`AS MATERIALIZED`), and the caller's (?2) ACL
 * rank once per distinct (ACL, space) of them: an ACL rank depends only on those columns of a page
 * (`aclRankSql`), and a database's rows nearly always share one (P5-R49 M3). A row's own grant
 * (Plan 5b, `rowGrantRankSql`) is per row: each moved row is ranked with the higher of the two
 * (`movedBelowSql`), never its siblings with its grant. `where` narrows the rows (the write guard's
 * per-row rule).
 */
const movedSql = (where = '1') =>
  `WITH mr AS MATERIALIZED (SELECT p.id, p.kind, p.parent_id, p.trashed_at, p.locked, p.acl_id, p.space_kind, p.space_id, p.template, p.under_template FROM pages p
     WHERE p.id IN (SELECT value FROM json_each(?1)) AND ${where}),
   mt AS (SELECT t.acl_id, t.space_kind, t.space_id, ${aclRankSql('t', '?2')} AS r FROM (SELECT DISTINCT acl_id, space_kind, space_id FROM mr) t)`;

/**
 * SQL true when a moved row ranks below `min`: the higher of its tuple's ACL rank and its own grant.
 * The ACL ranks are computed once per tuple (`mt`), and only a tuple below `min` looks at its rows'
 * grants (a row without one costs its primary-key probe, no read), so a caller with the rank on the
 * database's ACL reads what it read before grants existed.
 */
const movedBelowSql = (min: number) =>
  `EXISTS (SELECT 1 FROM mt WHERE mt.r < ${min} AND EXISTS (
     SELECT 1 FROM mr WHERE mr.acl_id = mt.acl_id AND mr.space_kind = mt.space_kind AND mr.space_id IS mt.space_id
       AND ${rowGrantRankSql('mr', '?2')} < ${min}))`;

/**
 * The write guard of a move, over ?1 the moved ids, ?2 the caller, ?4 the database: every row is live,
 * unlocked, a non-template row of that database, and ranks at least edit_content (its ACL tuple's rank
 * or its own grant). Exported so a test can evaluate it without the TypeScript refusals in front.
 */
export const moveGuardSql = () => `(${movedSql("+p.kind = 'row' AND +p.parent_id = ?4 AND +p.trashed_at IS NULL AND +p.locked = 0 AND +p.template = 0")}
      SELECT (SELECT COUNT(*) FROM mr) = json_array_length(?1) AND NOT ${movedBelowSql(EDIT_CONTENT)})`;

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
    // At most one anchor (P5-R81): `after` (a row, or null for first), `before` (a row), or none (the place stays).
    if (m.after !== undefined && m.before !== undefined) return stop(refuse(400, 'invalid_request'));
    if (!(m.after === undefined || m.after === null || (typeof m.after === 'string' && UUID.test(m.after)))) return stop(refuse(400, 'invalid_position'));
    if (!(m.before === undefined || (typeof m.before === 'string' && UUID.test(m.before)))) return stop(refuse(400, 'invalid_position'));
    const group = groupOf(m.group);
    const sub = groupOf(m.sub_group);
    return {
      id: m.id,
      ...(m.after !== undefined ? { after: m.after as string | null } : {}),
      ...(m.before !== undefined ? { before: m.before as string } : {}),
      ...(group ? { group } : {}),
      ...(sub ? { sub_group: sub } : {}),
    };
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
    // The pages and people the moves move into and, for a relation group, the targets the moved rows
    // hold now (those the writer cannot see stay). `after` rows need no lookup: they must be rows of
    // this database the writer can see, which the row ranks below tell (P5-R49 M1, M3).
    const named = new Set<string>();
    for (const m of moves) {
      for (const g of changesOf(m)) {
        if (g.to && UUID.test(g.to)) named.add(g.to);
        const prop = cachedDb?.schema.properties.find((p) => p.id === g.property);
        const row = cachedDb?.rows.get(m.id);
        if (prop?.type === 'relation' && row) for (const id of relationIds(row, prop)) named.add(id);
      }
    }
    const refIds = [...named];
    const people = cachedDb ? answerPeople(ctx.store, cachedRows, refIds) : [];
    // The moved rows' columns, then the caller's rank once per distinct (ACL, space) of them (a
    // database's rows nearly always share one), not once per row (P5-R49 M3).
    const access = ctx.d1
      .prepare(
        `${movedSql()} SELECT id, kind, parent_id, trashed_at, locked, acl_id, space_kind, space_id, template, NULL AS r, ${rowGrantRankSql('mr', '?2')} AS g FROM mr
         UNION ALL SELECT NULL, NULL, NULL, NULL, NULL, acl_id, space_kind, space_id, NULL, r, NULL FROM mt`,
      )
      .bind(JSON.stringify(ids), by.id);
    // The ranks the answer needs and those of every row ACL (neighbour positions come only from rows the writer can see, M1).
    const answers = cachedDb ? answerScope(ctx.store, cachedRows.map((row) => ({ row, schema: cachedDb.schema })), refIds, cachedDb.page.acl_id) : { acls: [], dbs: [] };
    // The writer's grants in this database matter only for rows under another ACL.
    const rowAcls = cachedDb ? rowAclsOf(cachedDb) : [];
    const scope = cachedDb ? { acls: [...new Set([...answers.acls, ...rowAcls])], dbs: [...new Set([...answers.dbs, ...(rowAcls.length ? [dbId] : [])])] } : answers;
    const r = await read(ctx, by, dbId, [dbId], [access, ...refStatements(ctx.d1, by, refIds, undefined, undefined, people)], scope);
    const dbAccess = r.access;
    if (!dbAccess || dbAccess.r <= 0 || dbAccess.trashed_at !== null) return refuse(404, 'page_not_found');
    // As createRows: no row under another ACL, so the writer's grants add nothing in this database.
    if (cachedDb && rowAcls.length === 0) r.ranks.dbs.add(dbId);
    if (dbAccess.kind !== 'database') return refuse(400, 'not_a_database');
    // Rows of the open import run's database (Plan 8 F6); their per-ACL ranks are not capped.
    const imported = guardWritable(ctx.store, [dbId], ids, [dbAccess]);
    if (imported) return imported;
    // The statement's rows, then its (ACL, space) triples with their rank, joined here (a join in SQL read more).
    type Part = Omit<RowAccess, 'r' | 'id'> & { id: string | null; space_kind: string; space_id: string; r: number | null; g: number | null };
    const parts = (r.others[0]?.results ?? []) as Part[];
    const key = (x: Part) => JSON.stringify([x.acl_id, x.space_kind, x.space_id]);
    const rankOf = new Map(parts.filter((x) => x.id === null).map((x) => [key(x), x.r ?? 0]));
    // Each row: the higher of its tuple's ACL rank and its own grant (movedBelowSql's rule).
    const rowsAccess = new Map(parts.filter((x) => x.id !== null).map((x): [string, RowAccess] => [x.id!, { ...x, id: x.id!, r: Math.max(rankOf.get(key(x)) ?? 0, x.g ?? 0) }]));
    // Every row, then the refusal of the first that fails: unseen or elsewhere, then below edit_content, then locked.
    const list = ids.map((id) => rowsAccess.get(id));
    // A template is no row to move (F10): as an unknown id.
    if (list.some((a) => !a || a.r <= 0 || a.trashed_at !== null || a.kind !== 'row' || a.parent_id !== dbId || a.template)) return refuse(404, 'page_not_found');
    if (list.some((a) => a!.r < EDIT_CONTENT)) return refuse(403, 'forbidden');
    if (list.some((a) => a!.locked)) return refuse(409, 'page_locked');

    const full = await complete(ctx, r.ensured, r.comp, [dbId]);
    const db = ctx.store.get(dbId);
    if (!db) return refuse(400, 'not_a_database');
    const inTemplate = templateContentRefusal(db, Math.min(...list.map((a) => a!.r)), by);
    if (inTemplate) return inTemplate;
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
    // Every moved row live, unlocked and in this database, and the caller's rank at least
    // edit_content on each of them: the read's rule, the ACL rank once per triple (M3) and each
    // row's own grant (movedBelowSql).
    // `+` keeps the lookup on the ids: an index on parent_id or trashed_at would walk the database.
    const guard = moveGuardSql();
    // A row moved into a person's column (a board or a group by person) tells that person (F20).
    const txn: Txn = { by, now, guard, subject: JSON.stringify(ids), staged: new Map(), schemas: new Map(), uid: new Map(), assign: true };
    // Neighbours only among the rows the writer can see: a move's key never hints at a hidden row (P5-R49 M1).
    const seen = await rowRanks(ctx, by, db, r.ranks, { acl: db.page.acl_id, rank: dbAccess.r });
    // Templates are no neighbours: an anchor naming one is refused as an unknown row (F10).
    const keys = new Map([...db.rows.values()].filter((row) => isRow(row) && seen(row) > 0).map((row) => [row.id, row.position]));
    for (const m of moves) {
      const row: CachedRow | undefined = txn.staged.get(m.id)?.row ?? db.rows.get(m.id);
      if (!row) return refuse(404, 'page_not_found');
      const position = placeOf(keys, m, row);
      keys.set(m.id, position);
      // The (sub-)grouped values; a second change of the same property starts from the first's result.
      const input: Record<string, unknown> = {};
      for (const g of changesOf(m)) {
        const prop = draft.prop(g.property);
        if (!prop) return refuse(404, 'property_not_found', { property: g.property.slice(0, 200) });
        // A move within its group writes nothing (P5-R49 M2).
        if ((g.from || null) === (g.to || null)) continue;
        const mode = g.to?.startsWith(STATUS_GROUP_PREFIX) ? 'group' : undefined;
        // A relation's value as the writer sees it: a hidden target is neither moved nor nameable as
        // `to` (applyValues refuses it like an unknown page, even when the cell holds it, I1); the
        // hidden ones the cell holds stay, as applyValues keeps targets the writer did not write.
        const current = Object.hasOwn(input, prop.id)
          ? input[prop.id]
          : prop.type === 'relation'
            ? relationIds(row, prop).filter((id) => {
                const ref = refs.pages.get(id);
                return ref !== undefined && ref.r > 0 && ref.trashed_at === null;
              })
            : row.values[prop.id];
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
    const locked = schemaLock(txn, dbId, db.page.locked);
    if (locked) return locked;
    const { changed, stale } = reconcileSets(ctx.store, ctx.computer, r.ensured, full);
    const out = await commit(ctx, txn, changed, stale, full);
    if (!out.ok) return out;
    const after = ids.map((id) => ctx.store.get(dbId)?.rows.get(id) ?? txn.staged.get(id)!.row);
    // The answer is masked as the caller sees it: the read batch gave the rank on every moved row's ACL.
    // The ACL ranks the neighbour lookup found join the answer's (ACL entries only: a grant is on a page).
    const known = knownRanks(r.ranks, refs);
    const acls = new Map(known.acls);
    for (const [a, rank] of seen.acls) if (!acls.has(a)) acls.set(a, rank);
    const knownAll = { ...known, acls };
    const asked: KnownPeople = { asked: [...refIds, ...people], listable: refs.users };
    const shown = await present(ctx, by, ctx.store.get(dbId) ?? db, after, { kind: 'acl', acl: db.page.acl_id, rank: dbAccess.r }, knownAll, asked, draft.schema);
    return ok(`{"rows":[${shown.map((x) => JSON.stringify(x)).join(',')}]}`);
  });
}

/** The relation targets a row holds for `prop`. */
function relationIds(row: CachedRow, prop: PropertyDef): string[] {
  const v = row.values[prop.id];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * The moved row's new key (P5-R81): right after `after` (null: before every row), right before
 * `before`, or its own key when the move names no anchor (a drop into an empty group changes only
 * the value). The server never works out which rows are in a group: a "first in this group" drop
 * names the group's first row as the client shows it. An anchor the writer cannot see is refused
 * exactly like one that does not exist (`keys` holds only the rows they can see).
 */
function placeOf(keys: Map<string, string>, m: RowMove, row: CachedRow): string {
  if (m.before !== undefined) {
    const k = keys.get(m.before);
    if (m.before === m.id || k === undefined) return stop(refuse(400, 'invalid_position'));
    // The row just before the anchor (the moved row left out): the move goes after it.
    let prev: string | null = null;
    for (const [id, key] of keys) if (id !== m.id && key < k && (prev === null || key > keys.get(prev)!)) prev = id;
    return positionAfter(keys, { ...m, after: prev });
  }
  if (m.after === undefined) return keys.get(m.id) ?? row.position;
  return positionAfter(keys, { ...m, after: m.after });
}

/**
 * A key between row `m.after` (null: before every row) and the next row in database order (the
 * moved row itself left out). `keys` holds the live rows of this database the writer can see, so
 * `after` must be another of them, and no hidden row is ever a neighbour (P5-R49 M1).
 */
function positionAfter(keys: Map<string, string>, m: RowMove & { after: string | null }): string {
  let prev: string | null = null;
  if (m.after !== null) {
    const k = keys.get(m.after);
    if (m.after === m.id || k === undefined) return stop(refuse(400, 'invalid_position'));
    prev = k;
  }
  let next: string | null = null;
  for (const [id, k] of keys) if (id !== m.id && (prev === null || k > prev) && (next === null || k < next)) next = k;
  if ((prev !== null && prev.length > MAX_POSITION_KEY) || (next !== null && next.length > MAX_POSITION_KEY)) return stop(refuse(400, 'position_full'));
  const position = betweenRandom(prev !== null && isPositionKey(prev) ? prev : null, next !== null && isPositionKey(next) ? next : null);
  if (position.length > MAX_POSITION_KEY) return stop(refuse(400, 'position_full'));
  return position;
}
