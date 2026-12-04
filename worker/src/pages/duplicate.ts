import { copyPlacementStatements } from '../rooms/db-parent';
import {
  betweenRandom,
  blocksToMarkdown,
  fileRefs,
  isPositionKey,
  MAX_POSITION_KEY,
  MAX_TITLE,
  normalizeForSearch,
  searchPropsText,
  TEMPLATE_MAX_SUBPAGES,
  type Block,
  type Schema,
} from '@ernation/shared';
import { aclRankSql, myAclsSql, pageSeenSql, rankOf, rankOnPageSql, UUID } from '../acl/acl';
import { importCapSql } from '../import/lock';
import { insertChangesSql, SEQ_BASE } from '../changes';
import type { Env } from '../env';
import { filesStub, isStorageFull } from '../files/files-do';
import { addToShardsSql, FILES_MAX_SHARDS, FILES_SHARD_BYTES, filesQuotaSql, markShardFull, reserveFilesSql } from '../files/routes';
import { appendSubpages } from '../content/content';
import { room } from '../rooms/page-room';
import type { RowsCtx } from '../databases/rows';
import { ok, refuse, type DbResult } from '../databases/result';
import { chunks } from '../databases/schema-ops';
import { grantRefusal, pairsOf, rowAccessPairsOfDatabasesStatement, type GrantBudget } from '../databases/row-access';
import type { Caller } from '../databases/stub';
import { pageJson } from './tree';
import { guardWritable } from '../import/lock';
import { teamspaceWriteSql, templateRoomOfParentStmt, UNDER_TEMPLATE_SQL } from './write';

// Duplicating pages (spec §4, Plan 4 Task 9; P4-R7, P4-R12, P4-R21; parity §2.5 "Sayfayı
// çoğaltma", Notion "Çoğalt"), run inside the Workspace DO (bodies may need rewriting; the Worker
// only checks the caller and passes JSON through):
// - the copy goes right after the original with the same title (Notion adds no "(kopya)"), its
//   icon, cover and view options; `locked` is not copied. Its subtree comes along: sub-pages,
//   child databases with their rows and the rows' bodies. A descendant the caller cannot see is
//   skipped with its whole subtree (nothing of it is read). A page with its own permissions keeps
//   them (its grants are copied to `c:<new id>`); the rest inherit the copy's place. History,
//   comments and favorites are not copied.
// - bodies are copied D1-side (`INSERT … SELECT … FROM json_each(?map)`); only bodies holding a
//   subpage or database block or a file URL are read here (in reads of at most 20 MB, 50 MB in all)
//   and written back: subpage blocks point at the copied children, inline databases' blocks at the
//   copied databases, file URLs at the copied files; page links and mentions keep pointing at the
//   originals. The root's room is flushed first (one DO call).
// - a copied body's linked view blocks get their own copies of their `linked_views` rows (new ids,
//   in the main write batch; their settings count in DUPLICATE_BODY_BYTES, their rows in the
//   rows-written budget), so the copy's settings are its own (Plan 5 Task 10, F16).
// - every file a copied page uses (media blocks, `files` values, `file:` icons and covers) is
//   copied under its new page (`copyFiles`): one `Files.copyMany` per used source shard, a copy
//   staying in its source shard while that has room; files whose shard is full stream to the first
//   shard with room (at most DUPLICATE_MAX_STREAMED_FILES). Objects are copied first; when the D1
//   batch refuses or an object is full, the copies made are deleted and nothing is written to D1.
// - a database in the subtree is copied with its schema and views; its unique IDs keep their
//   numbers and lose the prefix (prefixes are workspace-unique); self relations point at the copied
//   rows, relations to other databases become one-way (the other database is left as it is). Rows'
//   values are copied as the caller sees them: relation targets they cannot see are left out.
//   Formulas and rollups are computed again by the DO (rows.ts `reconcile`).

/**
 * Pages (rows included) one duplicate copies at most: the largest measured count whose writes stay
 * at or under 10,000 D1 rows with a body to rewrite and a file on every page (P4-R21, P4-R73 I4;
 * spec §12, worker/test/page-duplicate.test.ts). 700 since Plan 7 Task 6 (P7-R85): each copied page
 * also enters pages_recent (0031), and 750 pages wrote 10,501 rows.
 */
export const DUPLICATE_MAX_PAGES = 700;
/** Files on a full shard a duplicate streams to another shard at most (each is a Files read and write; P4-R12, P4-R73 I5). */
export const DUPLICATE_MAX_STREAMED_FILES = 5;
/** Body bytes (every copied body column, UTF-8) one duplicate adds to D1 at most (P4-R73 I4). */
export const DUPLICATE_BODY_BYTES = 20 * 1024 * 1024;
/**
 * Body text the DO holds at once while rewriting (P4-R73 I3): one read of sources (at most
 * DUPLICATE_READ_BYTES of JSON) and their rewritten JSON and markdown, released before the next.
 */
export const DUPLICATE_HELD_BYTES = 16 * 1024 * 1024;
/** One read of bodies to rewrite: a quarter of the held budget (sources, plus about as much JSON and markdown out). */
export const DUPLICATE_READ_BYTES = DUPLICATE_HELD_BYTES / 4;
/** One read of bodies scanned for file addresses: half the held budget (sources only, each dropped once scanned; P4-R75). */
export const DUPLICATE_SCAN_BYTES = DUPLICATE_HELD_BYTES / 2;
/** Duplicates a person may make in an hour (P4-R73 I4: one at the cap writes ~9 % of a day's D1 rows). */
export const DUPLICATES_PER_HOUR = 10;
/**
 * D1 rows a person's duplicates may write in an hour (P4-R83 I3): past it the next duplicate is
 * refused until enough of the hour's leave it. At the page cap one copy writes ~9,751 rows, so a
 * person's hour stays under ~25,000 rows (a quarter of a day) instead of ten copies' ~97,500.
 */
export const DUPLICATE_ROWS_PER_HOUR = 15_000;
/** One write statement's JSON (a D1 value holds 2 MB). */
const WRITE_JSON = 1_400_000;

export type DuplicateLimits = { maxPages: number; bodyBytes: number; readBytes: number; scanBytes: number; streamedFiles: number };
export const duplicateLimits = (): DuplicateLimits => ({
  maxPages: DUPLICATE_MAX_PAGES, bodyBytes: DUPLICATE_BODY_BYTES, readBytes: DUPLICATE_READ_BYTES, scanBytes: DUPLICATE_SCAN_BYTES, streamedFiles: DUPLICATE_MAX_STREAMED_FILES,
});
/** What the last duplicate read into the DO (tests: only bodies to rewrite, P4-R21) and the D1 rows it wrote (P4-R83 I3). */
export type DuplicateStats = { bodiesRead: string[]; rowsWritten?: number };

const EDIT = rankOf('edit');
const UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const FILE_URL_ONE = new RegExp(`^/api/files/(${UUID_RE})/(${UUID_RE})$`);
const FILE_REF = new RegExp(`^file:(${UUID_RE})/(${UUID_RE})$`);
const MEDIA = new Set(['image', 'video', 'audio', 'file', 'pdf']);
/** A page's body sizes (alias `p`): its JSON (what a rewrite reads) and every body column a copy writes (I4's budget). */
const BODY_SQL = `COALESCE(length(CAST(p.content_json AS BLOB)), 0) AS json_bytes,
  COALESCE(length(CAST(p.content_json AS BLOB)), 0) + COALESCE(length(CAST(p.content_md AS BLOB)), 0) + length(CAST(p.content_text AS BLOB))
    + COALESCE(length(CAST(p.search_body AS BLOB)), 0) AS body_bytes`;
/** SQL true when page `p`'s body may need rewriting in a copy: it holds a subpage or database block, or a file address. */
/**
 * Whether a copy rewrites a body (alias `p`): every body that holds a block, since every copied block
 * gets a new id (P7-R93, as Notion's duplicate does: block ids are what /v1/blocks, the container
 * index and block-anchored comments name), besides pointing sub-page, database and file blocks at the copies.
 */
const REWRITE_SQL = (p: string) => `(COALESCE(length(CAST(${p}.content_json AS BLOB)), 0) > 2)`;
/** Whether a body names a page, a database or a file (alias `p`): only those are scanned for files and their linked views and inline databases read. */
const REFS_SQL = (p: string) => `(${p}.content_json LIKE '%"subpage"%' OR ${p}.content_json LIKE '%"database"%' OR ${p}.content_json LIKE '%/api/files/%')`;

// --- files ------------------------------------------------------------------------------------------

type FileRow = { id: string; page_id: string; size: number; shard: number };
/** One file to copy: `from` (a row of `files`) as `to` under new page `page`. */
export type FileCopy = { from: string; to: string; page: string; size: number; source: number; shard: number };

/**
 * The files a duplicate copies: each (new page, file) a copied page uses through a media block
 * (file, image, video, audio, pdf), a `files` value, a `file:` icon or cover gets one new file id
 * (P4-R73 M2). Only files of pages the caller may read are copied (P4-R73 C2, as POST
 * /api/files/copy): `rows` holds only those. Any other reference, and one whose file row is gone,
 * keeps its old address (`url` gives null): a link, never a copy.
 */
export class FileCopies {
  private readonly refs = new Map<string, { page: string; fromPage: string; from: string; to: string }>();
  rows = new Map<string, FileRow>();
  /** The file ids referenced, for the read of their rows. */
  ids(): string[] {
    return [...new Set([...this.refs.values()].map((r) => r.from))];
  }
  /** Notes that new page `page` uses file `from` of page `fromPage`. */
  note(page: string, fromPage: string, from: string): void {
    const k = `${page}/${from}`;
    if (!this.refs.has(k)) this.refs.set(k, { page, fromPage, from, to: crypto.randomUUID() });
  }
  /** The files a row's `files` values name (arrays of `{ name, url }`; P4-R73 M2: nothing else of its values counts). */
  noteFilesValues(page: string, values: Record<string, unknown>): void {
    for (const v of Object.values(values)) {
      if (!Array.isArray(v)) continue;
      for (const f of v) {
        if (!f || typeof f !== 'object' || typeof (f as { name?: unknown }).name !== 'string') continue;
        const m = FILE_URL_ONE.exec(String((f as { url?: unknown }).url));
        if (m) this.note(page, m[1]!, m[2]!);
      }
    }
  }
  /** File rows the caller may read (visibleFilesStatement): only these are copied. */
  addRows(rows: FileRow[]): void {
    for (const r of rows) this.rows.set(r.id, r);
  }
  noteRef(page: string, ref: string | null): void {
    const m = ref ? FILE_REF.exec(ref) : null;
    if (m) this.note(page, m[1]!, m[2]!);
  }
  /** The copy's id of file `from` for new page `page`, or null (no such file of `fromPage`: the address stays). */
  private copyOf(page: string, fromPage: string, from: string): string | null {
    const r = this.refs.get(`${page}/${from}`);
    const row = this.rows.get(from);
    return r && row && row.page_id === fromPage ? r.to : null;
  }
  url(page: string, url: string): string | null {
    const m = FILE_URL_ONE.exec(url);
    const to = m ? this.copyOf(page, m[1]!, m[2]!) : null;
    return to ? `/api/files/${page}/${to}` : null;
  }
  ref(page: string, ref: string | null): string | null {
    const m = ref ? FILE_REF.exec(ref) : null;
    const to = m ? this.copyOf(page, m[1]!, m[2]!) : null;
    return to ? `file:${page}/${to}` : null;
  }
  /** The copies to make (only files whose row exists), not placed yet. */
  list(): Omit<FileCopy, 'shard'>[] {
    const out: Omit<FileCopy, 'shard'>[] = [];
    for (const r of this.refs.values()) {
      const row = this.rows.get(r.from);
      if (row && row.page_id === r.fromPage) out.push({ from: r.from, to: r.to, page: r.page, size: row.size, source: row.shard });
    }
    return out;
  }
}

type ShardRow = { shard: number; bytes: number; full_bytes: number | null };

/** The rows of files `ids` whose page the caller may read (?2), trashed pages included (as a download). */
export function visibleFilesStatement(d1: D1Database, by: Caller, ids: string[]): D1PreparedStatement {
  return d1
    .prepare(
      `WITH v AS MATERIALIZED (${myAclsSql('?2')})
       SELECT f.id, f.page_id, f.size, f.shard FROM files f JOIN pages fp ON fp.id = f.page_id
       WHERE f.id IN (SELECT value FROM json_each(?1)) AND ${pageSeenSql('fp', 'v')}`,
    )
    .bind(JSON.stringify(ids), by.id);
}

/**
 * The files the media blocks (file, image, video, audio, pdf) of the bodies `items` name, found in
 * the DO (P4-R75: a D1-side json_tree scan charged a read per JSON node, ~66 rows per KB): the
 * bodies that hold a file address are read in reads of at most `readBytes` of JSON (about one row
 * read per body), each body dropped once its media addresses are noted. One D1 call per read.
 */
export async function scanMediaFiles(
  d1: D1Database,
  items: { id: string; bytes: number }[],
  readBytes: number,
  note: (src: string, fromPage: string, file: string) => void,
): Promise<void> {
  for (const g of groupsOf(items, readBytes)) {
    const res = await d1
      .prepare(`SELECT id, content_json FROM pages WHERE id IN (SELECT value FROM json_each(?1)) AND content_json LIKE '%/api/files/%'`)
      .bind(JSON.stringify(g.map((x) => x.id)))
      .all<{ id: string; content_json: string | null }>();
    for (const row of res.results) for (const [page, file] of mediaRefs(row.content_json)) note(row.id, page, file);
  }
}

/** The (page, file) pairs of a body's file addresses: its media blocks' and those inside button templates (`fileRefs`; F14). */
export function mediaRefs(json: string | null): [string, string][] {
  if (!json) return [];
  let blocks: unknown;
  try {
    blocks = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(blocks)) return [];
  const out: [string, string][] = [];
  for (const url of fileRefs(blocks as Block[])) {
    const m = FILE_URL_ONE.exec(url);
    if (m) out.push([m[1]!, m[2]!]);
  }
  return out;
}

/** `items` in groups of at most `limit` bytes (one item over it is a group of its own). */
function groupsOf<T extends { bytes: number }>(items: T[], limit: number): T[][] {
  const groups: T[][] = [];
  let size = 0;
  for (const x of items) {
    if (!groups.length || size + x.bytes > limit) {
      groups.push([]);
      size = 0;
    }
    groups[groups.length - 1]!.push(x);
    size += x.bytes;
  }
  return groups;
}

/**
 * Where each copy goes (P4-R12): its source shard while that has room (`full_bytes` NULL and
 * bytes + what this duplicate adds ≤ FILES_SHARD_BYTES), else the first shard with room (the next
 * unused one at last). Null when a file finds no shard or more than `maxStreamed` would stream.
 */
export function placeCopies(list: Omit<FileCopy, 'shard'>[], shards: ShardRow[], maxStreamed: number): FileCopy[] | null {
  const used = new Map(shards.map((s) => [s.shard, { bytes: s.bytes, full: s.full_bytes !== null }]));
  const room = (n: number, size: number) => {
    const s = used.get(n);
    return !s ? n < FILES_MAX_SHARDS : !s.full && s.bytes + size <= FILES_SHARD_BYTES;
  };
  const add = (n: number, size: number) => {
    const s = used.get(n);
    if (s) s.bytes += size;
    else used.set(n, { bytes: size, full: false });
  };
  const out: FileCopy[] = [];
  let streamed = 0;
  for (const c of list) {
    let shard = room(c.source, c.size) ? c.source : -1;
    if (shard < 0) {
      for (let n = 0; n < FILES_MAX_SHARDS; n++) {
        if (room(n, c.size)) {
          shard = n;
          break;
        }
      }
      if (shard < 0 || ++streamed > maxStreamed) return null;
    }
    add(shard, c.size);
    out.push({ ...c, shard });
  }
  return out;
}

/**
 * Copies the objects (one `copyMany` per source shard for copies staying there; the rest streamed
 * through here). 'storage_full' when a shard answered full (it is marked so); the copies made are
 * then deleted. Any other failure deletes them too and is thrown.
 */
export async function copyFiles(env: Env, d1: D1Database, copies: FileCopy[], newPages: string[]): Promise<'ok' | 'storage_full'> {
  if (copies.length === 0) return 'ok';
  const touched = new Set<number>();
  let full: number | null = null;
  try {
    const same = new Map<number, FileCopy[]>();
    for (const c of copies) {
      if (c.shard !== c.source) continue;
      let l = same.get(c.shard);
      if (!l) same.set(c.shard, (l = []));
      l.push(c);
    }
    const results = await Promise.all(
      [...same].map(async ([shard, list]) => {
        touched.add(shard);
        return [shard, await filesStub(env, shard).copyMany(list.map((c) => ({ from: c.from, to: c.to, page: c.page })))] as const;
      }),
    );
    for (const [shard, r] of results) if (r === 'storage_full') full = shard;
    if (full === null) {
      for (const c of copies) {
        if (c.shard === c.source) continue;
        touched.add(c.shard);
        const bytes = await filesStub(env, c.source).get(c.from);
        if (!bytes) continue;
        const put = await filesStub(env, c.shard).put(c.to, c.page, bytes, c.size);
        if (!put.ok && put.reason === 'storage_full') {
          full = c.shard;
          break;
        }
        if (!put.ok) throw new Error(`file copy ${put.reason}`);
      }
    }
  } catch (e) {
    await removeCopies(env, touched, newPages);
    if (!isStorageFull(e)) throw e;
    full = full ?? [...touched][0] ?? 0;
  }
  if (full === null) return 'ok';
  await removeCopies(env, touched, newPages);
  await markShardFull(d1, full);
  return 'storage_full';
}

/** Deletes every chunk the duplicate wrote (its new pages' files) on the shards it used. */
export async function removeCopies(env: Env, shards: Iterable<number>, newPages: string[]): Promise<void> {
  const list = [...new Set(shards)];
  const done = await Promise.allSettled(list.map((n) => filesStub(env, n).deleteForPages(newPages)));
  // Chunks of pages that never reached D1: no purge will find them. Logged so they can be removed by hand.
  const left = list.filter((_, i) => done[i]!.status === 'rejected');
  if (left.length) console.error(JSON.stringify({ event: 'DUPLICATE_ORPHAN_CHUNKS', shards: left, pages: newPages }));
}

/** The statements that reserve and record the copies' `files` rows (after the pages, under `mark`). */
export function fileRowStatements(d1: D1Database, by: Caller, now: number, copies: FileCopy[], mark: string): D1PreparedStatement[] {
  if (copies.length === 0) return [];
  const list = JSON.stringify(copies.map((c) => ({ from: c.from, to: c.to, page: c.page, shard: c.shard })));
  const ids = JSON.stringify(copies.map((c) => c.to));
  const total = copies.reduce((n, c) => n + c.size, 0);
  return [
    d1.prepare(
      reserveFilesSql({
        columns: `j.value ->> '$.to', j.value ->> '$.page', f.name, f.mime, f.size, f.chunks, ?2, ?3, j.value ->> '$.shard'`,
        from: `json_each(?1) j JOIN files f ON f.id = j.value ->> '$.from'`,
        where: mark,
        total: String(total),
      }),
    ).bind(list, by.id, now),
    d1.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) + ?2 WHERE key = 'files_bytes' AND EXISTS (SELECT 1 FROM files WHERE id = (SELECT value FROM json_each(?1) LIMIT 1))`)
      .bind(ids, total),
    d1.prepare(addToShardsSql('?1')).bind(ids),
  ];
}

/** SQL true while the planned copies fit: the quota, and every target shard's room. */
export function filesFitSql(copies: FileCopy[]): string {
  if (copies.length === 0) return '1';
  const per = new Map<number, number>();
  for (const c of copies) per.set(c.shard, (per.get(c.shard) ?? 0) + c.size);
  const shards = [...per].map(([n, b]) => `(${n}, ${b})`).join(', ');
  return `(${filesQuotaSql(String(copies.reduce((n, c) => n + c.size, 0)))}
    AND NOT EXISTS (WITH t(shard, add_bytes) AS (VALUES ${shards})
      SELECT 1 FROM t JOIN file_shards f ON f.shard = t.shard WHERE f.full_bytes IS NOT NULL OR f.bytes + t.add_bytes > ${FILES_SHARD_BYTES}))`;
}

// --- bodies -----------------------------------------------------------------------------------------

/** A copied body: its JSON and markdown, and for each copied linked view block its link row's id and the block's new id (the row names its block). */
export type RewrittenBody = { json: string; md: string; links: [string, string][] };

/**
 * A body's blocks with new ids (P7-R93: a copy's blocks are its own, as in Notion; a button's
 * template keeps its ids, copied again on each insert), subpage blocks pointing at copied
 * children, database blocks at copied databases (an inline database's block) and copied links
 * (`linkMap`: a linked view block's own copy, F16, whose row then names the block's new id), and
 * media addresses at copied files (page links and mentions stay); null when it holds no block or
 * is not readable.
 */
export function rewriteBody(
  json: string | null,
  pageMap: ReadonlyMap<string, string>,
  fileUrl: (url: string) => string | null,
  linkMap: ReadonlyMap<string, string> = new Map(),
  newId: () => string = () => crypto.randomUUID(),
): RewrittenBody | null {
  if (!json) return null;
  let blocks: Block[];
  try {
    blocks = JSON.parse(json) as Block[];
    if (!Array.isArray(blocks)) return null;
  } catch {
    return null;
  }
  let changed = false;
  const links: [string, string][] = [];
  const walk = (list: Block[]) => {
    for (const b of list) {
      if (!b || typeof b !== 'object') continue;
      if (typeof b.id === 'string') {
        b.id = newId();
        changed = true;
      }
      const props = b.props ?? {};
      if (b.type === 'subpage' && typeof props.pageId === 'string' && pageMap.has(props.pageId)) {
        b.props = { ...props, pageId: pageMap.get(props.pageId)! };
        changed = true;
      } else if (b.type === 'database') {
        const db = typeof props.databaseId === 'string' ? pageMap.get(props.databaseId) : undefined;
        const link = typeof props.linkId === 'string' && props.linkId ? linkMap.get(props.linkId) : undefined;
        if (db || link) {
          b.props = { ...props, ...(db ? { databaseId: db } : {}), ...(link ? { linkId: link } : {}) };
          changed = true;
        }
        if (link) links.push([link, b.id]);
      } else if (MEDIA.has(b.type) && typeof props.url === 'string') {
        const to = fileUrl(props.url);
        if (to) {
          b.props = { ...props, url: to };
          changed = true;
        }
      } else if (b.type === 'button' && typeof props.blocks === 'string' && props.blocks.includes('/api/files/')) {
        // A button's template is JSON text in its `blocks` prop: its files are copied like the page's (F14).
        const template = rewriteTemplate(props.blocks, fileUrl);
        if (template !== null) {
          b.props = { ...props, blocks: template };
          changed = true;
        }
      }
      if (Array.isArray(b.children)) walk(b.children);
    }
  };
  walk(blocks);
  if (!changed) return null;
  let md: string;
  try {
    md = blocksToMarkdown(blocks);
  } catch {
    return null;
  }
  return { json: JSON.stringify(blocks), md, links };
}

/** The statement pointing copied linked view rows at their blocks' new ids (rewriteBody's `links`); null when none. */
export function linkBlockStatement(d1: D1Database, links: [string, string][], mark = '1'): D1PreparedStatement | null {
  if (links.length === 0) return null;
  return d1
    .prepare(
      `UPDATE linked_views SET block_id = (SELECT j.value ->> '$[1]' FROM json_each(?1) j WHERE j.value ->> '$[0]' = linked_views.id)
       WHERE id IN (SELECT value ->> '$[0]' FROM json_each(?1)) AND ${mark}`,
    )
    .bind(JSON.stringify(links));
}

/** A button's template JSON with its media addresses pointed at the copies; null when nothing changed or it is not readable. */
function rewriteTemplate(json: string, fileUrl: (url: string) => string | null): string | null {
  let template: Block[];
  try {
    template = JSON.parse(json) as Block[];
    if (!Array.isArray(template)) return null;
  } catch {
    return null;
  }
  let changed = false;
  const walk = (list: Block[]) => {
    for (const b of list) {
      if (!b || typeof b !== 'object') continue;
      const url = b.props?.url;
      if (MEDIA.has(b.type) && typeof url === 'string') {
        const to = fileUrl(url);
        if (to) {
          b.props = { ...b.props, url: to };
          changed = true;
        }
      }
      if (Array.isArray(b.children)) walk(b.children);
    }
  };
  walk(template);
  return changed ? JSON.stringify(template) : null;
}

/** Statements writing rewritten bodies (chunks of WRITE_JSON; a larger body by itself, a column at a time). */
export function bodyStatements(d1: D1Database, bodies: Map<string, { json: string; md: string; links?: [string, string][] }>, mark: string): D1PreparedStatement[] {
  const small: [string, unknown][] = [];
  const out: D1PreparedStatement[] = [];
  const links = linkBlockStatement(d1, [...bodies.values()].flatMap((b) => b.links ?? []), mark);
  if (links) out.push(links);
  for (const [id, raw] of bodies) {
    const b = { json: raw.json, md: raw.md };
    if (b.json.length + b.md.length < WRITE_JSON) small.push([id, b]);
    else {
      out.push(d1.prepare(`UPDATE pages SET content_json = ?2 WHERE id = ?1 AND ${mark}`).bind(id, b.json));
      out.push(d1.prepare(`UPDATE pages SET content_md = ?2 WHERE id = ?1 AND ${mark}`).bind(id, b.md));
    }
  }
  for (const chunk of chunks(small)) {
    out.push(d1.prepare(`UPDATE pages SET content_json = j.value ->> '$.json', content_md = j.value ->> '$.md' FROM json_each(?1) j WHERE pages.id = j.key AND ${mark}`).bind(chunk));
  }
  // The copies' nested databases name their holding blocks at once (Task 9c review round 2).
  out.push(...copyPlacementStatements(d1, new Map([...bodies].map(([id, b]) => [id, b.json])), mark));
  return out;
}

/**
 * The copies' bodies rewritten before their write batch (P7-R93 follow-up): when they fit one read
 * (`readBytes`, the held budget's share, as one step of rewriteAfter), they are read and rewritten
 * now and `statements(mark)` writes them in the copy's own batch, so a copy never holds its source's
 * block ids, even between two batches. Larger copies (`rest`) are rewritten after the batch by
 * rewriteAfter, in reads of `readBytes` (P4-R73 I3); a page room that loads one meanwhile finds its
 * ids owned by the source and renames its blocks (P7-R104).
 */
export async function rewriteBefore(
  d1: D1Database,
  items: { id: string; to: string; bytes: number }[],
  rewrite: (to: string, json: string | null) => RewrittenBody | null,
  readBytes: number,
  stats?: DuplicateStats,
): Promise<{ statements: (mark: string) => D1PreparedStatement[]; rest: { id: string; to: string; bytes: number }[] }> {
  if (items.length === 0 || groupsOf(items, readBytes).length > 1) return { statements: () => [], rest: items };
  const res = await d1.prepare(`SELECT id, content_json FROM pages WHERE id IN (SELECT value FROM json_each(?1)) AND ${REWRITE_SQL('pages')}`).bind(JSON.stringify(items.map((x) => x.id))).all<{ id: string; content_json: string | null }>();
  const to = new Map(items.map((x) => [x.id, x.to]));
  const out = new Map<string, RewrittenBody>();
  for (const row of res.results) {
    stats?.bodiesRead.push(row.id);
    const r = rewrite(to.get(row.id)!, row.content_json);
    if (r) out.set(to.get(row.id)!, r);
  }
  return { statements: (mark) => bodyStatements(d1, out, mark), rest: [] };
}

/**
 * After the copies are written (P4-R73 I3): their bodies that hold a subpage block or a file address
 * are read in reads of at most `readBytes` of JSON, rewritten (`rewriteBody`) and written back, one
 * read at a time, so at most DUPLICATE_HELD_BYTES of body text is held; each read's write rides in
 * the batch of the next read. `items`: source page, its copy, its JSON size. A failure leaves the
 * rest pointing at the originals (links that still work) and is logged; the duplicate stands, and
 * the answer says so (false; P4-R83 m4: their files break once the original is purged).
 */
export async function rewriteAfter(
  d1: D1Database,
  items: { id: string; to: string; bytes: number }[],
  rewrite: (to: string, json: string | null) => RewrittenBody | null,
  readBytes: number,
  stats?: DuplicateStats,
): Promise<boolean> {
  const groups = groupsOf(items, readBytes);
  const read = (g: { id: string }[]) =>
    // Only a body that (still) holds a subpage block or a file address leaves D1.
    d1.prepare(`SELECT id, content_json FROM pages WHERE id IN (SELECT value FROM json_each(?1)) AND ${REWRITE_SQL('pages')}`).bind(JSON.stringify(g.map((x) => x.id)));
  let pending: D1PreparedStatement[] = [];
  try {
    for (const g of groups) {
      const res = await d1.batch([...pending, read(g)]);
      const to = new Map(g.map((x) => [x.id, x.to]));
      const out = new Map<string, RewrittenBody>();
      for (const row of (res.at(-1)?.results ?? []) as { id: string; content_json: string | null }[]) {
        stats?.bodiesRead.push(row.id);
        const r = rewrite(to.get(row.id)!, row.content_json);
        if (r) out.set(to.get(row.id)!, r);
      }
      pending = bodyStatements(d1, out, '1');
    }
    if (pending.length) await d1.batch(pending);
    return true;
  } catch (e) {
    console.error(JSON.stringify({ event: 'DUPLICATE_REWRITE_INCOMPLETE', pages: items.map((x) => x.to), error: String(e) }));
    return false;
  }
}

// --- page duplicate ---------------------------------------------------------------------------------

export type SubRow = {
  id: string; parent_id: string; parent_kind: string; kind: 'page' | 'database' | 'row'; acl_id: string; perm_custom: number;
  icon: string | null; cover: string | null; props: string | null; rewrite: number; refs: number; json_bytes: number; body_bytes: number; depth: number;
  /** A database template (Plan 6 Task 8): copied as one by a database's duplicate (F11). */
  template?: number;
};
type RootRow = {
  id: string; kind: string; parent_id: string; parent_kind: string; trashed_at: number | null; r: number; can: number; prev: string | null; next: string | null; title: string;
  inline: number | null;
  /** The open Notion import run that made it (Plan 8 F6): never duplicated while it runs. */
  import_run: string | null;
  /** The copy lands in a template's tree (P6-R68). */
  under_tpl: number | null;
};

/** SQL true while user ?2 may add a page next to page `r` (its parent's rules in createPages: P4-R7). */
const siblingRightSql = (r: string) => `(CASE ${r}.parent_kind
    WHEN 'page' THEN EXISTS (SELECT 1 FROM pages pp WHERE pp.id = ${r}.parent_id AND pp.trashed_at IS NULL AND pp.kind <> 'database' AND ${importCapSql('pp', aclRankSql('pp', '?2'))} >= ${EDIT})
    WHEN 'teamspace' THEN ${teamspaceWriteSql(`${r}.parent_id`, '?2')}
    WHEN 'private' THEN ${r}.parent_id = ?2 AND EXISTS (SELECT 1 FROM users WHERE id = ?2 AND disabled_at IS NULL AND role <> 'guest')
    ELSE 0 END)`;

/**
 * The read of a duplicate: the root with the caller's rank, the right to add a sibling and the
 * slot after it (or after `after`, a visible sibling), and the subtree the caller can see (live
 * pages under page and database parents, an invisible one with all below it left out), at most
 * `max` + 1 pages.
 */
function readStatements(d1: D1Database, by: Caller, rootId: string, after: string | null, max: number): D1PreparedStatement[] {
  return [
    d1.prepare(
      `SELECT r.id, r.kind, r.parent_id, r.parent_kind, r.trashed_at, r.title, r.import_run, ${rankOnPageSql('r', '?2')} AS r, ${siblingRightSql('r')} AS can,
         (SELECT d.inline FROM databases d WHERE d.page_id = r.id) AS inline,
         (SELECT ${UNDER_TEMPLATE_SQL('ut')} FROM pages ut WHERE ut.id = r.parent_id AND r.parent_kind IN ('page', 'database')) AS under_tpl,
         a.position AS prev, (SELECT MIN(s.position) FROM pages s WHERE s.parent_id = r.parent_id AND s.trashed_at IS NULL AND s.position > a.position) AS next
       FROM pages r LEFT JOIN pages a ON a.id = COALESCE(?3, r.id) AND a.parent_id = r.parent_id AND a.trashed_at IS NULL AND ${rankOnPageSql('a', '?2')} > 0
       WHERE r.id = ?1`,
    ).bind(rootId, by.id, after),
    d1.prepare(
      `WITH RECURSIVE vis(acl_id, r) AS MATERIALIZED (${myAclsSql('?2')}),
       sub(id, depth) AS (
         SELECT ?1, 0
         UNION ALL SELECT c.id, sub.depth + 1 FROM sub JOIN pages c ON c.parent_id = sub.id AND +c.parent_kind IN ('page', 'database')
         WHERE +c.trashed_at IS NULL AND ${pageSeenSql('c', 'vis')})
       SELECT p.id, p.parent_id, p.parent_kind, p.kind, p.acl_id, p.perm_custom, p.icon, p.cover, p.props, p.template, sub.depth,
         ${REWRITE_SQL('p')} AS rewrite, ${REFS_SQL('p')} AS refs,
         ${BODY_SQL}
       FROM sub CROSS JOIN pages p ON p.id = sub.id ORDER BY sub.depth LIMIT ?3`,
    ).bind(rootId, by.id, max + 1),
  ];
}

/**
 * The live pages under a database template (Plan 6 Task 8) the caller can see, as subPagesStatement
 * answers them: a template's tree is small (TEMPLATE_MAX_SUBPAGES), so each page's rank is checked
 * where the walk reaches it (`rankOnPageSql`) instead of materializing every ACL of the caller, which
 * grows with the workspace. A page the caller cannot see is left out with everything under it.
 * CROSS JOIN keeps the walk the outer loop (a plain join scanned every page).
 */
export function templatePagesStatement(d1: D1Database, by: Caller, template: string, max: number): D1PreparedStatement {
  return d1.prepare(
    `WITH RECURSIVE sub(id, depth) AS (
       SELECT c.id, 1 FROM pages c WHERE c.parent_id = ?1 AND +c.parent_kind = 'page' AND +c.trashed_at IS NULL AND ${rankOnPageSql('c', '?2')} > 0
       UNION ALL SELECT c.id, sub.depth + 1 FROM sub JOIN pages c ON c.parent_id = sub.id AND +c.parent_kind IN ('page', 'database')
       WHERE +c.trashed_at IS NULL AND ${rankOnPageSql('c', '?2')} > 0)
     SELECT p.id, p.parent_id, p.parent_kind, p.kind, p.acl_id, p.perm_custom, p.icon, p.cover, p.props, p.template, sub.depth,
       ${REWRITE_SQL('p')} AS rewrite, ${REFS_SQL('p')} AS refs, ${BODY_SQL}
     FROM sub CROSS JOIN pages p ON p.id = sub.id ORDER BY sub.depth LIMIT ?3`,
  ).bind(template, by.id, max + 1);
}

/**
 * The pages under rows `rows` (their bodies' sub-pages) the caller can see, live, with the columns
 * a copy needs, at most `max` + 1 (row duplicates, databases/duplicate.ts).
 */
export function subPagesStatement(d1: D1Database, by: Caller, rows: string[], max: number): D1PreparedStatement {
  return d1.prepare(
    `WITH RECURSIVE vis(acl_id, r) AS MATERIALIZED (${myAclsSql('?2')}),
     sub(id, depth) AS (
       SELECT c.id, 1 FROM pages c WHERE c.parent_id IN (SELECT value FROM json_each(?1)) AND +c.parent_kind = 'page' AND +c.trashed_at IS NULL
         AND ${pageSeenSql('c', 'vis')}
       UNION ALL SELECT c.id, sub.depth + 1 FROM sub JOIN pages c ON c.parent_id = sub.id AND +c.parent_kind IN ('page', 'database')
       WHERE +c.trashed_at IS NULL AND ${pageSeenSql('c', 'vis')})
     SELECT p.id, p.parent_id, p.parent_kind, p.kind, p.acl_id, p.perm_custom, p.icon, p.cover, p.props, p.template, sub.depth,
       ${REWRITE_SQL('p')} AS rewrite, ${REFS_SQL('p')} AS refs, ${BODY_SQL}
     FROM sub CROSS JOIN pages p ON p.id = sub.id ORDER BY sub.depth LIMIT ?3`,
  ).bind(JSON.stringify(rows), by.id, max + 1);
}

/**
 * A copied database's templates are its copy's (F11, review m2): its `default_template` and its
 * views' `default_template` name the copies. One UPDATE per copied database that has templates,
 * under `mark`; `dbRows`: the copied databases' rows (`default_template` read with their schema).
 */
export function templateRemapStatements(
  d1: D1Database,
  dbRows: { page_id: string; default_template: string | null }[],
  sub: SubRow[],
  map: ReadonlyMap<string, string>,
  mark: string,
): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  for (const d of dbRows) {
    const copies = sub.filter((p) => p.template && p.parent_id === d.page_id).map((p) => [p.id, map.get(p.id)!] as const);
    if (copies.length === 0) continue;
    if (!copies.every(([a, b]) => UUID.test(a) && UUID.test(b))) throw new Error('duplicate: template ids');
    // Ids are UUIDs (checked): inlined, so the statement binds only its own values.
    const views = copies.reduce((sql, [a, b]) => `replace(${sql}, '${a}', '${b}')`, 'views');
    out.push(
      d1.prepare(`UPDATE databases SET views = ${views}, default_template = (SELECT value FROM json_each(?2) WHERE key = ?3) WHERE page_id = ?1 AND ${mark}`)
        .bind(map.get(d.page_id)!, JSON.stringify(Object.fromEntries(copies)), d.default_template ?? ''),
    );
  }
  return out;
}

/**
 * Each copied page's `under_template` (P6-R68), from what the copy already read: a page is template
 * content when its parent is a template or is itself under one. `pages` come in depth order (their
 * parents first); a page whose parent is not among them hangs from the copy's destination, which
 * says `base` for it. No read.
 */
export function underTemplateOf(pages: SubRow[], base: (p: SubRow) => boolean): Map<string, boolean> {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const out = new Map<string, boolean>();
  for (const p of pages) {
    const parent = byId.get(p.parent_id);
    out.set(p.id, parent ? parent.template === 1 || out.get(parent.id) === true : base(p));
  }
  return out;
}

/**
 * The pages under copied rows or a copied template (`pages`, read by subPagesStatement or
 * templatePagesStatement; `map` holds every copied id) as one write batch copies them (P6-R65 I5):
 * sub-pages, and an inline database among them with its `databases` row (schema with self
 * relations on the copy, views, layout, unique-id counter) and its rows' values (copyValues:
 * relations to the copied database point at the copied rows, others keep the rows the caller sees,
 * `files` addresses at the copies), and the linked views of every copied body (`hosts`: the copied
 * rows or template, which are not in `pages`) with new ids for rewriteBody. One read batch (the
 * copied databases' schemas, the related rows the caller sees, the linked views), none when there
 * is nothing to read. `files` notes the rows' `files` values here, before its rows are read.
 * `under`: the copies' destination is a template's tree (P6-R68 `under_template`); deeper pages follow `underTemplateOf`.
 */
/**
 * The rows outside a copied subtree that its rows' values name (?1, a JSON list), live and visible to
 * ?2. `+` keeps SQLite on the ids, not the trashed_at index, which read every live page (Plan 8 Task
 * 12; pinned in worker/test/hint-pins.test.ts).
 */
export const EXTERNAL_ROWS_SQL = () =>
  `SELECT p.id FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1)) AND +p.trashed_at IS NULL AND p.kind = 'row' AND p.template = 0 AND ${rankOnPageSql('p', '?2')} > 0`;

export async function planSubtreeCopy(d1: D1Database, by: Caller, pages: SubRow[], map: ReadonlyMap<string, string>, files: FileCopies, hosts: string[], under: boolean) {
  const dbIds = pages.filter((p) => p.kind === 'database').map((p) => p.id);
  for (const p of pages) if (p.kind === 'row') files.noteFilesValues(map.get(p.id)!, parseValues(p.props));
  const external = new Set<string>();
  for (const p of pages) if (p.kind === 'row' && p.props) for (const m of p.props.matchAll(new RegExp(UUID_RE, 'g'))) if (!map.has(m[0])) external.add(m[0]);
  const linkHosts = [...hosts, ...pages.filter((p) => p.kind !== 'database').map((p) => p.id)];
  const reads = [
    ...(dbIds.length ? [d1.prepare(`SELECT page_id, schema, default_template FROM databases WHERE page_id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(dbIds))] : []),
    ...(external.size
      ? [d1.prepare(EXTERNAL_ROWS_SQL()).bind(JSON.stringify([...external]), by.id)]
      : []),
    d1.prepare(`SELECT id, host_id, database_id, length(CAST(views AS BLOB)) AS bytes FROM linked_views WHERE host_id IN (SELECT value FROM json_each(?1)) AND deleted_at IS NULL`)
      .bind(JSON.stringify(linkHosts)),
    // The row grants the copied databases' rows will make under their spec (Plan 5b Task 5): the caller checks them against the hour's budget.
    ...(dbIds.length ? [rowAccessPairsOfDatabasesStatement(d1, dbIds)] : []),
  ];
  const res = await d1.batch(reads);
  let at = 0;
  const dbRows = dbIds.length ? ((res[at++]?.results ?? []) as { page_id: string; schema: string; default_template: string | null }[]) : [];
  const schemas = new Map(dbRows.map((r) => [r.page_id, JSON.parse(r.schema) as Schema]));
  const seen = new Set(external.size ? ((res[at++]?.results ?? []) as { id: string }[]).map((r) => r.id) : []);
  const links = (res[at++]?.results ?? []) as { id: string; host_id: string; database_id: string; bytes: number }[];
  const pairs = dbIds.length ? pairsOf(res[at]) : 0;
  const linkMap = new Map(links.map((l) => [l.id, crypto.randomUUID()]));
  const copies = dbIds.map((id) => ({ from: id, id: map.get(id)!, schema: copySchema(schemas.get(id) ?? { properties: [], sub_items: null }, id, map.get(id)!) }));
  // A page under a template copied along (a template of an inline database) is template content too.
  const underOf = underTemplateOf(pages, () => under);
  return {
    linkMap,
    /** The (row, person) pairs the copied databases' rows will grant (an upper bound; 0 for a schema without row access). */
    pairs,
    /** The copied databases (their formulas and rollups are computed by the DO after the write). */
    databases: copies.map((c) => ({ id: c.id, schema: c.schema })),
    /** Bytes the linked views' settings add (they count with the bodies, F16). */
    linkBytes: links.reduce((n, l) => n + l.bytes, 0),
    /** The batch's statements under `mark` (built once the files are read: icons, covers and values point at their copies). */
    statements(mark: string, now: number): D1PreparedStatement[] {
      const entries: [string, Record<string, unknown>][] = pages.map((p) => {
        const to = map.get(p.id)!;
        const e: Record<string, unknown> = { id: to, parent: map.get(p.parent_id), ...(underOf.get(p.id) ? { ut: 1 } : {}) };
        e.acl = p.perm_custom ? `c:${to}` : p.acl_id.startsWith('c:') && map.has(p.acl_id.slice(2)) ? `c:${map.get(p.acl_id.slice(2))}` : p.acl_id;
        const icon = files.ref(to, p.icon);
        if (icon) e.icon = icon;
        const cover = files.ref(to, p.cover);
        if (cover) e.cover = cover;
        if (p.kind === 'row') {
          const schema = schemas.get(p.parent_id);
          e.props = JSON.stringify(schema ? copyValues(schema, parseValues(p.props), p.parent_id, map, (id) => seen.has(id), (url) => files.url(to, url)) : {});
        }
        return [p.id, e];
      });
      const out = [...chunks(entries)].map((chunk) => d1.prepare(copyPagesSql(mark)).bind(chunk, by.id, now));
      for (const chunk of chunks(entries)) out.push(d1.prepare(copyLinksSql(mark)).bind(chunk));
      for (const chunk of chunks(copies.map((c) => [c.from, { id: c.id, schema: JSON.stringify(c.schema) }] as [string, unknown]))) {
        out.push(
          d1.prepare(
            `INSERT INTO databases (page_id, schema, views, next_unique_id, uid_prefix, version, synced, inline, layout, views_version, description)
             SELECT j.value ->> '$.id', j.value ->> '$.schema', s.views, s.next_unique_id, NULL, 1, '{}', s.inline, s.layout, s.views_version, s.description
             FROM json_each(?1) j JOIN databases s ON s.page_id = j.key WHERE ${mark}`,
          ).bind(chunk),
        );
      }
      // An inline database's own templates stay its default (review m2).
      out.push(...templateRemapStatements(d1, dbRows, pages, map, mark));
      const list = links.map((l) => [l.id, { id: linkMap.get(l.id)!, host: map.get(l.host_id)!, ...(map.has(l.database_id) ? { db: map.get(l.database_id) } : {}) }] as [string, unknown]);
      for (const chunk of chunks(list)) {
        out.push(
          d1.prepare(
            `INSERT INTO linked_views (id, host_id, block_id, database_id, views, version, created_by, created_at, edited_at)
             SELECT j.value ->> '$.id', j.value ->> '$.host', l.block_id, COALESCE(j.value ->> '$.db', l.database_id), l.views, 0, ?2, ?3, ?3
             FROM json_each(?1) j JOIN linked_views l ON l.id = j.key WHERE ${mark}`,
          ).bind(chunk, by.id, now),
        );
      }
      return out;
    },
  };
}
export type SubtreeCopy = Awaited<ReturnType<typeof planSubtreeCopy>>;
/** A copy with nothing under it (no sub-pages, no body naming a page, database or file): nothing read, nothing written. */
export const NO_SUBTREE: SubtreeCopy = { linkMap: new Map(), pairs: 0, databases: [], linkBytes: 0, statements: () => [] };

/** Rows' body flags (as SubRow's): whether a copy must rewrite them, and their size. */
export function bodyFlagsStatement(d1: D1Database, ids: string[]): D1PreparedStatement {
  return d1.prepare(`SELECT p.id, ${REWRITE_SQL('p')} AS rewrite, ${REFS_SQL('p')} AS refs, ${BODY_SQL} FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(ids));
}

/** A database's schema as its copy has it: self relations on the copy, other relations one-way, no unique-ID prefix. */
export function copySchema(schema: Schema, from: string, to: string): Schema {
  const s = structuredClone(schema);
  for (const p of s.properties) {
    if (p.type === 'relation') p.config = p.config.target === from ? { ...p.config, target: to } : { ...p.config, partner: null };
    else if (p.type === 'unique_id') p.config = { ...p.config, prefix: null };
  }
  return s;
}

/**
 * A copied row's values (P4-R68's principle: as the caller sees them): relations to the copied
 * database point at copied rows (others dropped), relations elsewhere keep the targets the caller
 * sees (`visible`); `files` addresses point at the copies. Computed values are recomputed.
 */
export function copyValues(
  schema: Schema,
  values: Record<string, unknown>,
  sourceDb: string,
  rowMap: ReadonlyMap<string, string>,
  visible: (id: string) => boolean,
  fileUrl: (url: string) => string | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of schema.properties) {
    if (!Object.hasOwn(values, p.id)) continue;
    const v = values[p.id];
    if (p.type === 'relation') {
      const ids = (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string');
      const kept = p.config.target === sourceDb ? ids.flatMap((id) => rowMap.get(id) ?? []) : ids.filter(visible);
      if (kept.length) out[p.id] = kept;
    } else if (p.type === 'files' && Array.isArray(v)) {
      out[p.id] = v.map((f) => (f && typeof f === 'object' && typeof (f as { url?: unknown }).url === 'string' ? { ...f, url: fileUrl((f as { url: string }).url) ?? (f as { url: string }).url } : f));
    } else if (p.type !== 'formula' && p.type !== 'rollup') out[p.id] = v;
  }
  return out;
}

/**
 * The copy of pages D1-side (P4-R21): ?1 is a JSON object, source id → the copy's columns that
 * differ (id, parent, acl; root only: pos, title, st; rewritten icon, cover; a row's props and sp, its search_props),
 * ?2 the caller, ?3 now. Bodies, view options and the rest come from the source row; a copied row
 * is stamped `dbv` 1 (its new database's first version), so the 0018 triggers skip it. `template`
 * comes from the source too (F11): only a database's duplicate copies rows this way, and its
 * templates stay templates; every other page is 0 (a row's own duplicate is rows.ts `commit`'s).
 */
export const copyPagesSql = (where: string) => `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, perm_custom, locked, title, search_title, search_body,
    search_props, icon, cover, position, props, computed, content_json, content_md, content_text, font, small_text, full_width, comments_top, comments_inline, backlinks,
    created_by, created_at, edited_by, edited_at, content_edited_at, content_edited_by, under_row, unique_num, props_edited_at, dbv, template, under_template)
  SELECT j.value ->> '$.id', j.value ->> '$.parent', s.parent_kind, s.kind, s.space_kind, s.space_id, j.value ->> '$.acl', s.perm_custom, 0,
    COALESCE(j.value ->> '$.title', s.title), CASE WHEN json_type(j.value, '$.title') IS NULL THEN s.search_title ELSE j.value ->> '$.st' END, s.search_body,
    CASE WHEN s.kind = 'row' THEN j.value ->> '$.sp' END,
    CASE WHEN json_type(j.value, '$.icon') IS NULL THEN s.icon ELSE j.value ->> '$.icon' END,
    CASE WHEN json_type(j.value, '$.cover') IS NULL THEN s.cover ELSE j.value ->> '$.cover' END,
    COALESCE(j.value ->> '$.pos', s.position), CASE WHEN s.kind = 'row' THEN j.value ->> '$.props' END, NULL,
    s.content_json, s.content_md, s.content_text, s.font, s.small_text, s.full_width, s.comments_top, s.comments_inline, s.backlinks,
    ?2, ?3, ?2, ?3, CASE WHEN s.content_json IS NOT NULL THEN ?3 END, CASE WHEN s.content_json IS NOT NULL THEN ?2 END,
    s.under_row, s.unique_num, CASE WHEN s.kind = 'row' THEN ?3 END, CASE WHEN s.kind = 'row' THEN 1 ELSE 0 END, s.template,
    COALESCE(j.value ->> '$.ut', 0)
  FROM json_each(?1) j JOIN pages s ON s.id = j.key WHERE ${where}`;

/**
 * The copies' backlinks (Plan 6 Task 6): each copy links where its source does (the body is copied
 * as it is; mentions keep naming the same pages). ?1 is copyPagesSql's JSON object (source → `{ id }`).
 */
export const copyLinksSql = (where: string) =>
  `INSERT OR IGNORE INTO page_links (from_id, to_id) SELECT j.value ->> '$.id', l.to_id FROM json_each(?1) j JOIN page_links l ON l.from_id = j.key WHERE ${where}`;

/**
 * What Workspace.duplicatePages answers (JSON): the copy, and where it is; `rewrite_incomplete`
 * when some copied bodies still point at the original's sub-pages and files (P4-R83 m4).
 */
export type DuplicateAnswer = { page: { id: string; title: string; kind: string }; parent: { kind: string; id: string }; inline?: true; rewrite_incomplete?: true };

/** A copy under a page shows in that page's body as a subpage block (an inline database's: a database block; run after the response), as a new page does. */
export function appendCopyBlock(env: Env, later: (p: Promise<unknown>) => void, out: DuplicateAnswer, actor: string): void {
  if (out.parent.kind === 'page' && (out.page.kind === 'page' || out.page.kind === 'database')) {
    later(appendSubpages(env, out.parent.id, [{ id: out.page.id, title: out.page.title, inline: out.inline === true }], actor));
  }
}

export type DuplicateOut = { page: string; kind: string; parent: { kind: string; id: string }; databases: string[]; incomplete: boolean; inline?: boolean };

/**
 * Workspace.duplicatePages: a copy of page or database `rootId` (see the header). `title`: another
 * title for the copy (a database's duplicate may send one); `after`: a sibling the copy goes after
 * (default: the original). A row answers `{ row: true }` (rows duplicate through the database,
 * databases/duplicate.ts). D1 calls: the read, the schemas, visibility and file rows, the write, then
 * the bodies to rewrite (≤ 6, `rewriteAfter`); besides, the room flush and the Files calls.
 */
const parseValues = (text: string | null): Record<string, unknown> => {
  try {
    const v = JSON.parse(text ?? '{}') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

export async function duplicatePages(
  ctx: RowsCtx,
  env: Env,
  by: Caller,
  rootId: string,
  opts: { title?: string; after?: string | null; database?: boolean; limits: DuplicateLimits; stats?: DuplicateStats; budget?: GrantBudget },
): Promise<DbResult<DuplicateOut> | { row: true }> {
  const { d1, store } = ctx;
  if (!UUID.test(rootId) || (opts.after != null && !UUID.test(opts.after))) return refuse(404, 'page_not_found');
  const limits = opts.limits;
  const [rootRes, subRes, roomRes] = await d1.batch([...readStatements(d1, by, rootId, opts.after ?? null, limits.maxPages), templateRoomOfParentStmt(d1, rootId)]);
  const root = rootRes?.results[0] as RootRow | undefined;
  if (!root || root.r <= 0 || root.trashed_at !== null) return refuse(404, 'page_not_found');
  if (opts.database && root.kind !== 'database') return refuse(400, 'not_a_database');
  if (root.kind === 'row') return { row: true };
  const locked = guardWritable(store, [], [], [root]);
  if (locked) return locked;
  // A copy inside a template's tree is template content (P6-R68): for an agent no such page (P7-R68).
  if (root.under_tpl && by.connection) return refuse(404, 'page_not_found');
  if (!root.can) return refuse(403, 'forbidden');
  if (opts.after != null && root.prev === null) return refuse(400, 'invalid_position');
  const sub = (subRes?.results ?? []) as SubRow[];
  if (sub.length > limits.maxPages) return refuse(413, 'duplicate_too_large', { max: limits.maxPages });
  if (sub.reduce((n, p) => n + p.body_bytes, 0) > limits.bodyBytes) return refuse(413, 'duplicate_too_large', { max: limits.maxPages });
  // A copy inside a template's sub-page tree counts toward its cap (F12).
  const tplRoom = roomRes?.results[0] as { n: number } | undefined;
  if (tplRoom && tplRoom.n + sub.length > TEMPLATE_MAX_SUBPAGES) return refuse(413, 'template_too_large', { max: TEMPLATE_MAX_SUBPAGES });
  const title = opts.title === undefined ? null : opts.title.trim() === '' ? '' : opts.title.slice(0, MAX_TITLE);
  // The slot after the original (or `after`).
  const tooLong = (v: string | null) => v !== null && v.length > MAX_POSITION_KEY;
  if (tooLong(root.prev) || tooLong(root.next)) return refuse(400, 'position_full');
  const position = betweenRandom(isPositionKey(root.prev) ? root.prev : null, isPositionKey(root.next) && (!root.prev || root.next > root.prev) ? root.next : null);
  if (position.length > MAX_POSITION_KEY) return refuse(400, 'position_full');

  // The root's latest typing reaches D1 before the bodies are read or copied (one room call).
  if (root.kind === 'page') await (await room(env, rootId)).runDue(Date.now(), { force: true });

  const map = new Map<string, string>(sub.map((p) => [p.id, crypto.randomUUID()]));
  const newRoot = map.get(rootId)!;
  const files = new FileCopies();
  // Icons, covers and rows' `files` values name their files here; media blocks after the bodies are scanned.
  for (const p of sub) {
    const to = map.get(p.id)!;
    files.noteRef(to, p.icon);
    files.noteRef(to, p.cover);
    if (p.kind === 'row') files.noteFilesValues(to, parseValues(p.props));
  }
  const dbIds = sub.filter((p) => p.kind === 'database').map((p) => p.id);
  // External relation targets of copied rows: kept only when the caller sees them.
  const externalIds = new Set<string>();
  for (const p of sub) if (p.kind === 'row' && p.props) for (const m of p.props.matchAll(new RegExp(UUID_RE, 'g'))) if (!map.has(m[0])) externalIds.add(m[0]);
  // Bodies to rewrite: every body with a block (new ids, P7-R93; the root again: its flush may have added one).
  const rewrite = sub.filter((p) => p.rewrite || p.id === rootId);
  const second = await d1.batch([
    d1.prepare(`SELECT page_id, schema, default_template FROM databases WHERE page_id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(dbIds)),
    d1.prepare(
      `WITH v AS MATERIALIZED (${myAclsSql('?2')})
       SELECT p.id FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1)) AND +p.trashed_at IS NULL AND p.kind = 'row' AND ${pageSeenSql('p', 'v')}`,
    ).bind(JSON.stringify([...externalIds]), by.id),
    d1.prepare('SELECT shard, bytes, full_bytes FROM file_shards'),
    // The linked views of the copied bodies (F16): each copy gets its own, with a new id.
    d1.prepare(`SELECT id, host_id, database_id, length(CAST(views AS BLOB)) AS bytes FROM linked_views WHERE host_id IN (SELECT value FROM json_each(?1)) AND deleted_at IS NULL`)
      .bind(JSON.stringify(sub.filter((p) => p.kind !== 'database').map((p) => p.id))),
    ...(dbIds.length ? [rowAccessPairsOfDatabasesStatement(d1, dbIds)] : []),
  ]);
  // The row grants the copied databases make count against the person's hour (Plan 5b Task 5).
  const grantLimited = grantRefusal(opts.budget, dbIds.length ? pairsOf(second[4]) : 0);
  if (grantLimited) return grantLimited;
  const links = (second[3]?.results ?? []) as { id: string; host_id: string; database_id: string; bytes: number }[];
  // Their settings count with the bodies (DUPLICATE_BODY_BYTES).
  if (sub.reduce((n, p) => n + p.body_bytes, 0) + links.reduce((n, l) => n + l.bytes, 0) > limits.bodyBytes) return refuse(413, 'duplicate_too_large', { max: limits.maxPages });
  const linkMap = new Map(links.map((l) => [l.id, crypto.randomUUID()]));
  const dbRows = (second[0]?.results ?? []) as { page_id: string; schema: string; default_template: string | null }[];
  const schemas = new Map(dbRows.map((r) => [r.page_id, JSON.parse(r.schema) as Schema]));
  const seen = new Set(((second[1]?.results ?? []) as { id: string }[]).map((r) => r.id));
  const shards = (second[2]?.results ?? []) as ShardRow[];
  // Media blocks' files, found in the DO from chunked body reads (P4-R75), then every referenced
  // file's row the caller may read (C2), in one D1 call.
  // Only bodies naming a file are scanned for one (the root again).
  await scanMediaFiles(d1, rewrite.filter((p) => p.refs || p.id === rootId).map((p) => ({ id: p.id, bytes: p.json_bytes })), limits.scanBytes, (src, page, file) => files.note(map.get(src)!, page, file));
  if (files.ids().length) files.addRows((await visibleFilesStatement(d1, by, files.ids()).all<FileRow>()).results);

  // Each copy's `under_template` (P6-R68): the root's from its parent, the rest from theirs (a
  // database's templates make their sub-pages template content).
  const underOf = underTemplateOf(sub, () => !!root.under_tpl);
  // The copies' columns that differ from their source.
  const entries: [string, Record<string, unknown>][] = [];
  for (const p of sub) {
    const to = map.get(p.id)!;
    const e: Record<string, unknown> = { id: to, ...(underOf.get(p.id) ? { ut: 1 } : {}) };
    e.parent = p.id === rootId ? root.parent_id : map.get(p.parent_id);
    e.acl = p.perm_custom ? `c:${to}` : p.acl_id.startsWith('c:') && map.has(p.acl_id.slice(2)) ? `c:${map.get(p.acl_id.slice(2))}` : p.acl_id;
    if (p.id === rootId) {
      e.pos = position;
      if (title !== null) e.title = title;
    }
    const icon = files.ref(to, p.icon);
    if (icon) e.icon = icon;
    const cover = files.ref(to, p.cover);
    if (cover) e.cover = cover;
    if (p.kind === 'row') {
      const schema = schemas.get(p.parent_id);
      const values = JSON.parse(p.props ?? '{}') as Record<string, unknown>;
      const copied = schema ? copyValues(schema, values, p.parent_id, map, (id) => seen.has(id), (url) => files.url(to, url)) : {};
      e.props = JSON.stringify(copied);
      // Search's copy of the text values, from the copied values (Plan 6 F11).
      if (schema) e.sp = searchPropsText(schema, copied) || null;
    }
    entries.push([p.id, e]);
  }
  const placed = placeCopies(files.list(), shards, limits.streamedFiles);
  if (!placed) return refuse(413, 'storage_full');
  const newPages = [...map.values()];
  const copied = await copyFiles(env, d1, placed, newPages);
  if (copied === 'storage_full') return refuse(413, 'storage_full');

  // The copies' bodies with new block ids, in the write batch when they fit one read (P7-R93).
  const early = await rewriteBefore(d1, rewrite.map((p) => ({ id: p.id, to: map.get(p.id)!, bytes: p.json_bytes })), (to, json) => rewriteBody(json, map, (url) => files.url(to, url), linkMap), limits.readBytes, opts.stats);
  // One write batch: the root (its guard: the caller still sees the original and may add a page
  // next to it, and the files fit), then everything else under the mark (the root copy exists).
  const now = Date.now();
  if (!UUID.test(newRoot)) throw new Error('duplicate: root id');
  const MARK = `EXISTS (SELECT 1 FROM pages mk WHERE mk.id = '${newRoot}')`;
  const insert = copyPagesSql;
  const rootEntry = entries.find(([id]) => id === rootId)!;
  if (title !== null) rootEntry[1].st = normalizeForSearch(title);
  const stmts: D1PreparedStatement[] = [
    d1.prepare(
      insert(`EXISTS (SELECT 1 FROM pages r WHERE r.id = ?4 AND r.trashed_at IS NULL AND ${rankOnPageSql('r', '?2')} > 0 AND ${siblingRightSql('r')})
        AND ${filesFitSql(placed)}`),
    ).bind(JSON.stringify({ [rootId]: rootEntry[1] }), by.id, now, rootId),
  ];
  for (const chunk of chunks(entries.filter(([id]) => id !== rootId))) stmts.push(d1.prepare(insert(MARK)).bind(chunk, by.id, now));
  for (const chunk of chunks(entries)) stmts.push(d1.prepare(copyLinksSql(MARK)).bind(chunk));
  if (dbIds.length) {
    const dbs = dbIds.map((id) => [id, { id: map.get(id)!, schema: JSON.stringify(copySchema(schemas.get(id) ?? { properties: [], sub_items: null }, id, map.get(id)!)) }] as [string, unknown]);
    for (const chunk of chunks(dbs)) {
      stmts.push(
        d1.prepare(
          `INSERT INTO databases (page_id, schema, views, next_unique_id, uid_prefix, version, synced, inline, layout, views_version, description)
           SELECT j.value ->> '$.id', j.value ->> '$.schema', s.views, s.next_unique_id, NULL, 1, '{}', s.inline, s.layout, s.views_version, s.description
           FROM json_each(?1) j JOIN databases s ON s.page_id = j.key WHERE ${MARK}`,
        ).bind(chunk),
      );
    }
  }
  // A copied database's templates are its copy's (F11): its default and its views' defaults name the copies.
  stmts.push(...templateRemapStatements(d1, dbRows, sub, map, MARK));
  if (links.length) {
    // Each copied host's linked views, with new ids; a link of a database copied along shows the copy.
    const list = links.map((l) => [l.id, { id: linkMap.get(l.id)!, host: map.get(l.host_id)!, ...(map.has(l.database_id) ? { db: map.get(l.database_id) } : {}) }] as [string, unknown]);
    for (const chunk of chunks(list)) {
      stmts.push(
        d1.prepare(
          `INSERT INTO linked_views (id, host_id, block_id, database_id, views, version, created_by, created_at, edited_at)
           SELECT j.value ->> '$.id', j.value ->> '$.host', l.block_id, COALESCE(j.value ->> '$.db', l.database_id), l.views, 0, ?2, ?3, ?3
           FROM json_each(?1) j JOIN linked_views l ON l.id = j.key WHERE ${MARK}`,
        ).bind(chunk, by.id, now),
      );
    }
  }
  const custom = Object.fromEntries(sub.filter((p) => p.perm_custom).map((p) => [p.id, map.get(p.id)!]));
  if (Object.keys(custom).length) {
    stmts.push(
      d1.prepare(
        `INSERT INTO acl_grants (acl_id, principal, level) SELECT 'c:' || j.value, g.principal, g.level
         FROM json_each(?1) j JOIN acl_grants g ON g.acl_id = 'c:' || j.key WHERE ${MARK}`,
      ).bind(JSON.stringify(custom)),
    );
  }
  stmts.push(...fileRowStatements(d1, by, now, placed, MARK));
  // The copied bodies (after their pages and linked views): new block ids from the start.
  stmts.push(...early.statements(MARK));
  stmts.push(
    d1.prepare(
      insertChangesSql(
        `SELECT p.id AS page_id, CASE WHEN p.kind = 'row' THEN 'row' ELSE 'create' END AS kind, p.acl_id, ?2 AS actor_id, ?3 AS at
         FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1))`,
        by,
      ),
    ).bind(JSON.stringify(newPages), by.id, now),
    d1.prepare(`UPDATE meta SET value = CAST(${SEQ_BASE} AS TEXT) WHERE key = 'seq' AND ${MARK}`),
    d1.prepare(`SELECT ${pageJson('p', rankOnPageSql('p', '?2'), '?2')} AS j FROM pages p WHERE p.id = ?1`).bind(newRoot, by.id),
    d1.prepare(`SELECT ${filesFitSql(placed)} AS fits`),
  );
  let out: D1Result[];
  try {
    out = await d1.batch(stmts);
  } catch (e) {
    await removeCopies(env, placed.map((c) => c.shard), newPages);
    throw e;
  }
  const page = (out.at(-2)?.results[0] as { j: string } | undefined)?.j;
  if ((out[0]?.meta.changes ?? 0) === 0 || !page) {
    await removeCopies(env, placed.map((c) => c.shard), newPages);
    if (!(out.at(-1)?.results[0] as { fits: number } | undefined)?.fits) return refuse(413, 'storage_full');
    return refuse(409, 'page_conflict');
  }
  // Written: bodies follow (chunked, P4-R73 I3), then the DO computes the new databases'
  // formulas and rollups (a failure there is a pending recompute, never a refusal: P4-R73 I2).
  const complete = await rewriteAfter(d1, early.rest, (to, json) => rewriteBody(json, map, (url) => files.url(to, url), linkMap), limits.readBytes, opts.stats);
  const newDbs = dbIds.map((id) => map.get(id)!);
  for (const id of dbIds) store.setTargets(map.get(id)!, copySchema(schemas.get(id) ?? { properties: [], sub_items: null }, id, map.get(id)!));
  return ok({ page, kind: root.kind, parent: { kind: root.parent_kind, id: root.parent_id }, databases: newDbs, incomplete: !complete, inline: root.inline === 1 });
}
