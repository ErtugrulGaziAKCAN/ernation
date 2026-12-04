// The load plan (Plan 8 Task 10): the extract in the run folder → Task 3's import records, in load
// order (F3, F22, F27, F28): teamspaces → Phase A databases and pages, parents first → Phase B
// `schemas`, one per connected component → linked views → rows (per database) → comment threads →
// favorites → (delta) shares → trash. ACLs travel in the root records (F22: no share pass on a first
// load); a body over the room's limit is cut here, never by the server (F18). Every record carries
// its hash: SHA-256 of its canonical JSON (keys sorted) without `hash`, so a re-run sends only what
// changed. File placeholders (`ernfile:<key>`) stay in the records: the sender swaps them once each
// file is uploaded (send.ts, files.ts).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  between,
  bodyFits,
  cleanName,
  databaseDescription,
  readRichText,
  type InlineContent,
  defaultView,
  MAX_TITLE,
  plainRichText,
  type Block,
  type FullView,
  type ImportAcl,
  type ImportGrant,
  type ImportParent,
  type ImportRecord,
  type Level,
  type PropertyDef,
  type Schema,
  stripRefTitles,
} from '@ernation/shared';
import { uuidOf } from '@ernation/shared/src/notion/ids';
import type { Inventory } from '../inventory';
import type { NotionBlockTree as ExtractTree, NotionDatabase, NotionPage as ExtractPage } from '../notion/types';
import type { ReportSink } from '../report-keys';
import { mk, transformBlocks, type BlocksCtx, type NotionBlockTree } from '../transform/blocks';
import { createTransformCtx, TransformError, type NotionDataSource, type NotionPage, type TransformCtx } from '../transform/context';
import { mapCover, mapIcon, type NotionCover, type NotionIcon } from '../transform/icons';
import { uuidv5 } from '../transform/linked-views';
import { indexDataSources, transformSchema } from '../transform/schema';
import { transformThreads, type NotionComment, type ThreadRecord } from '../transform/threads';
import { richTextRefs, rowMeta, transformValues } from '../transform/values';
import { transformViews } from '../transform/views';

export type { ThreadRecord };
/** What the loader sends: Task 3's records plus Task 4's `thread` (shared gains it with Task 4). */
export type LoadRecord = ImportRecord | ThreadRecord;

// --- hashes ----------------------------------------------------------------------------------------

/** JSON with every object's keys sorted and `undefined` members left out (arrays keep their order). */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonicalJson(x))).join(',')}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
}

/** SHA-256 (hex) of the record's canonical JSON without `hash`. */
export function recordHash(r: { hash?: string } & object): string {
  const { hash: _hash, ...rest } = r as Record<string, unknown>;
  return createHash('sha256').update(canonicalJson(rest)).digest('hex');
}

/** The record's key in the batch answer and the ledger (Task 3's `importRecordKey`, threads by their id). */
export function recordKey(r: LoadRecord): string {
  switch (r.kind) {
    case 'teamspace':
      return r.source_id;
    case 'share':
      return `share:${r.page}`;
    case 'favorite':
      return `favorite:${r.user}:${r.page}`;
    case 'trash':
      return `trash:${r.id}`;
    default:
      return r.id;
  }
}

// --- bodies (F18) ------------------------------------------------------------------------------------

export const CUT_NOTICE = 'Bu sayfanın kalanı taşınamadı: sayfa 1,8 MB sınırını aşıyor.';
/** The warning callout that ends a cut body (its id derived from the page, so a re-run gives the same body). */
function cutNotice(pageId: string): Block {
  return mk('callout', uuidv5(`${pageId}:content-cut`), { icon: '⚠️', backgroundColor: 'yellow' }, [{ type: 'text', text: CUT_NOTICE, styles: {} }]);
}

/**
 * A body that does not fit (bodyFits) is cut after the last top-level block that still fits with
 * the warning callout appended, and reported `content:cut` (detail: how many top-level blocks went).
 * The fix is to split the Notion page before cutover. A body that fits comes back as it is.
 */
export function cutBody(pageId: string, blocks: Block[], report: ReportSink, slack = 0): Block[] {
  if (bodyFits(blocks, slack)) return blocks;
  const notice = cutNotice(pageId);
  let lo = 0;
  let hi = blocks.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (bodyFits([...blocks.slice(0, mid), notice], slack)) lo = mid;
    else hi = mid - 1;
  }
  report.add({ kind: 'dropped', object: pageId, what: 'content:cut', detail: String(blocks.length - lo) });
  return [...blocks.slice(0, lo), notice];
}

// --- the extract -----------------------------------------------------------------------------------

export function readAll<T>(dir: string, kind: string): Map<string, T> {
  const folder = join(dir, 'extract', kind);
  const out = new Map<string, T>();
  if (!existsSync(folder)) return out;
  for (const f of readdirSync(folder).sort()) {
    if (!f.endsWith('.json')) continue;
    out.set(f.slice(0, -5), JSON.parse(readFileSync(join(folder, f), 'utf8')) as T);
  }
  return out;
}

type ExtractedViews = { source: 'rest' | 'mcp' | null; views: object[] | null };
type ItemsFile = Record<string, { object?: string; results?: object[] }>;

const isRow = (p: ExtractPage) => p.parent.type === 'data_source_id' || p.parent.type === 'database_id';
const ms = (s: string, object: string): number => {
  const t = Date.parse(s);
  if (!Number.isFinite(t)) throw new TransformError('time_unreadable', object, s);
  return t;
};
const titleText = (rt: unknown): string => Array.from(plainRichText(Array.isArray(rt) ? rt : []).trim()).slice(0, MAX_TITLE).join('');

function eachTree(tree: readonly ExtractTree[], fn: (b: ExtractTree) => void): void {
  const stack = [...tree].reverse();
  while (stack.length) {
    const b = stack.pop()!;
    fn(b);
    for (let i = (b.children?.length ?? 0) - 1; i >= 0; i--) stack.push(b.children[i]!);
  }
}

// --- the plan --------------------------------------------------------------------------------------

/** Inventory share levels → ErNation levels. */
const LEVELS: Record<string, Level> = { full_access: 'full', edit: 'edit', edit_content: 'edit_content', comment: 'comment', view: 'view' };

export type PlanCtx = {
  /** Notion user → ErNation user (the /api/import/users map: accounts and placeholders). */
  people: ReadonlyMap<string, string>;
  /** ErNation user → its status in that map; grants go to active people and placeholders only, favorites to active people. */
  statuses?: ReadonlyMap<string, 'active' | 'pending' | 'placeholder'>;
  /** The target's origin (links to imported pages become `${origin}/p/<id>`). */
  origin: string;
  report: ReportSink;
  /** Database id → the unique-id prefix the user picked in preflight (F11); else Notion's, upper-cased. */
  uidPrefixes?: ReadonlyMap<string, string>;
  /** Root id → the canonical grants an earlier load sent (map/grants.json): a change becomes a `share` record. */
  previousGrants?: ReadonlyMap<string, string>;
  /** Record id → the position an earlier build gave it (map/positions.json): kept while the order allows. */
  previousPositions?: ReadonlyMap<string, string>;
  /** Whether a record key is loaded (the ledger): a trashed object is sent as `trash` only when it is. */
  loaded?: (key: string) => boolean;
  /** Rows gone from Notion (delta trash detection): sent as `trash`, never as rows. */
  gone?: ReadonlySet<string>;
};

/** What buildRecords leaves for the sender and the run folder besides the records. */
export type PlanExtras = {
  /** Root → its canonical grants (map/grants.json once loaded). */
  grants: Map<string, string>;
  /** Root → the hash of the `share` record built for it (a grants change). */
  shares: Map<string, string>;
  /** Record id → its position (map/positions.json). */
  positions: Map<string, string>;
  /** Rows sent first with their Phase A values, because pages or databases live in them (review M1). */
  stubs: Set<LoadRecord>;
  /** Page → the ids of its comment threads (map/threads.json: a thread gone from Notion is reported). */
  threads: Map<string, string[]>;
  /** Ids sent as `trash` or skipped for it: what Notion trashed, deleted or the read no longer reached. */
  gone: Set<string>;
};

export const planExtras = (): PlanExtras => ({ grants: new Map(), shares: new Map(), positions: new Map(), stubs: new Set(), threads: new Map(), gone: new Set() });

type Reached = { since: string | null; pages: Set<string>; databases: Set<string>; rows: Set<string> };

/** What the last finished read reached (`report/extract-reached.json`), or null when none finished. */
export function readReached(dir: string): Reached | null {
  const p = join(dir, 'report', 'extract-reached.json');
  if (!existsSync(p)) return null;
  const r = JSON.parse(readFileSync(p, 'utf8')) as { since?: string | null; pages?: string[]; databases?: string[]; rows?: string[] };
  return { since: r.since ?? null, pages: new Set(r.pages ?? []), databases: new Set(r.databases ?? []), rows: new Set(r.rows ?? []) };
}

/**
 * Plain pages and databases the last read should have reached and did not (review I2): Notion
 * trashed, deleted or moved them away. A delta reads only the rows edited since its `since`, so what
 * lives under a row it did not read again is never judged by it.
 */
export function unreachedNodes(dir: string): Set<string> {
  const out = new Set<string>();
  const reached = readReached(dir);
  if (reached === null) return out;
  const pages = readAll<ExtractPage>(dir, 'pages');
  const databases = readAll<NotionDatabase>(dir, 'databases');
  const blockOwner = new Map<string, string>();
  for (const [owner, tree] of readAll<ExtractTree[]>(dir, 'blocks')) eachTree(tree, (b) => blockOwner.set(b.id, owner));
  const parentOf = (obj: { parent: unknown }): string | null => {
    const p = obj.parent as Record<string, unknown>;
    if (p.type === 'page_id') return uuidOf(p.page_id) ?? null;
    if (p.type === 'block_id') {
      const block = uuidOf(p.block_id);
      return block ? (blockOwner.get(block) ?? null) : null;
    }
    return null;
  };
  /** Under a row this read did not read again (a delta's): not judged. */
  const underUnreadRow = (id: string): boolean => {
    if (reached.since === null) return false;
    let x: string | null = id;
    for (let depth = 0; x && depth < 200; depth++) {
      const page = pages.get(x);
      if (page && isRow(page)) return !reached.rows.has(x);
      const obj = page ?? databases.get(x);
      if (!obj) return false;
      x = parentOf(obj);
    }
    return false;
  };
  for (const p of pages.values()) if (!isRow(p) && !p.in_trash && !reached.pages.has(p.id) && !underUnreadRow(p.id)) out.add(p.id);
  for (const d of databases.values()) if (!d.in_trash && !reached.databases.has(d.id) && !underUnreadRow(d.id)) out.add(d.id);
  return out;
}

/** One ErNation database per Notion data source (P8-R88): the first keeps the database's id, the others take their data source's. */
type DbEntry = { ern: string; db: NotionDatabase; ds: NotionDataSource; name: string; first: boolean; order: number };

/**
 * The run folder's extract → import records in load order, each with its hash. Throws a
 * TransformError for what preflight must have caught (an unmapped person, a page whose parent is
 * nowhere in the extract, a root the read did not reach, a row whose data source is not in it).
 */
export function buildRecords(dir: string, inventory: Inventory, ctx: PlanCtx, extras: PlanExtras = planExtras()): LoadRecord[] {
  const pages = readAll<ExtractPage>(dir, 'pages');
  const databases = readAll<NotionDatabase>(dir, 'databases');
  const dataSources = readAll<NotionDataSource & { properties: NotionDataSource['properties'] }>(dir, 'data_sources');
  const trees = readAll<ExtractTree[]>(dir, 'blocks');
  const comments = readAll<NotionComment[]>(dir, 'comments');
  const viewFiles = readAll<ExtractedViews>(dir, 'views');
  const itemFiles = readAll<ItemsFile>(dir, 'property_items');
  const rowOrders = readAll<string[]>(dir, 'row_order');
  const reached = readReached(dir);
  const gone = ctx.gone ?? new Set<string>();
  // What the last read did not reach is gone from the roots (review I2; unreachedNodes); rows only
  // when a full read listed them all (a delta finds gone rows by listing, goneRows).
  const unreached = unreachedNodes(dir);
  const reachedPage = (id: string) => !unreached.has(id);
  const reachedDb = (id: string) => !unreached.has(id);
  const reachedRow = (id: string) => reached === null || reached.since !== null || reached.rows.has(id);
  const trashed = extras.gone;

  // A Notion linked database (Task 11 rehearsal): another database object over data sources whose own
  // database (each data source's parent) is in the extract. It is no database of its own: its block on
  // the host page becomes a linked view of that database (one per data source when it shows several,
  // P8-R99), with the views Notion lists for it. Copies of a data source whose own database is outside
  // the extract are one group (P8-R99): the first (a root first, else the lowest id) is the database,
  // the others are linked views of it.
  const linkedCopies = new Map<string, string[]>();
  const rootIds = new Set(inventory.roots.map((r) => r.id));
  const sourceOf = (ref: { id: string }) => dataSources.get(ref.id) ?? dataSources.get(uuidOf(ref.id) ?? '');
  const ownerOf = (ds: { parent?: unknown }) => {
    const raw = (ds.parent as { database_id?: unknown } | undefined)?.database_id;
    return typeof raw === 'string' ? (uuidOf(raw) ?? raw) : null;
  };
  const orphanGroups = new Map<string, string[]>();
  /** Partial copies → the data sources an extracted original holds (left to it). */
  const partialCopies = new Map<string, Set<string>>();
  for (const db of databases.values()) {
    const refs = db.data_sources ?? [];
    const sources = refs.map(sourceOf);
    if (refs.length === 0 || sources.some((x) => !x)) continue;
    if (sources.some((x) => ownerOf(x!) === db.id)) continue; // an original: it owns a data source
    const held = sources.map((x) => {
      const owner = databases.get(ownerOf(x!) ?? '');
      return owner !== undefined && (owner.data_sources ?? []).some((r) => (uuidOf(r.id) ?? r.id) === x!.id);
    });
    if (held.every(Boolean)) linkedCopies.set(db.id, sources.map((x) => x!.id));
    else if (held.some(Boolean)) {
      // A partial copy (P8-R103): it loads as a database over its unheld data sources; the held ones
      // belong to their original (their rows load there), so its view of them is reported, not kept.
      partialCopies.set(db.id, new Set(sources.filter((_, i) => held[i]).map((x) => x!.id)));
      ctx.report.add({ kind: 'dropped', object: db.id, what: 'database:partial_copy', detail: sources.filter((_, i) => held[i]).map((x) => x!.id).join(',') });
    } else if (sources.length === 1) orphanGroups.set(sources[0]!.id, [...(orphanGroups.get(sources[0]!.id) ?? []), db.id]);
  }
  for (const [ds, group] of orphanGroups) {
    if (group.length < 2) continue;
    const host = group.find((d) => rootIds.has(d)) ?? [...group].sort()[0]!;
    for (const d of group) if (d !== host) linkedCopies.set(d, [ds]);
  }
  // A linked database that is itself a root (Task 11b, P8-R95 f) has no host page: it becomes a page
  // of its own (its title, icon, cover and place) whose body is one linked view block.
  const linkBlockOf = new Map<string, string>();
  for (const dbId of linkedCopies.keys()) {
    if (!rootIds.has(dbId)) continue;
    const db = databases.get(dbId)!;
    const block = uuidv5(`${dbId}:linked-root-view`);
    linkBlockOf.set(dbId, block);
    const author = (u: unknown) => (typeof (u as { id?: unknown } | undefined)?.id === 'string' ? (u as { id: string }) : { object: 'user' as const, id: inventory.roots.find((r) => r.id === dbId)!.owner });
    pages.set(dbId, {
      object: 'page',
      id: dbId,
      parent: db.parent,
      icon: db.icon,
      cover: db.cover,
      created_time: db.created_time,
      created_by: author(db.created_by) as ExtractPage['created_by'],
      last_edited_time: db.last_edited_time,
      last_edited_by: author(db.last_edited_by ?? db.created_by) as ExtractPage['last_edited_by'],
      in_trash: db.in_trash === true,
      is_locked: db.is_locked === true,
      properties: { title: { id: 'title', type: 'title', title: db.title ?? [] } as ExtractPage['properties'][string] },
    });
    const at = { created_time: db.created_time, last_edited_time: db.last_edited_time };
    trees.set(dbId, [{ object: 'block', id: block, type: 'child_database', has_children: false, in_trash: false, ...at, child_database: { title: titleText(db.title) }, children: [] } as unknown as ExtractTree]);
  }

  // Databases: one ErNation database per data source (P8-R88).
  const liveDbs = new Map<string, DbEntry>();
  const dbOfDs = new Map<string, string>();
  const ernOf = new Map<string, string[]>();
  for (const db of databases.values()) {
    if (linkedCopies.has(db.id)) continue;
    const leftOut = partialCopies.get(db.id);
    const refs = (db.data_sources ?? []).filter((r) => !leftOut?.has(uuidOf(r.id) ?? r.id));
    const ids = refs.map((ref, i) => (i === 0 ? db.id : uuidOf(ref.id) ?? ref.id));
    ernOf.set(db.id, ids);
    if (db.in_trash || gone.has(db.id) || !reachedDb(db.id)) {
      for (const e of ids) trashed.add(e);
      continue;
    }
    const title = titleText(db.title);
    refs.forEach((ref, i) => {
      const ds = dataSources.get(ref.id) ?? dataSources.get(uuidOf(ref.id) ?? '');
      if (!ds) throw new TransformError('data_source_missing', db.id, ref.id);
      const ern = ids[i]!;
      const dsName = (ref.name ?? '').trim() || titleText(ds.title) || 'Adsız';
      const name = refs.length > 1 ? Array.from(`${title} — ${dsName}`).slice(0, MAX_TITLE).join('') : title;
      liveDbs.set(ern, { ern, db, ds: { ...ds, parent: { type: 'database_id', database_id: ern } }, name, first: i === 0, order: i });
      dbOfDs.set(ds.id, ern);
    });
  }
  // A data source no live database lists any more (Notion dropped it): its ErNation database is gone (review round 2).
  for (const ds of dataSources.keys()) if (!dbOfDs.has(ds) && ![...ernOf.values()].some((ids) => ids.includes(ds)) && ctx.loaded?.(ds)) trashed.add(ds);
  const plain = new Map<string, ExtractPage>();
  const rows = new Map<string, { page: ExtractPage; db: string }>();
  for (const p of pages.values()) {
    if (isRow(p)) {
      const parent = p.parent as { data_source_id?: string; database_id?: string };
      const notionDb = parent.database_id ? (uuidOf(parent.database_id) ?? parent.database_id) : undefined;
      const dbGone = notionDb !== undefined && databases.has(notionDb) && !liveDbs.has(notionDb);
      if (p.in_trash || gone.has(p.id) || !reachedRow(p.id)) {
        trashed.add(p.id);
        continue;
      }
      if (dbGone) continue; // in the trash with its database
      const ds = parent.data_source_id ? (uuidOf(parent.data_source_id) ?? parent.data_source_id) : undefined;
      const byDb = notionDb !== undefined && (ernOf.get(notionDb)?.length ?? 0) === 1 ? notionDb : undefined;
      const db = (ds !== undefined ? dbOfDs.get(ds) : undefined) ?? (ds === undefined ? byDb : undefined);
      // A row is never filed under another data source's database (review I4).
      if (!db && ds !== undefined && trashed.has(ds)) {
        trashed.add(p.id);
        continue;
      }
      if (!db) throw new TransformError('row_without_database', p.id, ds ?? notionDb ?? 'unknown');
      rows.set(p.id, { page: p, db });
    } else if (p.in_trash || gone.has(p.id) || !reachedPage(p.id)) trashed.add(p.id);
    else plain.set(p.id, p);
  }
  const migrated = new Set([...plain.keys(), ...liveDbs.keys(), ...rows.keys()]);

  // Schemas (F3, F11, F12): unique-id prefixes in capitals, self two-way pairs as one pair.
  const tctx: TransformCtx = createTransformCtx({
    origin: ctx.origin,
    people: new Map(ctx.people),
    migrated,
    report: ctx.report,
    inventory: { templates: inventory.templates, ...(inventory.date_formats ? { date_formats: inventory.date_formats } : {}) },
    uidPrefixes: uidPrefixesFor(liveDbs, ctx.uidPrefixes),
  });
  const { phaseA, full, prefixes } = transformSchemas(liveDbs, tctx);

  // Where every block lives, and the original synced blocks.
  const blockOwner = new Map<string, string>();
  const synced = new Map<string, NotionBlockTree>();
  for (const [owner, tree] of trees) {
    eachTree(tree, (b) => {
      blockOwner.set(b.id, owner);
      if (b.type === 'synced_block' && (b.synced_block as { synced_from?: unknown } | undefined)?.synced_from == null) synced.set(b.id, b as unknown as NotionBlockTree);
    });
  }
  // A link or mention of a linked copy goes to the page that holds its linked view (P8-R99): the copy's
  // block sits in that page's body (a root copy is a page of its own, linked by its own id).
  const aliases = new Map<string, string>();
  for (const dbId of linkedCopies.keys()) {
    if (linkBlockOf.has(dbId)) continue;
    const host = blockOwner.get(dbId) ?? (() => {
      const p = databases.get(dbId)!.parent as { type?: string; page_id?: string; block_id?: string };
      if (p.type === 'page_id' && p.page_id) return uuidOf(p.page_id) ?? p.page_id;
      if (p.type === 'block_id' && p.block_id) return blockOwner.get(uuidOf(p.block_id) ?? p.block_id);
      return undefined;
    })();
    if (host !== undefined && migrated.has(host)) {
      aliases.set(dbId, host);
      migrated.add(dbId);
    }
  }
  tctx.aliases = aliases;
  const inlineDatabases = new Set([...liveDbs.values()].filter((x) => x.first && x.db.is_inline).map((x) => x.ern));
  // A linked database's views as the REST extract read them (the inventory's are MCP's).
  const restViews = new WeakSet<object[]>();
  const linkedOverrides: Record<string, { type: 'linked_view'; data_source_id: string; data_source_ids?: string[] }> = {};
  const linkedViewDefs: Record<string, object[]> = {};
  for (const [dbId, sources] of linkedCopies) {
    const block = linkBlockOf.get(dbId) ?? dbId;
    linkedOverrides[block] = { type: 'linked_view', data_source_id: sources[0]!, ...(sources.length > 1 ? { data_source_ids: sources } : {}) };
    const v = viewFiles.get(dbId);
    if (v?.views) {
      linkedViewDefs[block] = v.views;
      if (v.source !== 'mcp') restViews.add(v.views);
    }
  }
  const viewsOf = (defs: object[] | null, dbId: string): FullView[] =>
    transformViews(defs, defs !== null && restViews.has(defs) ? 'rest' : 'mcp', full.get(dbId) ?? { properties: [], sub_items: null }, tctx, dbId, full);
  const bodies = new Map<string, ReturnType<typeof transformBlocks>>();
  const bodyOf = (pageId: string) => {
    let b = bodies.get(pageId);
    if (!b) {
      const blocksCtx: BlocksCtx = {
        ...tctx,
        pageId,
        dataSources: tctx.dataSources,
        overrides: { ...linkedOverrides, ...inventory.overrides },
        views: { ...linkedViewDefs, ...(inventory.views ?? {}) },
        inlineDatabases,
        synced,
        viewsOf,
      };
      b = transformBlocks((trees.get(pageId) ?? []) as unknown as NotionBlockTree[], blocksCtx);
      bodies.set(pageId, b);
    }
    return b;
  };
  const content = (pageId: string): Block[] | null => {
    if (!trees.has(pageId)) return null;
    // Page references by id only (P5b-R45): a page mention's text from Notion is not kept.
    const blocks = stripRefTitles(bodyOf(pageId).blocks);
    const placeholders = (JSON.stringify(blocks).match(/ernfile:/g) ?? []).length;
    return cutBody(pageId, blocks, ctx.report, placeholders * 256);
  };
  /** A database's views: the ones naming its data source, else (no view names one) all for the first data source. */
  const viewsFor = (e: DbEntry): { views: object[] | null; source: 'rest' | 'mcp' } => {
    const v = viewFiles.get(e.db.id);
    const list = v?.views ?? null;
    const source = v?.source ?? 'mcp';
    if (list === null) return { views: null, source };
    const named = list.filter((x) => typeof (x as { data_source_id?: unknown }).data_source_id === 'string');
    if (named.length === 0) return { views: e.first ? list : null, source };
    return { views: named.filter((x) => uuidOf((x as { data_source_id: string }).data_source_id) === uuidOf(e.ds.id)), source };
  };

  // Teamspaces (F26).
  const teamspaceId = new Map<string, string>();
  const out: LoadRecord[] = [];
  for (const t of inventory.teamspaces) {
    const id = t.target.mode === 'existing' ? t.target.teamspace : t.notion_id;
    teamspaceId.set(t.notion_id, id);
    out.push({
      kind: 'teamspace',
      id,
      source_id: t.notion_id,
      mode: t.target.mode,
      name: t.name,
      icon: null,
      access: t.access,
      is_default: t.target.mode === 'new' ? t.target.is_default : false,
      members: t.members.map((m) => ({ user: person(ctx, m.notion_user, t.notion_id), role: m.role })),
      hash: '',
    });
  }

  // Phase A: the tree of plain pages and databases, parents first, siblings in Notion order (F27, F28).
  const roots = new Map(inventory.roots.map((r) => [r.id, r]));
  const nodeIds = new Set([...plain.keys(), ...liveDbs.keys()]);
  const parentOf = (id: string): string | null => {
    const obj = (plain.get(id) ?? liveDbs.get(id)?.db)!;
    const p = obj.parent as Record<string, unknown>;
    if (p.type === 'page_id') return uuidOf(p.page_id) ?? null;
    if (p.type === 'block_id') {
      const block = uuidOf(p.block_id);
      return block ? (blockOwner.get(block) ?? null) : null;
    }
    return null;
  };
  /** The order of child pages and databases in a parent's body. */
  const childOrder = new Map<string, number>();
  for (const tree of trees.values()) {
    let i = 0;
    eachTree(tree, (b) => {
      if (b.type === 'child_page' || b.type === 'child_database') {
        const id = uuidOf(b.id);
        if (id && !childOrder.has(id)) childOrder.set(id, i++);
      }
    });
  }
  const orderOf = (id: string) => {
    const e = liveDbs.get(id);
    return e ? (childOrder.get(e.db.id) ?? Infinity) + e.order / 1000 : (childOrder.get(id) ?? Infinity);
  };
  const isRoot = (id: string) => roots.has(liveDbs.get(id)?.db.id ?? id);
  const children = new Map<string, string[]>();
  for (const id of nodeIds) {
    if (isRoot(id)) continue;
    const parent = parentOf(id);
    if (parent === null || !migrated.has(parent)) {
      // Under a page Notion trashed, deleted or moved away: it goes to the trash with that page.
      if (parent !== null && (trashed.has(parent) || pages.has(parent) || databases.has(parent))) {
        trashed.add(id);
        continue;
      }
      throw new TransformError('parent_missing', id, parent ?? 'workspace');
    }
    children.set(parent, [...(children.get(parent) ?? []), id]);
  }
  const created = (id: string) => (plain.get(id) ?? liveDbs.get(id)?.db)?.created_time ?? '';
  for (const list of children.values()) list.sort((a, b) => orderOf(a) - orderOf(b) || created(a).localeCompare(created(b)) || a.localeCompare(b));

  // Positions (P8-R87): each group in Notion's order, keeping earlier positions the order allows.
  const prev = ctx.previousPositions ?? new Map<string, string>();
  const place = (ids: string[]) => {
    for (const [id, p] of stablePositions(ids, prev)) extras.positions.set(id, p);
  };
  const rootGroups = new Map<string, string[]>();
  const rootParents = new Map<string, { parent: ImportParent; acl: ImportAcl; owner: string }>();
  for (const root of inventory.roots) {
    const ids = liveDbs.has(root.id) ? [...liveDbs.values()].filter((e) => e.db.id === root.id).map((e) => e.ern) : nodeIds.has(root.id) ? [root.id] : [];
    if (ids.length === 0) {
      // A root Notion trashed is sent as trash; one the read never reached means the read is incomplete.
      if (trashed.has(root.id) || pages.get(root.id)?.in_trash || databases.get(root.id)?.in_trash) continue;
      throw new TransformError('root_missing', root.id);
    }
    const space = root.space_override ?? root.space;
    const parent: ImportParent = space.kind === 'teamspace' ? { kind: 'teamspace', id: teamspaceId.get(space.teamspace) ?? space.teamspace } : { kind: 'private', owner: person(ctx, space.owner, root.id) };
    const grants = rootGrants(root.shares ?? [], ctx, root.id);
    extras.grants.set(root.id, canonicalJson(grants));
    const group = parent.kind === 'teamspace' ? `t:${parent.id}` : `p:${parent.owner}`;
    rootGroups.set(group, [...(rootGroups.get(group) ?? []), ...ids]);
    for (const id of ids) rootParents.set(id, { parent, acl: grants.length > 0 ? { grants } : 'inherit', owner: root.owner });
  }
  // What hangs from a root (directly, or under a row of a database that does): the rest went with
  // something Notion trashed, deleted or moved away, and goes to the trash with it.
  const live = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    const visit = (id: string) => {
      if (live.has(id)) return;
      live.add(id);
      grew = true;
      for (const c of children.get(id) ?? []) visit(c);
    };
    for (const id of rootParents.keys()) visit(id);
    for (const [rid, r] of rows) if (live.has(r.db) && !live.has(rid)) visit(rid);
  }
  for (const id of nodeIds) if (!live.has(id)) trashed.add(id);
  for (const [rid, r] of rows) if (!live.has(r.db)) rows.delete(rid);
  for (const [parent, list] of children) {
    if (!live.has(parent)) children.delete(parent);
    else children.set(parent, list.filter((c) => live.has(c)));
  }
  for (const id of [...liveDbs.keys()]) if (!live.has(id)) liveDbs.delete(id);
  for (const id of [...full.keys()]) if (!live.has(id)) full.delete(id);
  for (const ids of rootGroups.values()) place(ids);
  for (const ids of children.values()) place(ids);

  const rootOwner = new Map<string, string>();
  const phaseARecords: LoadRecord[] = [];
  const emit = (id: string, parent: ImportParent, acl: ImportAcl, owner: string) => {
    rootOwner.set(id, owner);
    const position = extras.positions.get(id)!;
    const db = liveDbs.get(id);
    if (db) phaseARecords.push(databaseRecord(db, parent, acl, position, owner));
    else phaseARecords.push(pageRecord(plain.get(id)!, parent, acl, position));
    for (const c of children.get(id) ?? []) emit(c, { kind: 'page', id }, 'inherit', owner);
  };
  const pageRecord = (p: ExtractPage, parent: ImportParent, acl: ImportAcl, position: string): LoadRecord => {
    const m = rowMeta(p as unknown as NotionPage, tctx);
    const titleProp = Object.values(p.properties).find((v) => v.type === 'title');
    return {
      kind: 'page',
      id: p.id,
      parent,
      acl,
      title: titleText(titleProp?.title),
      icon: mapIcon(p.icon as NotionIcon | null, { report: ctx.report, pageId: p.id }),
      cover: mapCover(p.cover as NotionCover | null, { report: ctx.report, pageId: p.id }),
      position,
      created_by: m.created_by,
      created_at: m.created_at,
      edited_by: m.edited_by,
      edited_at: m.edited_at,
      locked: m.locked,
      content: content(p.id),
      hash: '',
    };
  };
  const databaseRecord = (e: DbEntry, parent: ImportParent, acl: ImportAcl, position: string, owner: string): LoadRecord => {
    const { db, ds, ern } = e;
    const by = (u: unknown) => (typeof (u as { id?: unknown } | undefined)?.id === 'string' ? person(ctx, (u as { id: string }).id, db.id) : person(ctx, owner, db.id));
    const numbers = [...rows.values()].filter((r) => r.db === ern).map((r) => rowMeta(r.page as unknown as NotionPage, tctx).unique_num ?? 0);
    const schema = phaseA.get(ern)!;
    return {
      kind: 'database',
      id: ern,
      parent,
      acl,
      data_source_id: ds.id,
      inline: e.first && db.is_inline === true,
      schema,
      views: [defaultView('table', schema, { id: uuidv5(`${ern}:phase-a-view`), name: '' })],
      uid_prefix: prefixes.get(ern) ?? null,
      next_unique_id: Math.max(1, ...numbers.map((n) => n + 1)),
      title: e.name,
      icon: mapIcon(db.icon as NotionIcon | null, { report: ctx.report, pageId: db.id }),
      cover: mapCover(db.cover as NotionCover | null, { report: ctx.report, pageId: db.id }),
      position,
      created_by: by(db.created_by),
      created_at: ms(db.created_time, db.id),
      edited_by: by(db.last_edited_by ?? db.created_by),
      edited_at: ms(db.last_edited_time, db.id),
      locked: db.is_locked === true,
      description: description(e),
      content: null,
      hash: '',
    };
  };
  /**
   * A database's description (Plan 7 Task 9b): its data source's, else the Notion database's, read
   * as rich text like every other (people and pages mapped, unsafe links dropped and reported), as
   * the inline content the record carries; one over ErNation's text limit is left out and reported.
   */
  const description = (e: DbEntry): InlineContent[] | null => {
    const own = (e.ds as { description?: unknown }).description;
    const raw = Array.isArray(own) && own.length > 0 ? own : (e.db as { description?: unknown }).description;
    if (!Array.isArray(raw) || raw.length === 0) return null;
    const inline = readRichText(raw, richTextRefs(tctx, e.db.id));
    const checked = databaseDescription(inline);
    if (checked.ok) return checked.value;
    ctx.report.add({ kind: 'dropped', object: e.db.id, what: 'text:too_long', detail: `description:${e.ds.id}` });
    return null;
  };
  for (const [id, r] of rootParents) emit(id, r.parent, r.acl, r.owner);
  // Pages and databases under rows: after their rows (the order below moves them).
  for (const [parent, list] of children) {
    if (!rows.has(parent)) continue;
    const owner = rootOwner.get(rows.get(parent)!.db) ?? inventory.roots[0]?.owner ?? '';
    for (const id of list) emit(id, { kind: 'page', id: parent }, 'inherit', owner);
  }
  out.push(...phaseARecords);

  // Rows in Notion's order (P8-R87): the full read's listing, rows it did not list after them.
  const rowsOf = new Map<string, { page: ExtractPage; db: string }[]>();
  for (const e of liveDbs.values()) {
    const mine = [...rows.values()].filter((r) => r.db === e.ern);
    const order = rowOrders.get(e.ds.id) ?? rowOrders.get(uuidOf(e.ds.id) ?? '') ?? [];
    const at = new Map(order.map((rid, i) => [rid, i]));
    mine.sort((a, b) => (at.get(a.page.id) ?? Infinity) - (at.get(b.page.id) ?? Infinity) || a.page.created_time.localeCompare(b.page.created_time) || a.page.id.localeCompare(b.page.id));
    rowsOf.set(e.ern, mine);
    place(mine.map((r) => r.page.id));
  }
  const rowRecord = (r: { page: ExtractPage; db: string }, phaseAOnly: boolean): LoadRecord => {
    const p = r.page;
    const schema = full.get(r.db)!;
    const items: Record<string, object[]> = {};
    for (const [prop, item] of Object.entries(itemFiles.get(p.id) ?? {})) if (item.object === 'list' && Array.isArray(item.results)) items[prop] = item.results;
    const values = transformValues(p as unknown as NotionPage, schema, tctx, items);
    const titleId = schema.properties.find((x) => x.type === 'title')?.id ?? 'title';
    const title = typeof values[titleId] === 'string' ? (values[titleId] as string) : '';
    delete values[titleId];
    delete values.title;
    if (phaseAOnly) {
      const keep = new Set(phaseA.get(r.db)!.properties.map((x) => x.id));
      for (const k of Object.keys(values)) if (!keep.has(k)) delete values[k];
    }
    const m = rowMeta(p as unknown as NotionPage, tctx);
    return {
      kind: 'row',
      id: p.id,
      db: r.db,
      props: values,
      unique_num: m.unique_num,
      title,
      icon: mapIcon(p.icon as NotionIcon | null, { report: ctx.report, pageId: p.id }),
      cover: mapCover(p.cover as NotionCover | null, { report: ctx.report, pageId: p.id }),
      position: extras.positions.get(p.id)!,
      created_by: m.created_by,
      created_at: m.created_at,
      edited_by: m.edited_by,
      edited_at: m.edited_at,
      locked: m.locked,
      content: content(p.id),
      hash: '',
    };
  };
  // A row that holds pages or databases goes first with its Phase A values (review M1): a database in
  // it may share a relation component with the row's own database.
  for (const parent of children.keys()) {
    const r = rows.get(parent);
    if (!r) continue;
    const stub = rowRecord(r, true);
    extras.stubs.add(stub);
    out.push(stub);
  }

  // Phase B: one `schemas` record per connected component, with the views (F3).
  const component = components(full);
  for (const dbs of component) {
    const key = `schemas:${[...dbs].sort()[0]}`;
    out.push({
      kind: 'schemas',
      id: key,
      schemas: [...dbs].sort().map((d) => {
        const v = viewsFor(liveDbs.get(d)!);
        return { db: d, schema: full.get(d)!, views: transformViews(v.views, v.source, full.get(d)!, tctx, d, full) };
      }),
      hash: '',
    });
  }

  // Linked views of every body (F19), plain pages first, then rows.
  const allRows = [...rowsOf.values()].flat();
  const bodyPages = [...phaseARecords.filter((r) => r.kind === 'page').map((r) => r.id), ...allRows.map((r) => r.page.id)];
  for (const id of bodyPages) for (const lv of bodyOf(id).linkedViews) out.push({ ...lv, hash: '' });

  for (const r of allRows) out.push(rowRecord(r, false));

  // Comment threads (F17), per page in the order above.
  for (const id of bodyPages) {
    const list = comments.get(id);
    if (!list?.length) continue;
    const threads = transformThreads(list, { ...tctx, pageId: id, anchors: bodyOf(id).anchors });
    extras.threads.set(id, threads.map((t) => t.id));
    out.push(...threads);
  }

  // Favorites of people with an account, in the inventory's order.
  const favPositions = new Map<string, string | null>();
  for (const f of inventory.favorites) {
    if (!migrated.has(f.page)) continue;
    const user = ctx.people.get(f.notion_user);
    if (!user || (ctx.statuses && ctx.statuses.get(user) !== 'active')) continue;
    const position = between(favPositions.get(user) ?? null, null);
    favPositions.set(user, position);
    out.push({ kind: 'favorite', user, page: f.page, position, hash: '' });
  }

  // A root whose grants changed since the last load (delta): its share record (F22).
  const shares: LoadRecord[] = [];
  for (const root of inventory.roots) {
    const before = ctx.previousGrants?.get(root.id);
    const now = extras.grants.get(root.id);
    if (before === undefined || now === undefined || before === now || !migrated.has(root.id)) continue;
    const share: LoadRecord = { kind: 'share', page: root.id, grants: JSON.parse(now) as ImportGrant[], hash: '' };
    shares.push(share);
    out.push(share);
  }

  // Trash (F25): what Notion trashed, deleted or moved out of the roots, when an earlier load sent it.
  for (const id of [...trashed].sort()) if (ctx.loaded?.(id)) out.push({ kind: 'trash', id, hash: '' });

  for (const r of out) r.hash = recordHash(r);
  for (const s of shares) if (s.kind === 'share') extras.shares.set(s.page, s.hash);
  return orderRecords(out, extras.stubs);
}

/**
 * Positions for `ids` in this order: the longest run of earlier positions that is still in order is
 * kept (so a row added in the middle is the only one sent again), the rest go between their neighbours.
 */
export function stablePositions(ids: readonly string[], prev: ReadonlyMap<string, string>): Map<string, string> {
  const known = ids.map((id) => prev.get(id) ?? null);
  // Longest strictly increasing run of known positions (patience sorting).
  const tails: number[] = [];
  const back = new Array<number>(ids.length).fill(-1);
  for (let i = 0; i < ids.length; i++) {
    const p = known[i];
    if (p === null || p === undefined) continue;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (known[tails[mid]!]! < p) lo = mid + 1;
      else hi = mid;
    }
    back[i] = lo > 0 ? tails[lo - 1]! : -1;
    tails[lo] = i;
  }
  const kept = new Set<number>();
  for (let i = tails.length ? tails[tails.length - 1]! : -1; i >= 0; i = back[i]!) kept.add(i);
  const out = new Map<string, string>();
  let last: string | null = null;
  for (let i = 0; i < ids.length; i++) {
    if (kept.has(i)) {
      last = known[i]!;
      out.set(ids[i]!, last);
      continue;
    }
    let next: string | null = null;
    for (let j = i + 1; j < ids.length; j++) if (kept.has(j)) {
      next = known[j]!;
      break;
    }
    last = between(last, next);
    out.set(ids[i]!, last);
  }
  return out;
}

function person(ctx: PlanCtx, notionUser: string, object: string): string {
  const id = ctx.people.get(notionUser);
  if (id === undefined) throw new TransformError('person_unmapped', object, notionUser);
  return id;
}

/** A root's inventory shares → grants (F22, F27): people with an account or a placeholder, each once. */
function rootGrants(shares: { notion_user: string; level: string }[], ctx: PlanCtx, object: string): ImportGrant[] {
  const out = new Map<string, Level>();
  for (const s of shares) {
    const user = person(ctx, s.notion_user, object);
    const status = ctx.statuses?.get(user);
    if (status !== undefined && status !== 'active' && status !== 'placeholder') continue;
    out.set(`u:${user}`, LEVELS[s.level]!);
  }
  return [...out].map(([principal, level]) => ({ principal, level }));
}

function sortedRows(rows: Map<string, { page: ExtractPage; db: string }>) {
  return [...rows.values()].sort((a, b) => a.page.created_time.localeCompare(b.page.created_time) || a.page.id.localeCompare(b.page.id));
}

/**
 * Two-way partners by Notion's `synced_property_name` when its id does not name a property of the
 * target (ids and names differ in encoding across Notion's answers); a self two-way relation is one
 * pair whose sides name each other (P7 Task 9b gives ErNation distinct self partners), never two.
 */
/**
 * Database id → its unique-id prefix: the one the user picked (`migrate.config.json` `uidPrefixes`,
 * F11), else Notion's in capitals when Notion's has lower-case letters (a prefix kept as it is needs
 * no entry). Shared by buildRecords and preflight.
 */
export function uidPrefixesFor(dbs: ReadonlyMap<string, { ds: NotionDataSource }>, picked?: ReadonlyMap<string, string>): Map<string, string> {
  const out = new Map(picked ?? []);
  for (const [dbId, { ds }] of dbs) {
    if (out.has(dbId)) continue;
    const uid = Object.values(ds.properties).find((p) => p.type === 'unique_id');
    const prefix = (uid?.unique_id as { prefix?: unknown } | undefined)?.prefix;
    if (typeof prefix === 'string' && prefix !== '' && prefix.toUpperCase() !== prefix) out.set(dbId, prefix.toUpperCase());
  }
  return out;
}

/**
 * The Phase A and full schema of every database in `dbs` (ErNation id → its data source, every data
 * source of the run registered by this call), self two-way pairs as one pair, Phase A's unique id in
 * step with the full schema's prefix (the DO checks them equal), and each database's transform
 * warnings (what preflight stops on). `tctx.uidPrefixes` comes from uidPrefixesFor. Shared by
 * buildRecords and preflight, so both judge the same schemas.
 */
export function transformSchemas(
  dbs: ReadonlyMap<string, { ds: NotionDataSource }>,
  tctx: TransformCtx,
): { phaseA: Map<string, Schema>; full: Map<string, Schema>; prefixes: Map<string, string | null>; warnings: Map<string, string[]> } {
  indexDataSources([...dbs.values()].map((x) => x.ds), tctx);
  const phaseA = new Map<string, Schema>();
  const full = new Map<string, Schema>();
  const prefixes = new Map<string, string | null>();
  const warnings = new Map<string, string[]>();
  for (const [dbId, { ds }] of dbs) {
    const s = transformSchema(ds, tctx);
    phaseA.set(dbId, s.phaseA);
    full.set(dbId, s.full);
    prefixes.set(dbId, s.uidPrefix);
    if (s.warnings.length > 0) warnings.set(dbId, s.warnings);
  }
  pairPartners(full, dbs);
  for (const [dbId, s] of full) {
    const uid = s.properties.find((p) => p.type === 'unique_id');
    const a = phaseA.get(dbId)!.properties.find((p) => p.type === 'unique_id');
    if (uid && a) a.config = uid.config;
  }
  return { phaseA, full, prefixes, warnings };
}

function pairPartners(full: Map<string, Schema>, dbs: ReadonlyMap<string, { ds: NotionDataSource }>): void {
  for (const [dbId, schema] of full) {
    const raw = dbs.get(dbId)!.ds.properties;
    for (const p of schema.properties) {
      if (p.type !== 'relation' || p.config.partner === null) continue;
      const target = full.get(p.config.target);
      if (!target) {
        p.config = { ...p.config, partner: null };
        continue;
      }
      if (target.properties.some((t) => t.id === p.config.partner && t.type === 'relation')) continue;
      const source = Object.values(raw).find((x) => x.id === p.id);
      const dual = ((source?.relation as Record<string, unknown> | undefined)?.dual_property ?? {}) as { synced_property_name?: unknown };
      const name = typeof dual.synced_property_name === 'string' ? cleanName(dual.synced_property_name) : null;
      const found = name === null ? undefined : target.properties.find((t): t is PropertyDef & { type: 'relation' } => t.type === 'relation' && t.name === name);
      p.config = { ...p.config, partner: found?.id ?? null };
    }
  }
}

/** Databases joined by relations (the DO validates a component's schemas together, F3). */
function components(schemas: Map<string, Schema>): Set<string>[] {
  const parent = new Map([...schemas.keys()].map((k) => [k, k]));
  const root = (k: string): string => {
    let r = k;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(k, r);
    return r;
  };
  for (const [db, s] of schemas) for (const p of s.properties) if (p.type === 'relation' && schemas.has(p.config.target)) parent.set(root(db), root(p.config.target));
  const out = new Map<string, Set<string>>();
  for (const db of schemas.keys()) {
    const r = root(db);
    if (!out.has(r)) out.set(r, new Set());
    out.get(r)!.add(db);
  }
  return [...out.values()];
}

// --- dependencies and order ------------------------------------------------------------------------

export type DependencyIndex = { teamspaceKey: Map<string, string>; schemasKey: Map<string, string> };

export function dependencyIndex(records: readonly LoadRecord[]): DependencyIndex {
  const teamspaceKey = new Map<string, string>();
  const schemasKey = new Map<string, string>();
  for (const r of records) {
    if (r.kind === 'teamspace') teamspaceKey.set(r.id, r.source_id);
    if (r.kind === 'schemas') for (const s of r.schemas) schemasKey.set(s.db, r.id);
  }
  return { teamspaceKey, schemasKey };
}

/** The keys a record waits for: what the DO answers `deferred` (or refuses) without. */
export function recordDeps(r: LoadRecord, idx: DependencyIndex, stubs?: ReadonlySet<LoadRecord>): string[] {
  // A row's Phase A stub waits for its database only (review M1).
  if (r.kind === 'row' && stubs?.has(r)) return [r.db];
  const parentKey = (p: ImportParent) => (p.kind === 'teamspace' ? (idx.teamspaceKey.get(p.id) ?? p.id) : p.kind === 'page' || p.kind === 'database' ? p.id : null);
  const out: (string | null | undefined)[] = [];
  switch (r.kind) {
    case 'page':
    case 'database':
      out.push(parentKey(r.parent));
      break;
    case 'schemas':
      out.push(...r.schemas.map((s) => s.db));
      break;
    case 'row':
      out.push(r.db, idx.schemasKey.get(r.db));
      break;
    case 'linked_view':
      out.push(r.host, r.database, idx.schemasKey.get(r.database));
      break;
    case 'thread':
      out.push(r.page);
      break;
    case 'favorite':
    case 'share':
      out.push(r.page);
      break;
    case 'trash':
      out.push(r.id);
      break;
    default:
      break;
  }
  return [...new Set(out.filter((x): x is string => typeof x === 'string'))];
}

/** A stable order where every record comes after the records it waits for that are in the list. */
export function orderRecords(records: LoadRecord[], stubs?: ReadonlySet<LoadRecord>): LoadRecord[] {
  const idx = dependencyIndex(records);
  const present = new Set(records.map(recordKey));
  /** Keys with at least one record placed (a row's stub provides its key). */
  const emittedKeys = new Set<string>();
  const placed = new Set<LoadRecord>();
  const waiting = new Map<string, LoadRecord[]>();
  const out: LoadRecord[] = [];
  const missing = (r: LoadRecord) => recordDeps(r, idx, stubs).filter((d) => present.has(d) && d !== recordKey(r) && !emittedKeys.has(d));
  const place = (r: LoadRecord) => {
    const stack = [r];
    while (stack.length) {
      const x = stack.pop()!;
      if (placed.has(x)) continue;
      out.push(x);
      placed.add(x);
      const key = recordKey(x);
      if (emittedKeys.has(key)) continue;
      emittedKeys.add(key);
      const released = waiting.get(key) ?? [];
      waiting.delete(key);
      for (const w of released.reverse()) if (!placed.has(w) && missing(w).length === 0) stack.push(w);
    }
  };
  for (const r of records) {
    const m = missing(r);
    if (m.length === 0) place(r);
    else for (const d of m) waiting.set(d, [...(waiting.get(d) ?? []), r]);
  }
  // A cycle (not expected: parents form a tree, rows that hold databases go first as stubs) keeps the given order.
  for (const r of records) if (!placed.has(r)) place(r);
  return out;
}
