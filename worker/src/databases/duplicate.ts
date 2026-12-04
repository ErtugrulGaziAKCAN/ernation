import { betweenRandom, isPositionKey, MAX_POSITION_KEY, type PropertyDef, type Schema } from '@ernation/shared';
import { aclRankSql, myAclsSql, pageRankInSql, rankOf, rankOnPageSql, UUID } from '../acl/acl';
import { insertChangesSql } from '../changes';
import type { Env } from '../env';
import { room } from '../rooms/page-room';
import {
  bodyFlagsStatement,
  copyFiles,
  FileCopies,
  fileRowStatements,
  filesFitSql,
  NO_SUBTREE,
  placeCopies,
  planSubtreeCopy,
  removeCopies,
  rewriteAfter,
  rewriteBefore,
  rewriteBody,
  scanMediaFiles,
  subPagesStatement,
  visibleFilesStatement,
  type DuplicateLimits,
  type DuplicateStats,
  type SubRow,
} from '../pages/duplicate';
import { isRow, parentItemOf, type CachedRow, type DbCache, type DbCacheStore, type Scope } from './cache';
import { ok, refuse, type DbResult } from './result';
import { grantRefusal, newGrantPairs, ROW_ACCESS_MAX_GRANTS, tooManyGrants, type GrantBudget } from './row-access';
import { aclRanksStatement, commit, complete, prefetchMirrors, ranksOf, read, reconcileSets, stageMirrors, templateContentRefusal, type RowsCtx, type Txn } from './rows';
import { guardWritable, importCapSql } from '../import/lock';
import type { Caller } from './stub';

// A database row's duplicate and the sub-item operations (Plan 4 Task 9; parity "Alt öğe
// işlemleri"; P4-R14). Run inside the Workspace DO:
// - `duplicateRow` (POST /api/databases/:id/rows/:rowId/duplicate, and POST /api/pages/:id/duplicate
//   of a row): the row and its sub-item subtree (rows the caller can see; one hidden is left out
//   with everything under it) are new rows of the same database right after the original, with new
//   unique ids, their values as the caller sees them (relation targets they cannot see are left
//   out), their bodies (copied D1-side, pages under them too) and their files. The copy keeps the
//   original's parent item; the copies of sub-items hang under the copies. Relations stay two-way:
//   partners list the new rows (rows.ts `stageMirrors`, the same write path as a value write).
// - `trashRow` / `restoreRow` (DELETE /api/pages/:id and POST /api/pages/:id/restore of a row):
//   a parent item goes to the trash with its sub-item descendants under one `trashed_at` stamp
//   (those the caller may trash: `edit_content`, a locked one `full`; the rest stay, with what is
//   under them); a restore brings back the rows trashed with that stamp in its sub-item subtree.
//   Pages under those rows go and come back with them. The DO then catches up (rows.ts `reconcile`,
//   in Workspace.afterBypass).

const EDIT_CONTENT = rankOf('edit_content');
const FULL = rankOf('full');
const EDIT = rankOf('edit');
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** The row ids under `rootId` in the sub-item tree of `db` (parent before child), `keep` deciding which ones (and what under them) count. */
function subItems(db: DbCache, rootId: string, keep: (r: CachedRow) => boolean): string[] {
  const kids = new Map<string, CachedRow[]>();
  for (const r of db.rows.values()) {
    // A template's parent preset makes it no sub-item (F10): it is never trashed or copied with a row.
    if (r.parent_item === null || r.template) continue;
    let l = kids.get(r.parent_item);
    if (!l) kids.set(r.parent_item, (l = []));
    l.push(r);
  }
  const out: string[] = [];
  const seen = new Set([rootId]);
  const queue = [rootId];
  while (queue.length) {
    const id = queue.shift()!;
    for (const c of (kids.get(id) ?? []).sort((a, b) => (a.position < b.position ? -1 : 1))) {
      if (seen.has(c.id) || !keep(c)) continue;
      seen.add(c.id);
      out.push(c.id);
      queue.push(c.id);
    }
  }
  return out;
}

/** `seen`: whether the caller sees the row at all (`rankOnPageSql` > 0), where `r` is a narrower rank (restoreRow: rowRightSql's). */
type Access = { id: string; kind: string; parent_id: string | null; trashed_at: number | null; locked: number; r: number; seen?: number; template?: number; import_run: string | null };

/** The caller's rank on the database a row belongs to, with its state (the row's parent). */
const dbRankStatement = (d1: D1Database, by: Caller, rowId: string) =>
  d1.prepare(
    `SELECT d.id, d.trashed_at, d.locked, d.import_run, ${rankOnPageSql('d', '?2')} AS r FROM pages d WHERE d.id = (SELECT parent_id FROM pages WHERE id = ?1 AND kind = 'row') AND d.kind = 'database'`,
  ).bind(rowId, by.id);

/**
 * See the header. `edit_content` on the database (to add rows) and `view` on the row. Answers the
 * copy's page JSON (as POST /api/pages answers) and its database.
 */
export async function duplicateRow(
  ctx: RowsCtx,
  env: Env,
  by: Caller,
  rowId: string,
  opts: { dbId?: string; limits: DuplicateLimits; stats?: DuplicateStats; budget?: GrantBudget },
): Promise<DbResult<{ page: string; db: string; incomplete: boolean; databases: string[] }>> {
  const { d1, store } = ctx;
  if (!UUID.test(rowId)) return refuse(404, 'page_not_found');
  const cached = store.findRow(rowId);
  const { access: a, others, ensured, comp } = await read(ctx, by, rowId, cached ? [cached.db.id] : [], [dbRankStatement(d1, by, rowId), d1.prepare('SELECT shard, bytes, full_bytes FROM file_shards')]);
  const access = a as Access | null;
  if (!access || access.r <= 0 || access.trashed_at !== null) return refuse(404, 'page_not_found');
  if (access.kind !== 'row' || !access.parent_id || (opts.dbId !== undefined && opts.dbId !== access.parent_id)) return refuse(404, 'page_not_found');
  const dbAccess = others[0]?.results[0] as { id: string; trashed_at: number | null; locked: number; r: number; import_run: string | null } | undefined;
  if (!dbAccess || dbAccess.trashed_at !== null) return refuse(404, 'page_not_found');
  // A row of the open import run's database, or a copy into it (Plan 8 F6).
  const locked = guardWritable(store, [access.parent_id], [rowId], [access, dbAccess]);
  if (locked) return locked;
  if (dbAccess.r < EDIT_CONTENT) return refuse(dbAccess.r > 0 ? 403 : 404, dbAccess.r > 0 ? 'forbidden' : 'page_not_found');
  const shards = (others[1]?.results ?? []) as { shard: number; bytes: number; full_bytes: number | null }[];
  const dbId = access.parent_id;
  const full = await complete(ctx, ensured, comp, [dbId]);
  const db = store.get(dbId);
  const original = db?.rows.get(rowId);
  // A template is copied by POST /api/databases/:id/templates {from} (templates.ts), never as a row.
  if (!db || !original || original.template) return refuse(404, 'page_not_found');
  const inTemplate = templateContentRefusal(db, dbAccess.r, by);
  if (inTemplate) return inTemplate;

  // The ranks on the ACLs of the rows the copy reads (theirs and their relation targets').
  const acls = new Set<string>();
  for (const r of db.rows.values()) acls.add(r.acl_id);
  for (const p of db.schema.properties) {
    if (p.type !== 'relation') continue;
    for (const r of db.rows.values()) for (const t of strings(r.values[p.id])) {
      const f = store.findRow(t);
      if (f) acls.add(f.row.acl_id);
    }
  }
  acls.delete(db.page.acl_id);
  // A row is seen through its ACL or the caller's grant on it; rows under the database's own ACL
  // (the caller's rank on it is `dbAccess.r`) need no lookup, so a database without other ACLs asks nothing.
  const asked: Scope = { acls: [...acls], dbs: [db.id] };
  const ranks = acls.size ? ranksOf(asked, (await d1.batch([aclRanksStatement(d1, by, asked.acls, asked.dbs)]))[0]) : ranksOf({ acls: [], dbs: [] }, undefined);
  ranks.acls.set(db.page.acl_id, dbAccess.r);
  const sees = (row: { id: string; acl_id: string }) => Math.max(ranks.acls.get(row.acl_id) ?? 0, ranks.grants.get(row.id) ?? 0) > 0;
  const visibleRow = (id: string) => {
    const f = store.findRow(id);
    return f !== null && sees(f.row);
  };
  const subtree = db.schema.sub_items ? subItems(db, rowId, (r) => sees(r)) : [];
  const rows = [rowId, ...subtree];
  const limits = opts.limits;
  if (rows.length > limits.maxPages) return refuse(413, 'duplicate_too_large', { max: limits.maxPages });

  // The root row's latest typing reaches D1 first; then its pages and the bodies to rewrite.
  await (await room(env, rowId)).runDue(Date.now(), { force: true });
  const [subRes, flagsRes] = await d1.batch([subPagesStatement(d1, by, rows, limits.maxPages - rows.length), bodyFlagsStatement(d1, rows)]);
  const pages = (subRes?.results ?? []) as SubRow[];
  if (rows.length + pages.length > limits.maxPages) return refuse(413, 'duplicate_too_large', { max: limits.maxPages });
  const flags = new Map(((flagsRes?.results ?? []) as { id: string; rewrite: number; refs: number; json_bytes: number; body_bytes: number }[]).map((f) => [f.id, f]));
  const bodyBytes = [...flags.values()].reduce((n, f) => n + f.body_bytes, 0) + pages.reduce((n, p) => n + p.body_bytes, 0);
  if (bodyBytes > limits.bodyBytes) return refuse(413, 'duplicate_too_large', { max: limits.maxPages });
  const map = new Map<string, string>([...rows, ...pages.map((p) => p.id)].map((id) => [id, crypto.randomUUID()]));
  // Files: icons, covers, `files` values and media blocks (P4-R73 M2), only of pages the caller may read (C2).
  const files = new FileCopies();
  for (const id of rows) {
    const r = db.rows.get(id)!;
    files.noteRef(map.get(id)!, r.icon);
    files.noteFilesValues(map.get(id)!, r.values);
  }
  for (const p of pages) {
    files.noteRef(map.get(p.id)!, p.icon);
    files.noteRef(map.get(p.id)!, p.cover);
  }
  // Sub-pages, inline databases with their rows and `databases` rows, the copied bodies' linked views (P6-R65 I5).
  // Read only when there are sub-pages or a body naming a page, a database or a file (review m1).
  const below =
    pages.length > 0 || rows.some((id) => flags.get(id)?.refs)
      ? await planSubtreeCopy(d1, by, pages, map, files, rows, !!db.page.under_template)
      : NO_SUBTREE;
  if (bodyBytes + below.linkBytes > limits.bodyBytes) return refuse(413, 'duplicate_too_large', { max: limits.maxPages });
  // Inline databases among the sub-pages that grant row access: their grants count against the person's hour (Plan 5b Task 5).
  const grantLimited = grantRefusal(opts.budget, below.pairs);
  if (grantLimited) return grantLimited;
  const rewrite = [
    ...rows.filter((id) => flags.get(id)?.rewrite).map((id) => ({ id, bytes: flags.get(id)!.json_bytes })),
    ...pages.filter((p) => p.rewrite).map((p) => ({ id: p.id, bytes: p.json_bytes })),
  ];
  // Media blocks' files found in the DO from chunked body reads (P4-R75), then the rows the caller may read, in one call.
  const named = [
    ...rows.filter((id) => flags.get(id)?.refs).map((id) => ({ id, bytes: flags.get(id)!.json_bytes })),
    ...pages.filter((p) => p.refs).map((p) => ({ id: p.id, bytes: p.json_bytes })),
  ];
  await scanMediaFiles(d1, named, limits.scanBytes, (src, page, file) => files.note(map.get(src)!, page, file));
  if (files.ids().length) files.addRows((await visibleFilesStatement(d1, by, files.ids()).all<{ id: string; page_id: string; size: number; shard: number }>()).results);

  // The new rows, right after the original, in tree order.
  const now = Date.now();
  const keys = [...db.rows.values()].filter(isRow).map((r) => r.position).sort();
  const next = keys.find((k) => k > original.position) ?? null;
  let prev: string | null = original.position;
  if ((prev && prev.length > MAX_POSITION_KEY) || (next && next.length > MAX_POSITION_KEY)) return refuse(400, 'position_full');
  const uidProp = db.schema.properties.find((p) => p.type === 'unique_id');
  let nextNum = db.next_unique_id;
  const sub = db.schema.sub_items;
  const txn: Txn = { by, now, guard: '', subject: dbId, staged: new Map(), schemas: new Map(), uid: new Map(), pages: [map.get(rowId)!] };
  let rowPairs = 0;
  const relations: { id: string; changes: { prop: PropertyDef; before: string[]; after: string[] }[] }[] = [];
  for (const id of rows) {
    const src = db.rows.get(id)!;
    const to = map.get(id)!;
    const position = betweenRandom(isPositionKey(prev) ? prev : null, isPositionKey(next) ? next : null);
    if (position.length > MAX_POSITION_KEY) return refuse(400, 'position_full');
    prev = position;
    const values = rowValues(db.schema, src.values, { root: id === rowId, sub, map, visibleRow, fileUrl: (url) => files.url(to, url) });
    const custom = src.acl_id === `c:${src.id}`;
    const row: CachedRow = {
      id: to, title: src.title, icon: files.ref(to, src.icon) ?? src.icon, position, created_at: now, created_by: by.id, edited_at: now, edited_by: by.id,
      unique_num: uidProp ? nextNum++ : null, values, computed: {}, parent_item: parentItemOf(db.schema, values),
      acl_id: custom ? `c:${to}` : db.page.acl_id, props_edited_at: now, dbv: 0,
    };
    txn.staged.set(to, { db: dbId, row, insert: true, values: true, title: true, from: id, custom });
    const changes = db.schema.properties
      .filter((p): p is PropertyDef & { type: 'relation' } => p.type === 'relation' && p.config.partner !== null)
      .map((p) => ({ prop: p as PropertyDef, before: [] as string[], after: strings(values[p.id]) }))
      .filter((c) => c.after.length > 0);
    relations.push({ id: to, changes });
    rowPairs += newGrantPairs(db.schema, values);
  }
  // One duplicate, one cap: the copied rows' people and the inline databases' pairs are summed (P5b-R39).
  if (rowPairs + below.pairs > ROW_ACCESS_MAX_GRANTS) return tooManyGrants(rowPairs + below.pairs);
  if (uidProp) txn.uid.set(dbId, nextNum);
  // Partners not cached (in the trash, purged since) are read once for all (P4-R73 I1).
  const known = await prefetchMirrors(ctx, txn, relations.flatMap((r) => r.changes.flatMap((c) => c.after)));
  for (const r of relations) if (r.changes.length) await stageMirrors(ctx, txn, r.id, r.changes, known);

  const placed = placeCopies(files.list(), shards, limits.streamedFiles);
  if (!placed) return refuse(413, 'storage_full');
  const newPages = [...map.values()];
  if ((await copyFiles(env, d1, placed, newPages)) === 'storage_full') return refuse(413, 'storage_full');

  // The copies' bodies with new block ids, in the write batch when they fit one read (P7-R93).
  const early = await rewriteBefore(
    d1,
    rewrite.map((x) => ({ ...x, to: map.get(x.id)! })),
    (to, json) => rewriteBody(json, map, (url) => files.url(to, url), below.linkMap),
    limits.readBytes,
    opts.stats,
  );
  // One write batch through the rows' write path (rows.ts commit): its guard is the caller's
  // edit_content on the database, the original still visible, and the files fitting.
  txn.guard = `EXISTS (SELECT 1 FROM pages g WHERE g.id = ?1 AND g.kind = 'database' AND g.trashed_at IS NULL AND ${rankOnPageSql('g', '?2')} >= ${EDIT_CONTENT})
    AND EXISTS (SELECT 1 FROM pages o WHERE o.id = '${rowId}' AND o.trashed_at IS NULL AND ${rankOnPageSql('o', '?2')} > 0)
    AND ${filesFitSql(placed)}`;
  const custom = Object.fromEntries([...rows.filter((id) => db.rows.get(id)!.acl_id === `c:${id}`), ...pages.filter((p) => p.perm_custom).map((p) => p.id)].map((id) => [id, map.get(id)!]));
  txn.extra = (mark) => [
    // The pages under the rows, copied D1-side after them.
    ...below.statements(mark, now),
    ...(Object.keys(custom).length
      ? [d1.prepare(`INSERT INTO acl_grants (acl_id, principal, level) SELECT 'c:' || j.value, g.principal, g.level FROM json_each(?1) j JOIN acl_grants g ON g.acl_id = 'c:' || j.key WHERE ${mark}`).bind(JSON.stringify(custom))]
      : []),
    ...fileRowStatements(d1, by, now, placed, mark),
    ...(pages.length
      ? [d1.prepare(insertChangesSql(`SELECT p.id AS page_id, 'create' AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1))`, by))
          .bind(JSON.stringify(pages.map((p) => map.get(p.id)!)), by.id, now)]
      : []),
    ...early.statements(mark),
  ];
  const { changed, stale } = reconcileSets(store, ctx.computer, ensured, full);
  let out;
  try {
    out = await commit(ctx, txn, changed, stale, full);
  } catch (e) {
    await removeCopies(env, placed.map((c) => c.shard), newPages);
    throw e;
  }
  if (!out.ok) {
    await removeCopies(env, placed.map((c) => c.shard), newPages);
    return out;
  }
  // Written: the bodies that name copied children or files follow, chunked (P4-R73 I3).
  for (const d of below.databases) store.setTargets(d.id, d.schema);
  const rewritten = await rewriteAfter(
    d1,
    early.rest,
    (to, json) => rewriteBody(json, map, (url) => files.url(to, url), below.linkMap),
    limits.readBytes,
    opts.stats,
  );
  return ok({ page: out.value.pages[0] ?? 'null', db: dbId, incomplete: !rewritten, databases: below.databases.map((d) => d.id) });
}

/**
 * A copied row's values: the sub-item parent of the copied root stays the original's (when the
 * caller sees it), a copied sub-item's points at its parent's copy; the sub-items list holds the
 * copies; any other relation keeps the targets the caller sees; files point at their copies.
 */
function rowValues(
  schema: Schema,
  values: Record<string, unknown>,
  o: { root: boolean; sub: Schema['sub_items']; map: ReadonlyMap<string, string>; visibleRow: (id: string) => boolean; fileUrl: (url: string) => string | null },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of schema.properties) {
    if (!Object.hasOwn(values, p.id)) continue;
    const v = values[p.id];
    let kept: unknown = v;
    if (p.type === 'relation') {
      const ids = strings(v);
      if (o.sub && p.id === o.sub.parent) kept = o.root ? ids.filter(o.visibleRow) : ids.flatMap((id) => o.map.get(id) ?? []);
      else if (o.sub && p.id === o.sub.children) kept = ids.flatMap((id) => o.map.get(id) ?? []);
      else kept = ids.filter(o.visibleRow);
      if ((kept as string[]).length === 0) continue;
    } else if (p.type === 'files' && Array.isArray(v)) {
      kept = v.map((f) => (f && typeof f === 'object' && typeof (f as { url?: unknown }).url === 'string' ? { ...f, url: o.fileUrl((f as { url: string }).url) ?? (f as { url: string }).url } : f));
    } else if (p.type === 'formula' || p.type === 'rollup') continue;
    out[p.id] = kept;
  }
  return out;
}

// --- sub-item trash and restore ----------------------------------------------------------------------

/**
 * The rank that may trash or restore row `r`: ACL-only under the import cap. A row grant never
 * trashes or restores a row (R10/F5, D10), and bulk trash and restore never probe `row_access` (R14/F9).
 */
const rowRightRankSql = (r: string) => importCapSql(r, aclRankSql(r, '?2'));

/** SQL true while user ?2 may trash or restore row `r`: edit_content, a locked one full (P4-R14, P4-R60 M6), a template edit (Plan 6 Task 8). */
const rowRightSql = (r: string) =>
  `(${rowRightRankSql(r)} >= ${EDIT_CONTENT} AND (${r}.locked = 0 OR ${rowRightRankSql(r)} >= ${FULL}) AND (${r}.template = 0 OR ${rowRightRankSql(r)} >= ${EDIT}))`;

/** The refusal for a row the caller may not trash or restore, from its access row. */
function rowRefusal(access: Access | null, trashed: boolean, store: DbCacheStore): DbResult<never> | null {
  if (!access || (access.seen ?? access.r) <= 0) return refuse(404, 'page_not_found');
  if (!trashed && access.trashed_at !== null) return refuse(404, 'page_not_found');
  if (access.kind !== 'row' || !access.parent_id) return refuse(400, 'not_a_row');
  const locked = guardWritable(store, [access.parent_id], [access.id], [access]);
  if (locked) return locked;
  if (access.r < EDIT_CONTENT) return refuse(403, 'forbidden');
  // A template is the database's (Plan 6 Task 8): `edit` on it to trash or restore one.
  if (access.template && access.r < EDIT) return refuse(403, 'forbidden');
  if (access.locked && access.r < FULL) return refuse(409, 'page_locked');
  return null;
}

/**
 * The access row of `rowId` for a restore: `r` is the rank rowRightSql goes by (ACL-only, capped: a
 * row grant never restores), `seen` whether the caller sees the row at all (a grant counts there).
 */
const accessStatement = (d1: D1Database, by: Caller, rowId: string) =>
  d1.prepare(`SELECT p.id, p.kind, p.parent_id, p.trashed_at, p.locked, p.template, p.import_run, ${rowRightRankSql('p')} AS r, ${rankOnPageSql('p', '?2')} > 0 AS seen FROM pages p WHERE p.id = ?1`).bind(rowId, by.id);

/** DELETE /api/pages/:id of a row (see the header). Answers `{ ok: true }`; `db`: the row's database (its sockets hear of it). */
export async function trashRow(ctx: RowsCtx, by: Caller, rowId: string): Promise<DbResult<{ db: string }>> {
  const { d1, store } = ctx;
  if (!UUID.test(rowId)) return refuse(404, 'page_not_found');
  const cached = store.findRow(rowId);
  const { access: a, ensured, comp } = await read(ctx, by, rowId, cached ? [cached.db.id] : [], []);
  const access = a as Access | null;
  const refusal = rowRefusal(access, false, store);
  if (refusal) return refusal;
  const dbId = access!.parent_id!;
  await complete(ctx, ensured, comp, [dbId]);
  const db = store.get(dbId);
  const inTemplate = templateContentRefusal(db, access!.r, by);
  if (inTemplate) return inTemplate;
  let below: string[] = [];
  if (db?.schema.sub_items) {
    const acls = [...new Set([...db.rows.values()].map((r) => r.acl_id))];
    const [rankRes, lockedRes] = await d1.batch([
      aclRanksStatement(d1, by, acls),
      d1.prepare(`SELECT id FROM pages WHERE parent_id = ?1 AND kind = 'row' AND locked = 1 AND trashed_at IS NULL`).bind(dbId),
    ]);
    // ACL-only, no grants asked (`dbs` empty): a row grant never trashes (R10/F5).
    const ranks = ranksOf({ acls, dbs: [] }, rankRes).acls;
    const locked = new Set(((lockedRes?.results ?? []) as { id: string }[]).map((r) => r.id));
    // One the caller may not trash (below edit_content, or locked below full) stays, and so does
    // everything under it in the tree (P4-R73 M3: its own restore could not reach them otherwise).
    below = subItems(db, rowId, (r) => {
      const rank = ranks.get(r.acl_id) ?? 0;
      return rank >= EDIT_CONTENT && (!locked.has(r.id) || rank >= FULL);
    });
  }
  const now = Date.now();
  const all = JSON.stringify([rowId, ...below]);
  const [first] = await d1.batch([
    d1.prepare(`UPDATE pages SET trashed_at = ?3 WHERE id = ?1 AND kind = 'row' AND trashed_at IS NULL AND ${rowRightSql('pages')}`).bind(rowId, by.id, now),
    d1.prepare(`UPDATE pages SET trashed_at = ?3 WHERE id IN (SELECT value FROM json_each(?1)) AND id <> ?4 AND kind = 'row' AND +trashed_at IS NULL AND ${rowRightSql('pages')}
      AND EXISTS (SELECT 1 FROM pages r WHERE r.id = ?4 AND r.trashed_at = ?3)`).bind(all, by.id, now, rowId),
    // Pages under the trashed rows go with them.
    d1.prepare(
      `WITH RECURSIVE sub(id) AS (
         SELECT c.id FROM pages c WHERE c.parent_id IN (SELECT value FROM json_each(?1)) AND c.parent_kind = 'page'
           AND EXISTS (SELECT 1 FROM pages t WHERE t.id = c.parent_id AND t.trashed_at = ?2)
         UNION SELECT c.id FROM pages c JOIN sub ON c.parent_id = sub.id AND c.parent_kind IN ('page', 'database'))
       UPDATE pages SET trashed_at = ?2 WHERE id IN (SELECT id FROM sub) AND +trashed_at IS NULL`,
    ).bind(all, now),
    // meta.seq stays: rows and the pages under them are not in the sidebar (P4-R83 I5).
    d1.prepare(trashChangesSql(by)).bind(all, by.id, now),
  ]);
  if ((first?.meta.changes ?? 0) === 0) return refuse(409, 'page_conflict');
  // Written: the DO recomputes what read these rows (Workspace.afterBypass; a failure there is pending, P4-R73 I2).
  return ok({ db: dbId });
}

/** Change rows for the rows ?1 trashed at ?3 and the pages under them trashed with them: 'row' for rows, 'trash' for pages. */
const trashChangesSql = (by: Caller) =>
  insertChangesSql(
    `WITH RECURSIVE sub(id) AS (
       SELECT value FROM json_each(?1)
       UNION SELECT c.id FROM pages c JOIN sub ON c.parent_id = sub.id AND c.parent_kind IN ('page', 'database') WHERE c.trashed_at = ?3)
     SELECT p.id AS page_id, CASE WHEN p.kind = 'row' THEN 'row' ELSE 'trash' END AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at
     FROM pages p WHERE p.id IN (SELECT id FROM sub) AND p.trashed_at = ?3`,
    by,
  );

/** POST /api/pages/:id/restore of a row (see the header). */
export async function restoreRow(ctx: RowsCtx, by: Caller, rowId: string): Promise<DbResult<{ db: string } | null>> {
  const { d1, store } = ctx;
  if (!UUID.test(rowId)) return refuse(404, 'page_not_found');
  // The row, the rows of its database trashed with the same stamp (with the caller's rank), its database's state.
  const [accessRes, withRes, dbRes] = await d1.batch([
    accessStatement(d1, by, rowId),
    d1.prepare(
      // ACL-only ('none'): a row grant never restores a row (Task 2), so the rank of a sub-item is its ACL's.
      `WITH v AS MATERIALIZED (${myAclsSql('?2', 'none')})
       SELECT p.id, p.props, p.locked, ${pageRankInSql('p', 'v')} AS r FROM pages p
       WHERE p.parent_id = (SELECT parent_id FROM pages WHERE id = ?1) AND p.kind = 'row' AND p.id <> ?1
         AND p.trashed_at = (SELECT trashed_at FROM pages WHERE id = ?1)`,
    ).bind(rowId, by.id),
    d1.prepare(`SELECT d.trashed_at, d.under_template, db.schema FROM pages d JOIN databases db ON db.page_id = d.id WHERE d.id = (SELECT parent_id FROM pages WHERE id = ?1)`).bind(rowId),
  ]);
  const access = (accessRes?.results[0] as Access | undefined) ?? null;
  const refusal = rowRefusal(access, true, store);
  if (refusal) return refusal;
  if (access!.trashed_at === null) return ok(null);
  const dbRow = dbRes?.results[0] as { trashed_at: number | null; under_template: number; schema: string } | undefined;
  if (!dbRow || dbRow.trashed_at !== null) return refuse(409, 'parent_trashed');
  const inTemplate = templateContentRefusal({ page: dbRow }, access!.r, by);
  if (inTemplate) return inTemplate;
  const dbId = access!.parent_id!;
  let schema: Schema | null = null;
  try {
    schema = JSON.parse(dbRow.schema) as Schema;
  } catch {
    schema = null;
  }
  // The sub-item subtree among the rows trashed with it: only those the caller may restore (and below them).
  const below: string[] = [];
  const parentProp = schema?.sub_items?.parent;
  if (parentProp) {
    const kids = new Map<string, { id: string; ok: boolean }[]>();
    for (const r of (withRes?.results ?? []) as { id: string; props: string | null; locked: number; r: number }[]) {
      let values: Record<string, unknown> = {};
      try {
        values = JSON.parse(r.props ?? '{}') as Record<string, unknown>;
      } catch {
        values = {};
      }
      const parent = strings(values[parentProp])[0];
      if (!parent) continue;
      let l = kids.get(parent);
      if (!l) kids.set(parent, (l = []));
      l.push({ id: r.id, ok: r.r >= EDIT_CONTENT && (!r.locked || r.r >= FULL) });
    }
    const queue = [rowId];
    const seen = new Set(queue);
    while (queue.length) {
      for (const c of kids.get(queue.shift()!) ?? []) {
        if (seen.has(c.id) || !c.ok) continue;
        seen.add(c.id);
        below.push(c.id);
        queue.push(c.id);
      }
    }
  }
  const stamp = access!.trashed_at;
  const all = JSON.stringify([rowId, ...below]);
  const now = Date.now();
  const [, , first] = await d1.batch([
    // Pages under the rows trashed with them come back first (the rows' stamp is still there to match).
    d1.prepare(
      `WITH RECURSIVE sub(id) AS (
         SELECT c.id FROM pages c WHERE c.parent_id IN (SELECT value FROM json_each(?1)) AND c.parent_kind = 'page' AND c.trashed_at = ?2
         UNION SELECT c.id FROM pages c JOIN sub ON c.parent_id = sub.id AND c.parent_kind IN ('page', 'database') WHERE c.trashed_at = ?2)
       UPDATE pages SET trashed_at = NULL WHERE id IN (SELECT id FROM sub) AND trashed_at = ?2
         AND EXISTS (SELECT 1 FROM pages r WHERE r.id = ?3 AND r.trashed_at = ?2 AND ${rowRightSql('r').replaceAll('?2', '?4')})`,
    ).bind(all, stamp, rowId, by.id),
    d1.prepare(`UPDATE pages SET trashed_at = NULL WHERE id IN (SELECT value FROM json_each(?1)) AND id <> ?3 AND kind = 'row' AND trashed_at = ?4 AND ${rowRightSql('pages')}
      AND EXISTS (SELECT 1 FROM pages r WHERE r.id = ?3 AND r.trashed_at = ?4 AND ${rowRightSql('r')})`).bind(all, by.id, rowId, stamp),
    // A restore moves the row's edit time, as an edit does (Notion parity, P7-R107).
    d1.prepare(`UPDATE pages SET trashed_at = NULL, edited_at = ?4, edited_by = ?2 WHERE id = ?1 AND kind = 'row' AND trashed_at = ?3 AND ${rowRightSql('pages')}
      AND EXISTS (SELECT 1 FROM pages d WHERE d.id = pages.parent_id AND d.trashed_at IS NULL)`).bind(rowId, by.id, stamp, now),
    // The rows that came back (the pages under them are not in the tree: no rows of their own).
    d1.prepare(insertChangesSql(`SELECT p.id AS page_id, 'row' AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1)) AND +p.trashed_at IS NULL`, by))
      .bind(all, by.id, now),
  ]);
  if ((first?.meta.changes ?? 0) === 0) return refuse(409, 'page_conflict');
  // Written: the DO recomputes what read these rows (Workspace.afterBypass; a failure there is pending, P4-R73 I2).
  return ok({ db: dbId });
}
