// Import records of the Notion import (Plan 8 Task 3, spec §11): what the `tools/migrate` CLI sends
// to POST /api/import/batch, one JSON object per line (NDJSON), and what the Workspace DO applies
// (worker/src/import/apply.ts). Shared so the CLI packs batches by the same limits the DO checks.
//
// Ids are Notion's (lowercase dashed UUIDs of any version: F39), user ids ErNation's (Task 2), times
// milliseconds. `hash` (64 hex) is the CLI's digest of the record: the same hash again is
// `unchanged` and writes nothing. Databases load in two phases (F3): a `database` record carries
// its schema without relation and rollup properties (it validates alone, here), and one `schemas`
// record per connected component carries the full schemas, which the DO validates together.
import { stripRefTitles } from '../blocks/ref-titles';
import { MAX_CONTENT_JSON_BYTES } from '../blocks/spec';
import type { Block, InlineContent } from '../blocks/types';
import { parseBlocks, structureProblem } from '../blocks/validate';
import { validateCommentBody } from '../comments/body';
import { MAX_COMMENTS_PER_THREAD } from '../comments/types';
import { rowAccessSpec, UNIQUE_ID_PREFIX, validateSchema } from '../database/schema';
import { databaseDescription } from '../database/values';
import type { Schema } from '../database/types';
import { cleanLabel, MAX_TITLE } from '../labels';
import { isLevel, type Level } from '../permissions';
import { isPositionKey } from '../position';
import { MAX_VIEWS, type FullView } from '../views/types';

/** Records in one batch. */
export const IMPORT_MAX_RECORDS = 25;
/** UTF-8 bytes of one batch (the request body, newlines included). */
export const IMPORT_MAX_BATCH_BYTES = 2_000_000;
/** UTF-8 bytes of one record's line: the largest body plus 64 KB of the rest (F18). */
export const IMPORT_MAX_RECORD_BYTES = MAX_CONTENT_JSON_BYTES + 65_536;
/** Estimated D1 statements and room calls of one batch together (F35: a DO request makes at most 50 subrequests). */
export const IMPORT_MAX_STATEMENTS = 40;

/** Teamspace members, grants and schemas of one record. */
const MAX_LIST = 100;
/**
 * Members, grants and schemas the DO writes per multi-row statement (P8-R82): the estimate counts
 * one statement per chunk of them, as the DO builds them, so a 45-person teamspace or a 40-database
 * component fits a batch.
 */
export const IMPORT_LIST_CHUNK = 25;
const chunks = (n: number) => Math.ceil(n / IMPORT_LIST_CHUNK);
/**
 * Statements of the one page move a batch may carry (P8-R85): the parent, the inheriting subtree's
 * ACL (2), its space and own-ACL seeds (2), `under_row`, `inline`, the trash when the new parent is
 * in it (2) and the change rows.
 */
export const IMPORT_MOVE_STATEMENTS = 10;
/** Statements of the one own-ACL share a batch may carry (`customizeSql`'s six and its change rows). */
export const IMPORT_CUSTOMIZE_STATEMENTS = 7;
const MAX_ICON = 2048;
const MAX_COVER = 2048;
const MAX_TEAMSPACE_NAME = 100;
const MAX_TEAMSPACE_ICON = 100;
/** A linked view's block id (BlockNote ids: Notion's block UUIDs). */
const MAX_BLOCK_ID = 64;
/** A props key: a property id (Plan 4, MAX_ID_CHARS). */
const MAX_PROP_ID = 64;

export type ImportMeta = {
  id: string;
  title: string;
  icon: string | null;
  cover: string | null;
  position: string;
  created_by: string;
  created_at: number;
  edited_by: string;
  edited_at: number;
  locked: boolean;
  /** 64 hex, computed by the CLI. */
  hash: string;
};

export type ImportParent = { kind: 'teamspace'; id: string } | { kind: 'private'; owner: string } | { kind: 'page'; id: string } | { kind: 'database'; id: string };

/** A grant of an imported ACL: a person (`u:<user>`) or a teamspace's members (`t:<teamspace>`). */
export type ImportGrant = { principal: string; level: Level };
export type ImportAcl = 'inherit' | { grants: ImportGrant[] };

export type ImportTeamspace = {
  kind: 'teamspace';
  /** The ErNation teamspace id (Notion's for a new one, an existing one's otherwise: F26). */
  id: string;
  /** The Notion teamspace id. */
  source_id: string;
  mode: 'new' | 'existing';
  name: string;
  icon: string | null;
  access: 'open' | 'closed' | 'private';
  /** False unless the user said otherwise. */
  is_default: boolean;
  members: { user: string; role: 'owner' | 'member' }[];
  hash: string;
};
export type ImportPage = { kind: 'page'; parent: ImportParent; acl: ImportAcl; content: Block[] | null } & ImportMeta;
export type ImportDatabase = {
  kind: 'database';
  parent: ImportParent;
  acl: ImportAcl;
  data_source_id: string;
  inline: boolean;
  /** Phase A: no relation or rollup properties. */
  schema: Schema;
  /** Phase A: one default table view. */
  views: FullView[];
  uid_prefix: string | null;
  next_unique_id: number;
  /** Plan 7 Task 9b: the database description (inline content, or null when absent or empty). */
  description: InlineContent[] | null;
  content: null;
} & ImportMeta;
export type ImportSchemas = {
  kind: 'schemas';
  /** 'schemas:' + the smallest database id of the component. */
  id: string;
  schemas: { db: string; schema: Schema; views: FullView[] }[];
  hash: string;
};
export type ImportRow = { kind: 'row'; db: string; props: Record<string, unknown>; unique_num: number | null; content: Block[] | null } & ImportMeta;
export type ImportLinkedView = {
  kind: 'linked_view';
  /** uuidv5(host + ':' + block), lowercase. */
  id: string;
  host: string;
  block: string;
  database: string;
  views: FullView[];
  hash: string;
};
/** Delta only: a root's changed grants. */
export type ImportShare = { kind: 'share'; page: string; grants: ImportGrant[]; hash: string };
export type ImportFavorite = { kind: 'favorite'; user: string; page: string; position: string; hash: string };
export type ImportTrash = { kind: 'trash'; id: string; hash: string };
/** A comment of an imported thread: Notion's comment id, its author mapped (Task 2), its body as a comment body (Plan 6's caps). */
export type ImportThreadComment = { id: string; author: string; body: Block[]; created_at: number; edited_at: number | null };
/**
 * A Notion discussion on a page or row (Task 4, F17): `id` is Notion's `discussion_id`, comment ids
 * are kept. Written through the page's room (`threadOp` mode `import`); the DO sends a page's
 * threads in one call. A `block` anchor names a block of the page's body (Task 9 re-anchors
 * Notion blocks that get no ErNation block).
 */
export type ThreadRecord = {
  kind: 'thread';
  id: string;
  page: string;
  anchor: { kind: 'page' } | { kind: 'block'; block: string };
  resolved_at: number | null;
  comments: ImportThreadComment[];
  hash: string;
};
export type ImportThread = ThreadRecord;

export type ImportRecord = ImportTeamspace | ImportPage | ImportDatabase | ImportSchemas | ImportRow | ImportLinkedView | ImportShare | ImportFavorite | ImportTrash | ThreadRecord;
export type ImportRecordKind = ImportRecord['kind'];

/** A lowercase, dashed UUID of any version (Notion ids keep theirs, F39). */
export const IMPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const GRANT_PRINCIPAL = /^[ut]:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The `import_items.source_id` of a record, also its `id` in the batch answer: the Notion id of a
 * teamspace, page, database or row; the record's own id for `schemas` and `linked_view`; a
 * prefixed key for the kinds that have none (`share:`, `favorite:`, `trash:`).
 */
export function importRecordKey(r: ImportRecord): string {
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

const utf8 = new TextEncoder();

/** The bytes of a record as one NDJSON line (the newline included). */
export const recordLineBytes = (r: ImportRecord): number => utf8.encode(JSON.stringify(r)).byteLength + 1;

class Refused extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
const no = (reason: string): never => {
  throw new Refused(reason);
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const id = (v: unknown, field: string): string => (typeof v === 'string' && IMPORT_ID.test(v) ? v : no(`${field}:id`));
const time = (v: unknown, field: string): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : no(`${field}:time`));
const bool = (v: unknown, field: string): boolean => (typeof v === 'boolean' ? v : no(`${field}:boolean`));
const hash = (v: unknown): string => (typeof v === 'string' && HASH.test(v) ? v : no('hash'));
/** A string of at most `max` UTF-16 units (a column limit), or null. */
const optText = (v: unknown, max: number, field: string): string | null =>
  v === null || v === undefined ? null : typeof v === 'string' && v.length > 0 && v.length <= max ? v : no(field);
const list = (v: unknown, max: number, field: string): unknown[] => (Array.isArray(v) && v.length <= max ? v : no(field));

function title(v: unknown): string {
  if (typeof v !== 'string') return no('title');
  if (v.trim() === '') return '';
  return cleanLabel(v, MAX_TITLE) ?? no('title');
}

function meta(r: Record<string, unknown>): ImportMeta {
  const position = isPositionKey(r.position) ? r.position : no('position');
  return {
    id: id(r.id, 'id'),
    title: title(r.title),
    icon: optText(r.icon, MAX_ICON, 'icon'),
    cover: optText(r.cover, MAX_COVER, 'cover'),
    position,
    created_by: id(r.created_by, 'created_by'),
    created_at: time(r.created_at, 'created_at'),
    edited_by: id(r.edited_by, 'edited_by'),
    edited_at: time(r.edited_at, 'edited_at'),
    locked: bool(r.locked, 'locked'),
    hash: hash(r.hash),
  };
}

function parent(v: unknown): ImportParent {
  if (!isObj(v)) return no('parent');
  switch (v.kind) {
    case 'teamspace':
      return { kind: 'teamspace', id: id(v.id, 'parent') };
    case 'private':
      return { kind: 'private', owner: id(v.owner, 'parent') };
    case 'page':
      return { kind: 'page', id: id(v.id, 'parent') };
    case 'database':
      return { kind: 'database', id: id(v.id, 'parent') };
    default:
      return no('parent');
  }
}

function grants(v: unknown): ImportGrant[] {
  const seen = new Set<string>();
  return list(v, MAX_LIST, 'grants').map((g): ImportGrant => {
    if (!isObj(g) || typeof g.principal !== 'string' || !GRANT_PRINCIPAL.test(g.principal) || seen.has(g.principal)) return no('grants');
    if (!isLevel(g.level)) return no('grants');
    seen.add(g.principal);
    return { principal: g.principal, level: g.level };
  });
}

function acl(v: unknown): ImportAcl {
  if (v === 'inherit') return 'inherit';
  if (!isObj(v)) return no('acl');
  return { grants: grants(v.grants) };
}

/**
 * A body: BlockNote blocks that pass `parseBlocks` and `structureProblem`, at most MAX_CONTENT_JSON_BYTES
 * of JSON. Its page references keep only their ids (P5b-R45): a title the record carries is dropped.
 */
function content(v: unknown): Block[] | null {
  if (v === null || v === undefined) return null;
  const blocks = stripRefTitles(parseBlocks(v) ?? no('content'));
  if (structureProblem(blocks) !== null) no('content');
  const json = JSON.stringify(blocks);
  if (json.length > MAX_CONTENT_JSON_BYTES || (json.length * 3 > MAX_CONTENT_JSON_BYTES && utf8.encode(json).byteLength > MAX_CONTENT_JSON_BYTES)) no('content_too_large');
  return blocks;
}

function views(v: unknown): FullView[] {
  return list(v, MAX_VIEWS, 'views').map((x) => (isObj(x) ? (x as unknown as FullView) : no('views')));
}

/** A Phase A schema: no relation or rollup property, valid on its own (`validateSchema` with no targets). */
function phaseASchema(v: unknown): Schema {
  if (!isObj(v) || !Array.isArray(v.properties)) return no('schema');
  if (v.properties.some((p) => isObj(p) && (p.type === 'relation' || p.type === 'rollup'))) no('schema:phase_a_relation');
  const checked = validateSchema(v, new Map());
  if (!checked.ok) return no(`schema:${checked.code}`);
  // An import never grants row access (Plan 5b Task 5): its rows would make grants no cap counts.
  if (rowAccessSpec(checked.schema)) no('schema:row_access');
  return checked.schema;
}

function teamspace(r: Record<string, unknown>): ImportTeamspace {
  const mode = r.mode === 'new' || r.mode === 'existing' ? r.mode : no('mode');
  const access = r.access === 'open' || r.access === 'closed' || r.access === 'private' ? r.access : no('access');
  const name = cleanLabel(r.name, MAX_TEAMSPACE_NAME) ?? no('name');
  const icon = r.icon === null || r.icon === undefined ? null : (cleanLabel(r.icon, MAX_TEAMSPACE_ICON) ?? no('icon'));
  const seen = new Set<string>();
  const members = list(r.members, MAX_LIST, 'members').map((m) => {
    if (!isObj(m) || (m.role !== 'owner' && m.role !== 'member')) return no('members');
    const user = id(m.user, 'members');
    if (seen.has(user)) no('members');
    seen.add(user);
    return { user, role: m.role as 'owner' | 'member' };
  });
  return {
    kind: 'teamspace', id: id(r.id, 'id'), source_id: id(r.source_id, 'source_id'), mode, name, icon, access,
    is_default: bool(r.is_default, 'is_default'), members, hash: hash(r.hash),
  };
}

function database(r: Record<string, unknown>): ImportDatabase {
  const m = meta(r);
  const schema = phaseASchema(r.schema);
  const prefix = r.uid_prefix === null || r.uid_prefix === undefined ? null : typeof r.uid_prefix === 'string' && UNIQUE_ID_PREFIX.test(r.uid_prefix) ? r.uid_prefix : no('uid_prefix');
  // The prefix is the unique-id property's own (Plan 4 keeps both: databases.uid_prefix for lookups).
  const uid = schema.properties.find((p) => p.type === 'unique_id');
  if ((uid?.type === 'unique_id' ? uid.config.prefix : null) !== prefix) no('uid_prefix');
  const next = r.next_unique_id;
  if (typeof next !== 'number' || !Number.isSafeInteger(next) || next < 1) no('next_unique_id');
  if (r.content !== null && r.content !== undefined) no('content');
  const desc = r.description === undefined ? { ok: true as const, value: null } : databaseDescription(r.description);
  if (!desc.ok) no('description');
  return {
    ...m, kind: 'database', parent: parent(r.parent), acl: acl(r.acl), data_source_id: id(r.data_source_id, 'data_source_id'),
    inline: bool(r.inline, 'inline'), schema, views: views(r.views), uid_prefix: prefix, next_unique_id: next as number,
    description: desc.ok ? desc.value : null, content: null,
  };
}

function schemas(r: Record<string, unknown>): ImportSchemas {
  const seen = new Set<string>();
  const items = list(r.schemas, MAX_LIST, 'schemas').map((s) => {
    if (!isObj(s) || !isObj(s.schema) || !Array.isArray(s.schema.properties)) return no('schemas');
    const db = id(s.db, 'schemas');
    if (seen.has(db)) no('schemas');
    seen.add(db);
    return { db, schema: s.schema as unknown as Schema, views: views(s.views) };
  });
  if (items.length === 0) no('schemas');
  const smallest = [...seen].sort()[0]!;
  if (r.id !== `schemas:${smallest}`) no('id');
  return { kind: 'schemas', id: r.id as string, schemas: items, hash: hash(r.hash) };
}

function row(r: Record<string, unknown>): ImportRow {
  const m = meta(r);
  if (!isObj(r.props)) return no('props');
  for (const k of Object.keys(r.props)) if (k.length === 0 || k.length > MAX_PROP_ID) no('props');
  const n = r.unique_num;
  if (n !== null && n !== undefined && (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1)) no('unique_num');
  return { ...m, kind: 'row', db: id(r.db, 'db'), props: r.props, unique_num: (n as number | null | undefined) ?? null, content: content(r.content) };
}

function linkedView(r: Record<string, unknown>): ImportLinkedView {
  const block = typeof r.block === 'string' && r.block.length > 0 && r.block.length <= MAX_BLOCK_ID ? r.block : no('block');
  const v = views(r.views);
  if (v.length === 0) no('views');
  return { kind: 'linked_view', id: id(r.id, 'id'), host: id(r.host, 'host'), block, database: id(r.database, 'database'), views: v, hash: hash(r.hash) };
}

/**
 * A thread: 1 to MAX_COMMENTS_PER_THREAD comments with distinct ids, each body a comment body
 * within Plan 6's caps (`validateCommentBody`: 10,000 characters, 16 KB of JSON; an empty body
 * passes: Notion had it); over a cap: `comment_too_large`.
 */
function thread(r: Record<string, unknown>): ThreadRecord {
  const a = r.anchor;
  if (!isObj(a)) return no('anchor');
  let anchor: ThreadRecord['anchor'];
  if (a.kind === 'page') anchor = { kind: 'page' };
  else if (a.kind === 'block' && typeof a.block === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(a.block)) anchor = { kind: 'block', block: a.block };
  else return no('anchor');
  const seen = new Set<string>();
  const raw = list(r.comments, MAX_COMMENTS_PER_THREAD, 'comments');
  if (raw.length === 0) no('comments');
  const comments = raw.map((c): ImportThreadComment => {
    if (!isObj(c)) return no('comments');
    const cid = id(c.id, 'comments');
    if (seen.has(cid)) no('comments');
    seen.add(cid);
    const body = validateCommentBody(c.body, { allowEmpty: true });
    if (!body.ok) return no(body.code === 'comment_too_large' ? 'comment_too_large' : 'comment');
    return {
      id: cid, author: id(c.author, 'author'), body: (body as Extract<typeof body, { ok: true }>).blocks, created_at: time(c.created_at, 'created_at'),
      edited_at: c.edited_at === null || c.edited_at === undefined ? null : time(c.edited_at, 'edited_at'),
    };
  });
  const resolved = r.resolved_at === null || r.resolved_at === undefined ? null : time(r.resolved_at, 'resolved_at');
  return { kind: 'thread', id: id(r.id, 'id'), page: id(r.page, 'page'), anchor, resolved_at: resolved, comments, hash: hash(r.hash) };
}

function parse(r: Record<string, unknown>): ImportRecord {
  switch (r.kind) {
    case 'teamspace':
      return teamspace(r);
    case 'page':
      return { ...meta(r), kind: 'page', parent: parent(r.parent), acl: acl(r.acl), content: content(r.content) };
    case 'database':
      return database(r);
    case 'schemas':
      return schemas(r);
    case 'row':
      return row(r);
    case 'linked_view':
      return linkedView(r);
    case 'share':
      return { kind: 'share', page: id(r.page, 'page'), grants: grants(r.grants), hash: hash(r.hash) };
    case 'favorite': {
      const position = isPositionKey(r.position) ? r.position : no('position');
      return { kind: 'favorite', user: id(r.user, 'user'), page: id(r.page, 'page'), position, hash: hash(r.hash) };
    }
    case 'trash':
      return { kind: 'trash', id: id(r.id, 'id'), hash: hash(r.hash) };
    case 'thread':
      return thread(r);
    default:
      return no('kind');
  }
}

/**
 * Checks one record (the CLI before sending, the DO on every line): ids are lowercase dashed UUIDs
 * of any version, times non-negative integer milliseconds, strings within their column limits,
 * bodies pass `parseBlocks` + `structureProblem` and stay within MAX_CONTENT_JSON_BYTES (else
 * `content_too_large`), a Phase A schema validates alone; a record over IMPORT_MAX_RECORD_BYTES is
 * refused (`record_too_large`). `bytes`: the record's line size when the caller has it (the DO).
 * The record comes back with its body and schema as validated (defaults filled).
 */
export function validateImportRecord(input: unknown, opts: { bytes?: number } = {}): { ok: true; record: ImportRecord } | { ok: false; reason: string } {
  try {
    if (!isObj(input)) return no('kind');
    const bytes = opts.bytes ?? utf8.encode(JSON.stringify(input)).byteLength + 1;
    if (bytes > IMPORT_MAX_RECORD_BYTES) no('record_too_large');
    return { ok: true, record: parse(input) };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.reason };
    return { ok: false, reason: 'invalid' };
  }
}

/**
 * D1 statements and room calls a record may cost (F35): teamspace 2 + member statements, page 3 +
 * grant statements, database 4 + grant statements, schemas 1 + schema statements, row 3,
 * linked_view 1, share 1 + grant statements, favorite 1, trash 2, thread 1 + 1 room call (Task 4: the
 * DO sends a page's threads in one room call), where a list of members, grants or
 * schemas is one multi-row statement per IMPORT_LIST_CHUNK (P8-R82); plus 1 room call for a page or
 * row that already exists and whose body changed (`bodyChanged`: the CLI knows it from the manifest);
 * plus IMPORT_MOVE_STATEMENTS for a page or database that moves (`moved`) and
 * IMPORT_CUSTOMIZE_STATEMENTS for a share whose page still inherits (`customized`). The DO adds those
 * two itself when it plans them, and defers the record when the batch cannot hold them.
 */
export function estimateStatements(r: ImportRecord, opts: { bodyChanged?: boolean; moved?: boolean; customized?: boolean } = {}): number {
  const room = (opts.bodyChanged && (r.kind === 'page' || r.kind === 'row') ? 1 : 0)
    + (opts.moved && (r.kind === 'page' || r.kind === 'database') ? IMPORT_MOVE_STATEMENTS : 0)
    + (opts.customized && r.kind === 'share' ? IMPORT_CUSTOMIZE_STATEMENTS : 0);
  const granted = (a: ImportAcl) => (a === 'inherit' ? 0 : chunks(a.grants.length));
  return room + base(r, granted);
}

function base(r: ImportRecord, granted: (a: ImportAcl) => number): number {
  switch (r.kind) {
    case 'teamspace':
      return 2 + chunks(r.members.length);
    case 'page':
      return 3 + granted(r.acl);
    case 'database':
      return 4 + granted(r.acl);
    case 'schemas':
      return 1 + chunks(r.schemas.length);
    case 'row':
      return 3;
    case 'linked_view':
      return 1;
    case 'share':
      return 1 + chunks(r.grants.length);
    case 'favorite':
      return 1;
    case 'trash':
      return 2;
    case 'thread':
      return 2;
  }
}

/**
 * Splits records, in order, into batches of at most `max` records (IMPORT_MAX_RECORDS, or fewer when
 * the CLI shrinks batches after a slow answer, F29), IMPORT_MAX_BATCH_BYTES of NDJSON and
 * IMPORT_MAX_STATEMENTS estimated statements, checked in that order. A record that alone exceeds a
 * limit goes alone in its batch (the DO refuses it). `bodyChanged`: whether a record's body changed
 * on a page that already exists (one more room call).
 */
export function packBatches(
  records: ImportRecord[],
  max = IMPORT_MAX_RECORDS,
  opts: { bodyChanged?: (r: ImportRecord) => boolean; moved?: (r: ImportRecord) => boolean; customized?: (r: ImportRecord) => boolean } = {},
): ImportRecord[][] {
  const limit = Math.max(1, Math.min(max, IMPORT_MAX_RECORDS));
  const out: ImportRecord[][] = [];
  let batch: ImportRecord[] = [];
  let bytes = 0;
  let statements = 0;
  for (const r of records) {
    const b = recordLineBytes(r);
    const s = estimateStatements(r, { bodyChanged: opts.bodyChanged?.(r) ?? false, moved: opts.moved?.(r) ?? false, customized: opts.customized?.(r) ?? false });
    if (batch.length > 0 && (batch.length + 1 > limit || bytes + b > IMPORT_MAX_BATCH_BYTES || statements + s > IMPORT_MAX_STATEMENTS)) {
      out.push(batch);
      batch = [];
      bytes = 0;
      statements = 0;
    }
    batch.push(r);
    bytes += b;
    statements += s;
  }
  if (batch.length > 0) out.push(batch);
  return out;
}
