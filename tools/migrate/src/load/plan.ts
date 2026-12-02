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
  blocksToMarkdown,
  blocksToSearchText,
  cleanName,
  defaultView,
  MAX_CONTENT_JSON_BYTES,
  MAX_SEARCH_BODY,
  MAX_TITLE,
  normalizeForSearch,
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
import { rowMeta, transformValues } from '../transform/values';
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
const utf8 = new TextEncoder();

/**
 * Whether a body fits as the server stores a new page (worker/src/import/apply.ts `bodyColumns`,
 * rooms/flush.ts `rowFits`): its JSON at most MAX_CONTENT_JSON_BYTES, and the JSON, markdown, search
 * text and folded search body together within it as UTF-8. `slack`: bytes kept free (file addresses
 * the sender swaps in later are longer than their placeholders).
 */
export function bodyFits(blocks: Block[], slack = 0): boolean {
  if (blocks.length === 0) return true;
  const max = MAX_CONTENT_JSON_BYTES - slack;
  const cj = JSON.stringify(blocks);
  if (cj.length > max || utf8.encode(cj).byteLength > max) return false;
  const ct = blocksToSearchText(blocks);
  const cm = blocksToMarkdown(blocks);
  const sb = normalizeForSearch(ct).slice(0, MAX_SEARCH_BODY);
  const cols = [cj, cm, ct, sb];
  const chars = cols.reduce((n, s) => n + s.length, 0);
  if (chars > max) return false;
  if (chars * 3 <= max) return true;
  return cols.reduce((n, s) => n + utf8.encode(s).byteLength, 0) <= max;
}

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

function readAll<T>(dir: string, kind: string): Map<string, T> {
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
  /** Whether a record key is loaded (the ledger): a trashed object is sent as `trash` only when it is. */
  loaded?: (key: string) => boolean;
  /** Rows gone from Notion (delta trash detection): sent as `trash`, never as rows. */
  gone?: ReadonlySet<string>;
};

/** What buildRecords leaves for the sender besides the records: each root's grants, for map/grants.json. */
export type PlanExtras = { grants: Map<string, string> };

/**
 * The run folder's extract → import records in load order, each with its hash. Throws a
 * TransformError for what preflight must have caught (an unmapped person, a page whose parent is
 * nowhere in the extract).
 */
export function buildRecords(dir: string, inventory: Inventory, ctx: PlanCtx, extras: PlanExtras = { grants: new Map() }): LoadRecord[] {
  const pages = readAll<ExtractPage>(dir, 'pages');
  const databases = readAll<NotionDatabase>(dir, 'databases');
  const dataSources = readAll<NotionDataSource & { properties: NotionDataSource['properties'] }>(dir, 'data_sources');
  const trees = readAll<ExtractTree[]>(dir, 'blocks');
  const comments = readAll<NotionComment[]>(dir, 'comments');
  const viewFiles = readAll<ExtractedViews>(dir, 'views');
  const itemFiles = readAll<ItemsFile>(dir, 'property_items');
  const gone = ctx.gone ?? new Set<string>();

  // What is live: databases with their data source, plain pages, and rows of live databases.
  const liveDbs = new Map<string, { db: NotionDatabase; ds: NotionDataSource }>();
  const dbOfDs = new Map<string, string>();
  for (const db of databases.values()) {
    const dsId = db.data_sources?.[0]?.id;
    const ds = dsId ? dataSources.get(dsId) : undefined;
    if (db.in_trash || !ds) continue;
    liveDbs.set(db.id, { db, ds: { ...ds, parent: { type: 'database_id', database_id: db.id } } });
    dbOfDs.set(ds.id, db.id);
  }
  const plain = new Map<string, ExtractPage>();
  const rows = new Map<string, { page: ExtractPage; db: string }>();
  for (const p of pages.values()) {
    if (p.in_trash || gone.has(p.id)) continue;
    if (isRow(p)) {
      const parent = p.parent as { data_source_id?: string; database_id?: string };
      const db = (parent.data_source_id && dbOfDs.get(parent.data_source_id)) || (parent.database_id && liveDbs.has(parent.database_id) ? parent.database_id : undefined);
      if (db) rows.set(p.id, { page: p, db });
    } else plain.set(p.id, p);
  }
  const migrated = new Set([...plain.keys(), ...liveDbs.keys(), ...rows.keys()]);

  // Schemas (F3, F11, F12): unique-id prefixes in capitals, self two-way pairs as one pair.
  const uidPrefixes = new Map(ctx.uidPrefixes ?? []);
  for (const [dbId, { ds }] of liveDbs) {
    if (uidPrefixes.has(dbId)) continue;
    const uid = Object.values(ds.properties).find((p) => p.type === 'unique_id');
    const prefix = (uid?.unique_id as { prefix?: unknown } | undefined)?.prefix;
    if (typeof prefix === 'string' && prefix !== '' && prefix.toUpperCase() !== prefix) uidPrefixes.set(dbId, prefix.toUpperCase());
  }
  const tctx: TransformCtx = createTransformCtx({
    origin: ctx.origin,
    people: new Map(ctx.people),
    migrated,
    report: ctx.report,
    inventory: { templates: inventory.templates, ...(inventory.date_formats ? { date_formats: inventory.date_formats } : {}) },
    uidPrefixes,
  });
  indexDataSources([...liveDbs.values()].map((x) => x.ds), tctx);
  const phaseA = new Map<string, Schema>();
  const full = new Map<string, Schema>();
  const prefixes = new Map<string, string | null>();
  for (const [dbId, { ds }] of liveDbs) {
    const s = transformSchema(ds, tctx);
    phaseA.set(dbId, s.phaseA);
    full.set(dbId, s.full);
    prefixes.set(dbId, s.uidPrefix);
  }
  pairPartners(full, liveDbs);
  // Unique ids stay in step with the full schema's prefix (the DO checks them equal).
  for (const [dbId, s] of full) {
    const uid = s.properties.find((p) => p.type === 'unique_id');
    const a = phaseA.get(dbId)!.properties.find((p) => p.type === 'unique_id');
    if (uid && a) a.config = uid.config;
  }

  // Where every block lives, and the original synced blocks.
  const blockOwner = new Map<string, string>();
  const synced = new Map<string, NotionBlockTree>();
  for (const [owner, tree] of trees) {
    eachTree(tree, (b) => {
      blockOwner.set(b.id, owner);
      if (b.type === 'synced_block' && (b.synced_block as { synced_from?: unknown } | undefined)?.synced_from == null) synced.set(b.id, b as unknown as NotionBlockTree);
    });
  }
  const inlineDatabases = new Set([...liveDbs.values()].filter((x) => x.db.is_inline).map((x) => x.db.id));
  const viewsOf = (defs: object[] | null, dbId: string): FullView[] => transformViews(defs, 'mcp', full.get(dbId) ?? { properties: [], sub_items: null }, tctx, dbId, full);
  const bodies = new Map<string, ReturnType<typeof transformBlocks>>();
  const bodyOf = (pageId: string) => {
    let b = bodies.get(pageId);
    if (!b) {
      const blocksCtx: BlocksCtx = {
        ...tctx,
        pageId,
        dataSources: tctx.dataSources,
        overrides: inventory.overrides,
        ...(inventory.views ? { views: inventory.views } : {}),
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
    const blocks = bodyOf(pageId).blocks;
    const placeholders = (JSON.stringify(blocks).match(/ernfile:/g) ?? []).length;
    return cutBody(pageId, blocks, ctx.report, placeholders * 256);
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
  const children = new Map<string, string[]>();
  for (const id of nodeIds) {
    if (roots.has(id)) continue;
    const parent = parentOf(id);
    if (parent === null || !migrated.has(parent)) {
      // Under a page Notion trashed (or deleted): it goes to the trash with that page.
      if (parent !== null && (pages.get(parent)?.in_trash || gone.has(parent) || databases.get(parent)?.in_trash)) continue;
      throw new TransformError('parent_missing', id, parent ?? 'workspace');
    }
    children.set(parent, [...(children.get(parent) ?? []), id]);
  }
  const created = (id: string) => (plain.get(id) ?? liveDbs.get(id)?.db)?.created_time ?? '';
  for (const list of children.values()) list.sort((a, b) => (childOrder.get(a) ?? Infinity) - (childOrder.get(b) ?? Infinity) || created(a).localeCompare(created(b)) || a.localeCompare(b));

  const rootOwner = new Map<string, string>();
  const phaseARecords: LoadRecord[] = [];
  const positions = new Map<string, string | null>();
  const nextPosition = (group: string) => {
    const p = between(positions.get(group) ?? null, null);
    positions.set(group, p);
    return p;
  };
  const emit = (id: string, parent: ImportParent, acl: ImportAcl, group: string, owner: string) => {
    rootOwner.set(id, owner);
    const position = nextPosition(group);
    const db = liveDbs.get(id);
    if (db) phaseARecords.push(databaseRecord(db.db, db.ds, parent, acl, position, owner));
    else phaseARecords.push(pageRecord(plain.get(id)!, parent, acl, position));
    for (const c of children.get(id) ?? []) emit(c, { kind: 'page', id }, 'inherit', `page:${id}`, owner);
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
  const databaseRecord = (db: NotionDatabase, ds: NotionDataSource, parent: ImportParent, acl: ImportAcl, position: string, owner: string): LoadRecord => {
    const by = (u: unknown) => (typeof (u as { id?: unknown } | undefined)?.id === 'string' ? person(ctx, (u as { id: string }).id, db.id) : person(ctx, owner, db.id));
    const numbers = [...rows.values()].filter((r) => r.db === db.id).map((r) => rowMeta(r.page as unknown as NotionPage, tctx).unique_num ?? 0);
    const schema = phaseA.get(db.id)!;
    return {
      kind: 'database',
      id: db.id,
      parent,
      acl,
      data_source_id: ds.id,
      inline: db.is_inline === true,
      schema,
      views: [defaultView('table', schema, { id: uuidv5(`${db.id}:phase-a-view`), name: '' })],
      uid_prefix: prefixes.get(db.id) ?? null,
      next_unique_id: Math.max(1, ...numbers.map((n) => n + 1)),
      title: titleText(db.title),
      icon: mapIcon(db.icon as NotionIcon | null, { report: ctx.report, pageId: db.id }),
      cover: mapCover(db.cover as NotionCover | null, { report: ctx.report, pageId: db.id }),
      position,
      created_by: by(db.created_by),
      created_at: ms(db.created_time, db.id),
      edited_by: by(db.last_edited_by ?? db.created_by),
      edited_at: ms(db.last_edited_time, db.id),
      locked: db.is_locked === true,
      content: null,
      hash: '',
    };
  };
  for (const root of inventory.roots) {
    if (!nodeIds.has(root.id)) continue;
    const space = root.space_override ?? root.space;
    const parent: ImportParent = space.kind === 'teamspace' ? { kind: 'teamspace', id: teamspaceId.get(space.teamspace) ?? space.teamspace } : { kind: 'private', owner: person(ctx, space.owner, root.id) };
    const grants = rootGrants(root.shares ?? [], ctx, root.id);
    extras.grants.set(root.id, canonicalJson(grants));
    emit(root.id, parent, grants.length > 0 ? { grants } : 'inherit', parent.kind === 'teamspace' ? `t:${parent.id}` : `p:${parent.owner}`, root.owner);
  }
  // Pages and databases under rows: after their rows (the sort below moves them).
  for (const [parent, list] of children) {
    if (!rows.has(parent)) continue;
    const owner = rootOwner.get(rows.get(parent)!.db) ?? inventory.roots[0]?.owner ?? '';
    for (const id of list) emit(id, { kind: 'page', id: parent }, 'inherit', `page:${parent}`, owner);
  }
  out.push(...phaseARecords);

  // Phase B: one `schemas` record per connected component, with the views (F3).
  const component = components(full);
  const schemasKey = new Map<string, string>();
  for (const dbs of component) {
    const key = `schemas:${[...dbs].sort()[0]}`;
    for (const d of dbs) schemasKey.set(d, key);
    out.push({
      kind: 'schemas',
      id: key,
      schemas: [...dbs].sort().map((d) => {
        const v = viewFiles.get(d);
        return { db: d, schema: full.get(d)!, views: transformViews(v?.views ?? null, v?.source ?? 'mcp', full.get(d)!, tctx, d, full) };
      }),
      hash: '',
    });
  }

  // Linked views of every body (F19), plain pages first, then rows.
  const bodyPages = [...phaseARecords.filter((r) => r.kind === 'page').map((r) => r.id), ...sortedRows(rows).map((r) => r.page.id)];
  for (const id of bodyPages) for (const lv of bodyOf(id).linkedViews) out.push({ ...lv, hash: '' });

  // Rows, per database in Notion's order (created time; the API gives no manual order).
  for (const dbId of liveDbs.keys()) {
    let position: string | null = null;
    for (const r of sortedRows(rows).filter((x) => x.db === dbId)) {
      position = between(position, null);
      const p = r.page;
      const schema = full.get(dbId)!;
      const items: Record<string, object[]> = {};
      for (const [prop, item] of Object.entries(itemFiles.get(p.id) ?? {})) if (item.object === 'list' && Array.isArray(item.results)) items[prop] = item.results;
      const values = transformValues(p as unknown as NotionPage, schema, tctx, items);
      const titleId = schema.properties.find((x) => x.type === 'title')?.id ?? 'title';
      const title = typeof values[titleId] === 'string' ? (values[titleId] as string) : '';
      delete values[titleId];
      delete values.title;
      const m = rowMeta(p as unknown as NotionPage, tctx);
      out.push({
        kind: 'row',
        id: p.id,
        db: dbId,
        props: values,
        unique_num: m.unique_num,
        title,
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
      });
    }
  }

  // Comment threads (F17), per page in the order above.
  for (const id of bodyPages) {
    const list = comments.get(id);
    if (!list?.length) continue;
    out.push(...transformThreads(list, { ...tctx, pageId: id, anchors: bodyOf(id).anchors }));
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
  for (const root of inventory.roots) {
    const before = ctx.previousGrants?.get(root.id);
    const now = extras.grants.get(root.id);
    if (before === undefined || now === undefined || before === now) continue;
    out.push({ kind: 'share', page: root.id, grants: JSON.parse(now) as ImportGrant[], hash: '' });
  }

  // Trash (F25): what Notion trashed or deleted, when an earlier load sent it.
  const trashed = new Set<string>(gone);
  for (const p of pages.values()) if (p.in_trash) trashed.add(p.id);
  for (const d of databases.values()) if (d.in_trash) trashed.add(d.id);
  for (const id of [...trashed].sort()) if (ctx.loaded?.(id)) out.push({ kind: 'trash', id, hash: '' });

  for (const r of out) r.hash = recordHash(r);
  return orderRecords(out);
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
function pairPartners(full: Map<string, Schema>, dbs: Map<string, { ds: NotionDataSource }>): void {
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
export function recordDeps(r: LoadRecord, idx: DependencyIndex): string[] {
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
export function orderRecords(records: LoadRecord[]): LoadRecord[] {
  const idx = dependencyIndex(records);
  const present = new Set(records.map(recordKey));
  const emitted = new Set<string>();
  const waiting = new Map<string, LoadRecord[]>();
  const out: LoadRecord[] = [];
  const ready = (r: LoadRecord) => recordDeps(r, idx).filter((d) => present.has(d) && d !== recordKey(r) && !emitted.has(d));
  const place = (r: LoadRecord) => {
    const stack = [r];
    while (stack.length) {
      const x = stack.pop()!;
      const key = recordKey(x);
      if (emitted.has(key)) continue;
      out.push(x);
      emitted.add(key);
      const released = waiting.get(key) ?? [];
      waiting.delete(key);
      for (const w of released.reverse()) if (ready(w).length === 0) stack.push(w);
    }
  };
  for (const r of records) {
    const missing = ready(r);
    if (missing.length === 0) place(r);
    else for (const d of missing) waiting.set(d, [...(waiting.get(d) ?? []), r]);
  }
  // A cycle (not expected: parents form a tree) keeps the given order.
  for (const r of records) if (!emitted.has(recordKey(r))) place(r);
  return out;
}
