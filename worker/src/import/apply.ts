import * as sha256 from 'lib0/hash/sha256';
import {
  blockRefs,
  containerIds,
  blocksToMarkdown,
  bodyColumns as sharedBodyColumns,
  blocksToSearchText,
  cleanName,
  estimateStatements,
  IMPORT_CUSTOMIZE_STATEMENTS,
  IMPORT_LIST_CHUNK,
  IMPORT_MAX_BATCH_BYTES,
  IMPORT_MAX_RECORD_BYTES,
  IMPORT_MAX_RECORDS,
  IMPORT_MAX_STATEMENTS,
  IMPORT_MOVE_STATEMENTS,
  importRecordKey,
  MAX_LINKED_VIEWS_PER_HOST,
  MAX_VIEWS,
  MAX_VIEWS_BYTES,
  normalizeForSearch,
  normalizeValue,
  normalizeView,
  READ_ONLY_TYPES,
  searchPropsText,
  validateImportRecord,
  validateSchema,
  rowAccessSpec,
  viewsBytes,
  type Block,
  type ErrorCode,
  type ErrorParams,
  type FullView,
  type ImportDatabase,
  type ImportFavorite,
  type ImportGrant,
  type ImportLinkedView,
  type ImportPage,
  type ImportParent,
  type ImportRecord,
  type ImportRow,
  type ImportSchemas,
  type ImportShare,
  type ImportTeamspace,
  type ImportTrash,
  type InlineContent,
  type Level,
  type PropertyDef,
  type Schema,
  type ThreadRecord,
} from '@ernation/shared';
import { HTTPException } from 'hono/http-exception';
import { customizeSql, rankOnPageSql } from '../acl/acl';
import { bumpSeq, insertChangesSql, type Writer } from '../changes';
import { bumpDatabasesSql, databasesChangedSql, STAMP_ROWS } from '../databases/bypass';
import { refuse } from '../databases/result';
import { formulaTypes } from '../databases/schema-ops';
import { pageCover, pageIcon } from '../pages/write';
import { rowFits } from '../rooms/flush';
import type { ThreadImportOp, ThreadImportResult } from '../comments/thread-ops';
import type { ImportContentResult } from '../rooms/page-room';

// The Notion import's writer (Plan 8 Task 3, spec §11): the import records of one batch, applied by
// the Workspace DO (`Workspace.importBatch`) in one D1 read batch and one D1 write batch. Pure
// statement builders: every statement binds one JSON parameter read with `json_each` (F18; the run
// id and the time ride as scalars), never inlined values, so a batch stays within D1's 100 bound
// parameters and 100 KB of SQL whatever its records hold. Two exceptions bind scalars only: a page
// whose body is too big to ride in a shared parameter (its content columns are bound one by one in a
// statement of its own, as the search backfill does, so no bound value passes D1's 2 MB), and the
// move of one page (the bound parameters of `movePage`'s statements).
//
// Rules (F3, F7, F9–F11, F17, F19, F22, F25–F27; review round 1: P8-R81, P8-R82):
// - Idempotent by `import_items.source_id` (`importRecordKey`): the same `hash` is `unchanged` and
//   writes nothing; a new record is inserted, a changed one updates the columns it carries (never
//   `rid` or `seq`). A changed record whose page row is gone is re-inserted, unless `purged_rows`
//   holds it (`import_target_purged`); one whose page is no longer the run's is `import_target_exists`.
// - Every page, database and row the run inserts carries `pages.import_run` (the lock, P8-R2) and an
//   `import_items` row (the key's scope, F7). An id that is an ordinary page is `import_target_exists`;
//   an item never takes over another item's key (a key's kind never changes).
// - A parent is an item of the run (in D1 or earlier in the batch; else `deferred`), a teamspace the
//   run made or mapped, or the private section of the run's owner or of a person the import mapped
//   from Notion (Task 2: `users.source`); anything else is `import_parent_forbidden`. A page under a
//   trashed parent goes to the trash with it (its parent's `trashed_at`, so a restore brings both).
//   A changed parent moves the page (`movePage`'s statements: its inheriting subtree takes the new
//   ACL, its subtree the new space), one move a batch.
// - Teamspaces (P8-R81): a record's mode is fixed when first applied (`import_items.kind`
//   `teamspace` for one the run made, `teamspace_existing` for an ErNation teamspace it maps). Only a
//   teamspace the run made is ever updated (name, icon, access, grants); a mapped one only gains
//   members, as members, and only people the import mapped. A mode change is 409 `import_target_exists`.
// - ACLs at insert (F22): `inherit` takes the parent's ACL; grants make `c:<id>` with its grants (a
//   private page's owner and a teamspace's owners keep `full`, as `customizeSql` seeds them), and
//   descendants inherit it from the start. Grants go to people with an account or to placeholders,
//   never to a disabled or pending account. Only a delta `share` record runs the share statements.
// - Pages and rows are written as Plan 6's page writers write them (F17): `content_json`, its
//   markdown, `blocksToSearchText` text and folded search body (made once per line before the
//   Workspace lock: `parseLines`), `search_title`, rows' `search_props` (the search index: `search_acl`
//   is generated from the ACL), the body's baseline `page_links` (no notification; Task 3b, P8-R79);
//   only when the page row is new. A database keeps Notion's data source id in Plan 7's
//   `databases.data_source_id` (NULL when it is the database's own id). A changed body of an
//   existing page or row goes through its room (`PageRoom.importContent`, Task 4: D1 first, no
//   snapshot, its threads kept) after the write batch; its item (the hash) is stored only once the
//   room wrote it, so a record whose room call failed is sent again.
// - Comment threads (Task 4, F17) go only through the page's room (`threadOp` mode `import`): one
//   call per page with that page's threads of the batch, after the write batch (a page and its
//   threads may share a batch) and after the page's body. Authors are people the import mapped (or
//   the run's owner), mentions people of the workspace (placeholders included). Their items are
//   stored once the room wrote them. A room's retry answer or a failed call is `deferred`; any other
//   refusal refuses the record.
// - Rows: values are checked as a normal write checks them (`normalizeValue`): an option given by
//   name resolves to its id, an unknown option name refuses the whole batch (400, naming the record
//   and property: P8-R82); people are people the import mapped or placeholders; `unique_num` is
//   Notion's, unique in its database, only where the database has a unique id, and the counter never
//   goes back (F11); relation values are written as sent on both sides and never mirrored;
//   `computed` stays NULL until settle; `dbv` is the database's version bumped in the same batch
//   (the 0018 triggers stay off; F9).
// - Change log (F10): one `create` row per new live tree page and `bumpSeq` only then (or for a move
//   or a share), one `row` change per database whose rows changed (meta.seq stays), `acl` rows for
//   new teamspaces, members and share deltas, `move` rows for a move; no `workspace` row, no `history` row.
// - No record ever answers 500 (P8-R82): an unexpected error in one record refuses that record
//   (`invalid_import_record` `internal`), the others apply. A record that cannot be applied is never
//   answered `applied` (P8-R85): every record's plan and in-batch state are rolled back unless it
//   applies (`Batch.mark`), so a refusal leaves no orphan grant and no hash; a move under the page's
//   own descendant, at any depth, is 400 `import_move_cycle`; a body too large for one D1 row is
//   `content_too_large` for new and existing pages alike.

export type ImportStatus = 'applied' | 'unchanged' | 'deferred' | 'refused' | 'skipped';
export type ImportResult = { id: string; status: ImportStatus; code?: ErrorCode; params?: ErrorParams };
export type ImportAnswer = {
  applied: number;
  unchanged: number;
  deferred: number;
  /** Favorites the person cannot see (P8-R82): not written, not mapped, sent again later. */
  skipped: number;
  rows_written: number;
  subrequests: number;
  wall_ms: number;
  results: ImportResult[];
};

/** A new page's body columns (Plan 6's page writers: rooms/flush.ts). */
export type { BodyColumns } from '@ernation/shared';
import type { BodyColumns } from '@ernation/shared';
/**
 * One line of the batch: its record (or why it was refused before anything was read), its bytes,
 * and a page's or row's body columns, made here so the Workspace lock never waits on them (P8-R82;
 * null when they do not fit one D1 row: `content_too_large`).
 */
export type ImportLine = {
  key: string; record: ImportRecord | null; refusal?: { reason: string }; bytes: number; body?: BodyColumns | null;
  /** The pages a page's or row's body links to (Plan 6 `blockRefs`: page mentions, page links, /p/ links), made before the lock. */
  links?: string[];
  /** The body's container block ids (Plan 7 `containerIds`: what `block_index` holds), made before the lock. */
  containers?: string[];
  /** The digest of the body as the record sends it (`import_items.body`, P8-R94), made before the lock. */
  bodyHash?: string;
};

/** What the DO's cache learns from a batch (it is updated in place, never reconciled; F9). */
export type CacheNews = {
  /** Per database: the rows written (their stored columns) and the rows trashed. */
  rows: Map<string, { written: PageColumns[]; trashed: string[] }>;
  /** Databases whose schema was written (their relation edges follow). */
  schemas: Map<string, Schema>;
  /** Each written database's version and counter before and after the batch. */
  versions: Map<string, { before: number | null; after: number; next: number }>;
};

/** A page row's columns as the import writes them (`pages`). */
export type PageColumns = {
  id: string; parent_id: string; parent_kind: string; kind: 'page' | 'database' | 'row'; space_kind: 'teamspace' | 'private'; space_id: string;
  acl_id: string; custom: 0 | 1; locked: 0 | 1; title: string; st: string; icon: string | null; cover: string | null; position: string;
  cb: string; ca: number; eb: string; ea: number; ur: 0 | 1; props: string | null; sp: string | null; n: number | null; pe: number | null;
  cj: string | null; cm: string | null; ct: string | null; sb: string | null; ce: number | null; cbb: string | null;
  /** `trashed_at`: a page inserted under a trashed parent is in the trash with it. */
  tr: number | null;
};

type Outcome = { status: 'applied' | 'unchanged' | 'deferred' } | { status: 'refused'; code: ErrorCode; params?: ErrorParams };
const APPLIED: Outcome = { status: 'applied' };
const UNCHANGED: Outcome = { status: 'unchanged' };
const DEFERRED: Outcome = { status: 'deferred' };
/** A refusal of one record (the result's code; `refuse` keeps every code a literal the error table test finds). */
const refused = (r: { code: ErrorCode; params?: ErrorParams }): Outcome => ({ status: 'refused', code: r.code, ...(r.params ? { params: r.params } : {}) });
const invalid = (reason: string): Outcome => refused(refuse(400, 'invalid_import_record', { reason }));
const forbidden = (): Outcome => refused(refuse(403, 'import_parent_forbidden'));
const exists = (): Outcome => refused(refuse(409, 'import_target_exists'));

/** A record whose value names an option that does not exist: the whole batch is refused (P8-R82). */
class UnknownOption extends Error {
  constructor(
    readonly record: string,
    readonly property: string,
  ) {
    super('unknown_option');
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The record bytes one import call takes before it defers the rest (F29 as P8-R82/R85 rule it:
 * counted in bytes, firing in production). 1 MB bounds what the Workspace lock is held for (about
 * 30 ms of CPU and one write of about 1 MB, worker/bench/db-cpu.mjs) and keeps the brief's "about
 * 1 s" far off; the record that crosses it is still taken, so every call makes progress.
 */
export const IMPORT_TAKE_BYTES = 1_000_000;
/**
 * The largest bound parameter in UTF-8 bytes (P8-R85): under D1's 2 MB, with room. JSON parameters
 * are packed up to it, and a body column bigger than it is bound in pieces joined with `||`.
 */
export const PARAM_BYTES = 900_000;
/**
 * The exact UTF-8 size of a string, without encoding it (review round 3: a character count undercounts
 * CJK text 3× and emoji 2×): 1 byte below U+0080, 2 below U+0800, 4 for a surrogate pair, else 3.
 */
export function bytesOf(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

// --- lines -------------------------------------------------------------------------------------------

/** The batch body as lines (split on raw newlines: a UTF-8 multi-byte character never holds 0x0A), or null over `max` bytes. */
export async function readLines(body: ReadableStream<Uint8Array>, max = IMPORT_MAX_BATCH_BYTES): Promise<Uint8Array[] | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  const lines: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i <= all.length; i++) {
    if (i === all.length || all[i] === 0x0a) {
      const line = all.subarray(start, i);
      // Blank lines (a trailing newline, \r\n endings) are not records.
      if (line.some((b) => b !== 0x20 && b !== 0x0d && b !== 0x09)) lines.push(line);
      start = i + 1;
    }
  }
  return lines;
}

/**
 * Each line parsed and checked (`validateImportRecord`), with a page's or row's body columns made
 * once (markdown, search text, folded search body; F5): none of it reads D1, so the DO does it
 * before taking its lock. A line that is not a record is refused with its reason.
 */
export function parseLines(lines: Uint8Array[]): ImportLine[] {
  const decoder = new TextDecoder();
  return lines.map((bytes, i): ImportLine => {
    const fallback = `line:${i + 1}`;
    if (bytes.byteLength > IMPORT_MAX_RECORD_BYTES) return { key: fallback, record: null, refusal: { reason: 'record_too_large' }, bytes: bytes.byteLength };
    let input: unknown;
    try {
      input = JSON.parse(decoder.decode(bytes));
    } catch {
      return { key: fallback, record: null, refusal: { reason: 'json' }, bytes: bytes.byteLength };
    }
    const checked = validateImportRecord(input, { bytes: bytes.byteLength + 1 });
    if (checked.ok) {
      const r = checked.record;
      const line: ImportLine = { key: importRecordKey(r), record: r, bytes: bytes.byteLength };
      if (r.kind === 'page' || r.kind === 'row') {
        line.body = bodyColumns(r.content);
        line.links = r.content ? [...blockRefs(r.content, r.id).pages].sort() : [];
        line.containers = r.content ? containerIds(r.content) : [];
        line.bodyHash = bodyDigest(r.content);
      }
      return line;
    }
    const raw = input as Record<string, unknown> | null;
    const id = raw && typeof raw === 'object' ? (typeof raw.id === 'string' && raw.id.length <= 80 ? raw.id : null) : null;
    return { key: id ?? fallback, record: null, refusal: { reason: checked.reason }, bytes: bytes.byteLength };
  });
}

/**
 * 413 `import_batch_too_large` for more than IMPORT_MAX_RECORDS lines or more than
 * IMPORT_MAX_STATEMENTS estimated statements (room calls are not known before the read: the CLI
 * counts them, F35); null when the batch may run.
 */
export function batchRefusal(lines: ImportLine[]) {
  if (lines.length > IMPORT_MAX_RECORDS) return refuse(413, 'import_batch_too_large', { max: IMPORT_MAX_RECORDS });
  const statements = lines.reduce((n, l) => n + (l.record ? estimateStatements(l.record) : 0), 0);
  if (statements > IMPORT_MAX_STATEMENTS) return refuse(413, 'import_batch_too_large', { max: IMPORT_MAX_STATEMENTS });
  return null;
}

const EMPTY_BODY: BodyColumns = { cj: null, cm: null, ct: null, sb: null };

/** Plan 6's body columns of a new page, each made once (shared `bodyColumns`, P8-R89), or null when they do not fit one D1 row (the CLI cuts, Task 10). */
function bodyColumns(content: Block[] | null): BodyColumns | null {
  return sharedBodyColumns(content);
}

// --- the read ----------------------------------------------------------------------------------------

/** `body`: the digest of the body the item was last imported with (P8-R94); null for other kinds and items written before it. */
type ItemRow = { source_id: string; kind: string; target_id: string; hash: string; run_id: string; body?: string | null };
type PageRead = {
  id: string; kind: 'page' | 'database' | 'row'; parent_id: string | null; parent_kind: string; space_kind: 'teamspace' | 'private'; space_id: string;
  acl_id: string; perm_custom: number; under_row: number; import_run: string | null; trashed_at: number | null;
};
type DbRead = { page_id: string; schema: string; views: string; version: number; next_unique_id: number; uid_prefix: string | null };
type UserRead = { id: string; role: string; disabled_at: number | null; placeholder: number; source: string | null; status: string };
type LinkRead = { id: string; host_id: string; block_id: string; database_id: string; deleted_at: number | null };

/** A page, database or row as the batch knows it (read from D1, or written earlier in the batch). */
type Node = {
  id: string; kind: 'page' | 'database' | 'row'; acl_id: string; space_kind: 'teamspace' | 'private'; space_id: string; custom: boolean;
  under_row: boolean; run: boolean; parent_id: string | null; parent_kind: string; trashed: number | null;
};

const OPEN = (run: string) => `EXISTS (SELECT 1 FROM import_runs WHERE id = ${run} AND state = 'open')`;
const ids = (list: Iterable<string>) => JSON.stringify([...new Set(list)]);
const parseJson = <T>(text: string | null | undefined, fallback: T): T => {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

/** Every id the batch's records name, by what is read about them. */
/**
 * The id an imported block takes when another page owns its id in Plan 7's `block_index` (P8-R93):
 * derived from the page and the Notion id (SHA-256, UUID-shaped, version 8), so every plan, resend and
 * delta of the record, and a thread anchored to the block in a later batch, find the same one.
 */
export function remapBlockId(page: string, id: string): string {
  const h = [...sha256.digest(new TextEncoder().encode(`ernation-block:${page}:${id}`)).slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

/** Blocks with the ids of `map` renamed (the rest as they are). */
function renameBlocks(blocks: Block[], map: ReadonlyMap<string, string>): Block[] {
  return blocks.map((b) => ({ ...b, id: map.get(b.id) ?? b.id, children: renameBlocks(b.children ?? [], map) }) as Block);
}

/**
 * The digest of a body as Notion's record sends it (P8-R94): what `import_items.body` keeps, so a delta
 * finds a changed body by its source, never by D1's body (block ids renamed at import, P8-R93).
 */
export function bodyDigest(content: Block[] | null): string {
  const bytes = sha256.digest(new TextEncoder().encode(JSON.stringify(content ?? [])));
  return [...bytes.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function referenced(lines: ImportLine[]) {
  const pages = new Set<string>();
  const dbs = new Set<string>();
  const teamspaces = new Set<string>();
  const users = new Set<string>();
  const hosts = new Set<string>();
  const links = new Set<string>();
  const prefixes = new Set<string>();
  const keys = new Set<string>();
  const numbers: [string, number][] = [];
  const sources = new Set<string>();
  /** Block ids whose `block_index` owner is read: bodies' containers, threads' block anchors and their remapped ids (P8-R93). */
  const blocks = new Set<string>();
  const parentOf = (p: ImportParent) => {
    if (p.kind === 'teamspace') teamspaces.add(p.id);
    else if (p.kind === 'private') users.add(p.owner);
    else pages.add(p.id);
  };
  const granted = (gs: ImportGrant[]) => {
    for (const g of gs) (g.principal.startsWith('u:') ? users : teamspaces).add(g.principal.slice(2));
  };
  for (const { key, record: r, containers } of lines) {
    if (!r) continue;
    keys.add(key);
    if ((r.kind === 'page' || r.kind === 'row') && containers) for (const c of containers) blocks.add(c).add(remapBlockId(r.id, c));
    switch (r.kind) {
      case 'teamspace':
        teamspaces.add(r.id);
        for (const m of r.members) users.add(m.user);
        break;
      case 'page':
      case 'database':
        pages.add(r.id);
        parentOf(r.parent);
        if (r.acl !== 'inherit') granted(r.acl.grants);
        users.add(r.created_by).add(r.edited_by);
        if (r.kind === 'database') {
          dbs.add(r.id);
          if (r.uid_prefix) prefixes.add(r.uid_prefix);
          keys.add(r.data_source_id);
          pages.add(r.data_source_id);
          sources.add(r.data_source_id);
        }
        break;
      case 'row':
        pages.add(r.id).add(r.db);
        dbs.add(r.db);
        users.add(r.created_by).add(r.edited_by);
        if (r.unique_num !== null) numbers.push([r.db, r.unique_num]);
        break;
      case 'schemas':
        for (const s of r.schemas) {
          pages.add(s.db);
          dbs.add(s.db);
        }
        break;
      case 'linked_view':
        pages.add(r.host).add(r.database);
        dbs.add(r.database);
        hosts.add(r.host);
        links.add(r.id);
        break;
      case 'share':
        pages.add(r.page);
        granted(r.grants);
        break;
      case 'favorite':
        pages.add(r.page);
        users.add(r.user);
        break;
      case 'trash':
        pages.add(r.id);
        break;
      case 'thread':
        pages.add(r.page);
        if (r.anchor.kind === 'block') blocks.add(r.anchor.block).add(remapBlockId(r.page, r.anchor.block));
        for (const c of r.comments) {
          users.add(c.author);
          for (const m of blockRefs(c.body).users) users.add(m.user);
        }
        break;
    }
  }
  return { pages, dbs, teamspaces, users, hosts, links, prefixes, keys, numbers, sources, blocks };
}

const USER_COLUMNS = 'id, role, disabled_at, placeholder, source, status';

/** The read batch: one D1 call whatever the batch holds (rows read: the named rows only). */
function readStatements(d1: D1Database, run: string, lines: ImportLine[]) {
  const ref = referenced(lines);
  const pages = ids([...ref.pages, ...ref.teamspaces]);
  return d1.batch([
    d1.prepare(`SELECT created_by, state FROM import_runs WHERE id = ?1`).bind(run),
    d1.prepare(`SELECT source_id, kind, target_id, hash, run_id, body FROM import_items WHERE source_id IN (SELECT value FROM json_each(?1))`).bind(ids(ref.keys)),
    // `+run_id`: driven by import_items_run_kind the planner would read every item of the run (a trap that grows with the load).
    d1.prepare(`SELECT DISTINCT target_id, kind FROM import_items WHERE +run_id = ?2 AND target_id IN (SELECT value FROM json_each(?1))`).bind(pages, run),
    d1.prepare(
      `SELECT id, kind, parent_id, parent_kind, space_kind, space_id, acl_id, perm_custom, under_row, import_run, trashed_at FROM pages
       WHERE id IN (SELECT value FROM json_each(?1))`,
    ).bind(ids(ref.pages)),
    d1.prepare(`SELECT row_id FROM purged_rows WHERE row_id IN (SELECT value FROM json_each(?1))`).bind(ids(ref.pages)),
    // The named databases and their relation targets (formula result types of views, rollups).
    d1.prepare(
      `SELECT page_id, schema, views, version, next_unique_id, uid_prefix FROM databases WHERE page_id IN (SELECT value FROM json_each(?1))
         OR page_id IN (SELECT x.value ->> '$.config.target' FROM databases y, json_each(y.schema, '$.properties') x
                        WHERE y.page_id IN (SELECT value FROM json_each(?1)) AND x.value ->> '$.type' = 'relation')`,
    ).bind(ids(ref.dbs)),
    d1.prepare(`SELECT id, archived_at FROM teamspaces WHERE id IN (SELECT value FROM json_each(?1))`).bind(ids(ref.teamspaces)),
    d1.prepare(`SELECT teamspace_id, user_id FROM teamspace_members WHERE teamspace_id IN (SELECT value FROM json_each(?1))`).bind(ids(ref.teamspaces)),
    d1.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id IN (SELECT value FROM json_each(?1))`).bind(ids(ref.users)),
    d1.prepare(`SELECT page_id, uid_prefix FROM databases WHERE uid_prefix IN (SELECT value FROM json_each(?1))`).bind(ids(ref.prefixes)),
    d1.prepare(
      `SELECT id, host_id, block_id, database_id, deleted_at FROM linked_views
       WHERE host_id IN (SELECT value FROM json_each(?1)) OR id IN (SELECT value FROM json_each(?2))`,
    ).bind(ids(ref.hosts), ids(ref.links)),
    // Rows already holding the unique numbers the batch sends (pages_unique_num).
    d1.prepare(
      `SELECT p.parent_id AS db, p.unique_num AS n, p.id FROM json_each(?1) j
       JOIN pages p ON p.parent_id = (j.value ->> '$[0]') AND p.unique_num = (j.value ->> '$[1]') AND p.kind = 'row'`,
    ).bind(JSON.stringify(ref.numbers)),
    // Databases already holding the data source ids the batch names (Plan 7's databases_data_source index is unique).
    d1.prepare(`SELECT page_id, data_source_id FROM databases WHERE data_source_id IN (SELECT value FROM json_each(?1))`).bind(ids(ref.sources)),
    // Which page owns each block id the bodies hold (Plan 7 `block_index`, first owner wins: P8-R93).
    d1.prepare(`SELECT block_id, page_id FROM block_index WHERE block_id IN (SELECT value FROM json_each(?1))`).bind(ids(ref.blocks)),
  ]);
}

// --- the plan ----------------------------------------------------------------------------------------

/** The move of one page to a new parent (F10): `movePage`'s statements over its bound parameters. */
type Move = {
  id: string; parent: string; parentKind: 'teamspace' | 'private' | 'page' | 'database'; oldAcl: string; newAcl: string;
  spaceKind: 'teamspace' | 'private'; spaceId: string; crossSpace: boolean; isDb: boolean;
  /** The new parent's `trashed_at` when it is in the trash and the page is not: the moved subtree goes with it. */
  trashed: number | null;
};

/** A changed body for its room: the record's key, kind and hash (its item once written), the blocks, Notion's editor and time. */
type RoomBody = { key: string; kind: 'page' | 'row'; id: string; hash: string; blocks: Block[]; by: string; at: number; body: string | null };

type Plan = {
  teamspacesNew: { id: string; name: string; icon: string | null; access: string; is_default: number }[];
  teamspacesChanged: { id: string; name: string; icon: string | null; access: string }[];
  members: [string, string, string][];
  grants: [string, string, Level][];
  /** Share deltas on pages that already have their own ACL: their c: grants are replaced. */
  replaced: { p: string; g: [string, Level][] }[];
  customize: { page: string; acl: string }[];
  moves: Move[];
  /** `ds`: Notion's data source id (Plan 7's `databases.data_source_id`), null when it is the database's own id; `desc`: its description (Plan 7 Task 9b). */
  dbsNew: { id: string; schema: string; views: string; prefix: string | null; inline: number; next: number; ds: string | null; desc: InlineContent[] | null }[];
  dbsChanged: { id: string; schema?: string; views?: string; prefix?: string | null; inline?: number; next?: number; ds?: string | null; desc?: InlineContent[] | null }[];
  /** Databases whose version moves once in this batch (their rows' `dbv` is that version). */
  bump: Set<string>;
  pagesNew: PageColumns[];
  pagesChanged: PageColumns[];
  /** Rows moved to another database (Task 10 review M7): their `dbv` follows the new database. */
  movedRows: string[];
  counters: Map<string, number>;
  links: { id: string; host: string; block: string; db: string; views: string }[];
  /** Plan 6's `page_links` of new pages' and rows' bodies: [from, to]. */
  pageLinks: [string, string][];
  /** Plan 7's `block_index` rows of new pages' and rows' containers: [page, block] (P8-R93). */
  blockIndex: [string, string][];
  /** Changed bodies of existing pages and rows: through their rooms after the write batch (Task 4). */
  bodies: RoomBody[];
  /** Comment threads: through their pages' rooms after the bodies (Task 4). */
  threads: { key: string; record: ThreadRecord }[];
  favorites: { u: string; p: string; o: string; key: string }[];
  trash: string[];
  /** [key, kind, target, hash, body digest (P8-R94) or null]. */
  items: [string, string, string, string, string | null][];
  creates: string[];
  rowDbs: Set<string>;
  acl: [string, string][];
  shared: boolean;
  news: CacheNews;
};

const emptyPlan = (): Plan => ({
  teamspacesNew: [], teamspacesChanged: [], members: [], grants: [], replaced: [], customize: [], moves: [], dbsNew: [], dbsChanged: [], bump: new Set(),
  pagesNew: [], pagesChanged: [], movedRows: [], counters: new Map(), links: [], pageLinks: [], blockIndex: [], bodies: [], threads: [], favorites: [], trash: [], items: [], creates: [], rowDbs: new Set(), acl: [],
  shared: false, news: { rows: new Map(), schemas: new Map(), versions: new Map() },
});

/** Within-batch and D1 state the records are checked against, in order. */
class Batch {
  readonly plan = emptyPlan();
  readonly owner: string;
  /** The run is not open (closing or closed since the Worker's key check). */
  readonly closed: boolean;
  private readonly items = new Map<string, ItemRow>();
  private readonly runTargets = new Set<string>();
  /** Teamspaces the run maps (made or existing), and those it made itself (P8-R81). */
  private readonly mappedTeamspaces = new Set<string>();
  private readonly madeTeamspaces = new Set<string>();
  private readonly nodes = new Map<string, Node>();
  private readonly purged = new Set<string>();
  readonly dbs = new Map<string, { schema: Schema; views: FullView[]; version: number | null; next: number; prefix: string | null }>();
  private readonly teamspaces = new Map<string, { archived: boolean }>();
  private readonly members = new Set<string>();
  private readonly users = new Map<string, UserRead>();
  private readonly prefixes = new Map<string, string>();
  /** Block id → the page owning it in Plan 7's `block_index` (D1, then claims of this batch: P8-R93). */
  private readonly blockOwners = new Map<string, string>();
  /** Data source id → the database holding it in D1 (`databases.data_source_id`). */
  private readonly sources = new Map<string, string>();
  private readonly links = new Map<string, LinkRead>();
  private readonly hostLinks = new Map<string, Set<string>>();
  /** `db:n` → the row holding unique number n in database db (D1 and this batch). */
  private readonly numbers = new Map<string, string>();
  /** Pages and rows whose body changed although they exist: their body goes through the room (`plan.bodies`). */
  bodyChanged = new Set<string>();
  /** Each page or row line's source body digest by key (P8-R94: stored with its item). */
  bodyHashes = new Map<string, string>();
  /** Estimated statements of the batch (its records'; a move or an own-ACL share adds its set when planned: P8-R85). */
  estimate = 0;
  /** A move's new parent → its ancestors in D1 (the second read), so a cycle at any depth is found (P8-R85). */
  readonly ancestors = new Map<string, Set<string>>();

  constructor(
    readonly run: string,
    readonly now: number,
    res: D1Result[],
  ) {
    const [runRes, items, targets, pages, purged, dbs, teamspaces, members, users, prefixes, links, numbers, sources, owners] = res;
    const runRow = runRes?.results[0] as { created_by: string; state: string } | undefined;
    this.owner = runRow?.created_by ?? '';
    this.closed = runRow?.state !== 'open';
    for (const i of (items?.results ?? []) as ItemRow[]) this.items.set(i.source_id, i);
    for (const t of (targets?.results ?? []) as { target_id: string; kind: string }[]) {
      this.runTargets.add(t.target_id);
      if (t.kind === 'teamspace' || t.kind === 'teamspace_existing') this.mappedTeamspaces.add(t.target_id);
      if (t.kind === 'teamspace') this.madeTeamspaces.add(t.target_id);
    }
    for (const p of (pages?.results ?? []) as PageRead[]) {
      this.nodes.set(p.id, {
        id: p.id, kind: p.kind, acl_id: p.acl_id, space_kind: p.space_kind, space_id: p.space_id, custom: p.perm_custom === 1,
        under_row: p.under_row === 1, run: p.import_run === run && this.runTargets.has(p.id), parent_id: p.parent_id, parent_kind: p.parent_kind,
        trashed: p.trashed_at,
      });
    }
    for (const p of (purged?.results ?? []) as { row_id: string }[]) this.purged.add(p.row_id);
    for (const d of (dbs?.results ?? []) as DbRead[]) {
      const schema = parseJson<Schema>(d.schema, { properties: [], sub_items: null });
      if (!Array.isArray(schema.properties)) schema.properties = [];
      this.dbs.set(d.page_id, { schema, views: parseJson<FullView[]>(d.views, []), version: d.version, next: d.next_unique_id, prefix: d.uid_prefix });
    }
    for (const t of (teamspaces?.results ?? []) as { id: string; archived_at: number | null }[]) this.teamspaces.set(t.id, { archived: t.archived_at !== null });
    for (const m of (members?.results ?? []) as { teamspace_id: string; user_id: string }[]) this.members.add(`${m.teamspace_id}:${m.user_id}`);
    this.learnUsers(users);
    for (const p of (prefixes?.results ?? []) as { page_id: string; uid_prefix: string }[]) this.prefixes.set(p.uid_prefix, p.page_id);
    for (const l of (links?.results ?? []) as LinkRead[]) {
      this.links.set(l.id, l);
      if (l.deleted_at === null) this.hostSet(l.host_id).add(l.id);
    }
    for (const n of (numbers?.results ?? []) as { db: string; n: number; id: string }[]) this.numbers.set(`${n.db}:${n.n}`, n.id);
    for (const s of (sources?.results ?? []) as { page_id: string; data_source_id: string }[]) this.sources.set(s.data_source_id, s.page_id);
    for (const o of (owners?.results ?? []) as { block_id: string; page_id: string }[]) this.blockOwners.set(o.block_id, o.page_id);
  }

  /**
   * A body as page `page` imports it (P8-R93): its container ids that another page owns in
   * `block_index` (or another record of this batch claimed) take `remapBlockId` ids, and every
   * container it then holds is claimed for `page` (the rest of the batch and its threads see it), so
   * no room ever renames an imported block. Null when nothing is renamed.
   */
  freshBlocks(page: string, content: Block[] | null, containers: string[] | undefined): { content: Block[]; containers: string[] } | null {
    if (!content || !containers || containers.length === 0) return null;
    const map = new Map<string, string>();
    for (const c of containers) {
      const owner = this.blockOwners.get(c);
      if (owner !== undefined && owner !== page) map.set(c, remapBlockId(page, c));
    }
    const final = containers.map((c) => map.get(c) ?? c);
    for (const c of final) this.blockOwners.set(c, page);
    return map.size === 0 ? null : { content: renameBlocks(content, map), containers: final.sort() };
  }

  /** A thread's block anchor on `page` as the page imported it: the remapped id when the block took one (P8-R93). */
  anchorOf(page: string, block: string): string {
    const mapped = remapBlockId(page, block);
    return this.blockOwners.get(block) !== page && this.blockOwners.get(mapped) === page ? mapped : block;
  }

  /**
   * A restore point before one record (P8-R85): the plan's lists, sets and maps and the in-batch
   * state as they are now. Restoring it drops everything the record queued or learned, so a record
   * refused (or failing) after part of its plan was built leaves nothing behind.
   */
  mark(): () => void {
    const p = this.plan;
    const lists = Object.entries(p).filter(([, x]) => Array.isArray(x)).map(([k, x]) => [k, (x as unknown[]).length] as const);
    const sets = { bump: new Set(p.bump), rowDbs: new Set(p.rowDbs), counters: new Map(p.counters), shared: p.shared, estimate: this.estimate };
    const news = {
      rows: new Map([...p.news.rows].map(([k, x]) => [k, { written: [...x.written], trashed: [...x.trashed] }])),
      schemas: new Map(p.news.schemas), versions: new Map(p.news.versions),
    };
    const copies: [Map<unknown, unknown> | Set<unknown>, unknown[]][] = [
      [this.items, [...this.items]], [this.runTargets, [...this.runTargets]], [this.mappedTeamspaces, [...this.mappedTeamspaces]],
      [this.madeTeamspaces, [...this.madeTeamspaces]], [this.nodes, [...this.nodes].map(([k, n]) => [k, { ...n }])],
      [this.dbs, [...this.dbs].map(([k, d]) => [k, { ...d }])], [this.teamspaces, [...this.teamspaces]], [this.members, [...this.members]],
      [this.prefixes, [...this.prefixes]], [this.links, [...this.links]], [this.hostLinks, [...this.hostLinks].map(([k, x]) => [k, new Set(x)])],
      [this.numbers, [...this.numbers]], [this.sources, [...this.sources]], [this.blockOwners, [...this.blockOwners]],
    ];
    return () => {
      for (const [k, n] of lists) (p[k as keyof Plan] as unknown[]).length = n;
      p.bump = sets.bump;
      p.rowDbs = sets.rowDbs;
      p.counters = sets.counters;
      p.shared = sets.shared;
      p.news.rows = news.rows;
      p.news.schemas = news.schemas;
      p.news.versions = news.versions;
      this.estimate = sets.estimate;
      for (const [target, entries] of copies) {
        target.clear();
        if (target instanceof Map) for (const [k, x] of entries as [unknown, unknown][]) target.set(k, x);
        else for (const x of entries) target.add(x);
      }
    };
  }

  /** Moves the batch's estimate by `n` statements (a move, an own-ACL share), or false when the batch cannot hold them (the record is deferred). */
  private reserve(n: number): boolean {
    if (this.estimate + n > IMPORT_MAX_STATEMENTS) return false;
    this.estimate += n;
    return true;
  }

  /** Changed records of pages and databases whose parent page differs: their new parents' ancestors are read (cycle check). */
  moveParents(lines: ImportLine[]): string[] {
    const out = new Set<string>();
    for (const { key, record: r } of lines) {
      if (!r || (r.kind !== 'page' && r.kind !== 'database') || r.parent.kind !== 'page') continue;
      const item = this.items.get(key);
      const node = this.nodes.get(r.id);
      if (item && item.hash !== r.hash && node && node.parent_id !== r.parent.id) out.add(r.parent.id);
    }
    return [...out];
  }

  learnAncestors(res: D1Result | undefined): void {
    for (const a of (res?.results ?? []) as { start: string; id: string }[]) {
      let set = this.ancestors.get(a.start);
      if (!set) this.ancestors.set(a.start, (set = new Set()));
      set.add(a.id);
    }
  }

  /** Whether `node` (a move's new parent) is `id` or lies below it: in the batch, then in D1's ancestors of the first page read from D1. */
  private under(node: Node | null, id: string): boolean {
    for (let x = node, d = 0; x && d < 200; d++) {
      if (x.id === id) return true;
      const above = this.ancestors.get(x.id);
      if (above) return above.has(id);
      x = x.parent_id ? (this.nodes.get(x.parent_id) ?? null) : null;
    }
    return false;
  }

  learnUsers(res: D1Result | undefined): void {
    for (const u of (res?.results ?? []) as UserRead[]) this.users.set(u.id, u);
  }

  private hostSet(host: string): Set<string> {
    let s = this.hostLinks.get(host);
    if (!s) this.hostLinks.set(host, (s = new Set()));
    return s;
  }

  /**
   * Records whose page exists, whose hash changed and whose item keeps no body digest (written before
   * P8-R94): their bodies are compared with D1's in a second read. Items with a digest are judged by it
   * (`bodyChangedBySource`), never by D1's body, which may hold block ids renamed at import (P8-R93).
   */
  changedBodies(lines: ImportLine[]): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    for (const { key, record: r, body } of lines) {
      if (!r || (r.kind !== 'page' && r.kind !== 'row') || !body) continue;
      const item = this.items.get(key);
      if (item && item.hash !== r.hash && (item.body ?? null) === null && this.nodes.has(r.id)) out[r.id] = body.cj;
    }
    return out;
  }

  /** Records whose page exists, whose hash changed and whose body differs from the source digest the item keeps (P8-R94). */
  bodyChangedBySource(lines: ImportLine[]): string[] {
    const out: string[] = [];
    for (const { key, record: r, bodyHash } of lines) {
      if (!r || (r.kind !== 'page' && r.kind !== 'row') || bodyHash === undefined) continue;
      const item = this.items.get(key);
      if (item && item.hash !== r.hash && typeof item.body === 'string' && item.body !== bodyHash && this.nodes.has(r.id)) out.push(r.id);
    }
    return out;
  }

  /**
   * Pages and rows whose item is room-pending (ROOM_PENDING: their room's D1 write landed, the room's
   * own write or the item's hash did not): their body goes to the room again, whatever D1 holds (P8-R92 F1).
   */
  roomPending(lines: ImportLine[]): string[] {
    const out: string[] = [];
    for (const { key, record: r } of lines) {
      if (!r || (r.kind !== 'page' && r.kind !== 'row')) continue;
      const item = this.items.get(key);
      if (item?.hash === ROOM_PENDING && item.run_id === this.run && this.nodes.has(r.id)) out.push(r.id);
    }
    return out;
  }

  /** People named in rows' people values whom the first read did not bring (the second read fetches them). */
  unknownPeople(lines: ImportLine[]): string[] {
    const schemas = new Map<string, Schema>([...this.dbs].map(([id, d]) => [id, d.schema]));
    for (const { record: r } of lines) if (r?.kind === 'database') schemas.set(r.id, r.schema);
    const out = new Set<string>();
    for (const { record: r } of lines) {
      if (r?.kind !== 'row') continue;
      const schema = schemas.get(r.db);
      if (!schema) continue;
      for (const p of schema.properties) {
        const v = r.props[p.id];
        if (p.type !== 'people' || !Array.isArray(v)) continue;
        for (const x of v) if (typeof x === 'string' && UUID.test(x) && !this.users.has(x)) out.add(x);
      }
    }
    return [...out];
  }

  // --- shared checks --------------------------------------------------------------------------------

  /** The record's import item: `unchanged` for the same hash, a refusal for a kind or run that differs, else what exists. */
  private item(key: string, kind: string, hash: string): { done: Outcome } | { existing: ItemRow | null } {
    const existing = this.items.get(key) ?? null;
    if (!existing) return { existing: null };
    if (existing.run_id !== this.run) return { done: exists() };
    if (existing.kind !== kind) return { done: invalid('kind') };
    if (existing.hash === hash) return { done: UNCHANGED };
    return { existing };
  }

  private noteItem(key: string, kind: string, target: string, hash: string, body: string | null = null): void {
    this.plan.items.push([key, kind, target, hash, body]);
    this.items.set(key, { source_id: key, kind, target_id: target, hash, run_id: this.run });
  }

  private user(id: string): UserRead | undefined {
    return this.users.get(id);
  }

  /** A person the import mapped from Notion (Task 2: `users.source`), a placeholder included. */
  private notionPerson(id: string): boolean {
    const u = this.user(id);
    return !!u && u.source !== null && u.source.startsWith('notion:');
  }

  /** Someone a grant or a membership may name (P8-R82): an account that is enabled and active, or a placeholder (it is claimed with its grants). */
  private grantable(id: string): boolean {
    const u = this.user(id);
    return !!u && (u.placeholder === 1 || (u.disabled_at === null && u.status === 'active'));
  }

  /** A person who may own a private root of the run (F27): the run's owner, or a person the import mapped from Notion (Task 2) with an account. */
  private privateOwner(id: string): boolean {
    if (id === this.owner) return true;
    const u = this.user(id);
    return !!u && this.notionPerson(id) && u.placeholder === 0 && u.disabled_at === null && u.role !== 'guest' && u.status === 'active';
  }

  /** The run's own page, database or row `id` (D1 or this batch), else how to answer. */
  private runNode(id: string): Node | Outcome {
    const n = this.nodes.get(id);
    if (!n) return DEFERRED;
    if (!n.run) return forbidden();
    return n;
  }

  /** When `n` (or an ancestor the batch knows) is in the trash: its `trashed_at` (a subtree shares its root's), else null. */
  private trashedAt(n: Node | null): number | null {
    for (let x = n, depth = 0; x && depth < 200; x = x.parent_id ? (this.nodes.get(x.parent_id) ?? null) : null, depth++) {
      if (x.trashed !== null) return x.trashed;
      if (x.parent_kind !== 'page' && x.parent_kind !== 'database') break;
    }
    return null;
  }

  /** Where a page or database under `p` goes (F7, F26, F27). */
  private parentOf(p: ImportParent): {
    parent_id: string; parent_kind: 'teamspace' | 'private' | 'page'; space_kind: 'teamspace' | 'private'; space_id: string; acl_id: string; under_row: boolean; node: Node | null;
  } | Outcome {
    if (p.kind === 'teamspace') {
      if (this.mappedTeamspaces.has(p.id)) return { parent_id: p.id, parent_kind: 'teamspace', space_kind: 'teamspace', space_id: p.id, acl_id: `t:${p.id}`, under_row: false, node: null };
      return this.teamspaces.has(p.id) ? forbidden() : DEFERRED;
    }
    if (p.kind === 'private') {
      if (!this.privateOwner(p.owner)) return forbidden();
      return { parent_id: p.owner, parent_kind: 'private', space_kind: 'private', space_id: p.owner, acl_id: `p:${p.owner}`, under_row: false, node: null };
    }
    if (p.kind === 'database') return invalid('parent_kind');
    const n = this.runNode(p.id);
    if ('status' in n) return n;
    if (n.kind === 'database') return invalid('parent_kind');
    return { parent_id: n.id, parent_kind: 'page', space_kind: n.space_kind, space_id: n.space_id, acl_id: n.acl_id, under_row: n.kind === 'row' || n.under_row, node: n };
  }

  /**
   * The grants of an own ACL in space (`kind`, `id`): people (`u:`, never a disabled or pending
   * account; placeholders allowed) and, in a teamspace, the teamspace's members (`t:` → `tm:`); a
   * private page's owner and a teamspace's owners keep `full`.
   */
  private grantsOf(list: ImportGrant[], space: { kind: 'teamspace' | 'private'; id: string }): [string, Level][] | Outcome {
    const out = new Map<string, Level>();
    for (const g of list) {
      const target = g.principal.slice(2);
      if (g.principal.startsWith('u:')) {
        if (!this.grantable(target)) return invalid('grant_user');
        out.set(g.principal, g.level);
      } else {
        if (space.kind !== 'teamspace' || target !== space.id) return invalid('grant_teamspace');
        out.set(`tm:${target}`, g.level);
      }
    }
    if (space.kind === 'private') out.set(`u:${space.id}`, 'full');
    else out.set(`to:${space.id}`, 'full');
    return [...out];
  }

  private checkMeta(r: { icon: string | null; cover: string | null; created_by: string; edited_by: string }): Outcome | null {
    if (!accepts(pageIcon, r.icon)) return invalid('icon');
    if (!accepts(pageCover, r.cover)) return invalid('cover');
    if (!this.user(r.created_by) || !this.user(r.edited_by)) return invalid('author');
    return null;
  }

  /** The page's own columns (a page or database record; a row's are added by `row`). */
  private columns(
    r: ImportPage | ImportDatabase | ImportRow,
    where: { parent_id: string; parent_kind: string; space_kind: 'teamspace' | 'private'; space_id: string; acl_id: string; custom: boolean; under_row: boolean },
    body: BodyColumns,
    tr: number | null = null,
  ): PageColumns {
    const kind = r.kind === 'row' ? 'row' : r.kind === 'database' ? 'database' : 'page';
    return {
      id: r.id, parent_id: where.parent_id, parent_kind: where.parent_kind, kind, space_kind: where.space_kind, space_id: where.space_id,
      acl_id: where.acl_id, custom: where.custom ? 1 : 0, locked: r.locked ? 1 : 0, title: r.title, st: normalizeForSearch(r.title), icon: r.icon,
      cover: r.cover, position: r.position, cb: r.created_by, ca: r.created_at, eb: r.edited_by, ea: r.edited_at, ur: where.under_row ? 1 : 0,
      props: null, sp: null, n: null, pe: null, ...body, ce: body.cj === null ? null : r.edited_at, cbb: body.cj === null ? null : r.edited_by, tr,
    };
  }

  private addNode(c: PageColumns): void {
    this.nodes.set(c.id, {
      id: c.id, kind: c.kind, acl_id: c.acl_id, space_kind: c.space_kind, space_id: c.space_id, custom: c.custom === 1, under_row: c.ur === 1, run: true,
      parent_id: c.parent_id, parent_kind: c.parent_kind, trashed: c.tr,
    });
    this.runTargets.add(c.id);
  }

  private bumpDb(db: string): void {
    this.plan.bump.add(db);
    const d = this.dbs.get(db);
    if (d && !this.plan.news.versions.has(db)) this.plan.news.versions.set(db, { before: d.version, after: 0, next: d.next });
  }

  private noteRow(db: string, c: PageColumns): void {
    let n = this.plan.news.rows.get(db);
    if (!n) this.plan.news.rows.set(db, (n = { written: [], trashed: [] }));
    n.written.push(c);
    this.plan.rowDbs.add(db);
    this.bumpDb(db);
  }

  // --- kinds ----------------------------------------------------------------------------------------

  apply(key: string, r: ImportRecord, body: BodyColumns | null | undefined, links: string[] = [], containers: string[] = []): Outcome {
    switch (r.kind) {
      case 'teamspace':
        return this.teamspace(r);
      case 'page':
      case 'database':
        return this.page(key, r, body, links, containers);
      case 'row':
        return this.row(key, r, body, links, containers);
      case 'schemas':
        return this.schemas(key, r);
      case 'linked_view':
        return this.linkedView(key, r);
      case 'share':
        return this.share(key, r);
      case 'favorite':
        return this.favorite(key, r);
      case 'trash':
        return this.trash(key, r);
      case 'thread':
        return this.thread(key, r);
    }
  }

  /**
   * A Notion discussion (Task 4, F17): on a page or row of the run (else deferred / forbidden), its
   * authors people the import mapped from Notion or the run's owner, its mentions people of the
   * workspace (Notion's: placeholders and people who left included). Written by the page's room
   * after the write batch; its item once the room wrote it.
   */
  private thread(key: string, r: ThreadRecord): Outcome {
    const it = this.item(key, 'thread', r.hash);
    if ('done' in it) return it.done;
    const page = this.runNode(r.page);
    if ('status' in page) return page;
    if (page.kind === 'database') return invalid('page');
    for (const c of r.comments) {
      if (!(c.author === this.owner || this.notionPerson(c.author))) return invalid('author');
      for (const m of blockRefs(c.body).users) if (!this.user(m.user)) return invalid('mention');
    }
    // A block that took a new id at import (another page owned its id: P8-R93) is anchored by that id.
    const anchor = r.anchor.kind === 'block' ? { kind: 'block' as const, block: this.anchorOf(r.page, r.anchor.block) } : r.anchor;
    this.plan.threads.push({ key, record: anchor === r.anchor ? r : { ...r, anchor } });
    return APPLIED;
  }

  /**
   * A Notion teamspace (F26, P8-R81): `new` makes (then updates) a teamspace with Notion's id;
   * `existing` maps an ErNation teamspace the user confirmed and only adds members to it, as members.
   * The mode is the item's kind, fixed when first applied: a change is 409. Members are people the
   * import mapped from Notion (or the run's owner) who may hold a grant; never removed.
   */
  private teamspace(r: ImportTeamspace): Outcome {
    const kind = r.mode === 'new' ? 'teamspace' : 'teamspace_existing';
    const prior = this.items.get(r.source_id);
    if (prior && prior.run_id === this.run && prior.kind !== kind) return exists();
    const it = this.item(r.source_id, kind, r.hash);
    if ('done' in it) return it.done;
    const there = this.teamspaces.get(r.id);
    for (const m of r.members) {
      const u = this.user(m.user);
      if (!u || !this.grantable(m.user) || !(m.user === this.owner || this.notionPerson(m.user))) return invalid('member');
      if (u.role === 'guest') return invalid('member_guest');
    }
    if (r.mode === 'existing') {
      if (!there || there.archived) return invalid('teamspace_missing');
      if (this.madeTeamspaces.has(r.id)) return exists();
    } else if (there && !this.madeTeamspaces.has(r.id)) {
      // An ErNation teamspace the run did not make (mapped as existing, or ordinary) is never rewritten.
      return exists();
    } else if (!there) {
      this.plan.teamspacesNew.push({ id: r.id, name: r.name, icon: r.icon, access: r.access, is_default: r.is_default ? 1 : 0 });
      this.teamspaces.set(r.id, { archived: false });
      this.madeTeamspaces.add(r.id);
      this.plan.acl.push(['', `t:${r.id}`]);
      this.grantTeamspace(r);
    } else {
      this.plan.teamspacesChanged.push({ id: r.id, name: r.name, icon: r.icon, access: r.access });
      this.grantTeamspace(r);
    }
    for (const m of r.members) {
      if (this.members.has(`${r.id}:${m.user}`)) continue;
      this.members.add(`${r.id}:${m.user}`);
      this.plan.members.push([r.id, m.user, r.mode === 'existing' ? 'member' : m.role]);
      this.plan.acl.push(['', `u:${m.user}`]);
    }
    this.mappedTeamspaces.add(r.id);
    this.noteItem(r.source_id, kind, r.id, r.hash);
    return APPLIED;
  }

  private grantTeamspace(r: ImportTeamspace): void {
    this.plan.grants.push([`t:${r.id}`, `to:${r.id}`, 'full'], [`t:${r.id}`, `tm:${r.id}`, 'full'], [`t:${r.id}`, 'w', r.access === 'open' ? 'view' : 'none']);
  }

  /** The data source id of a database record may take only its own `data_source` item (F8). */
  private sourceRefusal(r: ImportDatabase): Outcome | null {
    if (r.data_source_id === r.id) return null;
    const item = this.items.get(r.data_source_id);
    if (item && (item.kind !== 'data_source' || item.target_id !== r.id)) return invalid('data_source_id');
    if (this.nodes.has(r.data_source_id)) return invalid('data_source_id');
    const holder = this.sources.get(r.data_source_id);
    if (holder !== undefined && holder !== r.id) return invalid('data_source_id');
    return null;
  }

  /**
   * A page's or row's body as it is imported (P8-R93): its blocks with the container ids another page
   * owns renamed (`freshBlocks`), their body columns made again when any was, and its containers (the
   * `block_index` rows a new page writes). Null when the renamed body no longer fits one D1 row.
   */
  private imported(id: string, content: Block[] | null, containers: string[], body: BodyColumns): { blocks: Block[] | null; body: BodyColumns; containers: string[] } | null {
    const fresh = this.freshBlocks(id, content, containers);
    if (!fresh) return { blocks: content, body, containers };
    const cols = bodyColumns(fresh.content);
    return cols ? { blocks: fresh.content, body: cols, containers: fresh.containers } : null;
  }

  private page(key: string, r: ImportPage | ImportDatabase, body: BodyColumns | null | undefined, links: string[], containers: string[] = []): Outcome {
    const it = this.item(key, r.kind, r.hash);
    if ('done' in it) return it.done;
    const bad = this.checkMeta(r);
    if (bad) return bad;
    const target = this.nodes.get(r.id);
    // Only the run's own page is ever updated (F9): an ordinary one, or one no longer the run's, is not.
    if (target && (!it.existing || !target.run)) return exists();
    if (it.existing && !target && this.purged.has(r.id)) return refused(refuse(409, 'import_target_purged'));
    if (target && target.kind !== (r.kind === 'database' ? 'database' : 'page')) return invalid('kind');
    // A database: its schema (Phase A, validated alone), views and data source.
    let db: { schema: Schema; views: FullView[] } | null = null;
    if (r.kind === 'database') {
      const source = this.sourceRefusal(r);
      if (source) return source;
      const views = this.views(r.id, r.schema, r.views, new Map([[r.id, r.schema]]));
      if ('status' in views) return views;
      if (r.uid_prefix !== null) {
        const holder = this.prefixes.get(r.uid_prefix);
        if (holder !== undefined && holder !== r.id) return refused(refuse(409, 'unique_id_prefix_taken'));
      }
      db = { schema: r.schema, views };
    }
    if (target) return this.changedPage(key, r, target, db, body, containers);
    const where = this.parentOf(r.parent);
    if ('status' in where) return where;
    // An inline database lives in a page's (or a row page's) body (Plan 5 Task 10).
    if (r.kind === 'database' && r.inline && !where.node) return invalid('inline');
    // Every check before anything is queued (P8-R85): the body, then the grants.
    const made = r.kind === 'page' && body ? this.imported(r.id, r.content, containers, body) : null;
    const cols = r.kind === 'page' ? (made?.body ?? null) : EMPTY_BODY;
    if (!cols) return invalid('content_too_large');
    const grants = r.acl === 'inherit' ? null : this.grantsOf(r.acl.grants, { kind: where.space_kind, id: where.space_id });
    if (grants && 'status' in grants) return grants;
    const acl = grants ? `c:${r.id}` : where.acl_id;
    const custom = grants !== null;
    for (const [principal, level] of grants ?? []) this.plan.grants.push([acl, principal, level]);
    const page = this.columns(r, { ...where, acl_id: acl, custom }, cols, this.trashedAt(where.node));
    this.plan.pagesNew.push(page);
    if (page.tr === null) this.plan.creates.push(r.id);
    this.addNode(page);
    for (const to of links) this.plan.pageLinks.push([r.id, to]);
    for (const c of made?.containers ?? []) this.plan.blockIndex.push([r.id, c]);
    if (r.kind === 'database') {
      this.plan.dbsNew.push({
        id: r.id, schema: JSON.stringify(db!.schema), views: JSON.stringify(db!.views), prefix: r.uid_prefix, inline: r.inline ? 1 : 0, next: r.next_unique_id,
        ds: r.data_source_id === r.id ? null : r.data_source_id, desc: r.description,
      });
      this.dbs.set(r.id, { schema: db!.schema, views: db!.views, version: null, next: r.next_unique_id, prefix: r.uid_prefix });
      if (r.uid_prefix !== null) this.prefixes.set(r.uid_prefix, r.id);
      this.plan.news.schemas.set(r.id, db!.schema);
      this.bumpDb(r.id);
      this.noteSource(r);
    }
    this.noteItem(key, r.kind, r.id, r.hash, r.kind === 'page' ? (this.bodyHashes.get(key) ?? null) : null);
    return APPLIED;
  }

  /**
   * A changed record of the run's own page or database: its own columns, and a move when its parent
   * changed (F10; one a batch, others deferred). Its ACL changes only through `share` records.
   */
  private changedPage(key: string, r: ImportPage | ImportDatabase, target: Node, db: { schema: Schema; views: FullView[] } | null, body: BodyColumns | null | undefined, containers: string[] = []): Outcome {
    // A new body too large for one D1 row is refused like a new page's (P8-R85), never stored as seen.
    if (r.kind === 'page' && !body) return invalid('content_too_large');
    const where = this.parentOf(r.parent);
    if ('status' in where) return where;
    let move: Move | null = null;
    if (where.parent_id !== target.parent_id || where.parent_kind !== target.parent_kind) {
      // Never under itself, at any depth (the batch's nodes, then D1's ancestors of the new parent; P8-R85).
      if (this.under(where.node, r.id)) return refused(refuse(400, 'import_move_cycle', { record: key }));
      if (r.kind === 'database' && r.inline && !where.node) return invalid('inline');
      // One move a batch, and only when the batch can hold its statements (P8-R85).
      if (this.plan.moves.length > 0 || !this.reserve(IMPORT_MOVE_STATEMENTS)) return DEFERRED;
      const trashed = this.trashedAt(where.node);
      move = {
        id: r.id, parent: where.parent_id, parentKind: where.parent_kind, oldAcl: target.acl_id, newAcl: target.custom ? target.acl_id : where.acl_id,
        spaceKind: where.space_kind, spaceId: where.space_id, crossSpace: where.space_kind !== target.space_kind || where.space_id !== target.space_id,
        isDb: r.kind === 'database', trashed: trashed !== null && this.trashedAt(target) === null ? trashed : null,
      };
    }
    const cols = this.columns(r, { parent_id: target.parent_id ?? '', parent_kind: target.parent_kind, space_kind: target.space_kind, space_id: target.space_id, acl_id: target.acl_id, custom: target.custom, under_row: target.under_row }, EMPTY_BODY);
    this.plan.pagesChanged.push(cols);
    if (move) {
      this.plan.moves.push(move);
      Object.assign(target, { parent_id: move.parent, parent_kind: move.parentKind, acl_id: move.newAcl, space_kind: move.spaceKind, space_id: move.spaceId });
      if (move.trashed !== null) target.trashed = move.trashed;
    }
    if (r.kind === 'database') this.databaseChanged(r, db!);
    // A changed body goes through the room; the item waits for it (Task 4).
    if (r.kind === 'page' && this.bodyChanged.has(r.id)) {
      const made = this.imported(r.id, r.content, containers, body!);
      if (!made) return invalid('content_too_large');
      this.plan.bodies.push({ key, kind: 'page', id: r.id, hash: r.hash, blocks: made.blocks ?? [], by: r.edited_by, at: r.edited_at, body: this.bodyHashes.get(key) ?? null });
    }
    else this.noteItem(key, r.kind, r.id, r.hash, r.kind === 'page' ? (this.bodyHashes.get(key) ?? null) : null);
    return APPLIED;
  }

  /**
   * A changed database record: its page columns, `inline`, the counter (never back), and its schema
   * and views only while it has no relation or rollup property yet (Phase B's `schemas` record owns
   * them once written: a Phase A schema must never drop them).
   */
  private databaseChanged(r: ImportDatabase, db: { schema: Schema; views: FullView[] }): void {
    const stored = this.dbs.get(r.id);
    const linked = stored?.schema.properties.some((p) => p.type === 'relation' || p.type === 'rollup') ?? false;
    this.plan.dbsChanged.push({
      id: r.id, inline: r.inline ? 1 : 0, next: r.next_unique_id, ds: r.data_source_id === r.id ? null : r.data_source_id, desc: r.description,
      ...(linked ? {} : { schema: JSON.stringify(db.schema), views: JSON.stringify(db.views), prefix: r.uid_prefix }),
    });
    if (!linked) {
      this.plan.news.schemas.set(r.id, db.schema);
      if (stored) Object.assign(stored, { schema: db.schema, views: db.views, prefix: r.uid_prefix });
      if (r.uid_prefix !== null) this.prefixes.set(r.uid_prefix, r.id);
    }
    this.bumpDb(r.id);
    this.noteSource(r);
  }

  /**
   * Notion's data source id of a database (P8-R79): Plan 7's `databases.data_source_id` (written by
   * the database statements; NULL when it is the database's own id), and an `import_items` entry
   * (kind `data_source`) so a later record cannot take it (F8). A data source id equal to the
   * database's own id needs no entry.
   */
  private noteSource(r: ImportDatabase): void {
    if (r.data_source_id !== r.id) {
      this.noteItem(r.data_source_id, 'data_source', r.id, r.hash);
      this.sources.set(r.data_source_id, r.id);
    }
  }

  /** Views normalized for `schema` (formula result types from `schemas`), within the set limits; else the refusal. */
  private views(db: string, schema: Schema, list: FullView[], schemas: ReadonlyMap<string, Schema>): FullView[] | Outcome {
    if (list.length > MAX_VIEWS) return refused(refuse(400, 'view_limit', { max: MAX_VIEWS }));
    const types = formulaTypes(db, schemas);
    const out: FullView[] = [];
    for (const v of list) {
      const checked = normalizeView(schema, v, types);
      if (!checked.ok) return refused(refuse(400, 'invalid_view', { database: db, ...(checked.params ?? {}) }));
      out.push(checked.view);
    }
    if (viewsBytes(out) > MAX_VIEWS_BYTES) return refused(refuse(400, 'views_too_large'));
    return out;
  }

  private row(key: string, r: ImportRow, body: BodyColumns | null | undefined, links: string[], containers: string[] = []): Outcome {
    const it = this.item(key, 'row', r.hash);
    if ('done' in it) return it.done;
    const bad = this.checkMeta(r);
    if (bad) return bad;
    const target = this.nodes.get(r.id);
    if (target && (!it.existing || !target.run)) return exists();
    if (it.existing && !target && this.purged.has(r.id)) return refused(refuse(409, 'import_target_purged'));
    if (target && target.kind !== 'row') return invalid('db');
    const dbNode = this.runNode(r.db);
    if ('status' in dbNode) return dbNode;
    if (dbNode.kind !== 'database') return invalid('db');
    const db = this.dbs.get(r.db);
    if (!db) return DEFERRED;
    // Unique numbers (F11): only where the database has a unique id, never two rows with one number.
    if (r.unique_num !== null) {
      if (!db.schema.properties.some((p) => p.type === 'unique_id')) return invalid('unique_num');
      const holder = this.numbers.get(`${r.db}:${r.unique_num}`);
      if (holder !== undefined && holder !== r.id) return invalid('unique_num');
    }
    const values = rowValues(db.schema, r.props, (id) => this.notionPerson(id));
    if ('option' in values) throw new UnknownOption(key, values.option);
    if ('reason' in values) return invalid(values.reason);
    const props = Object.keys(values.values).length > 0 ? JSON.stringify(values.values) : null;
    const rowCols = { props, sp: searchPropsText(db.schema, values.values) || null, n: r.unique_num, pe: r.edited_at };
    if (!body) return invalid('content_too_large');
    const made = this.imported(r.id, r.content, containers, body);
    if (!made) return invalid('content_too_large');
    if (target) {
      // A row Notion moved to another data source moves to that database (Task 10 review M7): the
      // one move a batch, as a page's (P8-R85), its values checked against the new schema above.
      let move: Move | null = null;
      const from = target.parent_id;
      if (from !== r.db) {
        if (this.plan.moves.length > 0 || !this.reserve(IMPORT_MOVE_STATEMENTS + 1)) return DEFERRED;
        const trashed = this.trashedAt(dbNode);
        move = {
          id: r.id, parent: r.db, parentKind: 'database', oldAcl: target.acl_id, newAcl: target.custom ? target.acl_id : dbNode.acl_id,
          spaceKind: dbNode.space_kind, spaceId: dbNode.space_id, crossSpace: dbNode.space_kind !== target.space_kind || dbNode.space_id !== target.space_id,
          isDb: false, trashed: trashed !== null && this.trashedAt(target) === null ? trashed : null,
        };
      }
      // A row in the trash stays there: the cache takes it as trashed (P8-R85).
      const cols = {
        ...this.columns(r, { parent_id: r.db, parent_kind: 'database', space_kind: move ? move.spaceKind : target.space_kind, space_id: move ? move.spaceId : target.space_id, acl_id: move ? move.newAcl : target.acl_id, custom: target.custom, under_row: target.under_row }, EMPTY_BODY, move?.trashed ?? this.trashedAt(target)),
        ...rowCols,
      };
      this.plan.pagesChanged.push(cols);
      if (move) {
        this.plan.moves.push(move);
        this.plan.movedRows.push(r.id);
        Object.assign(target, { parent_id: r.db, parent_kind: 'database', acl_id: move.newAcl, space_kind: move.spaceKind, space_id: move.spaceId });
        if (move.trashed !== null) target.trashed = move.trashed;
        // The old database's cache and change log lose it.
        if (from) {
          let n = this.plan.news.rows.get(from);
          if (!n) this.plan.news.rows.set(from, (n = { written: [], trashed: [] }));
          n.trashed.push(r.id);
          this.plan.rowDbs.add(from);
          this.bumpDb(from);
        }
      }
      this.noteRow(r.db, cols);
    } else {
      // A row of a database in the trash is in the trash with it (F4).
      const cols = {
        ...this.columns(r, { parent_id: r.db, parent_kind: 'database', space_kind: dbNode.space_kind, space_id: dbNode.space_id, acl_id: dbNode.acl_id, custom: false, under_row: dbNode.under_row }, made.body, this.trashedAt(dbNode)),
        ...rowCols,
      };
      this.plan.pagesNew.push(cols);
      this.addNode(cols);
      this.noteRow(r.db, cols);
      for (const to of links) this.plan.pageLinks.push([r.id, to]);
      for (const c of made.containers) this.plan.blockIndex.push([r.id, c]);
    }
    if (r.unique_num !== null) {
      this.numbers.set(`${r.db}:${r.unique_num}`, r.id);
      this.plan.counters.set(r.db, Math.max(this.plan.counters.get(r.db) ?? 0, r.unique_num + 1));
    }
    if (target && this.bodyChanged.has(r.id)) this.plan.bodies.push({ key, kind: 'row', id: r.id, hash: r.hash, blocks: made.blocks ?? [], by: r.edited_by, at: r.edited_at, body: this.bodyHashes.get(key) ?? null });
    else this.noteItem(key, 'row', r.id, r.hash, this.bodyHashes.get(key) ?? null);
    return APPLIED;
  }

  private schemas(key: string, r: ImportSchemas): Outcome {
    const it = this.item(key, 'schemas', r.hash);
    if ('done' in it) return it.done;
    for (const s of r.schemas) {
      const n = this.runNode(s.db);
      if ('status' in n) return n;
      if (n.kind !== 'database' || !this.dbs.has(s.db)) return invalid('db');
    }
    // Every schema of the component is validated against all of them, in one call (F3): all or nothing.
    const raw = new Map(r.schemas.map((s) => [s.db, s.schema]));
    const valid = new Map<string, Schema>();
    for (const s of r.schemas) {
      const checked = safeValidate(s.schema, raw);
      if (!checked.ok) return refused(refuse(400, 'invalid_schema', { database: s.db, reason: checked.code, ...culprit(s.schema, raw) }));
      // An import never grants row access (Plan 5b Task 5): its rows would make grants no cap counts.
      if (rowAccessSpec(checked.schema)) return refused(refuse(400, 'invalid_schema', { database: s.db, reason: 'row_access' }));
      const stored = this.dbs.get(s.db)!;
      const uid = checked.schema.properties.find((p) => p.type === 'unique_id');
      if ((uid?.type === 'unique_id' ? uid.config.prefix : null) !== stored.prefix) return refused(refuse(400, 'invalid_schema', { database: s.db, reason: 'uid_prefix' }));
      valid.set(s.db, checked.schema);
    }
    const views = new Map<string, FullView[]>();
    for (const s of r.schemas) {
      const v = this.views(s.db, valid.get(s.db)!, s.views, valid);
      if ('status' in v) return v;
      views.set(s.db, v);
    }
    for (const s of r.schemas) {
      const schema = valid.get(s.db)!;
      this.plan.dbsChanged.push({ id: s.db, schema: JSON.stringify(schema), views: JSON.stringify(views.get(s.db)) });
      Object.assign(this.dbs.get(s.db)!, { schema, views: views.get(s.db) });
      this.plan.news.schemas.set(s.db, schema);
      this.bumpDb(s.db);
    }
    this.noteItem(key, 'schemas', key, r.hash);
    return APPLIED;
  }

  private linkedView(key: string, r: ImportLinkedView): Outcome {
    const it = this.item(key, 'linked_view', r.hash);
    if ('done' in it) return it.done;
    const host = this.runNode(r.host);
    if ('status' in host) return host;
    if (host.kind === 'database') return invalid('host');
    const dbNode = this.runNode(r.database);
    if ('status' in dbNode) return dbNode;
    const db = this.dbs.get(r.database);
    if (dbNode.kind !== 'database' || !db) return invalid('database');
    const same = this.links.get(r.id);
    if (same && (same.host_id !== r.host || same.block_id !== r.block)) return exists();
    for (const l of this.links.values()) if (l.host_id === r.host && l.block_id === r.block && l.id !== r.id) return exists();
    const live = this.hostSet(r.host);
    if (!live.has(r.id) && live.size >= MAX_LINKED_VIEWS_PER_HOST) return refused(refuse(400, 'linked_view_limit', { max: MAX_LINKED_VIEWS_PER_HOST }));
    const schemas = new Map([...this.dbs].map(([id, d]) => [id, d.schema]));
    const views = this.views(r.database, db.schema, r.views, schemas);
    if ('status' in views) return views;
    live.add(r.id);
    this.links.set(r.id, { id: r.id, host_id: r.host, block_id: r.block, database_id: r.database, deleted_at: null });
    this.plan.links.push({ id: r.id, host: r.host, block: r.block, db: r.database, views: JSON.stringify(views) });
    this.noteItem(key, 'linked_view', r.id, r.hash);
    return APPLIED;
  }

  /** A delta of a root's grants (F22), through the share statements (`customizeSql` with its planner hints when the page still inherits). */
  private share(key: string, r: ImportShare): Outcome {
    const it = this.item(key, 'share', r.hash);
    if ('done' in it) return it.done;
    const page = this.runNode(r.page);
    if ('status' in page) return page;
    if (page.kind === 'row') return invalid('share_row');
    const g = this.grantsOf(r.grants, { kind: page.space_kind, id: page.space_id });
    if ('status' in g) return g;
    if (!page.custom) {
      // One page a batch takes its own ACL (a recursive statement set of its own), when the batch can hold it (P8-R85).
      if (this.plan.customize.length > 0 || !this.reserve(IMPORT_CUSTOMIZE_STATEMENTS)) return DEFERRED;
      this.plan.customize.push({ page: page.id, acl: page.acl_id });
      this.plan.acl.push([page.id, page.acl_id]);
      page.custom = true;
      page.acl_id = `c:${page.id}`;
    }
    this.plan.replaced.push({ p: page.id, g });
    this.plan.acl.push([page.id, `c:${page.id}`], ...g.map(([principal]): [string, string] => [page.id, principal]));
    this.plan.shared = true;
    this.noteItem(key, 'share', page.id, r.hash);
    return APPLIED;
  }

  /** A favorite: written only when its person can see the page (else `skipped` after the write, its item not stored: P8-R82). */
  private favorite(key: string, r: ImportFavorite): Outcome {
    const it = this.item(key, 'favorite', r.hash);
    if ('done' in it) return it.done;
    const u = this.user(r.user);
    if (!u || u.placeholder === 1 || u.disabled_at !== null) return invalid('user');
    const page = this.runNode(r.page);
    if ('status' in page) return page;
    this.plan.favorites.push({ u: r.user, p: r.page, o: r.position, key });
    this.noteItem(key, 'favorite', r.page, r.hash);
    return APPLIED;
  }

  /** A trashed Notion item: in the trash at the time of import, never Notion's (F25: the 30-day purge must not fire at once). */
  private trash(key: string, r: ImportTrash): Outcome {
    const it = this.item(key, 'trash', r.hash);
    if ('done' in it) return it.done;
    const page = this.runNode(r.id);
    if ('status' in page) return page;
    this.plan.trash.push(r.id);
    if (page.trashed === null) page.trashed = this.now;
    if (page.kind === 'row' && page.parent_id) {
      let n = this.plan.news.rows.get(page.parent_id);
      if (!n) this.plan.news.rows.set(page.parent_id, (n = { written: [], trashed: [] }));
      n.trashed.push(r.id);
      this.plan.rowDbs.add(page.parent_id);
      this.bumpDb(page.parent_id);
    }
    this.noteItem(key, 'trash', r.id, r.hash);
    return APPLIED;
  }
}

/** Whether a page writer's check (`pageIcon`, `pageCover`: they throw the route's 400) takes `value`. */
function accepts(check: (v: unknown) => unknown, value: string | null): boolean {
  try {
    check(value);
    return true;
  } catch (e) {
    if (e instanceof HTTPException) return false;
    throw e;
  }
}

/** The id `normalizeValue` gets for an option a value names but the property lacks: the import never creates options. */
const NO_OPTION = '\u0000no-option';

/** A status value given as `{ name }`: its option's id (an unknown name stays an object: `normalizeValue` refuses it). */
function statusByName(prop: PropertyDef, value: unknown): unknown {
  if (prop.type !== 'status' || typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const name = cleanName((value as { name?: unknown }).name);
  return prop.config.options.find((o) => o.name === name)?.id ?? value;
}

/**
 * A row's values checked as a normal write checks them (`normalizeValue`): an option given by name
 * takes its id; `option` names a property whose value names an option that does not exist (the
 * batch is refused, P8-R82); people must be people the import mapped or placeholders.
 */
function rowValues(schema: Schema, props: Record<string, unknown>, isPerson: (id: string) => boolean): { values: Record<string, unknown> } | { reason: string } | { option: string } {
  const out: Record<string, unknown> = {};
  for (const [id, raw] of Object.entries(props)) {
    const prop = schema.properties.find((p) => p.id === id);
    if (!prop || prop.type === 'title' || READ_ONLY_TYPES.has(prop.type)) return { reason: `props:${id}` };
    const value = statusByName(prop, raw);
    if (prop.type === 'status' && typeof value === 'object' && value !== null) return { option: prop.name };
    const checked = normalizeValue(prop, value, { newId: () => NO_OPTION, isUser: isPerson });
    if (!checked.ok) return { reason: `props:${id}` };
    if (checked.newOptions) return { option: prop.name };
    if (checked.value !== null) out[id] = checked.value;
  }
  return { values: out };
}

function safeValidate(schema: Schema, targets: ReadonlyMap<string, Schema>) {
  try {
    return validateSchema(schema, targets);
  } catch {
    return { ok: false as const, code: 'invalid_schema' as ErrorCode };
  }
}

/** The property whose removal makes `schema` valid (a refusal names it), when there is one. */
function culprit(schema: Schema, targets: ReadonlyMap<string, Schema>): { property?: string } {
  for (const p of schema.properties) {
    if (p.id === 'title') continue;
    const without = { ...schema, properties: schema.properties.filter((x) => x.id !== p.id) };
    if (safeValidate(without, targets).ok) return { property: p.name };
  }
  return {};
}

/**
 * The moved rows ?1 (a JSON list) of run ?2 take their new database's version. `+import_run` keeps
 * SQLite on the ids, not the pages_import_run index, which read every page of the run (Plan 8 Task 12;
 * pinned in worker/test/hint-pins.test.ts). `open`: the run's guard.
 */
export const MOVED_ROWS_DBV_SQL = (open: string) =>
  `UPDATE pages SET dbv = (SELECT version FROM databases WHERE page_id = pages.parent_id) WHERE id IN (SELECT value FROM json_each(?1)) AND kind = 'row' AND +import_run = ?2 AND ${open}`;

/**
 * The tree pages a batch created (?1, a JSON list) of run ?2, as `create` change rows (?3 actor, ?4
 * time). `+` on import_run and trashed_at keeps SQLite on the ids, not the run's or the trash's index
 * (Plan 8 Task 12; pinned in worker/test/hint-pins.test.ts).
 */
export const CREATED_TREE_PAGES_SQL = `SELECT p.id AS page_id, 'create' AS kind, p.acl_id, ?3 AS actor_id, ?4 AS at FROM pages p
        WHERE p.id IN (SELECT value FROM json_each(?1)) AND +p.import_run = ?2 AND p.kind <> 'row' AND +p.trashed_at IS NULL`;

// --- the write ---------------------------------------------------------------------------------------

/** Pages whose JSON is larger than this get a statement of their own, their body columns bound in pieces (`pieces`). */
const OWN_STATEMENT_BYTES = PARAM_BYTES / 2;

/** A field of the statement's JSON object `u.v`, parenthesized: `->>` binds as tightly as `||`. */
const v = (k: string) => `(u.v ->> '$.${k}')`;
const PAGE_COLUMNS = `id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, perm_custom, locked, title, search_title, search_body, search_props,
  icon, cover, position, created_by, created_at, edited_by, edited_at, under_row, props, unique_num, props_edited_at, dbv,
  content_json, content_md, content_text, content_edited_at, content_edited_by, trashed_at, import_run`;
/** The SELECT list of a page insert; `body(k)`: where a body column comes from. */
const pageValues = (body: (k: string) => string) => `${v('id')}, ${v('parent_id')}, ${v('parent_kind')}, ${v('kind')}, ${v('space_kind')}, ${v('space_id')},
  ${v('acl_id')}, ${v('custom')}, ${v('locked')}, ${v('title')}, ${v('st')}, COALESCE(${body('sb')}, ''), ${v('sp')}, ${v('icon')}, ${v('cover')},
  ${v('position')}, ${v('cb')}, ${v('ca')}, ${v('eb')}, ${v('ea')}, ${v('ur')}, ${v('props')}, ${v('n')}, ${v('pe')},
  CASE WHEN ${v('kind')} = 'row' THEN (SELECT version FROM databases WHERE page_id = ${v('parent_id')}) ELSE 0 END,
  ${body('cj')}, ${body('cm')}, COALESCE(${body('ct')}, ''), ${v('ce')}, ${v('cbb')}, ${v('tr')}, ?2`;

/**
 * A list as JSON array parameters of at most PARAM_BYTES UTF-8 bytes and `max` entries each (P8-R85;
 * IMPORT_LIST_CHUNK for members and grants, as the estimate counts them, P8-R82). An entry bigger
 * than PARAM_BYTES alone is returned in `big` when `splitBig` (page objects with large bodies);
 * otherwise it rides alone (no entry but a body column gets near it: views ≤ 256 KB, schemas).
 */
function jsonParts<T>(list: T[], opts: { max?: number; bigOver?: number } = {}): { parts: string[]; big: T[] } {
  const parts: string[] = [];
  const big: T[] = [];
  let part: string[] = [];
  let size = 2;
  for (const x of list) {
    const text = JSON.stringify(x);
    const n = bytesOf(text);
    if (opts.bigOver !== undefined && n > opts.bigOver) {
      big.push(x);
      continue;
    }
    if (part.length > 0 && (size + n + 1 > PARAM_BYTES || part.length >= (opts.max ?? Infinity))) {
      parts.push(`[${part.join(',')}]`);
      part = [];
      size = 2;
    }
    part.push(text);
    size += n + 1;
  }
  if (part.length > 0) parts.push(`[${part.join(',')}]`);
  return { parts, big };
}

/**
 * A text in pieces of at most PARAM_BYTES UTF-8 bytes (a piece never ends inside a surrogate pair),
 * bound one by one and joined in SQL: no bound parameter passes D1's limit (P8-R85).
 */
function pieces(text: string): string[] {
  if (bytesOf(text) <= PARAM_BYTES) return [text];
  const out: string[] = [];
  const step = Math.floor(PARAM_BYTES / 3);
  for (let i = 0; i < text.length; ) {
    let end = Math.min(text.length, i + step);
    const c = text.charCodeAt(end - 1);
    if (end < text.length && c >= 0xd800 && c <= 0xdbff) end--;
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

/** SQL joining bound pieces from ?`from` on, and the next free parameter number. */
function joined(count: number, from: number): { sql: string; next: number } {
  const ps = Array.from({ length: count }, (_, i) => `?${from + i}`);
  return { sql: `(${ps.join(' || ')})`, next: from + count };
}

/** A statement with only the parameters its SQL uses (?1..?max) bound (as pages/write.ts `prep`). */
function prep(d1: D1Database, sql: string, params: unknown[]): D1PreparedStatement {
  let max = 0;
  for (const m of sql.matchAll(/\?(\d+)/g)) max = Math.max(max, Number(m[1]));
  return d1.prepare(sql).bind(...params.slice(0, max));
}

/**
 * The statements of one page's move (F10): `movePage`'s, guarded by the run instead of a person's
 * rights. Parameters: ?1 page, ?2 run, ?3 new parent, ?4 its kind, ?5 actor, ?6 old ACL, ?7 new ACL,
 * ?8 space kind, ?9 space id, ?10 time.
 */
function moveStatements(d1: D1Database, run: string, by: Writer, now: number, m: Move): D1PreparedStatement[] {
  const p = [m.id, run, m.parent, m.parentKind, by.id, m.oldAcl, m.newAcl, m.spaceKind, m.spaceId, now];
  const MARK = `EXISTS (SELECT 1 FROM pages mk WHERE mk.id = ?1 AND mk.parent_id = ?3 AND mk.parent_kind = ?4 AND mk.import_run = ?2)`;
  const SUB = `WITH RECURSIVE sub(id) AS (SELECT ?1 UNION SELECT c.id FROM pages c JOIN sub ON c.parent_id = sub.id AND c.parent_kind IN ('page', 'database'))`;
  const INH = `WITH RECURSIVE inh(id) AS (
      SELECT id FROM pages WHERE id = ?1 AND perm_custom = 0
      UNION SELECT c.id FROM pages c JOIN inh ON c.parent_id = inh.id AND c.parent_kind IN ('page', 'database') WHERE c.perm_custom = 0)`;
  const out = [
    prep(d1, `UPDATE pages SET parent_id = ?3, parent_kind = ?4 WHERE id = ?1 AND import_run = ?2 AND ${OPEN('?2')}
      AND NOT EXISTS (
        WITH RECURSIVE up(id, parent_id, parent_kind) AS (
          SELECT id, parent_id, parent_kind FROM pages WHERE id = ?3
          UNION SELECT q.id, q.parent_id, q.parent_kind FROM pages q JOIN up ON q.id = up.parent_id AND up.parent_kind IN ('page', 'database'))
        SELECT 1 FROM up WHERE id = ?1)`, p),
  ];
  if (m.newAcl !== m.oldAcl) {
    // `+acl_id` keeps SQLite on the walk, not the acl_id index (P4-R83 I2, as movePage).
    out.push(
      prep(d1, `${INH} ${bumpDatabasesSql('SELECT id FROM inh', MARK)}`, p),
      prep(d1, `${INH} UPDATE pages SET acl_id = ?7, ${STAMP_ROWS} WHERE id IN (SELECT id FROM inh) AND +acl_id = ?6 AND ${MARK}`, p),
    );
  }
  if (m.crossSpace) {
    out.push(
      prep(d1, `${SUB} UPDATE pages SET space_kind = ?8, space_id = ?9 WHERE id IN (SELECT id FROM sub) AND ${MARK}`, p),
      // Own ACLs below keep someone with `full` in their new space: a private section's owner, a teamspace's owners.
      prep(d1, `${SUB} INSERT INTO acl_grants (acl_id, principal, level)
        SELECT 'c:' || id, CASE WHEN ?8 = 'private' THEN 'u:' ELSE 'to:' END || ?9, 'full' FROM pages
        WHERE id IN (SELECT id FROM sub) AND perm_custom = 1 AND acl_id = 'c:' || id AND ${MARK}
        ON CONFLICT (acl_id, principal) DO UPDATE SET level = 'full'`, p),
    );
  }
  out.push(
    prep(d1, `WITH RECURSIVE ur(id, kind, v) AS (
        SELECT id, kind, v FROM (
          SELECT m.id, m.kind, m.under_row,
                 COALESCE((SELECT CASE WHEN np.kind = 'row' OR np.under_row = 1 THEN 1 ELSE 0 END FROM pages np WHERE np.id = ?3 AND ?4 = 'page'), 0) AS v
          FROM pages m WHERE m.id = ?1) WHERE v <> under_row
        UNION ALL SELECT c.id, c.kind, CASE WHEN ur.kind = 'row' OR ur.v = 1 THEN 1 ELSE 0 END
        FROM pages c JOIN ur ON c.parent_id = ur.id AND c.parent_kind IN ('page', 'database'))
      UPDATE pages SET under_row = ur.v FROM ur WHERE pages.id = +ur.id AND pages.under_row <> ur.v AND ${MARK}`, p),
  );
  // A database leaving the pages is a full-page one (Plan 5 Task 10, as movePage).
  if (m.isDb && m.parentKind !== 'page') out.push(prep(d1, `UPDATE databases SET inline = 0 WHERE page_id = ?1 AND inline = 1 AND ${MARK}`, p));
  // Under a trashed parent the moved subtree goes to the trash with it (its parent's time: a restore brings both).
  if (m.trashed !== null) {
    const pt = [...p, m.trashed];
    out.push(
      prep(d1, `${SUB} ${bumpDatabasesSql(`SELECT id FROM sub UNION SELECT parent_id FROM pages WHERE id IN (SELECT id FROM sub) AND kind = 'row'`, MARK)}`, pt),
      prep(d1, `${SUB} UPDATE pages SET trashed_at = ?11, ${STAMP_ROWS} WHERE id IN (SELECT id FROM sub) AND +trashed_at IS NULL AND ${MARK}`, pt),
    );
  }
  const moved = m.crossSpace ? `${SUB} SELECT id FROM sub` : m.newAcl !== m.oldAcl ? `${INH} SELECT id FROM inh` : `SELECT ?1 AS id`;
  const rows = m.crossSpace || m.newAcl !== m.oldAcl ? ` UNION ALL ${databasesChangedSql(moved, '?5', '?10', MARK)}` : '';
  out.push(
    prep(d1, insertChangesSql(`SELECT p.id AS page_id, 'move' AS kind, p.acl_id, ?5 AS actor_id, ?10 AS at FROM pages p
      WHERE p.id IN (${moved}) AND p.kind <> 'row' AND ${MARK}${rows}`, by), p),
  );
  return out;
}

/** The write batch's statements (in order) and where the read-backs sit. */
function writeStatements(d1: D1Database, run: string, now: number, by: Writer, plan: Plan): { stmts: D1PreparedStatement[]; versionsAt: number; favoritesAt: number } {
  const open = OPEN('?2');
  const out: D1PreparedStatement[] = [];
  // One statement per JSON parameter part (each at most PARAM_BYTES: P8-R85).
  const add = (sql: string, json: unknown, ...more: unknown[]) => {
    const list = typeof json === 'string' ? null : (json as unknown[]);
    for (const part of list === null ? [json as string] : jsonParts(list).parts) out.push(d1.prepare(sql).bind(part, run, ...more));
  };
  const addParts = (sql: string, parts: string[], ...more: unknown[]) => {
    for (const part of parts) out.push(d1.prepare(sql).bind(part, run, ...more));
  };
  const from = `FROM (SELECT j.value AS v FROM json_each(?1) j) u`;

  // Teamspaces the run makes, their grants and members.
  if (plan.teamspacesNew.length) {
    add(
      `INSERT INTO teamspaces (id, name, icon, access, is_default, created_by, created_at)
       SELECT ${v('id')}, ${v('name')}, ${v('icon')}, ${v('access')}, ${v('is_default')}, ?3, ?4 ${from}
       WHERE ${open} AND NOT EXISTS (SELECT 1 FROM teamspaces t WHERE t.id = ${v('id')})`,
      plan.teamspacesNew, by.id, now,
    );
  }
  if (plan.teamspacesChanged.length) {
    add(
      `UPDATE teamspaces SET name = ${v('name')}, icon = ${v('icon')}, access = ${v('access')} ${from}
       WHERE teamspaces.id = ${v('id')} AND ${open}
         AND EXISTS (SELECT 1 FROM import_items i WHERE i.target_id = teamspaces.id AND i.kind = 'teamspace' AND i.run_id = ?2)`,
      plan.teamspacesChanged,
    );
  }
  addParts(
    `INSERT OR IGNORE INTO teamspace_members (teamspace_id, user_id, role, position)
     SELECT j.value ->> '$[0]', j.value ->> '$[1]', j.value ->> '$[2]', 0 FROM json_each(?1) j WHERE ${open}`,
    jsonParts(plan.members, { max: IMPORT_LIST_CHUNK }).parts,
  );
  // Databases: new ones (version 0, moved to 1 below), then changed ones (only the run's own).
  if (plan.dbsNew.length) {
    add(
      `INSERT INTO databases (page_id, schema, views, uid_prefix, inline, layout, views_version, next_unique_id, version, data_source_id, description)
       SELECT ${v('id')}, ${v('schema')}, ${v('views')}, ${v('prefix')}, ${v('inline')}, '{}', 0, ${v('next')}, 0, ${v('ds')}, ${v('desc')} ${from}
       WHERE ${open} AND NOT EXISTS (SELECT 1 FROM databases d WHERE d.page_id = ${v('id')})`,
      plan.dbsNew,
    );
  }
  for (const part of jsonParts(plan.dbsChanged, { max: IMPORT_LIST_CHUNK }).parts) {
    add(
      `UPDATE databases SET schema = COALESCE(${v('schema')}, schema), views = COALESCE(${v('views')}, views),
         views_version = views_version + CASE WHEN ${v('views')} IS NULL THEN 0 ELSE 1 END,
         uid_prefix = CASE WHEN json_type(u.v, '$.prefix') IS NULL THEN uid_prefix ELSE ${v('prefix')} END,
         inline = COALESCE(${v('inline')}, inline), next_unique_id = MAX(next_unique_id, COALESCE(${v('next')}, 0)),
         data_source_id = CASE WHEN json_type(u.v, '$.ds') IS NULL THEN data_source_id ELSE ${v('ds')} END,
         description = CASE WHEN json_type(u.v, '$.desc') IS NULL THEN description ELSE ${v('desc')} END
       ${from} WHERE databases.page_id = ${v('id')} AND ${open}
         AND EXISTS (SELECT 1 FROM pages g WHERE g.id = databases.page_id AND g.import_run = ?2)`,
      part,
    );
  }
  // Each written database's version moves once; its rows below take that version as `dbv` (F9).
  if (plan.bump.size) add(`UPDATE databases SET version = version + 1 WHERE page_id IN (SELECT value FROM json_each(?1)) AND ${open}`, [...plan.bump]);
  // Pages, databases and rows.
  const inserted = jsonParts(plan.pagesNew, { bigOver: OWN_STATEMENT_BYTES });
  addParts(`INSERT INTO pages (${PAGE_COLUMNS}) SELECT ${pageValues(v)} ${from} WHERE ${open} AND NOT EXISTS (SELECT 1 FROM pages x WHERE x.id = ${v('id')})`, inserted.parts);
  for (const p of inserted.big) {
    // A large body: its four columns bound in pieces of at most PARAM_BYTES, joined in SQL.
    const sql: Record<string, string> = {};
    const binds: unknown[] = [];
    let next = 3;
    for (const k of ['cj', 'cm', 'ct', 'sb'] as const) {
      const value = p[k];
      if (value === null) {
        sql[k] = 'NULL';
        continue;
      }
      const ps = pieces(value);
      const j = joined(ps.length, next);
      sql[k] = j.sql;
      next = j.next;
      binds.push(...ps);
    }
    out.push(
      d1.prepare(`INSERT INTO pages (${PAGE_COLUMNS}) SELECT ${pageValues((k) => sql[k]!)} ${from} WHERE ${open} AND NOT EXISTS (SELECT 1 FROM pages x WHERE x.id = ${v('id')})`)
        .bind(JSON.stringify([{ ...p, cj: null, cm: null, ct: null, sb: null }]), run, ...binds),
    );
  }
  // An update carries no body (a changed body goes through the room): its objects are small.
  for (const part of jsonParts(plan.pagesChanged).parts) {
    add(
      `UPDATE pages SET title = ${v('title')}, search_title = ${v('st')}, icon = ${v('icon')}, cover = ${v('cover')}, position = ${v('position')},
         created_by = ${v('cb')}, created_at = ${v('ca')}, edited_by = ${v('eb')}, edited_at = ${v('ea')}, locked = ${v('locked')},
         props = CASE WHEN kind = 'row' THEN ${v('props')} ELSE props END, search_props = CASE WHEN kind = 'row' THEN ${v('sp')} ELSE search_props END,
         unique_num = CASE WHEN kind = 'row' THEN ${v('n')} ELSE unique_num END, props_edited_at = CASE WHEN kind = 'row' THEN ${v('pe')} ELSE props_edited_at END,
         dbv = CASE WHEN kind = 'row' THEN (SELECT version FROM databases WHERE page_id = pages.parent_id) ELSE dbv END
       ${from} WHERE pages.id = ${v('id')} AND pages.import_run = ?2 AND ${open}`,
      part,
    );
  }
  // Plan 6's links of the new bodies (P8-R79): what the room's D1 copy writes (rooms/refs.ts), with no
  // notification. A target the run loads in a later batch is linked already: an imported body names
  // only pages the run imports (Task 9 turns mentions of others into text), so the link is live once
  // its target lands, without a rewrite of the linking body.
  if (plan.pageLinks.length) {
    add(
      `INSERT OR IGNORE INTO page_links (from_id, to_id) SELECT j.value ->> '$[0]', j.value ->> '$[1]' FROM json_each(?1) j
       WHERE ${open} AND EXISTS (SELECT 1 FROM pages f WHERE f.id = (j.value ->> '$[0]') AND f.import_run = ?2)`,
      plan.pageLinks,
    );
  }
  // Plan 7's block index of the new bodies (P8-R93): the import owns its containers from the start, so
  // no room renames an imported block later (ids another page held were renamed before the write).
  if (plan.blockIndex.length) {
    add(
      `INSERT INTO block_index (block_id, page_id) SELECT j.value ->> '$[1]', j.value ->> '$[0]' FROM json_each(?1) j
       WHERE ${open} AND EXISTS (SELECT 1 FROM pages f WHERE f.id = (j.value ->> '$[0]') AND f.import_run = ?2)
       ON CONFLICT (block_id) DO NOTHING`,
      plan.blockIndex,
    );
  }
  // Plan 7 Task 9c's `databases.parent_block` (Task 11b): each new database, and each database under a
  // body this batch writes, is placed from its parent page's stored body (the block ids as remapped at
  // import, P8-R93), so none waits for the daily parent_block pass (databases/backfill.ts). As
  // `nestedOwnBlocks` reads it: the block holding the database's own block (an inline `database`
  // block without a link, or a `subpage` block), the first in document order; '' at the top of the
  // body, not in it, or under a parent that is no page. Rows already placed are left alone.
  const placeDbs = plan.dbsNew.map((d) => d.id);
  const placeUnder = plan.pagesNew.filter((p) => p.cj !== null && (p.cj.includes('"database"') || p.cj.includes('"subpage"'))).map((p) => p.id);
  if (placeDbs.length || placeUnder.length) {
    const own = `t.type = 'object' AND (t.path = '$' OR t.path LIKE '%.children')
      AND ((t.value ->> '$.type' = 'database' AND COALESCE(t.value ->> '$.props.linkId', '') = '' AND t.value ->> '$.props.databaseId' = p.id)
        OR (t.value ->> '$.type' = 'subpage' AND t.value ->> '$.props.pageId' = p.id))`;
    add(
      `UPDATE databases SET parent_block = (
         SELECT CASE WHEN p.parent_kind <> 'page' THEN '' ELSE COALESCE((
           SELECT CASE WHEN t.path = '$' THEN '' ELSE json_extract(q.content_json, substr(t.path, 1, length(t.path) - length('.children')) || '.id') END
           FROM pages q, json_tree(q.content_json) t
           WHERE q.id = p.parent_id AND json_valid(q.content_json) AND ${own}
           ORDER BY t.id LIMIT 1), '') END
         FROM pages p WHERE p.id = databases.page_id)
       WHERE databases.parent_block IS NULL AND ${open}
         AND databases.page_id IN (SELECT id FROM pages WHERE import_run = ?2
           AND (id IN (SELECT value FROM json_each(?1, '$.d')) OR parent_id IN (SELECT value FROM json_each(?1, '$.p'))))`,
      JSON.stringify({ d: placeDbs, p: placeUnder }),
    );
  }
  // Moves (F10): one page a batch, `movePage`'s statements.
  for (const m of plan.moves) out.push(...moveStatements(d1, run, by, now, m));
  // A moved row's `dbv` is its new database's version (the update above read the old parent's).
  if (plan.movedRows.length) {
    add(MOVED_ROWS_DBV_SQL(open), plan.movedRows);
  }
  // Unique-id counters never go back (F11).
  if (plan.counters.size) {
    add(
      `UPDATE databases SET next_unique_id = MAX(next_unique_id, j.value ->> '$[1]') FROM json_each(?1) j WHERE databases.page_id = j.value ->> '$[0]' AND ${open}`,
      [...plan.counters],
    );
  }
  // Share deltas: a page that still inherits takes its own ACL first (the share statements, P4-R83 hints).
  for (const c of plan.customize) {
    const guard = `(SELECT acl_id FROM pages WHERE id = ?1) = ?2 AND EXISTS (SELECT 1 FROM import_runs WHERE id = ?3 AND state = 'open')`;
    for (const sql of customizeSql(guard)) out.push(d1.prepare(sql).bind(c.page, c.acl, run));
    out.push(
      d1.prepare(insertChangesSql(databasesChangedSql(`SELECT id FROM pages WHERE acl_id = 'c:' || ?1`, '?2', '?3', `d.acl_id = 'c:' || ?1`), by)).bind(c.page, by.id, now),
    );
  }
  if (plan.replaced.length) {
    add(
      `DELETE FROM acl_grants WHERE acl_id IN (SELECT 'c:' || (j.value ->> '$.p') FROM json_each(?1) j) AND ${open}
         AND NOT EXISTS (SELECT 1 FROM json_each(?1) j, json_each(j.value, '$.g') g
                         WHERE 'c:' || (j.value ->> '$.p') = acl_grants.acl_id AND g.value ->> '$[0]' = acl_grants.principal)`,
      plan.replaced,
    );
  }
  const grants = [...plan.grants, ...plan.replaced.flatMap((s) => s.g.map(([principal, level]): [string, string, Level] => [`c:${s.p}`, principal, level]))];
  for (const part of jsonParts(grants, { max: IMPORT_LIST_CHUNK }).parts) {
    add(
      `INSERT INTO acl_grants (acl_id, principal, level) SELECT j.value ->> '$[0]', j.value ->> '$[1]', j.value ->> '$[2]' FROM json_each(?1) j WHERE ${open}
       ON CONFLICT (acl_id, principal) DO UPDATE SET level = excluded.level`,
      part,
    );
  }
  // Linked views (F19): one row per (host, block), the id the record gives.
  if (plan.links.length) {
    add(
      `INSERT INTO linked_views (id, host_id, block_id, database_id, views, version, created_by, created_at, edited_at)
       SELECT ${v('id')}, ${v('host')}, ${v('block')}, ${v('db')}, ${v('views')}, 0, ?3, ?4, ?4 ${from} WHERE ${open}
       ON CONFLICT (id) DO UPDATE SET views = excluded.views, version = linked_views.version + 1, edited_at = excluded.edited_at, deleted_at = NULL`,
      plan.links, by.id, now,
    );
  }
  if (plan.favorites.length) {
    add(
      `INSERT INTO favorites (user_id, page_id, position) SELECT ${v('u')}, ${v('p')}, ${v('o')} ${from} JOIN pages p ON p.id = ${v('p')}
       WHERE ${open} AND ${rankOnPageSql('p', v('u'))} >= 1
       ON CONFLICT (user_id, page_id) DO UPDATE SET position = excluded.position`,
      plan.favorites,
    );
  }
  // Trash: the item and its subtree, at the time of import (F25); rows stamped with their database's new version.
  if (plan.trash.length) {
    const sub = `WITH RECURSIVE sub(id) AS (SELECT value FROM json_each(?1)
      UNION SELECT c.id FROM pages c JOIN sub ON c.parent_id = sub.id AND c.parent_kind IN ('page', 'database'))`;
    add(
      `${sub} ${bumpDatabasesSql(`SELECT id FROM sub UNION SELECT parent_id FROM pages WHERE id IN (SELECT id FROM sub) AND kind = 'row'`, open)}`,
      plan.trash,
    );
    add(`${sub} UPDATE pages SET trashed_at = ?3, ${STAMP_ROWS} WHERE id IN (SELECT id FROM sub) AND +trashed_at IS NULL AND import_run = ?2 AND ${open}`, plan.trash, now);
  }
  // The map (F7): an item backed by a page only when that page is the run's (F9), a favorite only
  // when it was written (P8-R82), and a key never changes kind (F8).
  if (plan.items.length) {
    add(
      `INSERT INTO import_items (source_id, kind, target_id, hash, run_id, at, body)
       SELECT j.value ->> '$[0]', j.value ->> '$[1]', j.value ->> '$[2]', j.value ->> '$[3]', ?2, ?3, j.value ->> '$[4]' FROM json_each(?1) j WHERE ${open}
         AND CASE WHEN (j.value ->> '$[1]') IN ('page', 'database', 'row', 'data_source', 'trash')
                    THEN EXISTS (SELECT 1 FROM pages t WHERE t.id = (j.value ->> '$[2]') AND t.import_run = ?2)
                  WHEN (j.value ->> '$[1]') = 'favorite'
                    THEN EXISTS (SELECT 1 FROM favorites f WHERE f.user_id = substr(j.value ->> '$[0]', 10, 36) AND f.page_id = (j.value ->> '$[2]'))
                  WHEN (j.value ->> '$[1]') = 'thread'
                    THEN EXISTS (SELECT 1 FROM comment_threads t WHERE t.id = (j.value ->> '$[2]'))
                  ELSE 1 END
       ON CONFLICT (source_id) DO UPDATE SET hash = excluded.hash, target_id = excluded.target_id, at = excluded.at, body = COALESCE(excluded.body, import_items.body)
         WHERE import_items.run_id = excluded.run_id AND import_items.kind = excluded.kind`,
      plan.items, now,
    );
  }
  // The change log (F10): a page inserted in the trash is not a tree page.
  if (plan.creates.length) {
    add(
      insertChangesSql(CREATED_TREE_PAGES_SQL, by),
      plan.creates, by.id, now,
    );
  }
  if (plan.rowDbs.size) add(insertChangesSql(databasesChangedSql(`SELECT value FROM json_each(?1)`, '?3', '?4', 'd.import_run = ?2'), by), [...plan.rowDbs], by.id, now);
  if (plan.acl.length) {
    add(
      insertChangesSql(`SELECT j.value ->> '$[0]' AS page_id, 'acl' AS kind, j.value ->> '$[1]' AS acl_id, ?3 AS actor_id, ?4 AS at FROM json_each(?1) j WHERE ${open}`, by),
      plan.acl, by.id, now,
    );
  }
  if (plan.creates.length || plan.shared || plan.moves.length) out.push(bumpSeq(d1));
  const versionsAt = out.length;
  const dbs = [...plan.bump];
  if (dbs.length) out.push(d1.prepare(`SELECT page_id AS id, version, next_unique_id AS next FROM databases WHERE page_id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(dbs)));
  const favoritesAt = out.length;
  if (plan.favorites.length) {
    out.push(
      d1.prepare(`SELECT j.value ->> '$.key' AS key FROM json_each(?1) j JOIN favorites f ON f.user_id = (j.value ->> '$.u') AND f.page_id = (j.value ->> '$.p')`)
        .bind(JSON.stringify(plan.favorites)),
    );
  }
  return { stmts: out, versionsAt, favoritesAt };
}

// --- the rooms (Task 4) ------------------------------------------------------------------------------

/** How the DO reaches a page's room: its body (`PageRoom.importContent`) and its threads (`threadOp` mode `import`). */
export type ImportRooms = {
  /** `item`: the record's `import_items` key, marked room-pending in the room's D1 batch until the DO stores its hash (P8-R92 F1). */
  content(page: string, blocks: Block[], by: string, at: number, item: string): Promise<ImportContentResult>;
  threads(page: string, op: ThreadImportOp): Promise<ThreadImportResult>;
};

/**
 * The `import_items.hash` a body's room writes in its own D1 batch (`PageRoom.importContent`): D1 holds
 * the body, the room may not yet. Never a record's hash (64 hex), so the record is never `unchanged`
 * while it stands, and its body goes to the room again (P8-R92 F1). The DO stores the record's hash
 * once the room answered.
 */
export const ROOM_PENDING = 'room-pending';

/** Room answers that mean "try again" (the record is `deferred`, the CLI resends it). */
const RETRY: ReadonlySet<string> = new Set(['content_save_retry', 'comment_save_retry']);

/**
 * Changed bodies through their rooms (`PageRoom.importContent`), before the write batch, each page's
 * room once, in parallel. A body the room wrote gives its record's item (written by the caller once
 * the batch is in); a retry answer or a failed call makes the record `deferred`, another refusal
 * refuses it with the room's code: both are in `failed`, and the batch is planned again without them.
 */
async function roomBodies(rooms: ImportRooms, run: string, bodies: RoomBody[]): Promise<{ calls: number; items: [string, string, string, string, string | null][]; failed: Map<string, Outcome>; rows: number }> {
  const items: [string, string, string, string, string | null][] = [];
  const failed = new Map<string, Outcome>();
  let rows = 0;
  await Promise.all(bodies.map(async (b) => {
    let r: ImportContentResult;
    try {
      r = await rooms.content(b.id, b.blocks, b.by, b.at, b.key);
    } catch (e) {
      console.error(JSON.stringify({ event: 'IMPORT_ROOM_FAILED', page: b.id, error: String(e) }));
      r = { ok: false, code: 'content_save_retry' };
    }
    if (r.ok) {
      items.push([b.key, b.kind, b.id, b.hash, b.body]);
      rows += r.rows_written ?? 0;
    } else failed.set(b.key, RETRY.has(r.code) ? DEFERRED : refused({ code: r.code as ErrorCode }));
  }));
  void run;
  return { calls: bodies.length, items, failed, rows };
}

/**
 * Each page's threads of the batch in one room call (`threadOp` mode `import`), in parallel, after the
 * write batch. A page whose body did not land gets its threads `deferred` (their anchors may be in that
 * body). A thread the room wrote gives its item; a retry answer or a failed call is `deferred`; another
 * refusal refuses the record with the room's code.
 */
async function roomThreads(rooms: ImportRooms, run: string, plan: Plan, results: ImportResult[], failed: ReadonlySet<string>): Promise<{ calls: number; items: [string, string, string, string, string | null][]; rows: number }> {
  const items: [string, string, string, string, string | null][] = [];
  let rows = 0;
  const set = (key: string, status: ImportStatus, code?: string, params?: ErrorParams) => {
    const r = results.find((x) => x.id === key);
    if (!r) return;
    r.status = status;
    if (status === 'refused' && code) Object.assign(r, { code: code as ErrorCode, ...(params ? { params } : {}) });
  };
  const outcome = (key: string, code: string, params?: ErrorParams) => (RETRY.has(code) ? set(key, 'deferred') : set(key, 'refused', code, params));
  let calls = 0;
  const byPage = new Map<string, { key: string; record: ThreadRecord }[]>();
  for (const t of plan.threads) {
    let list = byPage.get(t.record.page);
    if (!list) byPage.set(t.record.page, (list = []));
    list.push(t);
  }
  await Promise.all([...byPage].map(async ([page, list]) => {
    if (failed.has(page)) {
      for (const t of list) set(t.key, 'deferred');
      return;
    }
    calls++;
    const op: ThreadImportOp = {
      op: 'import', run, threads: list.map(({ record: r }) => ({ id: r.id, anchor: r.anchor, resolved_at: r.resolved_at, comments: r.comments })),
    };
    let r: ThreadImportResult;
    try {
      r = await rooms.threads(page, op);
    } catch (e) {
      console.error(JSON.stringify({ event: 'IMPORT_ROOM_FAILED', page, error: String(e) }));
      r = { ok: false, status: 503, code: 'comment_save_retry' };
    }
    if (!r.ok) {
      for (const t of list) outcome(t.key, r.code, r.params);
      return;
    }
    rows += r.rows_written ?? 0;
    for (const t of list) {
      const got = r.imported.find((x) => x.id === t.record.id);
      if (got?.ok) items.push([t.key, 'thread', t.record.id, t.record.hash, null]);
      else if (got) outcome(t.key, got.code, got.params);
      else set(t.key, 'deferred');
    }
  }));
  return { calls, items, rows };
}

// --- the call ----------------------------------------------------------------------------------------

/**
 * Applies a batch's checked lines for run `run`: one read batch (a second, small one only when an
 * existing page's record changed, to compare its stored body, or rows name people the first read did
 * not bring), the records in order until `takeBytes` of them were taken (the rest `deferred`, F29:
 * counted in bytes, P8-R82: Workers' clock stands still while a DO computes), then one write batch.
 */
export async function applyImport(
  d1: D1Database,
  run: string,
  lines: ImportLine[],
  opts: { started: number; takeBytes: number; now?: number; fault?: string | null; rooms?: ImportRooms; beforeWrite?: (() => Promise<void>) | null },
): Promise<{ ok: true; answer: ImportAnswer; news: CacheNews } | ReturnType<typeof refuse>> {
  const now = opts.now ?? Date.now();
  let subrequests = 1;
  const read = await readStatements(d1, run, lines);
  const probe = new Batch(run, now, read);
  if (probe.closed) return refuse(409, 'import_closed');
  const changed = Object.entries(probe.changedBodies(lines));
  const people = probe.unknownPeople(lines);
  const parents = probe.moveParents(lines);
  let second: D1Result[] | null = null;
  let compared = 0;
  if (changed.length > 0 || people.length > 0 || parents.length > 0) {
    subrequests++;
    // Changed bodies compared with D1's, in parameters of at most PARAM_BYTES (a large one in pieces: P8-R85).
    const compare: D1PreparedStatement[] = [];
    const { parts, big } = jsonParts(changed, { bigOver: PARAM_BYTES / 2 });
    for (const part of parts) {
      compare.push(d1.prepare(`SELECT j.value ->> '$[0]' AS id FROM json_each(?1) j JOIN pages p ON p.id = (j.value ->> '$[0]') WHERE p.content_json IS NOT (j.value ->> '$[1]')`).bind(part));
    }
    for (const [id, cj] of big) {
      const ps = pieces(cj ?? '');
      compare.push(d1.prepare(`SELECT id FROM pages WHERE id = ?1 AND content_json IS NOT ${joined(ps.length, 2).sql}`).bind(id, ...ps));
    }
    compared = compare.length;
    second = await d1.batch([
      ...compare,
      d1.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(people)),
      // A move's new parent and its ancestors (a cycle at any depth is refused, P8-R85).
      d1.prepare(
        `WITH RECURSIVE up(start, id, parent_id, parent_kind, depth) AS (
           SELECT id, id, parent_id, parent_kind, 0 FROM pages WHERE id IN (SELECT value FROM json_each(?1))
           UNION ALL SELECT up.start, q.id, q.parent_id, q.parent_kind, up.depth + 1 FROM pages q
             JOIN up ON q.id = up.parent_id AND up.parent_kind IN ('page', 'database') WHERE up.depth < 200)
         SELECT start, id FROM up`,
      ).bind(JSON.stringify(parents)),
    ]);
  }
  /**
   * The plan of the batch from its reads, record by record; `forced`: records whose room refused or
   * could not take their body (P8-R92 F8): answered as given, nothing of them planned.
   */
  const plan = (forced: ReadonlyMap<string, Outcome>): { state: Batch; results: ImportResult[] } | ReturnType<typeof refuse> => {
    const state = new Batch(run, now, read);
    state.estimate = lines.reduce((n, l) => n + (l.record ? estimateStatements(l.record) : 0), 0);
    if (second) {
      for (const r of second.slice(0, compared)) for (const x of (r.results ?? []) as { id: string }[]) state.bodyChanged.add(x.id);
      state.learnUsers(second[compared]);
      state.learnAncestors(second[compared + 1]);
    }
    // A body D1 holds but its room may not (a room call that failed after its D1 write): the room again (P8-R92 F1).
    for (const id of state.roomPending(lines)) state.bodyChanged.add(id);
    // A body whose Notion source changed, by the digest its item keeps (P8-R94), not by D1's body.
    for (const l of lines) if (l.bodyHash !== undefined) state.bodyHashes.set(l.key, l.bodyHash);
    for (const id of state.bodyChangedBySource(lines)) state.bodyChanged.add(id);
    const results: ImportResult[] = [];
    let taken = 0;
    let takenBytes = 0;
    for (const line of lines) {
      if (!line.record) {
        const why = refuse(400, 'invalid_import_record', { reason: line.refusal?.reason ?? 'invalid' });
        results.push({ id: line.key, status: 'refused', code: why.code, params: why.params! });
        continue;
      }
      if (taken > 0 && takenBytes >= opts.takeBytes) {
        results.push({ id: line.key, status: 'deferred' });
        continue;
      }
      taken++;
      takenBytes += line.bytes;
      const given = forced.get(line.key);
      if (given) {
        results.push(given.status === 'refused' ? { id: line.key, status: 'refused', code: given.code, ...(given.params ? { params: given.params } : {}) } : { id: line.key, status: given.status });
        continue;
      }
      // Everything the record queues is dropped unless it applies (P8-R85).
      const restore = state.mark();
      let out: Outcome;
      try {
        out = state.apply(line.key, line.record, line.body, line.links, line.containers);
        // Tests: a record that fails after its plan is built (`Workspace.importFault`).
        if (opts.fault === line.key) throw new Error('import fault (test)');
      } catch (e) {
        // An option by a name its property lacks refuses the batch: nothing of it is written (P8-R82).
        if (e instanceof UnknownOption) return refuse(400, 'invalid_import_record', { reason: 'option', record: e.record, property: e.property });
        // Anything else unexpected refuses this record only, never the batch with a 500.
        console.error(JSON.stringify({ event: 'IMPORT_RECORD_FAILED', record: line.key, error: String(e) }));
        out = invalid('internal');
      }
      if (out.status !== 'applied') restore();
      results.push(out.status === 'refused' ? { id: line.key, status: 'refused', code: out.code, ...(out.params ? { params: out.params } : {}) } : { id: line.key, status: out.status });
    }
    return { state, results };
  };
  let planned = plan(new Map());
  if (!('state' in planned)) return planned;
  // Changed bodies go to their rooms before the write batch (P8-R92 F8): a body the room does not take
  // takes its record's other columns with it (the batch is planned again without the record).
  const roomItems: [string, string, string, string, string | null][] = [];
  /** D1 rows the rooms wrote (their own batches): counted in the answer's `rows_written` (P8-R92 F4). */
  let roomRows = 0;
  const failedPages = new Set<string>();
  if (planned.state.plan.bodies.length > 0) {
    if (!opts.rooms) {
      const forced = new Map(planned.state.plan.bodies.map((b): [string, Outcome] => [b.key, DEFERRED]));
      for (const b of planned.state.plan.bodies) failedPages.add(b.id);
      planned = plan(forced);
    } else {
      const bodies = await roomBodies(opts.rooms, run, planned.state.plan.bodies);
      subrequests += bodies.calls;
      roomRows += bodies.rows;
      roomItems.push(...bodies.items);
      if (bodies.failed.size > 0) {
        for (const b of planned.state.plan.bodies) if (bodies.failed.has(b.key)) failedPages.add(b.id);
        planned = plan(bodies.failed);
      }
    }
    if (!('state' in planned)) return planned;
  }
  const { state, results } = planned;
  let rowsWritten = roomRows;
  // Tests: a close racing the batch, between its plan and its write.
  if (opts.beforeWrite) await opts.beforeWrite();
  const { stmts, versionsAt, favoritesAt } = writeStatements(d1, run, now, { id: state.owner }, state.plan);
  /** Records the close made a no-op of: their writes were guarded by the open run (review round 2). */
  const closedNow = () => {
    for (const r of results) {
      if (r.status !== 'applied' && r.status !== 'skipped') continue;
      Object.assign(r, { status: 'refused', code: 'import_closed' as ErrorCode });
    }
    state.plan.news.rows.clear();
    state.plan.news.schemas.clear();
    state.plan.news.versions.clear();
  };
  let open = true;
  if (stmts.length > 0) {
    subrequests++;
    // The run's state as the batch saw it (a batch is atomic): every write above held only while it was open.
    stmts.push(d1.prepare(`SELECT state FROM import_runs WHERE id = ?1`).bind(run));
    const res = await d1.batch(stmts);
    for (const r of res) rowsWritten += r.meta.rows_written ?? 0;
    open = (res.at(-1)?.results[0] as { state?: string } | undefined)?.state === 'open';
    for (const v of (res[versionsAt]?.results ?? []) as { id: string; version: number; next: number }[]) {
      const known = state.plan.news.versions.get(v.id);
      state.plan.news.versions.set(v.id, { before: known?.before ?? null, after: v.version, next: v.next });
    }
    if (state.plan.favorites.length) {
      const written = new Set(((res[favoritesAt]?.results ?? []) as { key: string }[]).map((f) => f.key));
      for (const f of state.plan.favorites) {
        if (written.has(f.key)) continue;
        const r = results.find((x) => x.id === f.key);
        if (r) r.status = 'skipped';
      }
    }
    if (!open) closedNow();
  }
  // Task 4: the comment threads through their rooms (after the write batch: a page and its threads may
  // share one), then the items of what the rooms wrote, bodies included.
  if (state.plan.threads.length > 0 && open) {
    if (opts.rooms) {
      const threads = await roomThreads(opts.rooms, run, state.plan, results, failedPages);
      subrequests += threads.calls;
      rowsWritten += threads.rows;
      roomItems.push(...threads.items);
    } else {
      for (const t of state.plan.threads) {
        const r = results.find((x) => x.id === t.key);
        if (r) r.status = 'deferred';
      }
    }
  }
  if (roomItems.length > 0 && open) {
    subrequests++;
    const { stmts: itemStmts } = writeStatements(d1, run, now, { id: state.owner }, { ...emptyPlan(), items: roomItems });
    itemStmts.push(d1.prepare(`SELECT state FROM import_runs WHERE id = ?1`).bind(run));
    try {
      const res = await d1.batch(itemStmts);
      for (const r of res) rowsWritten += r.meta.rows_written ?? 0;
      if ((res.at(-1)?.results[0] as { state?: string } | undefined)?.state !== 'open') {
        for (const [key] of roomItems) {
          const r = results.find((x) => x.id === key);
          if (r) Object.assign(r, { status: 'refused', code: 'import_closed' as ErrorCode });
        }
      }
    } catch (e) {
      // The rooms wrote; without their items the CLI sends them again, and a resend is idempotent (never a 500, P8-R82).
      console.error(JSON.stringify({ event: 'IMPORT_ROOM_ITEMS_FAILED', error: String(e) }));
      for (const [key] of roomItems) {
        const r = results.find((x) => x.id === key);
        if (r) r.status = 'deferred';
      }
    }
  }
  const count = (s: ImportStatus) => results.filter((r) => r.status === s).length;
  return {
    ok: true,
    answer: {
      applied: count('applied'), unchanged: count('unchanged'), deferred: count('deferred'), skipped: count('skipped'), rows_written: rowsWritten, subrequests,
      wall_ms: Date.now() - opts.started, results,
    },
    news: state.plan.news,
  };
}
