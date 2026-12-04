import {
  betweenRandom,
  isObj,
  isPositionKey,
  MAX_POSITION_KEY,
  normalizeTemplateValue,
  randomId,
  resolveTemplateValues,
  usableTemplateValues,
  TEMPLATE_MAX,
  TEMPLATE_MAX_SUBPAGES,
  type Block,
  type PropertyDef,
} from '@ernation/shared';
import { rankOf, rankOnPageSql, UUID } from '../acl/acl';
import { insertChangesSql } from '../changes';
import type { Env } from '../env';
import {
  bodyFlagsStatement,
  copyFiles,
  planSubtreeCopy,
  FileCopies,
  fileRowStatements,
  filesFitSql,
  placeCopies,
  removeCopies,
  linkBlockStatement,
  rewriteAfter,
  rewriteBefore,
  rewriteBody,
  scanMediaFiles,
  templatePagesStatement,
  visibleFilesStatement,
  type DuplicateLimits,
  type DuplicateStats,
  type SubRow,
} from '../pages/duplicate';
import { room, roomStub } from '../rooms/page-room';
import { isRow, type CachedRow, type DbCache } from './cache';
import { isZone } from './compute';
import { ok, refuse, type DbResult } from './result';
import { GRANT_ROWS_PER_PAIR, ROW_ACCESS_MAX_GRANTS, tooManyGrants } from './row-access';
import {
  applyValues,
  catching,
  commit,
  complete,
  createRows,
  EDIT_CONTENT,
  knownRanks,
  present,
  prefetchMirrors,
  ranksOf,
  read,
  reconcileSets,
  refStatements,
  refsOf,
  SchemaDraft,
  hiddenPlan,
  schemaLock,
  seenPages,
  stageMirrors,
  stop,
  type Refs,
  type RowsCtx,
  type Txn,
  type Vouch,
} from './rows';
import { guardWritable } from '../import/lock';
import type { Caller } from './stub';

// Database templates (Plan 6 Task 8, parity §2.15; spec §4), inside the Workspace DO's lock. A
// template is a row page of its database with `pages.template = 1`: its title, icon, cover, values,
// body and sub-pages are what a row made from it starts with. The DO keeps it in its cache as a row
// with `template: true`, and every row consumer leaves it out (F10): queries, relations, rollups,
// unique ids, versions, moves, searches. Its values may hold tokens (shared `TEMPLATE_ME`,
// `TEMPLATE_TODAY`, `TEMPLATE_NOW`), resolved for the person who uses it, in their zone.
//
// - Using one (`createFromTemplate`, "Yeni" and every "+") is a row create (rows.ts `createRows`):
//   unique id, status defaults, mirrored relations, computed values, in one write batch. Its body is
//   copied D1-side. When it has sub-pages or files, those are copied as a row's duplicate copies
//   them, in the same batch, and the use counts as one duplicate (F12); else it counts as none.
// - Templates follow their database's sharing (F43): `edit` on the database makes, changes,
//   duplicates and deletes them; `edit_content` uses them.
// - Writes need the web session (F26): the Worker refuses an access token before it calls here.

const EDIT = rankOf('edit');
const VIEW = rankOf('view');

/** A database's live templates in their order. */
export function templatesOf(db: DbCache): CachedRow[] {
  return [...db.rows.values()].filter((r) => !isRow(r)).sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : 1));
}

/** Template `id` of `db` when it is live, else null. */
function liveTemplate(db: DbCache, id: unknown): CachedRow | null {
  const r = typeof id === 'string' ? db.rows.get(id) : undefined;
  return r && !isRow(r) ? r : null;
}

/** The template "Yeni" uses in view `viewId`: the view's own default, else the database's; a trashed or missing one counts as none. */
export function defaultTemplate(db: DbCache, viewId?: string): CachedRow | null {
  const view = viewId === undefined ? undefined : db.views.find((v) => v.id === viewId);
  return liveTemplate(db, view?.default_template) ?? liveTemplate(db, db.default_template);
}

/** A template as GET …/templates lists it. */
const templateOut = (r: CachedRow) => ({ id: r.id, title: r.title, icon: r.icon, position: r.position });

/** The database's access and its cached copy (one read batch; `min`: the rank needed, below it 403, invisible 404). */
async function databaseFor(ctx: RowsCtx, by: Caller, dbId: string, min: number) {
  if (!UUID.test(dbId)) return stop(refuse(404, 'page_not_found'));
  const { access, ensured, comp } = await read(ctx, by, dbId, [dbId], []);
  if (!access || access.r <= 0 || access.trashed_at !== null) return stop(refuse(404, 'page_not_found'));
  if (access.kind !== 'database') return stop(refuse(400, 'not_a_database'));
  // A write on a database of the open import run (Plan 8 F6); listing its templates is a read.
  if (min > VIEW) {
    const locked = guardWritable(ctx.store, [dbId], [], [access]);
    if (locked) return stop(locked as ReturnType<typeof refuse>);
  }
  if (access.r < min) return stop(refuse(403, 'forbidden'));
  const full = await complete(ctx, ensured, comp, [dbId]);
  const db = ctx.store.get(dbId);
  if (!db) return stop(refuse(400, 'not_a_database'));
  return { access, ensured, full, db };
}

/** GET /api/databases/:id/templates (`view`): `{ templates: [{ id, title, icon, position }], default_template }`. */
export function listTemplates(ctx: RowsCtx, by: Caller, dbId: string): Promise<DbResult<string>> {
  return catching(async () => {
    const { db } = await databaseFor(ctx, by, dbId, VIEW);
    return ok(JSON.stringify({ templates: templatesOf(db).map(templateOut), default_template: liveTemplate(db, db.default_template)?.id ?? null }));
  });
}

// --- copies of a template ---------------------------------------------------------------------------

/**
 * What copying template `tpl` onto page `to` (a new row, a new template, or an empty row the
 * template is applied to) takes: its values, icon and cover with file addresses pointing at the
 * copies, and when it has sub-pages, files or linked views (`heavy`), the files already copied to
 * the Files objects, the batch's statements and guard for its sub-pages (inline databases with
 * their `databases` row and views, P6-R65 I5), linked views and file rows, then `finish` (the copied
 * bodies follow, P4-R73 I3) or `abort` (the copies made are deleted). `counted`: the use is one
 * duplicate (F12): it copies sub-pages or files other than the template's own icon and cover
 * (two small files every row of an image-cover template would otherwise count for, review M7).
 */
type CopyPlan = {
  heavy: boolean;
  counted: boolean;
  values: Record<string, unknown>;
  icon: string | null;
  cover: string | null;
  /** Page id map: the template → `to`, its sub-pages → their copies. */
  map: Map<string, string>;
  files: FileCopies;
  /** Inline databases copied with the sub-pages (the DO computes their formulas after the write). */
  databases: string[];
  linkMap: Map<string, string>;
  extra?: (mark: string) => D1PreparedStatement[];
  guard?: string;
  finish(): Promise<boolean>;
  abort(): Promise<void>;
};

type CopyOpts = {
  limits: DuplicateLimits;
  stats?: DuplicateStats;
  /** The duplicate budget's refusal for the person (asked only when the copy counts). */
  budget(extraRows?: number): DbResult<never> | null;
  /** The template's own body is rewritten into `to` after the write (a new page); false when the caller writes it (an applied template). */
  rewriteRoot: boolean;
  /** `to` is a template or under one: the copied sub-pages are template content (P6-R68 `under_template`). */
  under: boolean;
};

const FILE_REF = /^file:[0-9a-f-]{36}\/([0-9a-f-]{36})$/;

async function planCopy(ctx: RowsCtx, env: Env, by: Caller, tpl: CachedRow, to: string, opts: CopyOpts): Promise<CopyPlan> {
  const { d1 } = ctx;
  const limits = opts.limits;
  // The template's latest typing reaches D1 before its body is read or copied (one room call).
  await (await room(env, tpl.id)).runDue(Date.now(), { force: true });
  const [hasRes, flagsRes, shardsRes] = await d1.batch([
    // Whether it has any live sub-page: only then are they read, each with the caller's rank on it.
    d1.prepare(`SELECT EXISTS (SELECT 1 FROM pages WHERE parent_id = ?1 AND parent_kind = 'page' AND trashed_at IS NULL) AS n`).bind(tpl.id),
    bodyFlagsStatement(d1, [tpl.id]),
    d1.prepare('SELECT shard, bytes, full_bytes FROM file_shards'),
  ]);
  const hasSub = (hasRes?.results[0] as { n: number } | undefined)?.n === 1;
  const pages = hasSub ? ((await templatePagesStatement(d1, by, tpl.id, TEMPLATE_MAX_SUBPAGES).all()).results as SubRow[]) : [];
  if (pages.length > TEMPLATE_MAX_SUBPAGES) return stop(refuse(413, 'template_too_large', { max: TEMPLATE_MAX_SUBPAGES }));
  const flags = (flagsRes?.results[0] as { rewrite: number; refs: number; json_bytes: number; body_bytes: number } | undefined) ?? { rewrite: 0, refs: 0, json_bytes: 0, body_bytes: 0 };
  const map = new Map<string, string>([[tpl.id, to], ...pages.map((p) => [p.id, crypto.randomUUID()] as const)]);
  const files = new FileCopies();
  files.noteRef(to, tpl.icon);
  files.noteRef(to, tpl.cover ?? null);
  files.noteFilesValues(to, tpl.values);
  for (const p of pages) {
    files.noteRef(map.get(p.id)!, p.icon);
    files.noteRef(map.get(p.id)!, p.cover);
  }
  // Sub-pages, inline databases and linked views (P6-R65 I5): read only when the template has
  // sub-pages or a body that names a page, a database or a file (`refs`).
  const below = pages.length > 0 || flags.refs ? await planSubtreeCopy(d1, by, pages, map, files, [tpl.id], opts.under) : null;
  const rewrite = [
    ...(flags.rewrite ? [{ id: tpl.id, bytes: flags.json_bytes }] : []),
    ...pages.filter((p) => p.rewrite).map((p) => ({ id: p.id, bytes: p.json_bytes })),
  ];
  const named = [...(flags.refs ? [{ id: tpl.id, bytes: flags.json_bytes }] : []), ...pages.filter((p) => p.refs).map((p) => ({ id: p.id, bytes: p.json_bytes }))];
  await scanMediaFiles(d1, named, limits.scanBytes, (src, page, file) => files.note(map.get(src)!, page, file));
  if (files.ids().length) files.addRows((await visibleFilesStatement(d1, by, files.ids()).all<{ id: string; page_id: string; size: number; shard: number }>()).results);
  const fileUrl = (url: string) => files.url(to, url);
  const values: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(tpl.values)) {
    values[k] = Array.isArray(v)
      ? v.map((f) => (isObj(f) && typeof f.name === 'string' && typeof f.url === 'string' ? { ...f, url: fileUrl(f.url) ?? f.url } : f))
      : v;
  }
  const linkMap = below?.linkMap ?? new Map<string, string>();
  const base = {
    values, icon: files.ref(to, tpl.icon) ?? tpl.icon, cover: files.ref(to, tpl.cover ?? null) ?? tpl.cover ?? null, map, files, linkMap,
    databases: below?.databases.map((d) => d.id) ?? [],
  };
  const list = files.list();
  const heavy = pages.length > 0 || list.length > 0 || linkMap.size > 0;
  // The copied bodies with new block ids (P7-R93): in the write batch when they fit one read, else
  // rewritten after it (P4-R73 I3).
  const early = await rewriteBefore(
    d1,
    rewrite.filter((x) => opts.rewriteRoot || x.id !== tpl.id).map((x) => ({ ...x, to: map.get(x.id)! })),
    (dest, json) => rewriteBody(json, map, (url) => files.url(dest, url), linkMap),
    limits.readBytes,
    opts.stats,
  );
  const bodies = () => rewriteAfter(d1, early.rest, (dest, json) => rewriteBody(json, map, (url) => files.url(dest, url), linkMap), limits.readBytes, opts.stats);
  if (!heavy) return { ...base, heavy, counted: false, ...(early.rest.length < rewrite.length ? { extra: early.statements } : {}), finish: bodies, abort: async () => {} };
  const own = new Set([tpl.icon, tpl.cover ?? null].flatMap((r) => (r ? (FILE_REF.exec(r)?.[1] ?? []) : [])));
  const counted = pages.length > 0 || list.some((c) => c.page !== to || !own.has(c.from));

  // A use that copies sub-pages or files counts as a duplicate (F12): refused past the person's budget.
  if (counted) {
    // An inline database among the sub-pages that grants row access adds its grants to the hour (Plan 5b Task 5).
    if (below && below.pairs > ROW_ACCESS_MAX_GRANTS) return stop(tooManyGrants(below.pairs) as ReturnType<typeof refuse>);
    const limited = opts.budget(below ? GRANT_ROWS_PER_PAIR * below.pairs : 0);
    if (limited) return stop(limited as ReturnType<typeof refuse>);
  }
  if (flags.body_bytes + pages.reduce((n, p) => n + p.body_bytes, 0) + (below?.linkBytes ?? 0) > limits.bodyBytes) return stop(refuse(413, 'duplicate_too_large', { max: limits.maxPages }));
  const placed = placeCopies(list, (shardsRes?.results ?? []) as { shard: number; bytes: number; full_bytes: number | null }[], limits.streamedFiles);
  if (!placed) return stop(refuse(413, 'storage_full'));
  const newPages = pages.map((p) => map.get(p.id)!);
  const copied = [...newPages, ...(placed.some((c) => c.page === to) ? [to] : [])];
  if ((await copyFiles(env, d1, placed, copied)) === 'storage_full') return stop(refuse(413, 'storage_full'));
  const custom = Object.fromEntries(pages.filter((p) => p.perm_custom).map((p) => [p.id, map.get(p.id)!]));
  const now = Date.now();
  return {
    ...base,
    heavy,
    counted,
    guard: filesFitSql(placed),
    extra: (mark) => [
      // The sub-pages, copied D1-side under the copy (as a row's duplicate copies them).
      ...(below?.statements(mark, now) ?? []),
      ...(Object.keys(custom).length
        ? [d1.prepare(`INSERT INTO acl_grants (acl_id, principal, level) SELECT 'c:' || j.value, g.principal, g.level FROM json_each(?1) j JOIN acl_grants g ON g.acl_id = 'c:' || j.key WHERE ${mark}`).bind(JSON.stringify(custom))]
        : []),
      ...fileRowStatements(d1, by, now, placed, mark),
      ...early.statements(mark),
      ...(newPages.length
        ? [d1.prepare(insertChangesSql(`SELECT p.id AS page_id, 'create' AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1))`, by)).bind(JSON.stringify(newPages), by.id, now)]
        : []),
    ],
    finish: async () => {
      for (const d of below?.databases ?? []) ctx.store.setTargets(d.id, d.schema);
      return bodies();
    },
    abort: () => removeCopies(env, placed.map((c) => c.shard), copied),
  };
}

/** What a template write answers, and for the DO whether it counted as a duplicate and which inline databases it copied. */
type TemplateWrite = { text: string; counted: boolean; databases: string[] };

/** Runs `write` with a plan's copies; the copies made go when it refuses or throws. */
async function withCopies<T>(plan: CopyPlan, write: () => Promise<DbResult<T>>): Promise<DbResult<T>> {
  let out: DbResult<T>;
  try {
    out = await write();
  } catch (e) {
    await plan.abort();
    throw e;
  }
  if (!out.ok) await plan.abort();
  return out;
}

// --- create ------------------------------------------------------------------------------------------

/** A write's guard: `min` on the database ?1 (live) for the caller ?2. */
const databaseGuard = (min: number) =>
  `EXISTS (SELECT 1 FROM pages g WHERE g.id = ?1 AND g.kind = 'database' AND g.trashed_at IS NULL AND ${rankOnPageSql('g', '?2')} >= ${min})`;

/**
 * POST /api/databases/:id/templates { title?, from? } (`edit` on the database): a new template at
 * the end of the database's templates, empty, or with `from` a copy of that template (its values,
 * body, sub-pages and files; a copy with sub-pages or files counts as a duplicate, F12). At most
 * TEMPLATE_MAX templates (400 template_limit). Answers `{ template: { id, title, icon, position } }`
 * and whether the copy counted.
 */
export function createTemplate(ctx: RowsCtx, env: Env, by: Caller, dbId: string, input: unknown, opts: Omit<CopyOpts, 'rewriteRoot' | 'under'>): Promise<DbResult<TemplateWrite>> {
  return catching(async () => {
    if (!isObj(input)) return refuse(400, 'invalid_request');
    if (input.title !== undefined && typeof input.title !== 'string') return refuse(400, 'invalid_title');
    if (input.from !== undefined && (typeof input.from !== 'string' || !UUID.test(input.from))) return refuse(404, 'template_not_found');
    const { access, ensured, full, db } = await databaseFor(ctx, by, dbId, EDIT);
    // Templates are the database's structure, as its defaults are: a locked database takes none (review M4).
    if (access.locked) return refuse(409, 'page_locked');
    const list = templatesOf(db);
    if (list.length >= TEMPLATE_MAX) return refuse(400, 'template_limit', { max: TEMPLATE_MAX });
    const source = input.from === undefined ? null : liveTemplate(db, input.from);
    if (input.from !== undefined && !source) return refuse(404, 'template_not_found');
    const titleProp = db.schema.properties.find((p) => p.type === 'title');
    let title = source?.title ?? '';
    if (typeof input.title === 'string') {
      const r = titleProp ? normalizeTemplateValue(titleProp, input.title, { newId: randomId, isUser: () => false }) : null;
      if (!r?.ok) return refuse(400, 'invalid_title');
      title = (r.value as string | null) ?? '';
    }
    // At the end of the templates (rows are placed among rows only).
    const last = list.at(-1)?.position ?? null;
    if (last !== null && last.length > MAX_POSITION_KEY) return refuse(400, 'position_full');
    const position = betweenRandom(last !== null && isPositionKey(last) ? last : null, null);
    const id = crypto.randomUUID();
    const now = Date.now();
    const plan = source ? await planCopy(ctx, env, by, source, id, { ...opts, rewriteRoot: true, under: true }) : null;
    const row: CachedRow = {
      id, title, icon: plan?.icon ?? null, position, created_at: now, created_by: by.id, edited_at: now, edited_by: by.id, unique_num: null,
      values: plan?.values ?? {}, computed: {}, parent_item: null, acl_id: db.page.acl_id, props_edited_at: now, dbv: 0, template: true,
      ...(plan?.cover ? { cover: plan.cover } : {}),
    };
    const txn: Txn = {
      by, now, guard: databaseGuard(EDIT) + (plan?.guard ? ` AND ${plan.guard}` : ''), subject: dbId,
      staged: new Map([[id, { db: dbId, row, insert: true, values: true, title: true, ...(source ? { from: source.id } : {}) }]]),
      schemas: new Map(), uid: new Map(), ...(plan?.extra ? { extra: plan.extra } : {}),
    };
    const { changed, stale } = reconcileSets(ctx.store, ctx.computer, ensured, full);
    const write = () => commit(ctx, txn, changed, stale, full);
    const out = plan ? await withCopies(plan, write) : await write();
    if (!out.ok) return out;
    // A template is in no version (F10): its write leaves none due.
    ctx.wrote?.delete(dbId);
    if (plan) await plan.finish();
    return ok({ text: JSON.stringify({ template: templateOut(row) }), counted: plan?.counted ?? false, databases: plan?.databases ?? [] });
  });
}

/** A use's input: the template (absent or null: the view's default, else the database's; 'none': none), the view, values over the template's, the slot, the user's zone. */
type UseInput = { template: string | null | undefined; view: string | undefined; values: Record<string, unknown>; after: string | null | undefined; tz: string };

function useInput(raw: unknown): UseInput {
  if (!isObj(raw)) return stop(refuse(400, 'invalid_request'));
  const { template, view, values, after, tz } = raw;
  if (!(template === undefined || template === null || template === 'none' || (typeof template === 'string' && UUID.test(template)))) return stop(refuse(404, 'template_not_found'));
  if (view !== undefined && view !== null && typeof view !== 'string') return stop(refuse(400, 'invalid_request'));
  if (values !== undefined && !isObj(values)) return stop(refuse(400, 'invalid_request'));
  if (!(after === undefined || after === null || (typeof after === 'string' && UUID.test(after)))) return stop(refuse(400, 'invalid_position'));
  if (typeof tz !== 'string' || !isZone(tz)) return stop(refuse(400, 'invalid_request'));
  return { template: template as string | null | undefined, view: typeof view === 'string' ? view : undefined, values: (values as Record<string, unknown> | undefined) ?? {}, after: after as string | null | undefined, tz };
}

/**
 * POST /api/databases/:id/rows/from-template { template?, view?, values?, after?, tz }
 * (`edit_content`): one row made from the template (see the header; `template` absent or null:
 * the view's default, else the database's, a trashed one counting as none; 'none': an empty row),
 * its values the template's with tokens resolved for the caller in `tz`, `values` written over
 * them. Answers createRows' `{ rows: [RowOut] }`, and whether the use counted as a duplicate.
 */
export function createFromTemplate(ctx: RowsCtx, env: Env, by: Caller, dbId: string, raw: unknown, opts: Omit<CopyOpts, 'rewriteRoot' | 'under'>): Promise<DbResult<TemplateWrite>> {
  return catching(async () => {
    if (!UUID.test(dbId)) return refuse(404, 'page_not_found');
    const input = useInput(raw);
    const rowInput = { values: input.values, ...(input.after !== undefined ? { after: input.after } : {}) };
    let tpl: CachedRow | null = null;
    // A warm database with no template and no default: a plain row create, no read of its own (review M3).
    const warm = ctx.store.get(dbId);
    const none = input.template === 'none' || (typeof input.template !== 'string' && warm !== undefined && warm.default_template === null && templatesOf(warm).length === 0);
    if (!none) {
      // Someone who may add rows picks from the cache brought up to date (createRows checks again in its read).
      const { db } = await databaseFor(ctx, by, dbId, EDIT_CONTENT);
      tpl = typeof input.template === 'string' ? liveTemplate(db, input.template) : defaultTemplate(db, input.view);
      if (typeof input.template === 'string' && !tpl) return refuse(404, 'template_not_found');
    }
    if (!tpl) {
      const r = await createRows(ctx, by, dbId, [rowInput]);
      return r.ok ? ok({ text: r.value, counted: false, databases: [] }) : r;
    }
    const t = tpl;
    const id = crypto.randomUUID();
    const plan = await planCopy(ctx, env, by, t, id, { ...opts, rewriteRoot: true, under: !!ctx.store.get(dbId)?.page.under_template });
    const schema = ctx.store.get(dbId)!.schema;
    const values = resolveTemplateValues(schema, plan.values, { me: by.id, now: Date.now(), tz: input.tz });
    const r = await withCopies(plan, () =>
      createRows(ctx, by, dbId, [rowInput], {
        seed: { id, from: t.id, title: t.title, icon: plan.icon, cover: plan.cover, values, ...(plan.extra ? { extra: plan.extra } : {}), ...(plan.guard ? { guard: plan.guard } : {}) },
      }),
    );
    if (!r.ok) return r;
    await plan.finish();
    return ok({ text: r.value, counted: plan.counted, databases: plan.databases });
  });
}

// --- template values ---------------------------------------------------------------------------------

/**
 * PATCH /api/pages/:tpl/properties of a template (`edit` on its database): its values, tokens
 * allowed (shared `normalizeTemplateValue`). No recompute, no mirror, no notification (F20): a
 * template's relation presets name rows that never list it back. Answers `{ row: RowOut }`.
 */
export function writeTemplateValues(ctx: RowsCtx, by: Caller, tplId: string, raw: unknown, opts: { ifUnchangedSince?: number } = {}): Promise<DbResult<string>> {
  return catching(async () => {
    if (!UUID.test(tplId)) return refuse(404, 'page_not_found');
    if (!isObj(raw)) return refuse(400, 'invalid_request');
    if (Object.keys(raw).length === 0) return refuse(400, 'nothing_to_change');
    const cached = ctx.store.findRow(tplId);
    const refIds = [...new Set(Object.values(raw).flatMap((v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && UUID.test(x)) : [])))];
    const others = refStatements(ctx.d1, by, refIds);
    const { access, others: res, ensured, comp, ranks } = await read(ctx, by, tplId, cached ? [cached.db.id] : [], others);
    if (!access || access.r <= 0 || access.trashed_at !== null) return refuse(404, 'page_not_found');
    if (access.kind !== 'row' || !access.parent_id || !access.template) return refuse(404, 'page_not_found');
    const imported = guardWritable(ctx.store, [access.parent_id], [tplId], [access]);
    if (imported) return imported;
    if (access.r < EDIT) return refuse(403, 'forbidden');
    if (access.locked) return refuse(409, 'page_locked');
    const dbId = access.parent_id;
    const full = await complete(ctx, ensured, comp, [dbId]);
    const db = ctx.store.get(dbId);
    const row = db?.rows.get(tplId);
    if (!db || !row || isRow(row)) return refuse(404, 'page_not_found');
    const refs = refsOf(res);
    // A template row carries no grant (R22/F17): its rank is the ACL's, vouched by page so one form serves every row subject.
    const vouched: Vouch = { kind: 'page', id: row.id, acl: row.acl_id, rank: access.r };
    const known = knownRanks(ranks, refs);
    const people = { asked: refIds, listable: refs.users };
    if (opts.ifUnchangedSince !== undefined && row.props_edited_at !== null && opts.ifUnchangedSince < row.props_edited_at) {
      const [current] = await present(ctx, by, db, [row], vouched, known, people);
      return { ok: false, status: 409, code: 'page_conflict', params: { edited_at: row.props_edited_at }, extra: { current_properties: current!.values } };
    }
    // A template's cells read masked as a row's do: the write takes the hidden references back the
    // same way (rich text placeholders, a url read as none, files left out; P7-R103), and refuses a
    // new one to a page the writer cannot see.
    const plan = hiddenPlan(db.schema, row.values, raw as Record<string, unknown>, ctx.origin ?? '', tplId, 'ids');
    const kept = plan.apply(await seenPages(ctx, by, plan.ids, true));
    if (!kept.ok) return kept;
    const input = kept.value;
    const draft = new SchemaDraft(db);
    const relations: { prop: PropertyDef; before: string[]; after: string[] }[] = [];
    const convert = (prop: PropertyDef, value: unknown, r: Refs, current: unknown) =>
      normalizeTemplateValue(prop, value, { newId: randomId, isUser: (uid) => r.users.has(uid) || (Array.isArray(current) && current.includes(uid)) });
    const applied = applyValues(draft, row, input, refs, relations, convert);
    const now = Date.now();
    const changedValues = JSON.stringify(applied.values) !== JSON.stringify(row.values);
    const changedTitle = applied.title !== row.title;
    if (!changedValues && !changedTitle && !draft.changed) return ok(JSON.stringify({ row: (await present(ctx, by, db, [row], vouched, known, people))[0] }));
    const txn: Txn = {
      by, now, subject: tplId, schemas: new Map(), uid: new Map(),
      guard: `EXISTS (SELECT 1 FROM pages g WHERE g.id = ?1 AND g.kind = 'row' AND g.template = 1 AND g.trashed_at IS NULL AND g.locked = 0 AND ${rankOnPageSql('g', '?2')} >= ${EDIT})`,
      staged: new Map([[tplId, { db: dbId, insert: false, values: true, title: changedTitle, row: { ...row, values: applied.values, title: applied.title, edited_at: now, edited_by: by.id, props_edited_at: now } }]]),
    };
    if (draft.changed) txn.schemas.set(dbId, draft.schema);
    // New options change the database's schema, which its lock refuses (P5-R69, P6-R65 I3).
    const locked = schemaLock(txn, dbId, db.page.locked);
    if (locked) return locked;
    const { changed, stale } = reconcileSets(ctx.store, ctx.computer, ensured, full);
    const out = await commit(ctx, txn, changed, stale, full);
    if (!out.ok) return out;
    // A template is in no version (F10): only a schema its values changed (new options) makes one due.
    if (!draft.changed) ctx.wrote?.delete(dbId);
    const after = ctx.store.get(dbId)?.rows.get(tplId) ?? txn.staged.get(tplId)!.row;
    return ok(JSON.stringify({ row: (await present(ctx, by, ctx.store.get(dbId) ?? db, [after], vouched, known, people, draft.schema))[0] }));
  });
}

// --- defaults ----------------------------------------------------------------------------------------

/**
 * PUT /api/databases/:id/default-template { template, view? } (`edit` on the database, unlocked):
 * `template` (a live template of the database, or null) becomes the default. With `view` it is
 * written by `updateViews` as one partial `update` op `{ id: view, default_template }` and nothing
 * else (F43: placeholder rules never refuse or overwrite a filter) and answers as that write;
 * else `databases.default_template`, with one `schema` change, answering `{ default_template }`.
 */
export function setDefaultTemplate(
  ctx: RowsCtx,
  by: Caller,
  dbId: string,
  input: unknown,
  updateViews: (ops: unknown) => Promise<DbResult<string>>,
): Promise<DbResult<string>> {
  return catching(async () => {
    if (!isObj(input) || (input.view !== undefined && typeof input.view !== 'string')) return refuse(400, 'invalid_request');
    const template = input.template ?? null;
    if (template !== null && typeof template !== 'string') return refuse(400, 'invalid_request');
    const { access, db } = await databaseFor(ctx, by, dbId, EDIT);
    if (access.locked) return refuse(409, 'page_locked');
    if (template !== null && !liveTemplate(db, template)) return refuse(404, 'template_not_found');
    if (typeof input.view === 'string') return updateViews([{ op: 'update', id: input.view, patch: { default_template: template } }]);
    const now = Date.now();
    const guard = `EXISTS (SELECT 1 FROM pages g WHERE g.id = ?1 AND g.kind = 'database' AND g.trashed_at IS NULL AND g.locked = 0 AND ${rankOnPageSql('g', '?2')} >= ${EDIT})`;
    const [w] = await ctx.d1.batch([
      ctx.d1.prepare(`UPDATE databases SET default_template = ?3 WHERE page_id = ?1 AND ${guard}`).bind(dbId, by.id, template),
      ctx.d1.prepare(insertChangesSql(`SELECT p.id AS page_id, 'schema' AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at FROM pages p WHERE p.id = ?1 AND ${guard}`, by)).bind(dbId, by.id, now),
    ]);
    if ((w?.meta.changes ?? 0) === 0) return refuse(409, 'page_conflict');
    db.default_template = template;
    return ok(JSON.stringify({ default_template: template }));
  });
}

// --- apply to an empty row -----------------------------------------------------------------------------

/** Whether a page body (BlockNote JSON) holds nothing: no block, or only empty paragraphs. */
function emptyBody(json: string | null): boolean {
  if (!json) return true;
  let blocks: unknown;
  try {
    blocks = JSON.parse(json);
  } catch {
    return false;
  }
  if (!Array.isArray(blocks)) return false;
  return blocks.every(
    (b) => isObj(b) && b.type === 'paragraph' && (!Array.isArray(b.content) || b.content.length === 0) && (!Array.isArray(b.children) || b.children.length === 0),
  );
}

const isEmptyValue = (v: unknown) => v === undefined || v === null || (Array.isArray(v) && v.length === 0);

/**
 * POST /api/pages/:id/apply-template { template, tz } (`edit_content` on the row, unlocked):
 * refused unless the row's body is empty (409 row_not_empty). The row's empty properties take the
 * template's values (tokens resolved for the caller in `tz`; relation presets the caller can see,
 * mirrored), its sub-pages and files are copied under the row (counted as a duplicate, F12), and
 * its body (blocks naming the copies) is written into the row with one `PageRoom.writeContent`.
 * Answers `{ row: RowOut }` and whether it counted.
 */
export function applyTemplate(
  ctx: RowsCtx,
  env: Env,
  by: Caller,
  rowId: string,
  raw: unknown,
  opts: Omit<CopyOpts, 'rewriteRoot' | 'under'>,
): Promise<DbResult<TemplateWrite>> {
  return catching(async () => {
    if (!UUID.test(rowId)) return refuse(404, 'page_not_found');
    if (!isObj(raw) || typeof raw.template !== 'string' || !UUID.test(raw.template)) return refuse(404, 'template_not_found');
    if (typeof raw.tz !== 'string' || !isZone(raw.tz)) return refuse(400, 'invalid_request');
    const tplId = raw.template;
    const tz = raw.tz;
    // The row's latest typing reaches D1 first: only an empty body takes a template.
    await (await room(env, rowId)).runDue(Date.now(), { force: true });
    const cached = ctx.store.findRow(rowId);
    const { access, others, ensured, comp } = await read(ctx, by, rowId, cached ? [cached.db.id] : [], [
      ctx.d1.prepare('SELECT content_json, COALESCE(content_edited_at, created_at) AS body_at FROM pages WHERE id = ?1').bind(rowId),
      // The caller must see the template (P6-R65 I4): a row shared on its own gives no read of its database's templates.
      ctx.d1.prepare(`SELECT p.parent_id, ${rankOnPageSql('p', '?2')} AS r FROM pages p WHERE p.id = ?1 AND p.template = 1 AND p.trashed_at IS NULL`).bind(tplId, by.id),
    ]);
    if (!access || access.r <= 0 || access.trashed_at !== null || access.template) return refuse(404, 'page_not_found');
    if (access.kind !== 'row' || !access.parent_id) return refuse(400, 'not_a_row');
    const locked = guardWritable(ctx.store, [access.parent_id], [rowId], [access]);
    if (locked) return locked;
    if (access.r < EDIT_CONTENT) return refuse(403, 'forbidden');
    if (access.locked) return refuse(409, 'page_locked');
    const body0 = others[0]?.results[0] as { content_json: string | null; body_at: number } | undefined;
    if (!emptyBody(body0?.content_json ?? null)) return refuse(409, 'row_not_empty');
    const dbId = access.parent_id;
    // A template the caller cannot see, of another database, trashed or unknown: the same answer.
    const seen = others[1]?.results[0] as { parent_id: string; r: number } | undefined;
    if (!seen || seen.r <= 0 || seen.parent_id !== dbId) return refuse(404, 'template_not_found');
    const full = await complete(ctx, ensured, comp, [dbId]);
    const db = ctx.store.get(dbId);
    const row = db?.rows.get(rowId);
    if (!db || !row) return refuse(404, 'page_not_found');
    const tpl = liveTemplate(db, tplId);
    if (!tpl) return refuse(404, 'template_not_found');
    const plan = await planCopy(ctx, env, by, tpl, rowId, { ...opts, rewriteRoot: false, under: !!db.page.under_template });
    // Only values the current schema takes (P6-R65 I2), and only into the row's empty properties;
    // relation presets keep the rows the caller sees.
    const resolved = usableTemplateValues(db.schema, resolveTemplateValues(db.schema, plan.values, { me: by.id, now: Date.now(), tz }));
    const fill = Object.fromEntries(Object.entries(resolved).filter(([k]) => isEmptyValue(row.values[k])));
    const relIds = new Set(db.schema.properties.filter((p) => p.type === 'relation').map((p) => p.id));
    const refIds = Object.entries(fill).flatMap(([k, v]) => (relIds.has(k) && Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []));
    // Only relation presets need the caller's rank on their rows (one batch, none without them).
    const refs = refIds.length ? refsOf(await ctx.d1.batch(refStatements(ctx.d1, by, refIds))) : refsOf([]);
    const relations: { prop: PropertyDef; before: string[]; after: string[] }[] = [];
    const values = { ...row.values };
    for (const p of db.schema.properties) {
      if (!Object.hasOwn(fill, p.id)) continue;
      if (p.type !== 'relation') {
        values[p.id] = fill[p.id];
        continue;
      }
      const kept = (fill[p.id] as unknown[]).filter((id): id is string => {
        const ref = typeof id === 'string' ? refs.pages.get(id) : undefined;
        return ref !== undefined && ref.r > 0 && ref.trashed_at === null && ref.kind === 'row' && ref.parent_id === p.config.target && !ref.template;
      });
      if (kept.length === 0) continue;
      values[p.id] = p.config.limit === 1 ? kept.slice(-1) : kept;
      relations.push({ prop: p, before: [], after: values[p.id] as string[] });
    }
    // The template's title fills an untitled row; its icon and cover a row without one.
    const now = Date.now();
    const title = row.title === '' ? tpl.title : row.title;
    const staged = {
      ...row, values, title, edited_at: now, edited_by: by.id, props_edited_at: now,
      icon: row.icon ?? plan.icon, ...(row.cover || plan.cover ? { cover: row.cover ?? plan.cover } : {}),
    };
    const txn: Txn = {
      by, now, subject: rowId, schemas: new Map(), uid: new Map(),
      guard: `EXISTS (SELECT 1 FROM pages g WHERE g.id = ?1 AND g.kind = 'row' AND g.template = 0 AND g.trashed_at IS NULL AND g.locked = 0 AND ${rankOnPageSql('g', '?2')} >= ${EDIT_CONTENT})`
        + (plan.guard ? ` AND ${plan.guard}` : ''),
      staged: new Map([[rowId, { db: dbId, insert: false, values: true, title: title !== row.title, row: staged }]]),
      ...(plan.extra ? { extra: plan.extra } : {}),
      // People the template puts on the row are told, as through createFromTemplate (F20, P6-R72 I1).
      assign: true,
    };
    const known = await prefetchMirrors(ctx, txn, relations.flatMap((r) => r.after));
    await stageMirrors(ctx, txn, rowId, relations, known);
    const { changed, stale } = reconcileSets(ctx.store, ctx.computer, ensured, full);
    const out = await withCopies(plan, () => commit(ctx, txn, changed, stale, full));
    if (!out.ok) return out;
    // Icons and covers are page columns the row write leaves alone: written after it, as PATCH
    // /api/pages would, only while they are still what was read (nobody set one meanwhile).
    if (staged.icon !== row.icon || (staged.cover ?? null) !== (row.cover ?? null)) {
      await ctx.d1
        .prepare('UPDATE pages SET icon = ?2, cover = ?3 WHERE id = ?1 AND trashed_at IS NULL AND icon IS ?4 AND cover IS ?5')
        .bind(rowId, staged.icon, staged.cover ?? null, row.icon, row.cover ?? null)
        .run();
    }
    await plan.finish();
    // The body: the template's, its sub-pages and files pointing at the copies, written into the
    // row's room only while nobody typed in it since it was read empty (`ifUnchangedSince`).
    const tplBody = await ctx.d1.prepare('SELECT content_json FROM pages WHERE id = ?1').bind(tpl.id).first<{ content_json: string | null }>();
    const json = tplBody?.content_json ?? null;
    // The row's blocks are its own: new ids (P7-R93), copied linked view rows named after them.
    const rewritten = rewriteBody(json, plan.map, (url) => plan.files.url(rowId, url), plan.linkMap);
    const blocks = parseBlocksJson(rewritten?.json ?? json);
    const relink = linkBlockStatement(ctx.d1, rewritten?.links ?? []);
    if (relink) await relink.run();
    if (blocks.length > 0) {
      // Quiet: the template body's mentions notify nobody, as a "Yeni" row's copied body (Task 6 review m2).
      const w = await roomStub(env, rowId).writeContent({ pageId: rowId, mode: 'replace', blocks, actor: by.id, quiet: true, ...(body0 ? { ifUnchangedSince: body0.body_at } : {}) });
      if (!w.ok) {
        // The copied sub-pages go to the trash with the failed body, so a retry starts clean.
        const copies = [...plan.map.values()].filter((id) => id !== rowId);
        if (copies.length) await ctx.d1.prepare('UPDATE pages SET trashed_at = ?2 WHERE id IN (SELECT value FROM json_each(?1)) AND +trashed_at IS NULL').bind(JSON.stringify(copies), Date.now()).run();
        if (w.code === 'page_conflict') return refuse(409, 'row_not_empty');
        return refuse(w.code === 'page_content_full' ? 413 : 409, w.code === 'page_content_full' ? 'page_content_full' : 'content_save_retry');
      }
    }
    const after = ctx.store.get(dbId)?.rows.get(rowId) ?? staged;
    const [shown] = await present(ctx, by, ctx.store.get(dbId) ?? db, [after], { kind: 'page', id: row.id, acl: row.acl_id, rank: access.r }, knownRanks(ranksOf({ acls: [], dbs: [] }, undefined), refs), { asked: refIds, listable: refs.users });
    return ok({ text: JSON.stringify({ row: shown }), counted: plan.counted, databases: plan.databases });
  });
}

const parseBlocksJson = (json: string | null): Block[] => {
  if (!json) return [];
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? (v as Block[]) : [];
  } catch {
    return [];
  }
};
