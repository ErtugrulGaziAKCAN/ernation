import {
  applyBlockEdits, applyBlockOps, blockRefs, blocksToMarkdown, childrenDepth, childrenDepths, containerIds, nestedOwnBlocks, copyFragment, editRefIds, EDITOR_SCHEMA_VERSION, exportBlocks, fillRefTitles, findBlock, FRAGMENT, INACCESSIBLE_PAGE, THREADS_MAP,
  maskBlocks, placeholdersWithoutIds, stripDocTitles, stripElementTitles, stripRefTitles, titledElements,
  hasPlaceholder, hasSubpageBlock, markdownToBlocks, maskedMarkdown, notionChildCount, notionChildren, refIds, refIdsOf, removeSubpageBlocks, MAX_CONTENT_JSON_BYTES,
  MAX_MARKDOWN_CHARS, parseBlocks, readBlocks, structureProblem, swapRefBlocks, tableRowId, toNotionBlock, writeBlocks,
  type Block, type BlockCtx, type BlockTimes, type ContentEdit, type NotionBlock, type RefView,
} from '@ernation/shared';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { getServerByName, type Connection, type ConnectionContext, type WSMessage } from 'partyserver';
import { YServer } from 'y-partyserver';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { visibleIdsStmt, visibleTitlesStmt } from '../acl/acl';
import { reconcileMarks, reseedThreads, runThreadImport, runThreadOp, type ThreadActor, type ThreadImportOp, type ThreadImportResult, type ThreadOp, type ThreadOpResult } from '../comments/thread-ops';
import type { Env } from '../env';
import { checkRoomAccessAndMaintenance, checkRoomAccessMany, EPOCH_HEADER, IDENTITY_HEADER, parseIdentity, roomWrite, type RoomIdentity } from './access';
import { epochGuard, EpochStale, isEpochGuardFailure } from './epoch';
import { blockIndexStatements, indexOutcome, indexStateChanged, type IndexState, type IndexStatements } from './block-index';
import { planBlockOps, type BlockOp, type BlockRefusal } from './block-plan';
import { editRefused, freshIds, planContentEdit, withoutRefs, type EditContentOptions, type EditContentResult } from './edit-plan';
import { fileSigner, type FileSigner } from '../files/signed';
import { placementChanged, placementStatement, type PlacementState } from './db-parent';
import { copyFits, flushStatements } from './flush';
import { MAINTENANCE_ABORT_SQL, restoreModeOn } from '../maintenance';
import { ROOM_PENDING } from '../import/apply';
import { importLinkStatements, refStateChanged, refStatements, writerKey, type RefState } from './refs';
import { copyBackoff, dueWork, newClock, nextAlarm, type LagReason, type RoomClock } from './schedule';
import { clearPending, updateVerdict } from './threads-guard';
import { roomTiming, type RoomTiming } from './timing';
import { VISIBLE_SQL } from '../export/export';

/** DO SQLite keeps a value up to 2 MB; the Yjs state is stored in 1 MiB chunks. */
const CHUNK = 1_048_576;
/**
 * The most a room's document may hold in memory (its encoded Yjs state): an update from a writer
 * that would push it past this is refused, and that connection becomes read-only with the "too
 * large" state (F6). A DO has 128 MB of memory; far below it, the state still loads on a wake and
 * a version restore can bring the page back.
 */
export const ROOM_MAX_DOC_BYTES = 8 * 1024 * 1024;

/** The agents' share of a room (P7-R70): their content edits may use this much of its CPU… */
export const ROOM_AGENT_BUDGET_MS = 2_000;
/** …in this window; past it they get 429 `room_busy` with Retry-After. People's edits are never counted or refused. */
export const ROOM_AGENT_WINDOW_MS = 10_000;

/** How long a /v1/blocks children cursor keeps the position it was issued at (P7-R94). */
const CURSOR_MS = 3_600_000;

/** Transaction origin of the D1 seed: not an edit (nothing to copy back, no snapshot). */
const SEED = 'seed';
/** Transaction origin of loading the stored state on a wake. */
const LOAD = Symbol('load');
/** Transaction origin of the room giving its blocks new ids (P7-R104): an edit by no one. */
const RENAME = Symbol('rename');
/** Transaction origin of the room's own comment-thread writes (threadOp): no content edit. */
const THREAD_OP = Symbol('threads');
/** Transaction origin of the Notion import's body (importContent): D1 holds it already, no version (F42). */
const IMPORT = Symbol('import');
/**
 * Transaction origin of the room removing page titles from its document (P5b-R45): once from a
 * document stored before the rule, and from what a client just wrote. Not an edit (no edit time,
 * no version), but the D1 copy is written again so it holds no title either.
 */
const STRIP = Symbol('strip');

/** WebSocket readyState OPEN. */
const OPEN = 1;
/** y-protocols message kinds. */
const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
/** y-partyserver keeps the awareness client ids a connection controls in its state under this key. */
const AWARENESS_IDS = '__ypsAwarenessIds';

/** Failed snapshot batches in a row after which the snapshot is given up until the next edit (a failing copy is never given up). */
const MAX_TRIES = 3;
/** D1 refusing a value or row as too large: retrying cannot help. */
const TOO_BIG = /TOOBIG|too big/i;

type Due = { flushed: boolean; snapshot: boolean };
/** `force`: copy whenever the content changed; `snapshot`: snapshot now; `quiet`: the copy notifies no mention (a restore). */
type RunOpts = { force?: boolean; snapshot?: boolean; quiet?: boolean };
/**
 * What became of the D1 copy in one run: `none` (nothing to copy), `written`, `retrying` (a D1
 * failure: the alarm retries it with a backoff, `copyBackoff`, until it lands), `refused` (D1 can
 * never hold it: too large, unreadable, or D1 refused the row as too big).
 */
type CopyOutcome = 'none' | 'written' | 'retrying' | 'refused';
type Run = Due & { copy: CopyOutcome };
const NOTHING: Run = { flushed: false, snapshot: false, copy: 'none' };

/** A content write from outside an open editor (REST, MCP, a new child page; spec §8). */
export type WriteContentRequest = {
  /** The page id, the room's name: the caller uses a plain stub (one call, no `getServerByName`) and the room names itself. */
  pageId: string;
  /**
   * `link_subpage` / `unlink_subpage` (F7): page `subpage.pageId` moved under this page or away
   * from it, so its ref block is added (only if the page has none: a subpage block, or with `as:
   * 'database'` an inline database's `database` block) or every one removed (both kinds, never a
   * linked view block). `swap_ref` (Plan 5 Task 10, F13): every ref block of `ref.childId` becomes
   * the other type in one transaction (`swapRefBlocks`; none: the new block is appended).
   */
  mode: 'replace' | 'append' | 'link_subpage' | 'unlink_subpage' | 'swap_ref';
  /** The child page of `link_subpage` / `unlink_subpage` and which ref block a link adds (by id only, P5b-R45: no title). */
  subpage?: { pageId: string; as?: 'subpage' | 'database' };
  /** `swap_ref`: the child and the type its ref blocks become. */
  ref?: { childId: string; to: 'subpage' | 'database' };
  /**
   * `replace` / `append` from an agent (MCP update-page, F13): databases whose ref block
   * (`<database id>` with no link) may not be written here (the database is not a child of this
   * page); such blocks are dropped from what is written, never created.
   */
  foreignRefs?: string[];
  /**
   * Template content (a database template applied to a row, Plan 6 Task 6): the forced D1 copy
   * notifies none of the mentions it brings, as a template used through "Yeni" (copied D1-side) does not.
   */
  quiet?: boolean;
  /** ErNation markdown (converted in the room, so the Worker's CPU stays small)… */
  markdown?: string;
  /** …or BlockNote blocks, untrusted JSON checked here. Exactly one of the two. */
  blocks?: unknown[];
  /** The user the write is attributed to. */
  actor: string;
  /** An agent's write (an access token or an AI connection): it counts against the room's agent budget (P7-R70). */
  agent?: boolean;
  /** The agent connection the write came through (`t:…` / `o:…`): its mentions use that connection's budget (P7-C1, P7-R86). */
  via?: string;
  /** Refuse with `page_conflict` when the content changed after this time (ms). */
  ifUnchangedSince?: number;
};

/** What PageRoom.importContent answers (Plan 8 Task 4). */
export type ImportContentResult = { ok: true; rows_written?: number } | { ok: false; code: 'page_not_found' | 'page_content_frozen' | 'invalid_content' | 'content_too_large' | 'content_save_retry' | 'import_closed' };

export type WriteContentResult =
  | { ok: true; editedAt: number }
  | { ok: false; code: 'page_conflict'; editedAt: number; markdown: string }
  | { ok: false; code: 'room_busy'; retryAfter: number }
  | { ok: false; code: 'page_content_frozen' | 'page_content_full' | 'content_too_large' | 'content_save_retry' | 'invalid_content' | 'page_not_found' | 'hidden_placeholder_in_body' };

export type { EditContentOptions, EditContentResult } from './edit-plan';
export type { BlockOp } from './block-plan';

/**
 * Who reads or writes blocks through /v1/blocks (Plan 7 Task 5) and how: the page (the room names
 * itself from it), the reader (`uid`; an agent sees no template content, P7-R68), the workspace's
 * origin and the labels' language, the reader's time zone, and the page's times and authors (every
 * block's; the room's own clock is newer while people type).
 */
export type BlockView = { pageId: string; uid: string; agent: boolean; origin: string; lang: 'tr' | 'en'; tz: string; times: BlockTimes };

/** A /v1/blocks answer from the room: Notion's JSON text, or a refusal (as the API's error). */
export type BlockResult = { ok: true; text: string } | (BlockRefusal & { retryAfter?: number });

/** The workspace file paths (`/api/files/<page>/<file>`) blocks show, children included: what a block answer signs (P7-R76). */
function filePathsIn(blocks: Block[], out: string[] = []): string[] {
  for (const b of blocks) {
    const url = (b.props as { url?: unknown } | undefined)?.url;
    if (typeof url === 'string' && url.startsWith('/api/files/')) out.push(url);
    if (Array.isArray(b.children)) filePathsIn(b.children, out);
  }
  return out;
}

/** The user id in a transaction origin (`{ uid }`, used by server-side writes from Task 4 on). */
function originUid(origin: unknown): string | null {
  if (origin && typeof origin === 'object' && 'uid' in origin && typeof origin.uid === 'string') return origin.uid;
  return null;
}

/** The agent connection in a transaction origin (`{ uid, via }`: a token's or an AI's server-side write, P7-C1), else null. */
function originVia(origin: unknown): string | null {
  if (origin && typeof origin === 'object' && 'via' in origin && typeof origin.via === 'string') return origin.via;
  return null;
}

function connectionUid(connection: Connection): string | null {
  const state = connection.state as { uid?: unknown } | null;
  return typeof state?.uid === 'string' ? state.uid : null;
}

/** The identity the Worker route gave the connection (kept in its state across hibernation). */
const identityOf = (connection: Connection): RoomIdentity | null => parseIdentity(connection.state);


/** Whether the connection's editor knows the room's schema (P6-R77): its kept identity carries a version at least EDITOR_SCHEMA_VERSION. */
function current(connection: Connection): boolean {
  const schema = (connection.state as { schema?: unknown } | null)?.schema;
  return typeof schema === 'number' && schema >= EDITOR_SCHEMA_VERSION;
}

/** A sync step 1: asks the client for every update the room lacks. */
function syncStep1(doc: Y.Doc): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, MESSAGE_SYNC);
  syncProtocol.writeSyncStep1(e, doc);
  return encoding.toUint8Array(e);
}

/** A sync update message carrying `update`. */
function updateMessage(update: Uint8Array): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, MESSAGE_SYNC);
  syncProtocol.writeUpdate(e, update);
  return encoding.toUint8Array(e);
}

/** An awareness message carrying the encoded awareness update `update`. */
function awarenessMessage(update: Uint8Array): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, MESSAGE_AWARENESS);
  encoding.writeVarUint8Array(e, update);
  return encoding.toUint8Array(e);
}

/** The awareness client ids connection `c` controls (y-partyserver tracks them in its state). */
function awarenessIdsOf(c: Connection): number[] {
  const ids = (c.state as Record<string, unknown> | null)?.[AWARENESS_IDS];
  return Array.isArray(ids) ? (ids as number[]) : [];
}

/** Mention authors a room keeps per D1 copy window at most (one entry per `<block>:<user>` key). */
const MAX_MENTION_AUTHORS = 500;

/**
 * Records `uid` as the author of every user mention transaction `tr` inserted (P6-R78), by the
 * `<block>:<user>` key blockRefs gives it: the mention elements among the items the transaction
 * added (its clocks past `beforeState`), with their block, the nearest `blockContainer` (its id).
 */
function recordMentionAuthors(doc: Y.Doc, tr: Y.Transaction, uid: string, into: Record<string, string>): void {
  for (const [client, after] of tr.afterState) {
    const before = tr.beforeState.get(client) ?? 0;
    if (after <= before) continue;
    const structs = doc.store.clients.get(client);
    if (!structs) continue;
    for (let i = Y.findIndexSS(structs, before); i < structs.length && structs[i]!.id.clock < after; i++) {
      const s = structs[i];
      if (!(s instanceof Y.Item) || s.deleted || !(s.content instanceof Y.ContentType)) continue;
      const el = s.content.type;
      if (!(el instanceof Y.XmlElement) || el.nodeName !== 'mention') continue;
      const user = el.getAttribute('id');
      if ((el.getAttribute('kind') ?? 'user') !== 'user' || typeof user !== 'string' || user === '') continue;
      let block: Y.AbstractType<unknown> | null = el.parent;
      while (block && !(block instanceof Y.XmlElement && block.nodeName === 'blockContainer')) block = block.parent;
      const id = block instanceof Y.XmlElement ? block.getAttribute('id') : undefined;
      if (typeof id !== 'string') continue;
      const k = `${id}:${user}`;
      if (k in into || Object.keys(into).length < MAX_MENTION_AUTHORS) into[k] = uid;
    }
  }
}

/** Sends, ignoring a socket that is closing. */
function sendQuietly(connection: Connection, m: Uint8Array | string): void {
  try {
    connection.send(m);
  } catch {
    // closing
  }
}

/** Closes a socket that may already be closing. */
function closeQuietly(connection: Connection, code: number, reason: string): void {
  try {
    connection.close(code, reason);
  } catch {
    // already closing
  }
}

/** Only the kind of a failure is logged, never its message (a parse error can quote page content). */
const errorKind = (e: unknown) => (e instanceof Error ? e.name : typeof e);

async function gzip(data: Uint8Array): Promise<ArrayBuffer> {
  const stream = new Response(data).body!.pipeThrough(new CompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

/** A D1 BLOB as the binding returns it (an array of byte values) or as bytes. */
export function blobBytes(blob: ArrayBuffer | ArrayLike<number>): Uint8Array {
  return blob instanceof ArrayBuffer ? new Uint8Array(blob) : Uint8Array.from(blob);
}

async function gunzip(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Response(data).body!.pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Why `PageRoom.restore` refused. */
export const RESTORE_REFUSALS = [
  'version_not_found', 'page_not_found', 'page_content_full', 'content_save_retry', 'restore_unsaved', 'restore_busy',
] as const;
export type RestoreRefusal = (typeof RESTORE_REFUSALS)[number];
/**
 * `state`: the room document's client id and its clock right after the restore's transaction (which
 * inserted items of that client); a client's live document has the restored state once its state
 * vector reaches that clock. Null when the transaction inserted nothing (no way to tell).
 */
export type RestoreResult = { ok: true; editedAt: number; state: { client: number; clock: number } | null } | { ok: false; code: RestoreRefusal };

/** Saves of the current state a restore tries while people keep typing, before it gives up (`restore_busy`). */
const RESTORE_SAVE_TRIES = 5;

/** A refusal inside `restoreNow`, turned into the RPC's `{ ok: false }` answer (an error thrown over RPC is logged as uncaught). */
class Refused extends Error {
  constructor(readonly code: RestoreRefusal) {
    super(code);
  }
}
const refuse = (code: RestoreRefusal): never => {
  throw new Refused(code);
};

/**
 * The live document of one page (spec §9, spike `spikes/yjs-room`): a hibernating y-partyserver
 * room whose Yjs state lives in this Durable Object's SQLite. It copies the content to D1
 * (`flushStatements`) at most every 30 s while it changes and when the last client leaves,
 * and writes gzip Yjs version snapshots of the body (`bodyState`) to D1 `history` 2 min after the last edit, at the
 * latest 10 min after the first one (`schedule.ts`). Its name is the page id.
 */
export class PageRoom extends YServer {
  static options = { hibernate: true };
  static callbackOptions = { debounceWait: 2000, debounceMaxWait: 30000 };

  clock: RoomClock = newClock();
  timing: RoomTiming = roomTiming(this.roomEnv);
  /** How old a connection's access check may be before its next message reads it again (tests set 0). */
  recheckMs: number = this.timing.recheckMs;
  /** The user whose socket message is being applied (set around `handleMessage`). */
  editor: string | null = null;
  /** The in-memory cap of the document (tests set a small one). */
  maxDocBytes: number = ROOM_MAX_DOC_BYTES;
  /** The encoded state's size when last measured (a save, a load), and the bytes of updates applied since: an upper bound of its size now. */
  private docBytes = 0;
  private grownBytes = 0;

  /** The in-memory document changed since the last save to DO storage. */
  private localDirty = false;
  private listening = false;
  private purged = false;
  /** onLoad ran in this instance: it holds a document in memory (a reset purge must end it). */
  private loaded = false;
  /** Warnings already logged by this instance: once per room wake. */
  private warned = new Set<string>();
  /** runDue calls run one after another (an alarm can arrive while a close flush awaits D1). */
  private running: Promise<unknown> = Promise.resolve();
  /** Per connection id: the tail of its messages waiting behind an access recheck. */
  private queues = new Map<string, Promise<void>>();
  /** Per connection id: its running access recheck (true: it may go on). */
  private checks = new Map<string, Promise<boolean>>();
  /**
   * Per connection id under recheck: the document updates held back from it until the check
   * resolves (sent then, merged, or dropped with the socket). Such a connection gets no content
   * or presence meanwhile: `getConnections` leaves it out of the library's broadcasts.
   */
  private held = new Map<string, Uint8Array[]>();
  /** Held connections that missed a `too_large` broadcast. */
  private heldTooLarge = new Set<string>();
  /** Held connections that missed a `meta` broadcast: the last one they missed. */
  private heldMeta = new Map<string, string>();
  /** Held connections that missed a `fits` broadcast (the D1 copy is current again). */
  private heldFits = new Set<string>();
  /** Held connections that missed the end of the frozen state (a restore): told at their recheck. */
  private heldThaw = new Set<string>();


  private get roomEnv(): Env {
    return this.env as unknown as Env;
  }

  /** Runs on every wake and redeploy, so it must be idempotent. */
  async onLoad(): Promise<void> {
    this.loaded = true;
    const sql = this.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS ydoc (i INTEGER PRIMARY KEY, data BLOB NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS clock (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS page_meta (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL, json TEXT NOT NULL)');
    // The container ids the last landed D1 copy indexed (block-index.ts); none: unknown (a baseline is due).
    sql.exec('CREATE TABLE IF NOT EXISTS containers (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)');
    // The children cursors /v1/blocks issued (P7-R94): where each started, for a cursor whose block went.
    sql.exec('CREATE TABLE IF NOT EXISTS cursors (cursor TEXT NOT NULL, parent TEXT NOT NULL, pos INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (cursor, parent))');
    // What the last landed D1 copy held of the body's references (rooms/refs.ts); none: unknown (a baseline).
    sql.exec('CREATE TABLE IF NOT EXISTS refs (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)');
    // The databases nested in blocks the last landed D1 copy wrote (db-parent.ts, Task 9c); none: unknown (a baseline).
    sql.exec('CREATE TABLE IF NOT EXISTS placements (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)');
    const saved = sql.exec<{ json: string }>('SELECT json FROM clock WHERE id = 1').toArray()[0];
    if (saved) this.clock = { ...newClock(), ...(JSON.parse(saved.json) as Partial<RoomClock>) };
    this.listen();
    const chunks = sql.exec<{ data: ArrayBuffer }>('SELECT data FROM ydoc ORDER BY i').toArray();
    if (chunks.length > 0) {
      const state = new Uint8Array(chunks.reduce((n, c) => n + c.data.byteLength, 0));
      let at = 0;
      for (const c of chunks) {
        state.set(new Uint8Array(c.data), at);
        at += c.data.byteLength;
      }
      Y.applyUpdate(this.document, state, LOAD);
      // The body as the fragment it is, once (Plan 6 Task 4, M8): the first `getXmlFragment` makes a
      // new instance of a loaded share, so every later walk up to the root reaches this one.
      this.document.getXmlFragment(FRAGMENT);
      this.docBytes = state.byteLength;
      this.grownBytes = 0;
      // Nothing pending may survive a load: Yjs would send it to every client in the room's state,
      // and the threads guard would refuse their next updates (the page read-only for writers).
      if (clearPending(this.document)) {
        console.warn('ROOM_PENDING_DROPPED', this.name);
        this.saveLocal();
      }
      // A document stored before P5b-R45 may hold the titles of the pages it names: removed once,
      // stored at once, and its D1 copy written again (the alarm).
      let stripped = 0;
      this.document.transact(() => (stripped = stripDocTitles(this.document)), STRIP);
      if (stripped > 0) {
        this.saveLocal();
        await this.schedule();
      }
      return;
    }
    await this.seed();
  }

  /**
   * A room without stored state starts from the page's D1 copy (an empty page gets one empty
   * paragraph, so clients never create competing first blocks). The seed is stored at once:
   * a later wake must load these Yjs items, not seed new ones that a connected client would
   * merge in a second time. A page that does not exist stores nothing.
   *
   * D1 content the room cannot read (not JSON, not blocks, a structure BlockNote cannot hold)
   * is never overwritten: the room starts with one empty paragraph, read-only, in the
   * "too large" state, and never copies to D1. That state is stored, so D1 is not read again.
   */
  private async seed(): Promise<void> {
    // One statement: the page, the rooms epoch its state will belong to (P9-R11) and whether threads wait for the reseed (P9-R62).
    const row = await this.roomEnv.DB.prepare(
      `SELECT content_json, content_edited_at, content_edited_by, (SELECT value FROM meta WHERE key = 'rooms_epoch') AS rooms_epoch,
         EXISTS (SELECT 1 FROM comment_threads WHERE page_id = ?1) AS has_threads
       FROM pages WHERE id = ?1`,
    ).bind(this.name).first<{ content_json: string | null; content_edited_at: number | null; content_edited_by: string | null; rooms_epoch: string | null; has_threads: number }>();
    if (!row) return;
    this.clock.roomsEpoch = row.rooms_epoch ?? '0';
    // The content's own time carries over, so a conflict check against what an AI read from D1 holds.
    if (row.content_edited_at !== null) {
      this.clock.lastEditAt = row.content_edited_at;
      this.clock.lastEditBy = row.content_edited_by;
    }
    try {
      const blocks = row.content_json === null ? [] : parseBlocks(JSON.parse(row.content_json));
      if (blocks === null) throw new TypeError('not blocks');
      writeBlocks(this.document, blocks, 'replace', SEED);
      // The seed's mentions were there before this room (a copy, a template): they notify nobody. Its
      // links are written by the first copy (`pages: []`), as a copy made D1-side may lack them.
      this.saveRefs({ pages: [], users: blockRefs(blocks, this.name).users.map((u) => `${u.block}:${u.user}`) });
    } catch (e) {
      this.warnOnce('ROOM_SEED_REJECTED', errorKind(e));
      writeBlocks(this.document, [], 'replace', SEED);
      this.clock.seedRejected = true;
      this.clock.oversize = true;
    }
    // The threads map and the comment marks come from D1 (a reseed after a reset or a rewind loses both otherwise).
    if (row.has_threads === 1) {
      try {
        const orphans = await reseedThreads({ doc: this.document, db: this.roomEnv.DB, pageId: this.name }, SEED);
        if (orphans > 0) this.warnOnce('ROOM_THREAD_MARKS_ORPHANED', String(orphans));
      } catch (e) {
        this.warnOnce('ROOM_THREADS_RESEED_FAILED', errorKind(e));
      }
    }
    this.saveLocal();
    if (this.clock.seedRejected) await this.noteLag('unreadable');
  }

  /**
   * Every D1 write of this room goes through here (P9-R64): the epoch guard first (rooms/epoch.ts), so a
   * room whose state belongs to a rooms epoch D1 no longer holds writes nothing. The guard's own result
   * is cut off, so callers index their statements' results as before. A failed guard ends the room
   * (`endStale`) and throws EpochStale; a room without a recorded epoch (stored before it existed, no
   * hello yet) sends no guard. test/room-batch-guard.test.ts keeps a raw `.batch(` out of this folder.
   */
  private async roomBatch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    // A restore in progress (RESTORE_MODE, Plan 9 Task 6): a room that survived into the new D1 keeps its copy
    // waiting (the batch fails like any D1 failure and the alarm retries) until the restore is closed and the
    // rooms are reset; its post-backup content must never land in the half-restored database.
    if (restoreModeOn(this.roomEnv)) throw new Error('restore_mode');
    const db = this.roomEnv.DB;
    const epoch = this.clock.roomsEpoch;
    if (epoch === null) return db.batch(statements);
    try {
      return (await db.batch([epochGuard(db, epoch), ...statements])).slice(1);
    } catch (e) {
      if (!isEpochGuardFailure(e)) throw e;
      // A room whose D1 copy lags holds the only up-to-date content: it keeps its state and takes D1's
      // current epoch, so its next copy lands (a rewind resets rooms explicitly, rooms/reset).
      if (this.holdsNewerThanD1()) await this.adoptEpoch();
      else this.endStale();
      throw new EpochStale();
    }
  }

  /** One write statement through `roomBatch`. */
  private async roomRun(statement: D1PreparedStatement): Promise<D1Result> {
    return (await this.roomBatch([statement]))[0]!;
  }

  /** The room's D1 for code that batches on its own (comment threads): its `batch` is `roomBatch`. */
  private guardedDb(): D1Database {
    return new Proxy(this.roomEnv.DB, {
      get: (target, key) => {
        if (key === 'batch') return (statements: D1PreparedStatement[]) => this.roomBatch(statements);
        const v = Reflect.get(target, key);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  }

  /** Whether this room holds content its D1 copy does not (a lag row, a refused or failing copy). */
  private holdsNewerThanD1(): boolean {
    const c = this.clock;
    return c.lag !== null || c.oversize || c.seedRejected || c.copyFailures > 0;
  }

  /** The epoch D1 holds now becomes this room's (it keeps its state); a failed read changes nothing and the next guard failure tries again. */
  private async adoptEpoch(): Promise<void> {
    console.warn(JSON.stringify({ event: 'ROOM_EPOCH_ADOPTED_LAGGING', page: this.name }));
    try {
      const row = await this.roomEnv.DB.prepare(`SELECT value FROM meta WHERE key = 'rooms_epoch'`).first<{ value: string }>();
      this.clock.roomsEpoch = row?.value ?? '0';
      this.saveClock();
    } catch (e) {
      this.warnOnce('ROOM_EPOCH_ADOPT_FAILED', errorKind(e));
    }
  }

  /**
   * The guard failed: D1 was rewound (or its rooms epoch moved) and this room holds a document from before.
   * It stops writing at once (`purged`), closes its sockets with 4410 (devices drop their copy and reload,
   * Plan 8) and empties its storage through `purge({ reset })`, which also ends this instance: its next
   * use seeds from D1. Not awaited: the caller's own D1 failure answer must come back first.
   */
  private endStale(): void {
    console.warn(JSON.stringify({ event: 'ROOM_EPOCH_STALE', page: this.name }));
    void this.purge({ reset: true, stale: true }).catch((e: unknown) => {
      if (!String(e).includes(ROOM_RESET)) console.error('ROOM_STALE_RESET_FAILED', this.name, errorKind(e));
    });
  }

  /**
   * Keeps `room_d1_lag` in step with the room (migration 0039): one row while the D1 copy lags (`reason`),
   * written once per state, none (`null`) once a copy landed. A failure here is logged and changes nothing
   * else (the row is for the backup; the next run tries again).
   */
  private async noteLag(reason: LagReason | null): Promise<void> {
    const c = this.clock;
    if (c.lag === reason || this.purged) return;
    const db = this.roomEnv.DB;
    try {
      await this.roomBatch([
        reason === null
          ? db.prepare('DELETE FROM room_d1_lag WHERE page_id = ?1').bind(this.name)
          : db.prepare('INSERT INTO room_d1_lag (page_id, since, reason) VALUES (?1, ?2, ?3) ON CONFLICT (page_id) DO UPDATE SET since = excluded.since, reason = excluded.reason').bind(this.name, Date.now(), reason),
      ]);
      c.lag = reason;
      this.saveClock();
    } catch (e) {
      if (!(e instanceof EpochStale)) this.warnOnce('ROOM_LAG_NOTE_FAILED', errorKind(e));
    }
  }

  /** Edit attribution and the schedule's clock; the seed and the stored state are not edits. */
  private listen(): void {
    if (this.listening) return;
    this.listening = true;
    // Registered before the library's broadcast (onStart runs onLoad first): connections whose
    // access check is stale are held back before an update or a presence change goes out.
    this.document.awareness.on('update', () => this.holdStale());
    // After each transaction (P6-R78, P5b-R45): who added each user mention (the mention elements a
    // writer's transaction inserted), and a title a client wrote into a page reference (an old app
    // version, a paste of another page's block) is removed at once: the document holds ids only.
    this.document.on('afterTransaction', (tr: Y.Transaction) => {
      const origin = tr.origin;
      if (origin === SEED || origin === LOAD || origin === STRIP) return;
      if (origin !== THREAD_OP) {
        const uid = this.editor ?? originUid(origin);
        // The author is kept as a writer key (uid, plus the agent connection a server-side write came through, P7-C1).
        if (uid !== null) recordMentionAuthors(this.document, tr, writerKey(uid, this.editor !== null ? null : originVia(origin)), this.clock.mentionBy);
      }
      const found = titledElements(this.document, tr);
      if (found.length > 0) this.document.transact(() => found.forEach((el) => stripElementTitles(el)), STRIP);
    });
    this.document.on('update', (update: Uint8Array, origin: unknown) => {
      this.grownBytes += update.byteLength;
      if (origin === SEED || origin === LOAD) return;
      this.updates++;
      this.holdStale();
      for (const list of this.held.values()) list.push(update);
      this.localDirty = true;
      // Titles removed (P5b-R45): the D1 copy is written again, with no edit time and no version.
      if (origin === STRIP) {
        this.clock.d1Dirty = true;
        return;
      }
      // A comment is not a content edit: no D1 copy, no edit time, no version (the threads are in D1 already).
      // Nor is the import's body (importContent): D1 holds it already and it is no version (F42).
      if (origin === THREAD_OP || origin === IMPORT) return;
      const uid = this.editor ?? originUid(origin);
      // Who wrote, with the agent connection a server-side write came through: their mentions use its
      // budget (P7-C1). A socket is always a web session's (P7-R113).
      const via = this.editor !== null ? null : originVia(origin);
      const now = Date.now();
      const c = this.clock;
      c.d1Dirty = true;
      c.lastEditAt = now;
      if (uid !== null) {
        c.lastEditBy = uid;
        if (!c.snapActors.includes(uid)) c.snapActors.push(uid);
        const writer = writerKey(uid, via);
        if (!c.flushActors.includes(writer)) c.flushActors.push(writer);
      }
      c.snapFirstAt ??= now;
    });
  }

  /**
   * A connection writes only with the content-write right of its identity (`edit_content` or
   * more on a live page, rechecked while it is open); a room whose D1 content could not be read
   * takes no edits from anyone.
   */
  isReadOnly(connection: Connection): boolean {
    const state = connection.state as { write?: unknown; full?: unknown } | null;
    return state?.write !== true || state.full === true || this.clock.seedRejected;
  }

  /**
   * Whether applying `bytes` more would push the document past `maxDocBytes`. The running upper
   * bound decides cheaply; only near the cap is the state encoded to measure it exactly.
   */
  private wouldOverflow(bytes: number): boolean {
    if (this.docBytes + this.grownBytes + bytes <= this.maxDocBytes) return false;
    this.docBytes = Y.encodeStateAsUpdate(this.document).byteLength;
    this.grownBytes = 0;
    return this.docBytes + bytes > this.maxDocBytes;
  }

  /**
   * A writer's update would push the document over the in-memory cap: it is not applied, and the
   * connection becomes read-only for the rest of its life (an update dropped alone would leave a
   * gap in its Yjs clock, and the room would keep its later updates pending in memory). The client
   * is told `too_large` and `readonly` (with `full: true`); a version restore brings such a page back.
   */
  private refuseFull(connection: Connection): void {
    connection.setState((prev: unknown) => ({ ...(prev as object), full: true }));
    this.warnOnce('ROOM_DOC_CAP', String(this.docBytes));
    this.sendCustomMessage(connection, JSON.stringify({ type: 'too_large' }));
    // `full`: the client drops its local copy of the refused edits (it could never be taken).
    this.sendCustomMessage(connection, JSON.stringify({ type: 'readonly', full: true }));
  }

  /** Document updates applied so far (edits, server writes, undos; not the seed or a load): tells a server write whether anyone wrote after it. */
  private updates = 0;
  /** `updates` when the statements of the last D1 copy that landed were built: what D1 holds. */
  private copiedUpdates = 0;

  /** The page cannot be copied to D1 (too large, unreadable, refused): the editor shows its banner. */
  get tooLarge(): boolean {
    return this.clock.oversize;
  }

  /**
   * Keeps the identity the Worker route checked (`x-ern-identity`) as the connection's state;
   * without one (the room reached some other way) the socket is closed with 1008 before any
   * content or presence is sent. Then the library's sync start, plus the "too large" state for
   * a client joining late.
   */
  async onConnect(connection: Connection, ctx: ConnectionContext): Promise<void> {
    const identity = parseIdentity(ctx.request.headers.get(IDENTITY_HEADER));
    if (!identity) {
      closeQuietly(connection, 1008, 'identity_required');
      return;
    }
    // An editor older than the room's schema deletes the nodes and marks it does not know, and the
    // deletion would sync to everyone (P6-R77): closed before anything is sent or read (no state, so
    // onMessage drops whatever it sent meanwhile). The client reloads for the current bundle.
    if (identity.schema === undefined || identity.schema < EDITOR_SCHEMA_VERSION) {
      closeQuietly(connection, 4426, 'update');
      return;
    }
    connection.setState(identity);
    // Until the epoch check passed, nothing this connection sends is read (P8-R83).
    this.unverified.add(connection.id);
    // The hello: the first message on every socket, before the sync starts. The epoch is read for
    // each connection (P8-R76), so a room that stays awake through a bump tells the new one: one
    // meta lookup per connection, none per wake.
    let roomsEpoch: string;
    let maintenance = false;
    try {
      // The epoch and the owner's maintenance flag (P8-R101) in one read.
      const rows = (await this.roomEnv.DB.prepare(`SELECT key, value FROM meta WHERE key IN ('rooms_epoch', 'maintenance')`).all<{ key: string; value: string }>()).results;
      roomsEpoch = rows.find((r) => r.key === 'rooms_epoch')?.value ?? '0';
      maintenance = restoreModeOn(this.roomEnv) || rows.some((r) => r.key === 'maintenance' && r.value === '1');
    } catch (e) {
      // Without the epoch a device copy could not be judged: the client reconnects and asks again.
      this.warnOnce('ROOM_EPOCH_UNREADABLE', errorKind(e));
      this.unverified.delete(connection.id);
      closeQuietly(connection, 1011, 'epoch_unreadable');
      return;
    }
    // While the owner rolls the workspace back no room takes a connection (P8-R101): 1013 "try again later".
    if (maintenance) {
      this.unverified.delete(connection.id);
      closeQuietly(connection, 1013, 'maintenance');
      return;
    }
    // The epoch the client's document was loaded under (P8-R83): `new` is an empty document, any
    // other value must be this room's epoch; a client that says nothing (a bundle from before the
    // epoch existed) is served only while the epoch is still 0. Closed before the room reads or
    // applies a sync message, so a stale client can never write.
    const claimed = ctx.request.headers.get(EPOCH_HEADER);
    if (claimed === null ? roomsEpoch !== '0' : claimed !== 'new' && claimed !== roomsEpoch) {
      this.unverified.delete(connection.id);
      closeQuietly(connection, 4410, 'stale');
      return;
    }
    this.unverified.delete(connection.id);
    // A room stored before it recorded its epoch adopts what this first hello read (P9-R11): no further D1 call.
    if (this.clock.roomsEpoch === null) {
      this.clock.roomsEpoch = roomsEpoch;
      this.saveClock();
    }
    if (connection.readyState !== OPEN) return;
    this.sendCustomMessage(connection, JSON.stringify({ type: 'hello', roomsEpoch }));
    super.onConnect(connection, ctx);
    if (this.clock.oversize) this.sendCustomMessage(connection, JSON.stringify({ type: 'too_large' }));
    // A frozen room takes no edits from anyone (isReadOnly): a writer is told so, until a restore thaws it.
    if (this.clock.seedRejected && identity.write) this.sendCustomMessage(connection, JSON.stringify({ type: 'readonly' }));
    // The last cover / lock / options change, so a client whose page read came just before it
    // (or while it was away) is current without reading the page again. One DO row read.
    const meta = this.storedMeta();
    if (meta) this.sendCustomMessage(connection, meta.json);
  }

  /**
   * A connection's messages are applied in arrival order. Before one is applied, an access
   * check older than `recheckMs` is read again (or a running one awaited); the messages
   * arriving meanwhile wait behind it. Other connections are not held up.
   */
  onMessage(connection: Connection, message: WSMessage): void | Promise<void> {
    // A connection onConnect refused (no identity, an old editor schema) is never read. One kept
    // from before the version rule (open across a deploy, its identity without `schema`) is closed now.
    const identity = identityOf(connection);
    if (identity === null) return;
    if (identity.schema === undefined || identity.schema < EDITOR_SCHEMA_VERSION) {
      closeQuietly(connection, 4426, 'update');
      return;
    }
    const id = connection.id;
    if (this.unverified.has(id)) return;
    const waiting = this.queues.get(id);
    if (waiting === undefined && !this.checks.has(id) && !this.isStale(connection)) {
      this.handleMessage(connection, message);
      return;
    }
    const tail = (waiting ?? Promise.resolve())
      .then(() => this.applyChecked(connection, message))
      .catch((e: unknown) => console.error('ROOM_MESSAGE_FAILED', this.name, errorKind(e)));
    this.queues.set(id, tail);
    void tail.then(() => {
      if (this.queues.get(id) === tail) this.queues.delete(id);
    });
    return tail;
  }

  /**
   * The connections the library broadcasts content and presence to: everyone but those held
   * back by a running recheck. The room's own bookkeeping uses `everyone()`.
   */
  getConnections<TState = unknown>(tag?: string): Iterable<Connection<TState>> {
    const all = super.getConnections<TState>(tag);
    const held = this.held;
    // A connection kept from before the version rule (P6-R77) never gets content or presence: an old
    // editor that learned a new node or mark would delete it, in its tab and in its device copy (P6-R79 A).
    return (function* () {
      for (const c of all) if (!held.has(c.id) && current(c)) yield c;
    })();
  }

  /** Connections whose epoch check is still running: their messages are not read (P8-R83). */
  private unverified = new Set<string>();

  private everyone(): Iterable<Connection> {
    return super.getConnections();
  }

  private isStale(connection: Connection): boolean {
    const identity = identityOf(connection);
    return identity !== null && Date.now() - identity.checkedAt > this.recheckMs;
  }

  /**
   * Before content or presence goes out: every open connection whose access check is older
   * than `recheckMs` is held back and rechecked, all in one D1 batch. Called only when the
   * document or the presence changes, so an idle room reads nothing.
   */
  private holdStale(): void {
    const stale: Connection[] = [];
    for (const c of this.everyone()) if (c.readyState === OPEN && !this.checks.has(c.id) && this.isStale(c)) stale.push(c);
    if (stale.length > 0) this.recheck(stale);
  }

  private async applyChecked(connection: Connection, message: WSMessage): Promise<void> {
    if (connection.readyState !== OPEN) return; // closed meanwhile (revoked): drop what it sent after
    if (!this.checks.has(connection.id) && this.isStale(connection)) this.recheck([connection]);
    const check = this.checks.get(connection.id);
    if (check !== undefined && !(await check)) return;
    if (connection.readyState !== OPEN) return;
    this.handleMessage(connection, message);
  }

  /** Starts one batched recheck of `connections`, holding back what is broadcast to them meanwhile. */
  private recheck(connections: Connection[]): void {
    const allowed = new Set<string>();
    const run = this.recheckNow(connections, allowed);
    for (const c of connections) {
      this.held.set(c.id, []);
      const check = run.then(() => allowed.has(c.id));
      this.checks.set(c.id, check);
      void check.then(() => {
        if (this.checks.get(c.id) === check) this.checks.delete(c.id);
      });
    }
  }

  /**
   * Reads the connections' access again (one D1 batch). No access (revoked, account disabled
   * or pending, credential gone, page deleted) closes a connection with 4403 and drops what was
   * held back from it. Otherwise it gets the held updates (merged) and the current presence; a
   * changed write right updates its state and tells the client (`readonly` / `writable`; a
   * writable one is also asked to sync again). A failed read closes them with 1011, so the
   * clients reconnect through the route's checks instead of having updates dropped unseen.
   */
  private async recheckNow(connections: Connection[], allowed: Set<string>): Promise<void> {
    const at = Date.now();
    let results: Awaited<ReturnType<typeof checkRoomAccessMany>> | null = null;
    let maintenance = false;
    try {
      ({ results, maintenance } = await checkRoomAccessAndMaintenance(this.roomEnv.DB, this.name, connections.map((c) => identityOf(c)!.credential)));
      maintenance ||= restoreModeOn(this.roomEnv);
    } catch (e) {
      console.error('ROOM_RECHECK_FAILED', this.name, errorKind(e));
    }
    // The owner's maintenance (P8-R101): open connections close at their recheck; they come back after it.
    if (maintenance) {
      for (const c of connections) {
        this.held.delete(c.id);
        if (c.readyState === OPEN) closeQuietly(c, 1013, 'maintenance');
      }
      return;
    }
    connections.forEach((c, i) => {
      const updates = this.held.get(c.id) ?? [];
      const missedTooLarge = this.heldTooLarge.delete(c.id);
      const missedFits = this.heldFits.delete(c.id);
      const missedThaw = this.heldThaw.delete(c.id);
      const missedMeta = this.heldMeta.get(c.id);
      this.heldMeta.delete(c.id);
      this.held.delete(c.id);
      if (c.readyState !== OPEN) return;
      if (results === null) {
        closeQuietly(c, 1011, 'recheck_failed');
        return;
      }
      const access = results[i];
      if (!access || access.level === 'none') {
        closeQuietly(c, 4403, 'access_revoked');
        return;
      }
      const identity = identityOf(c)!;
      const write = roomWrite(access.level, access.trashed, access.template);
      c.setState((prev: unknown) => ({ ...(prev as object), write, checkedAt: at }));
      allowed.add(c.id);
      if (updates.length > 0) {
        const merged = Y.mergeUpdates(updates);
        sendQuietly(c, updateMessage(merged));
      }
      if (missedTooLarge) this.sendCustomMessage(c, JSON.stringify({ type: 'too_large' }));
      if (missedFits) this.sendCustomMessage(c, JSON.stringify({ type: 'fits' }));
      if (missedMeta !== undefined) this.sendCustomMessage(c, missedMeta);
      const states = this.document.awareness.getStates();
      if (states.size > 0) {
        sendQuietly(c, awarenessMessage(awarenessProtocol.encodeAwarenessUpdate(this.document.awareness, [...states.keys()])));
      }
      // What the client was told (a frozen room told a writer `readonly`) against what holds now.
      // A connection refused at the in-memory cap stays read-only (told so already).
      const frozen = this.clock.seedRejected || (c.state as { full?: unknown } | null)?.full === true;
      const told = identity.write && !frozen && !missedThaw;
      const writes = write && !frozen;
      if (writes === told) return;
      this.sendCustomMessage(c, JSON.stringify({ type: writes ? 'writable' : 'readonly' }));
      // Updates dropped while it was read-only leave a gap in the client's Yjs clock, and the
      // room would keep every later update of that client pending: a fresh sync step 1 makes
      // the client send what the room lacks (Yjs merges it, as after a reconnect, spec §14).
      if (writes) sendQuietly(c, syncStep1(this.document));
    });
  }

  /**
   * Presence is the connection's own: every state it sends is stamped with its identity
   * (`user.name`, `user.uid`; other fields such as the cursor colour are kept), and it may only
   * set or clear awareness clients no other open connection controls (a client id is bound to
   * the first connection that uses it). Anything else is dropped.
   */
  private handleAwareness(connection: Connection, data: Uint8Array): void {
    const identity = identityOf(connection);
    if (!identity) return;
    const taken = new Set<number>([this.document.clientID]);
    for (const c of this.everyone()) if (c.id !== connection.id) for (const id of awarenessIdsOf(c)) taken.add(id);
    const d = decoding.createDecoder(data);
    const entries: { clientID: number; clock: number; state: string }[] = [];
    for (let n = decoding.readVarUint(d); n > 0; n--) {
      const clientID = decoding.readVarUint(d);
      const clock = decoding.readVarUint(d);
      const raw = JSON.parse(decoding.readVarString(d)) as unknown;
      if (taken.has(clientID)) continue;
      if (raw === null) {
        entries.push({ clientID, clock, state: 'null' });
        continue;
      }
      if (typeof raw !== 'object' || Array.isArray(raw)) continue;
      const state = raw as Record<string, unknown>;
      const user = state.user && typeof state.user === 'object' && !Array.isArray(state.user) ? state.user : {};
      entries.push({ clientID, clock, state: JSON.stringify({ ...state, user: { ...user, name: identity.name, uid: identity.uid } }) });
    }
    if (entries.length === 0) return;
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, entries.length);
    for (const x of entries) {
      encoding.writeVarUint(e, x.clientID);
      encoding.writeVarUint(e, x.clock);
      encoding.writeVarString(e, x.state);
    }
    const update = encoding.toUint8Array(e);
    awarenessProtocol.applyAwarenessUpdate(this.document.awareness, update, connection);
    this.holdStale(); // also when nothing changed (an old clock): the message still goes out
    const message = awarenessMessage(update);
    for (const c of this.getConnections()) if (c.readyState === OPEN) sendQuietly(c, message);
  }

  handleMessage(connection: Connection, message: WSMessage): void {
    /** A writer's content update: checked again once applied (the backstop below). */
    let writerUpdate = false;
    if (typeof message !== 'string') {
      const bytes = message instanceof ArrayBuffer ? new Uint8Array(message) : new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
      try {
        const d = decoding.createDecoder(bytes);
        const kind = decoding.readVarUint(d);
        if (kind === MESSAGE_AWARENESS) {
          this.handleAwareness(connection, decoding.readVarUint8Array(d));
          return;
        }
        // Content from a writer (sync step 2 or an update): never under `threads` (the room is its
        // only writer, F2), and within the in-memory cap.
        const sub = kind === MESSAGE_SYNC ? decoding.readVarUint(d) : -1;
        if (kind === MESSAGE_SYNC && sub !== syncProtocol.messageYjsSyncStep1 && !this.isReadOnly(connection)) {
          const verdict = updateVerdict(this.document, decoding.readVarUint8Array(d));
          if (verdict === 'threads' || verdict === 'forged') {
            console.warn('ROOM_THREADS_WRITE_REFUSED', this.name);
            closeQuietly(connection, 4400, 'threads_write_refused');
            return;
          }
          // Built on what the room does not hold yet (typed right after a reconnect, before the
          // offline edits' sync step 2): dropped, and the client asked to send what is missing.
          if (verdict === 'dangling') {
            // A sync step 2 that still dangles after the room asked for one cannot converge: closed.
            if (sub === syncProtocol.messageYjsSyncStep2 && this.resyncing.has(connection.id)) {
              console.warn('ROOM_RESYNC_FAILED', this.name);
              closeQuietly(connection, 4400, 'threads_write_refused');
              return;
            }
            this.resync(connection);
            return;
          }
          if (this.wouldOverflow(bytes.byteLength)) {
            this.refuseFull(connection);
            return;
          }
          writerUpdate = true;
        }
      } catch (e) {
        console.error('ROOM_BAD_MESSAGE', this.name, errorKind(e));
        return;
      }
    }
    this.editor = connectionUid(connection);
    try {
      super.handleMessage(connection, message);
    } finally {
      this.editor = null;
    }
    // Backstop (defence in depth): an applied writer update must leave nothing pending. Nothing was
    // pending before it (every update is checked, and a load clears the queue), so whatever Yjs
    // parked now is this update's: dropped at once, before it can land under a later write or reach
    // a client in the room's state, and the client asked to sync again (like a dangling update).
    if (!writerUpdate) return;
    if (clearPending(this.document)) {
      this.warnOnce('ROOM_PENDING_DROPPED_UPDATE');
      this.resync(connection);
    } else this.resyncing.delete(connection.id);
  }

  /** Connections asked to sync again (a sync step 1) since their last update the room applied. */
  private resyncing = new Set<string>();

  /**
   * Asks `connection` for what the room lacks (a sync step 1); its sync step 2, diffed against the
   * room's state, brings the missing items with the dropped update. Once until it next writes.
   */
  private resync(connection: Connection): void {
    this.warnOnce('ROOM_UPDATE_RESYNC');
    if (this.resyncing.has(connection.id)) return;
    this.resyncing.add(connection.id);
    sendQuietly(connection, syncStep1(this.document));
  }

  /**
   * A client's `{type: "sv?", id}` (F2): the room answers `{type: "sv", id, sv}`, its Yjs state
   * vector (base64), so the editor knows which of its own updates the room holds and may drop its
   * local copy (web room.ts). A connection's messages are applied in order, so the answer comes
   * after every update it sent before; a read-only connection's updates are not in it. Anything
   * else is ignored.
   */
  onCustomMessage(connection: Connection, message: string): void {
    let m: unknown;
    try {
      m = JSON.parse(message);
    } catch {
      return;
    }
    if (!m || typeof m !== 'object') return;
    const { type, id } = m as { type?: unknown; id?: unknown };
    if (type !== 'sv?' || typeof id !== 'number' || !Number.isSafeInteger(id)) return;
    const sv = Y.encodeStateVector(this.document);
    let bin = '';
    for (const b of sv) bin += String.fromCharCode(b);
    this.sendCustomMessage(connection, JSON.stringify({ type: 'sv', id, sv: btoa(bin) }));
  }

  /** The library's debounced save (2 s, at most 30 s): Yjs state and clock to DO storage, then the alarm. */
  async onSave(): Promise<void> {
    if (this.purged || !this.localDirty) return;
    this.saveLocal();
    await this.schedule();
  }

  private saveLocal(): void {
    const state = Y.encodeStateAsUpdate(this.document);
    this.docBytes = state.byteLength;
    this.grownBytes = 0;
    const n = Math.max(1, Math.ceil(state.byteLength / CHUNK));
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      for (let i = 0; i < n; i++) {
        sql.exec('INSERT INTO ydoc (i, data) VALUES (?, ?) ON CONFLICT(i) DO UPDATE SET data = excluded.data',
          i, state.slice(i * CHUNK, (i + 1) * CHUNK).buffer);
      }
      sql.exec('DELETE FROM ydoc WHERE i >= ?', n);
      this.saveClock();
    });
    this.localDirty = false;
  }

  /**
   * The page body alone as a Yjs update: what a version snapshot keeps. The comment threads stay
   * out (P6-R66), so a deleted comment is gone from history too, and versions do not grow with
   * them: a copy of the state drops its `threads` entries (Yjs garbage-collects their content,
   * only empty tombstones stay). No recursion, so an over-deep body still snapshots.
   */
  private bodyState(): Uint8Array {
    const copy = new Y.Doc();
    try {
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(this.document));
      const threads = copy.getMap(THREADS_MAP);
      if (threads.size > 0) copy.transact(() => { for (const k of [...threads.keys()]) threads.delete(k); });
      return Y.encodeStateAsUpdate(copy);
    } finally {
      copy.destroy();
    }
  }

  private saveClock(): void {
    this.ctx.storage.sql.exec('INSERT INTO clock (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json',
      JSON.stringify(this.clock));
  }

  private async schedule(): Promise<void> {
    const at = nextAlarm(this.clock, Date.now(), this.timing);
    if (at === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(at);
  }

  /**
   * The spike's close save: in hibernate mode `getConnections()` can still list the closing
   * socket, so it is excluded by id. When nobody is left, a dirty room saves its state and
   * copies to D1 at once.
   */
  async onClose(connection: Connection, code: number, reason: string, wasClean: boolean): Promise<void> {
    super.onClose(connection, code, reason, wasClean);
    this.resyncing.delete(connection.id);
    let others = 0;
    for (const c of this.everyone()) if (c.id !== connection.id) others++;
    if (others > 0 || this.purged) return;
    try {
      if (this.localDirty) await this.onSave();
      if (this.clock.d1Dirty) await this.runDue(Date.now(), { force: true });
    } catch (e) {
      console.error('ROOM_CLOSE_SAVE_FAILED', this.name, errorKind(e));
    }
  }

  /** D1 failures are handled inside runDue (copy: backoff until it lands; snapshot: give up after 3); anything else is logged and rethrown, so the runtime's bounded alarm retry applies. */
  async onAlarm(): Promise<void> {
    if (this.purged) return;
    try {
      await this.runDue(Date.now());
    } catch (e) {
      console.error('ROOM_ALARM_FAILED', this.name, errorKind(e));
      throw e;
    }
  }

  /**
   * Does what is due: the D1 copy (`force`: whenever the content changed) and the version
   * snapshot (`snapshot`: now, when there are edits not in one), each in its own D1 batch, so a
   * failed copy does not block versions. The room's Yjs state is saved to DO storage first:
   * the room always holds at least what D1 has. A failed copy stays due and is retried by the
   * alarm with a backoff (30 s doubling to 15 min) until it lands; only D1 refusing the row as too
   * big sets the "too large" state. A failed snapshot is retried one flush interval later and
   * given up after the third failure in a row. Public for tests and later tasks.
   */
  async runDue(now: number, opts: RunOpts = {}): Promise<Due> {
    const { flushed, snapshot } = await this.queueRun(now, opts);
    return { flushed, snapshot };
  }

  private queueRun(now: number, opts: RunOpts): Promise<Run> {
    const run = this.running.then(() => this.runDueNow(now, opts));
    this.running = run.catch(() => {});
    return run;
  }

  private async runDueNow(now: number, opts: RunOpts): Promise<Run> {
    if (this.purged) return NOTHING;
    if (this.localDirty) this.saveLocal();
    const c = this.clock;
    const due = dueWork(c, now, this.timing);
    const flush = c.d1Dirty && (opts.force === true || due.flush);
    const snap = c.snapFirstAt !== null && (opts.snapshot === true || due.snapshot);
    if (!flush && !snap) {
      await this.schedule();
      return NOTHING;
    }
    const db = this.roomEnv.DB;
    let failed = false;
    let flushed = false;
    let tooLarge = false;
    let copy: CopyOutcome = 'none';
    /** The copy landed after the "too large" state: the editors' banner goes. */
    let fits = false;
    /** Ids of this page's blocks another page owns in the index (P7-R104): renamed once the run is over. */
    let renamed: string[] = [];
    if (flush) {
      // The covered edits leave the clock before any await; edits arriving meanwhile mark it again.
      const before = c.flushedAt;
      c.d1Dirty = false;
      c.flushedAt = now;
      const covered = this.updates;
      // The editors of this window: back into the clock unless the copy lands (F19).
      const actors = c.flushActors;
      const authors = c.mentionBy;
      c.flushActors = [];
      c.mentionBy = {};
      const prevRefs = this.refState();
      const prevIndex = this.indexState();
      const prevPlaced = this.placementState();
      const out = c.seedRejected ? null : this.d1Copy(db, prevRefs, actors, authors, now, opts.quiet === true, prevIndex, prevPlaced);
      if (out === null) {
        tooLarge = true;
        copy = 'refused';
      } else {
        try {
          const results = await this.roomBatch(out.statements);
          if (refStateChanged(prevRefs, out.refs)) this.saveRefs(out.refs);
          if (placementChanged(prevPlaced, out.placed)) this.savePlacements(out.placed);
          // A baseline past the day's index budget (P7-R98 F7) landed no row: the room stays unindexed.
          // An id another page owns stays its (P7-R104): not this room's, and its block is renamed below.
          const { held, owned } = indexOutcome(results, out.idx, out.statements.length - out.idx.statements.length);
          const mine = owned.length ? out.index.filter((id) => !owned.includes(id)) : out.index;
          if (held && indexStateChanged(prevIndex, mine)) this.saveIndex(mine);
          if (owned.length) renamed = owned;
          flushed = true;
          copy = 'written';
          this.copiedUpdates = Math.max(this.copiedUpdates, covered);
          c.copyFailures = 0;
          c.copyRetryAt = null;
        } catch (e) {
          // The room's epoch is not D1's any more: it is ending itself (endStale); nothing of this run is kept.
          if (e instanceof EpochStale) {
            // A room that kept its state (adoptEpoch) still owes this copy: due again at once.
            if (!this.purged) {
              c.d1Dirty = true;
              c.flushedAt = before;
              c.flushActors = [...new Set([...actors, ...c.flushActors])];
              await this.schedule();
            }
            return { ...NOTHING, copy: 'retrying' };
          }
          if (TOO_BIG.test(e instanceof Error ? e.message : '')) {
            // D1 can never hold this row: the "too large" state, until an edit makes it fit.
            c.copyFailures = 0;
            c.copyRetryAt = null;
            tooLarge = true;
            copy = 'refused';
            this.warnOnce('ROOM_COPY_REFUSED', errorKind(e));
          } else {
            // D1 unreachable (an outage): not the page's fault, so no banner. The copy stays due and
            // the alarm tries again after a backoff, for as long as it takes (spec §8: the D1 copy
            // trails the room; it is never abandoned while the room holds newer content).
            c.d1Dirty = true;
            c.flushedAt = before;
            c.copyFailures++;
            c.copyRetryAt = now + copyBackoff(c.copyFailures, this.timing);
            copy = 'retrying';
            this.warnOnce('ROOM_COPY_FAILED', errorKind(e));
          }
        }
      }
      if (!flushed) {
        c.flushActors = [...new Set([...actors, ...c.flushActors])];
        c.mentionBy = { ...authors, ...c.mentionBy };
      }
      if (flushed && c.oversize) {
        c.oversize = false;
        fits = true;
      }
      if (tooLarge) c.oversize = true;
      // room_d1_lag (migration 0039): one row while D1 lags this room, gone once a copy lands.
      if (flushed) await this.noteLag(null);
      else if (tooLarge) await this.noteLag(c.seedRejected ? 'unreadable' : 'too_large');
      else if (copy === 'retrying' && c.copyFailures >= 3) await this.noteLag('retrying');
    }
    let snapshot = false;
    if (snap) {
      const first = c.snapFirstAt!;
      const actors = c.snapActors;
      c.snapFirstAt = null;
      c.snapActors = [];
      const gz = await gzip(this.bodyState());
      if (gz.byteLength > MAX_CONTENT_JSON_BYTES) {
        this.warnOnce('ROOM_SNAPSHOT_TOO_LARGE');
        c.snapLost = true;
      } else {
        try {
          // A page purged meanwhile gets no orphan history row.
          // Refused while the owner's maintenance is on (P8-R105): a post-bookmark body never lands as a version.
          await this.roomBatch([db.prepare(MAINTENANCE_ABORT_SQL), db.prepare(
            `INSERT INTO history (id, page_id, at, actors, kind, restored_from, snapshot, bytes)
             SELECT ?1, ?2, ?3, ?4, 'auto', NULL, ?5, ?6 WHERE EXISTS (SELECT 1 FROM pages WHERE id = ?2)`,
          ).bind(crypto.randomUUID(), this.name, now, JSON.stringify(actors), gz, gz.byteLength)]);
          snapshot = true;
          c.snapFailures = 0;
          c.snapLost = false;
        } catch (e) {
          if (e instanceof EpochStale) {
            if (!this.purged) {
              c.snapFirstAt = Math.min(first, c.snapFirstAt ?? first);
              c.snapActors = [...new Set([...actors, ...c.snapActors])];
              await this.schedule();
            }
            return { ...NOTHING, copy: 'retrying' };
          }
          if (++c.snapFailures >= MAX_TRIES) {
            c.snapFailures = 0;
            c.snapLost = true;
            this.warnOnce('ROOM_SNAPSHOT_FAILED', errorKind(e));
          } else {
            c.snapFirstAt = Math.min(first, c.snapFirstAt ?? first);
            c.snapActors = [...new Set([...actors, ...c.snapActors])];
            failed = true;
          }
        }
      }
    }
    // Only a failed snapshot holds the whole run back; a failing copy has its own `copyRetryAt`.
    c.retryAt = failed ? now + this.timing.flushMs : null;
    this.saveClock();
    await this.schedule();
    // Blocks whose ids another page owns get new ones, and the copy that indexes them follows at once.
    if (renamed.length && (await this.renameOwned(renamed))) await this.runDueNow(Date.now(), { force: true });
    if (tooLarge) {
      this.broadcastCustomMessage(JSON.stringify({ type: 'too_large' }));
      for (const id of this.held.keys()) {
        this.heldFits.delete(id);
        this.heldTooLarge.add(id); // told once their recheck passes
      }
    }
    if (fits) {
      this.broadcastCustomMessage(JSON.stringify({ type: 'fits' }));
      for (const id of this.held.keys()) {
        this.heldTooLarge.delete(id);
        this.heldFits.add(id);
      }
    }
    return { flushed, snapshot, copy };
  }

  /**
   * The D1 copy's statements, or null when the page cannot be copied: too large for D1, or
   * not readable as blocks (a hostile client can nest a fragment deep enough to overflow
   * the reader). D1 then keeps the last good copy and the editor shows the "too large" banner.
   * The body's links and new mentions (rooms/refs.ts, against `prev`, notified by their `authors`, else `actors`; none
   * when `quiet`) ride in the same batch; `refs` is what to store once it landed. So does the
   * difference of the page's container ids (block-index.ts, against `prevIndex`, Plan 7 Task 5);
   * `index` is what to store then. And the databases nested in blocks (db-parent.ts, against
   * `prevPlaced`, Task 9c): one statement only when they changed; `placed` is what to store then.
   */
  private d1Copy(
    db: D1Database, prev: RefState, actors: string[], authors: Record<string, string>, now: number, quiet: boolean, prevIndex: IndexState, prevPlaced: PlacementState,
  ): { statements: D1PreparedStatement[]; refs: RefState; index: string[]; idx: IndexStatements; placed: [string, string][] } | null {
    let statements: D1PreparedStatement[];
    let blocks: Block[];
    try {
      blocks = readBlocks(this.document);
      statements = flushStatements(db, this.name, blocks, this.clock);
    } catch (e) {
      this.warnOnce('ROOM_INVALID', errorKind(e));
      return null;
    }
    if (statements.length === 0) {
      this.warnOnce('ROOM_OVERSIZE');
      return null;
    }
    const refs = refStatements(db, this.name, blockRefs(blocks, this.name), prev, actors, { now, quiet, authors });
    const index = containerIds(blocks);
    const idx = blockIndexStatements(db, this.name, index, prevIndex);
    const placed = nestedOwnBlocks(blocks);
    const placing = placementStatement(db, this.name, placed, prevPlaced);
    // The index's statements come last: a baseline's budget check is the batch's last result.
    return { statements: [...statements, ...refs.statements, ...(placing ? [placing] : []), ...idx.statements], refs: refs.next, index, idx, placed };
  }

  /** What the last landed copy held of the body's references; null before the first one after migration 0024. */
  private refState(): RefState {
    const row = this.ctx.storage.sql.exec<{ json: string }>('SELECT json FROM refs WHERE id = 1').toArray()[0];
    return row ? (JSON.parse(row.json) as RefState) : null;
  }

  private saveRefs(refs: RefState): void {
    if (refs === null) this.ctx.storage.sql.exec('DELETE FROM refs');
    else this.ctx.storage.sql.exec('INSERT INTO refs (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json', JSON.stringify(refs));
  }

  /** The nested databases the last landed copy wrote; null before the room's first one since migration 0038. */
  private placementState(): PlacementState {
    const row = this.ctx.storage.sql.exec<{ json: string }>('SELECT json FROM placements WHERE id = 1').toArray()[0];
    return row ? (JSON.parse(row.json) as [string, string][]) : null;
  }

  private savePlacements(placed: [string, string][]): void {
    this.ctx.storage.sql.exec('INSERT INTO placements (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json', JSON.stringify(placed));
  }

  /** The container ids the last landed copy indexed; null before the room's first one since migration 0030. */
  private indexState(): IndexState {
    const row = this.ctx.storage.sql.exec<{ json: string }>('SELECT json FROM containers WHERE id = 1').toArray()[0];
    return row ? (JSON.parse(row.json) as string[]) : null;
  }

  private saveIndex(index: string[]): void {
    this.ctx.storage.sql.exec('INSERT INTO containers (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json', JSON.stringify(index));
  }

  /**
   * The page's current markdown and the time of its last content edit (the room's clock, which
   * is ahead of the D1 copy while people type). An unreadable document gives ''.
   */
  currentMarkdown(): { markdown: string; editedAt: number } {
    let markdown = '';
    try {
      markdown = blocksToMarkdown(readBlocks(this.document));
    } catch (e) {
      this.warnOnce('ROOM_INVALID', errorKind(e));
    }
    return { markdown, editedAt: this.clock.lastEditAt };
  }

  /**
   * A content write from outside an open editor (REST, MCP, a new child page's subpage block;
   * spec §8). The Worker checked who may write; here:
   * - a room whose D1 content could not be read takes nothing (`page_content_frozen`);
   * - `ifUnchangedSince` older than the last content edit refuses with the current markdown
   *   (`page_conflict`), so an AI never overwrites what a person typed after it read the page;
   * - markdown is converted here, blocks are checked (`invalid_content`);
   * - content D1 could not hold is refused before the document is touched (`page_content_full`).
   * Then one Yjs transaction with origin `{ uid: actor }` (connected editors get it as an update)
   * and a forced runDue, so D1 holds it at once (no `changes` row: spec §17). Nothing is reported
   * written that D1 has not got:
   * - D1 failed (retried later, or given up after the third failure): the write stays in the
   *   room (people may already be typing in it) and the answer is `content_save_retry`;
   * - D1 can never hold it (it refused the row as too big): the write is undone and refused
   *   (`page_content_full`), unless someone else wrote meanwhile, whose edit an undo could take
   *   along; then it stays and is refused all the same.
   * The caller reaches the room with a plain stub; the room names itself (partyserver's
   * `setName`: idempotent, throws for a name other than the id's).
   */
  async writeContent(req: WriteContentRequest): Promise<WriteContentResult> {
    // A stub addressed by another page's id: refused before partyserver's setName would throw.
    const own = this.ctx.id.name;
    if (typeof req.pageId !== 'string' || (own !== undefined && own !== req.pageId)) return { ok: false, code: 'page_not_found' };
    await this.setName(req.pageId);
    if (this.purged) return { ok: false, code: 'page_not_found' };
    if (this.clock.seedRejected) return { ok: false, code: 'page_content_frozen' };
    if (req.agent === true) {
      const busy = this.agentBusy();
      if (busy !== null) return { ok: false, code: 'room_busy', retryAfter: busy };
      const at = this.budgetNow();
      const t0 = performance.now();
      try {
        return await this.writeContentNow(req);
      } finally {
        this.chargeAgent(at, performance.now() - t0, { mode: 'replace', markdown: req.markdown ?? '' });
      }
    }
    return this.writeContentNow(req);
  }

  private async writeContentNow(req: WriteContentRequest): Promise<WriteContentResult> {
    if (req.ifUnchangedSince !== undefined && this.clock.lastEditAt > req.ifUnchangedSince) {
      return { ok: false, code: 'page_conflict', ...this.currentMarkdown() };
    }
    const origin = { uid: req.actor, ...(req.via ? { via: req.via } : {}) };
    let apply: () => void;
    if (req.mode === 'swap_ref') {
      const ref = req.ref;
      if (!ref || typeof ref.childId !== 'string' || !ref.childId || (ref.to !== 'subpage' && ref.to !== 'database')) return { ok: false, code: 'invalid_content' };
      let current: Block[];
      try {
        current = readBlocks(this.document);
      } catch (e) {
        this.warnOnce('ROOM_INVALID', errorKind(e));
        return { ok: false, code: 'page_content_frozen' };
      }
      // At most one block more (none of the child's was there): what D1 must hold afterwards.
      const extra = { id: crypto.randomUUID(), type: 'subpage', props: { pageId: ref.childId, label: '' }, children: [] } as unknown as Block;
      if (!copyFits([...current, extra])) return { ok: false, code: 'page_content_full' };
      apply = () => void swapRefBlocks(this.document, ref.childId, ref.to, '', origin);
    } else if (req.mode === 'link_subpage' || req.mode === 'unlink_subpage') {
      const child = req.subpage;
      if (!child || typeof child.pageId !== 'string' || !child.pageId) return { ok: false, code: 'invalid_content' };
      // Nothing to change: already linked, or no block to remove (no copy, no edit time).
      if ((req.mode === 'link_subpage') === hasSubpageBlock(this.document, child.pageId)) return { ok: true, editedAt: this.clock.lastEditAt };
      if (req.mode === 'unlink_subpage') apply = () => void removeSubpageBlocks(this.document, child.pageId, origin);
      else {
        const block =
          child.as === 'database'
            ? { id: crypto.randomUUID(), type: 'database', props: { databaseId: child.pageId, linkId: '' }, children: [] }
            : { id: crypto.randomUUID(), type: 'subpage', props: { pageId: child.pageId, label: '' }, children: [] };
        const blocks = parseBlocks([block]);
        if (blocks === null) return { ok: false, code: 'invalid_content' };
        let current: Block[];
        try {
          current = readBlocks(this.document);
        } catch (e) {
          this.warnOnce('ROOM_INVALID', errorKind(e));
          return { ok: false, code: 'page_content_frozen' };
        }
        if (!copyFits([...current, ...blocks])) return { ok: false, code: 'page_content_full' };
        apply = () => writeBlocks(this.document, blocks, 'append', origin);
      }
    } else {
      let blocks: Block[] | null;
      if (typeof req.markdown === 'string' && req.blocks === undefined) {
        if (req.markdown.length > MAX_MARKDOWN_CHARS) return { ok: false, code: 'content_too_large' };
        blocks = markdownToBlocks(req.markdown, () => crypto.randomUUID());
      } else if (req.markdown === undefined && Array.isArray(req.blocks)) {
        blocks = parseBlocks(req.blocks);
      } else blocks = null;
      if (blocks === null || structureProblem(blocks) !== null) return { ok: false, code: 'invalid_content' };
      // A hidden reference's placeholder (a masked read's) stands for nothing here: never stored (P7-R63).
      if (hasPlaceholder(blocks)) return { ok: false, code: 'hidden_placeholder_in_body' };
      if (Array.isArray(req.foreignRefs) && req.foreignRefs.length > 0) blocks = withoutRefs(blocks, new Set(req.foreignRefs));
      let current: Block[] = [];
      if (req.mode === 'append') {
        try {
          current = readBlocks(this.document);
        } catch (e) {
          // A document the room cannot read is never copied to D1: an append would not reach it.
          this.warnOnce('ROOM_INVALID', errorKind(e));
          return { ok: false, code: 'page_content_frozen' };
        }
        blocks = freshIds(blocks, current);
      }
      if (!copyFits(req.mode === 'append' ? [...current, ...blocks] : blocks)) return { ok: false, code: 'page_content_full' };
      const mode = req.mode === 'append' ? 'append' : 'replace';
      const written = blocks;
      apply = () => writeBlocks(this.document, written, mode, origin);
    }
    const undo = new Y.UndoManager(this.document.getXmlFragment(FRAGMENT), { trackedOrigins: new Set([origin]), captureTimeout: 0 });
    try {
      apply();
      const mark = this.updates;
      const editedAt = this.clock.lastEditAt;
      const { copy } = await this.queueRun(Date.now(), { force: true, quiet: req.quiet === true });
      if (copy === 'retrying') return { ok: false, code: 'content_save_retry' };
      if (copy === 'refused') {
        if (this.updates === mark) undo.undo();
        return { ok: false, code: 'page_content_full' };
      }
      // Nothing left to copy in this run: a run queued before it took the write along. That is
      // success only if that copy landed and covered the write (it may have failed or been refused).
      if (copy === 'none' && (this.clock.oversize || this.copiedUpdates < mark)) return { ok: false, code: 'content_save_retry' };
      return { ok: true, editedAt };
    } finally {
      undo.destroy();
    }
  }

  /**
   * An edit of the body from outside an open editor that leaves the rest of it alone (Plan 7 Task
   * 4, P7-R24/F17; MCP update-page, PATCH /v1/pages/:id/markdown): `insert` (new top-level blocks
   * at an anchor), `update` (matched text spliced in place, so block ids, marks outside the range
   * and comment marks stay) or `replace` (the whole body). In the room's run queue, as a restore:
   * 1. what the writer `by` sees of the pages the body and the edit name is read from D1 once
   *    (`visibleIdsStmt`): anchors and matches run on the body as they may see it, hidden
   *    references come back only through their placeholders, and a new reference to a page they
   *    cannot see is refused (`content_reference_changed`, markdown-edit.ts);
   * 2. the refusals `writeContent` gives: a frozen room, `page_conflict` (with the current markdown
   *    as the writer may see it), `content_too_large`, `invalid_content` (writeContent's block
   *    validation: BlockNote's structure, Plan 6 button templates), `page_content_full`; an inline
   *    database tag of a database in `foreignRefs` is dropped (F13);
   * 3. one Yjs transaction with origin `{ uid }` (connected editors get it live; the `threads` map is
   *    never touched) and the D1 copy at once, with `writeContent`'s answers when it fails.
   * The caller uses a plain stub; the room names itself from `opts.pageId`.
   */
  async editContent(edit: ContentEdit, by: { id: string; connection?: string; agent?: boolean }, opts: EditContentOptions): Promise<EditContentResult> {
    const own = this.ctx.id.name;
    if (typeof opts?.pageId !== 'string' || (own !== undefined && own !== opts.pageId)) return editRefused(404, 'page_not_found');
    await this.setName(opts.pageId);
    const run = this.running.then(() => this.editNow(edit, by, opts));
    this.running = run.catch(() => {});
    return run;
  }

  private async editNow(edit: ContentEdit, by: { id: string; connection?: string; agent?: boolean }, opts: EditContentOptions): Promise<EditContentResult> {
    if (this.purged) return editRefused(404, 'page_not_found');
    if (this.clock.seedRejected) return editRefused(409, 'page_content_frozen');
    // An agent's edit waits while agents' edits used the room's CPU budget (P7-R70); people never do.
    const busy = by.agent ? this.agentBusy() : null;
    if (busy !== null) return { ok: false, status: 429, code: 'room_busy', params: { seconds: busy }, retryAfter: busy };
    const started = this.budgetNow();
    // The synchronous stretches of the edit (not the D1 waits): what it cost the room's CPU, as far as the clock shows.
    const meter = { from: performance.now(), ms: 0 };
    try {
      return await this.editPlanned(edit, by, opts, meter);
    } finally {
      if (by.agent) this.chargeAgent(started, meter.ms, edit);
    }
  }

  /** The clock of the agents' edit budget (tests set a fake one). */
  budgetNow: () => number = () => Date.now();
  /** The room CPU an agent's edit is charged (tests set a fixed one): see `chargeAgent`. */
  editCostMs: ((stateBytes: number, edit: ContentEdit | BlockOp[]) => number) | null = null;
  /** Agents' edits in the budget window: when and how many ms each was charged. */
  private agentEdits: { at: number; ms: number }[] = [];

  /** Seconds until an agent's edit may run again, or null when it may run now (more than ROOM_AGENT_BUDGET_MS used in ROOM_AGENT_WINDOW_MS refuses it). */
  private agentBusy(): number | null {
    const now = this.budgetNow();
    this.agentEdits = this.agentEdits.filter((e) => e.at + ROOM_AGENT_WINDOW_MS > now);
    let used = this.agentEdits.reduce((n, e) => n + e.ms, 0);
    if (used <= ROOM_AGENT_BUDGET_MS) return null;
    // The time the window must move on for what is left to fit the budget again.
    let until = now;
    for (const e of this.agentEdits) {
      if (used <= ROOM_AGENT_BUDGET_MS) break;
      used -= e.ms;
      until = e.at + ROOM_AGENT_WINDOW_MS;
    }
    return Math.max(1, Math.ceil((until - now) / 1000));
  }

  /**
   * Charges an agent's edit: the CPU measured over its synchronous work where the clock moves (it
   * does not inside a Worker or DO request), and at least the cost the room's size predicts from the
   * room bench (worker/bench/room-cpu.mjs: about 40 ms per MB of Yjs state for a read, a plan, an
   * apply and the D1 copy's statements).
   */
  private chargeAgent(at: number, measured: number, edit: ContentEdit | BlockOp[]): void {
    const bytes = this.docBytes + this.grownBytes;
    const predicted = this.editCostMs ? this.editCostMs(bytes, edit) : 5 + (40 * bytes) / 1_048_576;
    this.agentEdits.push({ at, ms: Math.max(measured, predicted) });
  }

  private async editPlanned(edit: ContentEdit, by: { id: string; connection?: string; agent?: boolean }, opts: EditContentOptions, meter: { from: number; ms: number }): Promise<EditContentResult> {
    const lap = () => {
      const t = performance.now();
      meter.ms += t - meter.from;
      meter.from = t;
    };
    const markdown = edit.mode === 'update' ? null : edit.markdown;
    if (typeof markdown === 'string' && markdown.length > MAX_MARKDOWN_CHARS) return editRefused(413, 'content_too_large', { max: MAX_MARKDOWN_CHARS });
    let current: Block[];
    try {
      current = readBlocks(this.document);
    } catch (e) {
      this.warnOnce('ROOM_INVALID', errorKind(e));
      return editRefused(409, 'page_content_frozen');
    }
    const read = this.updates;
    // 1. The writer's view: the pages the body and the edit name, one D1 read.
    const ids = [...new Set([...refIdsOf(current, opts.origin), ...editRefIds(edit, opts.origin)])];
    let seen = new Map<string, string>();
    lap();
    if (ids.length > 0) {
      try {
        // An agent (a token or AI connection) sees no template content (P7-R68): it is a missing page.
        const rows = (await visibleIdsStmt(this.roomEnv.DB, ids, by.id, { templates: by.agent !== true }).all<{ id: string; title: string | null }>()).results;
        seen = new Map(rows.map((r) => [r.id, r.title ?? '']));
      } catch (e) {
        this.warnOnce('ROOM_EDIT_VIEW_FAILED', errorKind(e));
        return editRefused(503, 'content_save_retry');
      }
    }
    meter.from = performance.now();
    // A page named only after the read (someone typed it meanwhile) reads as hidden: fail closed.
    const view: RefView = { visible: (id) => seen.has(id), origin: opts.origin, lang: opts.lang === 'en' ? 'en' : 'tr' };
    if (this.purged) return editRefused(404, 'page_not_found');
    // 2. From here on nothing awaits until the transaction: the document as it is now (read again
    // only when someone wrote while D1 answered).
    if (this.updates !== read) {
      try {
        current = readBlocks(this.document);
      } catch (e) {
        this.warnOnce('ROOM_INVALID', errorKind(e));
        return editRefused(409, 'page_content_frozen');
      }
    }
    // The body names pages by id only (P5b-R45): the writer's view carries the titles of the pages
    // they see, as their read did (content.ts maskPart), so anchors and matches line up. A title in
    // what they write back is never stored (writeBlocks, applyBlockEdits).
    current = fillRefTitles(current, (id) => seen.get(id));
    if (opts.ifUnchangedSince !== undefined && this.clock.lastEditAt > opts.ifUnchangedSince) {
      return { ok: false, status: 409, code: 'page_conflict', params: { edited_at: this.clock.lastEditAt }, markdown: maskedMarkdown(current, view), editedAt: this.clock.lastEditAt };
    }
    const plan = planContentEdit(current, edit, view, opts.foreignRefs);
    lap();
    if (!plan.ok) {
      // A refusal over the references comes with the body as the writer may see it: a stale read (D1 trails the room) merges into it (P7-R67).
      if (plan.code === 'content_reference_changed') return { ...plan, params: { edited_at: this.clock.lastEditAt }, markdown: maskedMarkdown(current, view), editedAt: this.clock.lastEditAt };
      return plan;
    }
    const { ops, result, warnings } = plan;
    if (ops !== null && ops.every((op) => op.op === 'insert' && op.blocks.length === 0)) return { ok: true, edited_at: this.clock.lastEditAt, warnings };
    // 3. One transaction, then D1 at once.
    const origin = { uid: by.id, ...(by.connection ? { via: by.connection } : {}) };
    const undo = new Y.UndoManager(this.document.getXmlFragment(FRAGMENT), { trackedOrigins: new Set([origin]), captureTimeout: 0 });
    try {
      if (ops !== null) applyBlockEdits(this.document, ops, origin);
      else writeBlocks(this.document, result, 'replace', origin);
      lap();
      const mark = this.updates;
      const editedAt = this.clock.lastEditAt;
      const { copy } = await this.runDueNow(Date.now(), { force: true });
      if (copy === 'retrying') return editRefused(503, 'content_save_retry');
      if (copy === 'refused') {
        if (this.updates === mark) undo.undo();
        return editRefused(413, 'page_content_full');
      }
      if (copy === 'none' && (this.clock.oversize || this.copiedUpdates < mark)) return editRefused(503, 'content_save_retry');
      return { ok: true, edited_at: editedAt, warnings };
    } finally {
      undo.destroy();
    }
  }

  // ---------- /v1/blocks (Plan 7 Task 5) ----------

  /** The blocks read at `updates` (a walk asks the room once per container): reused until the document changes. */
  private blockCache: { updates: number; blocks: Block[] } | null = null;

  /** The document's blocks (cached while nothing changes; never mutated by a reader). Throws for a document it cannot read. */
  private currentBlocks(): Block[] {
    if (this.blockCache?.updates !== this.updates) this.blockCache = { updates: this.updates, blocks: readBlocks(this.document) };
    return this.blockCache.blocks;
  }

  /** A stub addressed by another page's id is refused; otherwise the room names itself. */
  private async blockRoom(view: BlockView): Promise<BlockResult | null> {
    const own = this.ctx.id.name;
    if (typeof view?.pageId !== 'string' || (own !== undefined && own !== view.pageId)) return { ok: false, status: 404, code: 'block_not_found' };
    await this.setName(view.pageId);
    return this.purged ? { ok: false, status: 404, code: 'block_not_found' } : null;
  }

  /**
   * A room whose container ids were never indexed since migration 0030 (no copy landed since) writes
   * them now, in one D1 batch, before it answers (P7-R25/F18: the walk of a page nobody opened since
   * deploy starts at the page, so its containers resolve on the walk's next calls). Rows the backfill
   * wrote already cost no write. A frozen room never writes (its document is not the page's). A failure
   * is logged and the read goes on: the next copy is a baseline too.
   */
  private async ensureIndexed(): Promise<void> {
    if (this.clock.seedRejected || this.indexState() !== null) return;
    const run = this.running.then(async () => {
      if (this.purged || this.clock.seedRejected || this.indexState() !== null) return;
      let next: string[];
      try {
        next = containerIds(this.currentBlocks());
      } catch {
        return;
      }
      const db = this.roomEnv.DB;
      let owned: string[] = [];
      try {
        const idx = blockIndexStatements(db, this.name, next, null);
        // Within the day's index budget (P7-R98 F7); past it, a later read or copy tries again.
        // Refused while the owner's maintenance is on (P8-R105): the room's document may be post-bookmark.
        const out = indexOutcome(await this.roomBatch([db.prepare(MAINTENANCE_ABORT_SQL), ...idx.statements]), idx, 1);
        owned = out.owned;
        if (out.held) this.saveIndex(next.filter((id) => !owned.includes(id)));
      } catch (e) {
        this.warnOnce('ROOM_INDEX_FAILED', errorKind(e));
      }
      // Ids another page owns (an old duplicate, a paste): this page's blocks get new ones, indexed by the copy that follows (P7-R104).
      if (owned.length && (await this.renameOwned(owned))) await this.runDueNow(Date.now(), { force: true });
    });
    this.running = run.catch(() => {});
    await run;
  }

  /**
   * The first owner of a block id keeps it (P7-R104): this page's blocks whose ids another page owns
   * in the index get new ids. Their comment threads follow first in D1 (`comment_threads` and
   * `comments` of this page naming the old id: block threads, and text threads' block), then one Yjs
   * transaction gives the blocks their new ids (an edit: the copy that follows indexes them) and one
   * the room's own (`threads`) moves block threads' anchors. False when nothing changed (D1 failed:
   * the next copy finds them again).
   */
  private async renameOwned(ids: string[]): Promise<boolean> {
    const map = Object.fromEntries(ids.map((id) => [id, crypto.randomUUID()]));
    const db = this.roomEnv.DB;
    const remap = (table: string) =>
      db.prepare(`UPDATE ${table} SET block_id = (SELECT j.value FROM json_each(?2) j WHERE j.key = ${table}.block_id) WHERE page_id = ?1 AND block_id IN (SELECT key FROM json_each(?2))`).bind(this.name, JSON.stringify(map));
    try {
      // Refused while the owner's maintenance is on (P8-R105).
      await this.roomBatch([db.prepare(MAINTENANCE_ABORT_SQL), remap('comment_threads'), remap('comments')]);
    } catch (e) {
      this.warnOnce('ROOM_RENAME_FAILED', errorKind(e));
      return false;
    }
    const elements: Y.XmlElement[] = [];
    const stack: (Y.XmlElement | Y.XmlFragment)[] = [this.document.getXmlFragment(FRAGMENT)];
    while (stack.length > 0) {
      for (const c of stack.pop()!.toArray()) {
        if (!(c instanceof Y.XmlElement)) continue;
        const id = c.getAttribute('id');
        if (typeof id === 'string' && Object.hasOwn(map, id)) elements.push(c);
        stack.push(c);
      }
    }
    this.document.transact(() => {
      for (const el of elements) el.setAttribute('id', map[el.getAttribute('id') as string]!);
    }, RENAME);
    const threads = this.document.getMap<Y.Map<unknown>>(THREADS_MAP);
    this.document.transact(() => {
      for (const t of threads.values()) {
        const meta = t instanceof Y.Map ? (t.get('metadata') as { anchor?: string; block?: string } | undefined) : undefined;
        if (meta?.anchor === 'block' && typeof meta.block === 'string' && Object.hasOwn(map, meta.block)) t.set('metadata', { ...meta, block: map[meta.block] });
      }
    }, THREAD_OP);
    console.warn(JSON.stringify({ event: 'ROOM_BLOCKS_RENAMED', page: this.name, blocks: ids.length }));
    return elements.length > 0;
  }

  /**
   * What `view`'s reader sees of the pages `blocks` name (their own content, not their children's):
   * one D1 read, none when they name none. The page itself is seen (the Worker checked it).
   */
  /**
   * The signer of the workspace files `blocks` show (P7-R76, the Task 5 + Task 7 merge): every file
   * object of a block answer is a signed address. None for blocks naming no file; a production host
   * without FILE_URL_SECRET gives no file address (P7-R89): each file object null with its error (P7-R113).
   */
  private async blockFiles(blocks: Block[], origin: string): Promise<{ ok: true; signedFile?: FileSigner } | BlockRefusal> {
    const paths = filePathsIn(blocks);
    if (paths.length === 0) return { ok: true };
    const signedFile = await fileSigner(this.roomEnv, origin, paths);
    return { ok: true, ...(signedFile ? { signedFile } : {}) };
  }

  private async blockContext(blocks: Block[], view: BlockView, parentId: string | null): Promise<BlockCtx | BlockRefusal> {
    const files = await this.blockFiles(blocks, view.origin);
    if (!files.ok) return files;
    const ids = refIdsOf(blocks.map((b) => ({ ...b, children: [] })), view.origin).filter((id) => id !== view.pageId);
    const refs = new Map<string, { title: string; kind: string; has_body: boolean }>();
    if (ids.length > 0) {
      const rows = await visibleTitlesStmt(this.roomEnv.DB, ids, view.uid, { templates: !view.agent }).all<{ id: string; title: string; kind: string; has_body: number }>();
      for (const r of rows.results) refs.set(r.id, { title: r.title, kind: r.kind, has_body: r.has_body === 1 });
    }
    const c = this.clock;
    // The room's own edit is newer than D1's page row while people type.
    const times = c.lastEditAt > view.times.edited_at && c.lastEditBy ? { ...view.times, edited_at: c.lastEditAt, edited_by: c.lastEditBy } : view.times;
    return {
      origin: view.origin, now: Date.now(), tz: view.tz, lang: view.lang === 'en' ? 'en' : 'tr', dataSourceOf: (id) => id,
      visible: (id) => id === view.pageId || refs.has(id), ref: (id) => refs.get(id) ?? null, titleOf: (id) => refs.get(id)?.title,
      pageId: view.pageId, parentId, times, ...(files.signedFile ? { signedFile: files.signedFile } : {}),
    };
  }

  /**
   * GET /v1/blocks/:id/children (Plan 7 Task 5): the children of the page (`parentId` null) or of one
   * of its blocks, from `cursor` on, at most `size`, as Notion's list (JSON text); built from the
   * room's document, not D1's copy. 404 `block_not_found` for a block the page does not hold or that
   * shows no children of its own.
   *
   * The cursor is a block id (P7-R94): `next_cursor` names the first block of the next page (a
   * table's row id for its rows), and each call finds it among the children again, so blocks added
   * or removed before it between two calls neither come back nor get skipped. When that block is
   * gone, the call starts at the position the cursor was issued at (the room keeps what it issued for
   * an hour, `cursors`). A cursor this room never issued is 400 `invalid_request`.
   */
  async blockChildren(parentId: string | null, cursor: string | null, size: number, view: BlockView): Promise<BlockResult> {
    const gone = await this.blockRoom(view);
    if (gone) return gone;
    await this.ensureIndexed();
    let blocks: Block[];
    try {
      blocks = this.currentBlocks();
    } catch (e) {
      this.warnOnce('ROOM_INVALID', errorKind(e));
      return { ok: false, status: 409, code: 'page_content_frozen' };
    }
    let parent: Block | null = null;
    let grand: string | null = null;
    if (parentId !== null) {
      const place = findBlock(blocks, parentId);
      if (!place) return { ok: false, status: 404, code: 'block_not_found' };
      parent = place.block;
      grand = place.parent?.id ?? null;
    }
    const ids = parent === null ? blocks.map((b) => b.id) : parent.type === 'table' ? Array.from({ length: notionChildCount(parent) }, (_, i) => tableRowId(parent!.id, i)) : parent.children.map((b) => b.id);
    const key = parentId ?? '';
    let from = 0;
    if (cursor !== null) {
      from = ids.indexOf(cursor);
      if (from < 0) {
        const issued = this.ctx.storage.sql.exec<{ pos: number }>('SELECT pos FROM cursors WHERE cursor = ? AND parent = ?', cursor, key).toArray()[0];
        if (!issued) return { ok: false, status: 400, code: 'invalid_request' };
        from = Math.min(issued.pos, ids.length);
      }
    }
    const n = Math.min(100, Math.max(1, Math.floor(size)));
    let results: NotionBlock[];
    if (parent === null) {
      const slice = blocks.slice(from, from + n);
      const ctx = await this.blockContext(slice, view, null);
      if ('ok' in ctx) return ctx;
      results = slice.map((b) => toNotionBlock(b, ctx));
    } else {
      const p = parent;
      const slice = p.type === 'table' ? [] : p.children.slice(from, from + n);
      const found = await this.blockContext(p.type === 'table' ? [{ ...p, children: [] }] : slice, view, grand);
      if ('ok' in found) return found;
      // The parent's own nesting depth and its children's (a numbered item's list_format), in one walk of the body.
      const depths = childrenDepths(blocks, [grand, p.id]);
      const ctx = { ...found, depth: depths.get(grand) ?? 0 };
      const shown = toNotionBlock(p, ctx);
      // A block that shows no children of its own (a sub-page or database block is its page).
      if (!shown.has_children || shown.id !== p.id) return { ok: false, status: 404, code: 'block_not_found' };
      const inner = { ...ctx, parentId: p.id, depth: depths.get(p.id) ?? 0 };
      results = p.type === 'table' ? notionChildren(p, ctx).slice(from, from + n) : slice.map((b) => toNotionBlock(b, inner));
    }
    const next = from + n < ids.length ? ids[from + n]! : null;
    if (next !== null) {
      const now = Date.now();
      const sql = this.ctx.storage.sql;
      sql.exec('DELETE FROM cursors WHERE at < ?', now - CURSOR_MS);
      sql.exec('INSERT INTO cursors (cursor, parent, pos, at) VALUES (?, ?, ?, ?) ON CONFLICT (cursor, parent) DO UPDATE SET pos = excluded.pos, at = excluded.at', next, key, from + n, now);
    }
    return { ok: true, text: JSON.stringify({ object: 'list', results, next_cursor: next, has_more: next !== null, type: 'block', block: {} }) };
  }

  /** GET /v1/blocks/:id of a block with children (Plan 7 Task 5): that block as Notion's block object; 404 `block_not_found` otherwise. */
  async blockRead(id: string, view: BlockView): Promise<BlockResult> {
    const gone = await this.blockRoom(view);
    if (gone) return gone;
    await this.ensureIndexed();
    let blocks: Block[];
    try {
      blocks = this.currentBlocks();
    } catch (e) {
      this.warnOnce('ROOM_INVALID', errorKind(e));
      return { ok: false, status: 409, code: 'page_content_frozen' };
    }
    const place = findBlock(blocks, id);
    if (!place) return { ok: false, status: 404, code: 'block_not_found' };
    const ctx = await this.blockContext([place.block], view, place.parent?.id ?? null);
    if ('ok' in ctx) return ctx;
    const block = toNotionBlock(place.block, { ...ctx, depth: childrenDepth(blocks, place.parent?.id ?? null) });
    if (block.id !== id) return { ok: false, status: 404, code: 'block_not_found' };
    return { ok: true, text: JSON.stringify(block) };
  }

  /**
   * PATCH /v1/blocks/:id/children, PATCH and DELETE /v1/blocks/:id (Plan 7 Task 5): `ops` (block-plan.ts)
   * in the room's run queue, as an anchor edit: the refusals `editContent` gives (a frozen room, an
   * agent past the room's budget, P7-R70; `page_content_full`; the D1 copy's answers), the hidden
   * reference rules of block-plan.ts against what `by` sees (one D1 read), then one Yjs transaction
   * with origin `{ uid }` (open editors get it live) and the D1 copy at once, the container index's
   * difference in its batch. The answer is Notion's: the appended blocks as a list, or the updated or
   * deleted block (`in_trash` for a delete). The caller uses a plain stub; the room names itself.
   */
  async blockOps(ops: BlockOp[], by: { id: string; connection?: string; agent?: boolean }, view: BlockView): Promise<BlockResult> {
    const gone = await this.blockRoom(view);
    if (gone) return gone;
    const run = this.running.then(() => this.blockOpsNow(ops, by, view));
    this.running = run.catch(() => {});
    return run;
  }

  private async blockOpsNow(ops: BlockOp[], by: { id: string; connection?: string; agent?: boolean }, view: BlockView): Promise<BlockResult> {
    if (this.purged) return { ok: false, status: 404, code: 'block_not_found' };
    if (this.clock.seedRejected) return { ok: false, status: 409, code: 'page_content_frozen' };
    const busy = by.agent ? this.agentBusy() : null;
    if (busy !== null) return { ok: false, status: 429, code: 'room_busy', params: { seconds: busy }, retryAfter: busy };
    const started = this.budgetNow();
    const meter = { from: performance.now(), ms: 0 };
    try {
      return await this.blockOpsPlanned(ops, by, view, meter);
    } finally {
      if (by.agent) this.chargeAgent(started, meter.ms, ops);
    }
  }

  private async blockOpsPlanned(ops: BlockOp[], by: { id: string; connection?: string }, view: BlockView, meter: { from: number; ms: number }): Promise<BlockResult> {
    const lap = () => {
      const t = performance.now();
      meter.ms += t - meter.from;
      meter.from = t;
    };
    let current: Block[];
    try {
      current = this.currentBlocks();
    } catch (e) {
      this.warnOnce('ROOM_INVALID', errorKind(e));
      return { ok: false, status: 409, code: 'page_content_frozen' };
    }
    const read = this.updates;
    // 1. What the writer sees of the pages the touched blocks and the new ones name: one D1 read.
    const named: Block[] = [];
    for (const op of ops) {
      if (op.op === 'append') named.push(...op.blocks);
      else {
        const place = findBlock(current, op.id);
        if (place) named.push(op.op === 'update' ? { ...place.block, children: [] } : place.block);
        if (op.op === 'update' && op.block.content) named.push({ id: '', type: 'paragraph', props: {}, content: op.block.content, children: [] });
      }
    }
    const ids = refIdsOf(named, view.origin).filter((id) => id !== view.pageId);
    // An `after` naming a sub-page or database by its page's id counts only when the writer sees that page (Task 9c review round 2).
    for (const op of ops) if (op.op === 'append' && op.after && op.after !== view.pageId && !ids.includes(op.after)) ids.push(op.after);
    const refs = new Map<string, { title: string; kind: string; has_body: boolean }>();
    lap();
    if (ids.length > 0) {
      try {
        // An agent sees no template content (P7-R68): it is a missing page.
        const rows = await visibleTitlesStmt(this.roomEnv.DB, ids, view.uid, { templates: !view.agent }).all<{ id: string; title: string; kind: string; has_body: number }>();
        for (const r of rows.results) refs.set(r.id, { title: r.title, kind: r.kind, has_body: r.has_body === 1 });
      } catch (e) {
        this.warnOnce('ROOM_EDIT_VIEW_FAILED', errorKind(e));
        return { ok: false, status: 503, code: 'content_save_retry' };
      }
    }
    meter.from = performance.now();
    if (this.purged) return { ok: false, status: 404, code: 'block_not_found' };
    // 2. From here nothing awaits until the transaction: the document as it is now.
    if (this.updates !== read) {
      try {
        current = this.currentBlocks();
      } catch (e) {
        this.warnOnce('ROOM_INVALID', errorKind(e));
        return { ok: false, status: 409, code: 'page_content_frozen' };
      }
    }
    // A page named only after the read reads as hidden: fail closed.
    const refView: RefView = { visible: (id) => id === view.pageId || refs.has(id), origin: view.origin, lang: view.lang === 'en' ? 'en' : 'tr' };
    const plan = planBlockOps(current, ops, refView);
    lap();
    if (!plan.ok) return plan;
    // The answer's file objects are signed (P7-R76); a host that cannot sign answers them null with
    // their error, after the write (P7-R113).
    const touched = plan.touched.flatMap((t) => t.blocks);
    // 3. One transaction, then D1 at once. The writer with its connection: a token's mentions use
    // that connection's notification budget (P7-C1).
    const origin = { uid: by.id, ...(by.connection ? { via: by.connection } : {}) };
    const undo = new Y.UndoManager(this.document.getXmlFragment(FRAGMENT), { trackedOrigins: new Set([origin]), captureTimeout: 0 });
    try {
      applyBlockOps(this.document, plan.ops, origin);
      lap();
      const mark = this.updates;
      const editedAt = this.clock.lastEditAt;
      const { copy } = await this.runDueNow(Date.now(), { force: true });
      if (copy === 'retrying') return { ok: false, status: 503, code: 'content_save_retry' };
      if (copy === 'refused') {
        if (this.updates === mark) undo.undo();
        return { ok: false, status: 413, code: 'page_content_full' };
      }
      if (copy === 'none' && (this.clock.oversize || this.copiedUpdates < mark)) return { ok: false, status: 503, code: 'content_save_retry' };
      const files = await this.blockFiles(touched, view.origin);
      if (!files.ok) return files;
      const ctx: BlockCtx = {
        origin: view.origin, now: Date.now(), tz: view.tz, lang: refView.lang, dataSourceOf: (id) => id, visible: refView.visible, ref: (id) => refs.get(id) ?? null,
        pageId: view.pageId, times: { ...view.times, edited_at: Math.max(view.times.edited_at, editedAt), edited_by: by.id },
        ...(files.signedFile ? { signedFile: files.signedFile } : {}),
      };
      // The touched blocks' nesting depth (list_format), in the body as the plan wrote it: one walk for every parent touched.
      const depths = childrenDepths(plan.result, plan.touched.map((t) => t.parent ?? null));
      const objects = plan.touched.flatMap((t) => t.blocks.map((b) => {
        const o = toNotionBlock(b, { ...ctx, parentId: t.parent, depth: depths.get(t.parent ?? null) ?? 0 });
        return t.op === 'delete' ? { ...o, archived: true, in_trash: true } : o;
      }));
      if (ops.length === 1 && ops[0]!.op !== 'append') return { ok: true, text: JSON.stringify(objects[0]) };
      return { ok: true, text: JSON.stringify({ object: 'list', results: objects, next_cursor: null, has_more: false, type: 'block', block: {} }) };
    } finally {
      undo.destroy();
    }
  }

  /**
   * A comment-thread write (REST /api/pages/:id/threads…, Plan 6 Task 3; comments/thread-ops.ts):
   * in the room's write queue, D1 first, then one Yjs transaction on `threads` that the normal
   * update path broadcasts; the room's state is stored at once (D1 already holds the write). The
   * Worker checked the caller's level on the live page (`by.level`). Like `writeContent`, the
   * caller uses a plain stub and the room names itself from `pageId`.
   */
  async threadOp(op: ThreadOp | ThreadImportOp, by: ThreadActor, pageId: string): Promise<ThreadOpResult | ThreadImportResult> {
    const own = this.ctx.id.name;
    if (typeof pageId !== 'string' || (own !== undefined && own !== pageId)) return { ok: false, status: 404, code: 'page_not_found' };
    await this.setName(pageId);
    const run = this.running.then(async (): Promise<ThreadOpResult | ThreadImportResult> => {
      if (this.purged) return { ok: false, status: 404, code: 'page_not_found' };
      const room = {
        doc: this.document,
        db: this.guardedDb(),
        pageId: this.name,
        apply: (fn: () => void) => {
          this.document.transact(fn, THREAD_OP);
          if (this.localDirty) this.saveLocal();
        },
      };
      // Mode `import` (Plan 8 Task 4): the Notion import's threads of this page, from the Workspace DO.
      return op.op === 'import' ? runThreadImport(room, op, by) : runThreadOp(room, op, by);
    });
    this.running = run.catch(() => {});
    return run;
  }

  /**
   * The Notion import's body of this page (Plan 8 Task 4, F37, F42): the import key is the page's
   * only writer while its run is open, so neither the page lock nor the `import_run` lock applies.
   * The room seeds from D1 when cold (onLoad), then, in its run queue:
   * 1. the blocks are checked as `writeContent` checks them (`invalid_content`, `content_too_large`);
   * 2. D1 first: one batch writes the page's copy (`flushStatements`, its edit time and author the
   *    record's: Notion's) and its links (`page_links`, no notification); a failure answers
   *    `content_save_retry` and the document is untouched;
   * 3. one Yjs transaction replaces the body (`writeBlocks` mode `replace`; the `threads` map is
   *    another root and stays), which open editors get as an update. It is no content edit: no D1 copy
   *    is due after it and no version snapshot is scheduled (F42). The room's state is stored at once.
   * `opts.pageId`: the room's name (the caller uses a plain stub, as for `writeContent`); `opts.run`:
   * the open import run the page belongs to (nothing is written otherwise: `import_closed`, P8-R92 F5);
   * `opts.item`: the record's `import_items` key, marked room-pending with the copy (P8-R92 F1).
   */
  async importContent(blocks: Block[], by: { id: string }, opts: { pageId: string; editedAt?: number; run: string; item?: string }): Promise<ImportContentResult> {
    const own = this.ctx.id.name;
    if (typeof opts?.pageId !== 'string' || (own !== undefined && own !== opts.pageId)) return { ok: false, code: 'page_not_found' };
    await this.setName(opts.pageId);
    const run = this.running.then(async (): Promise<ImportContentResult> => {
      if (this.purged) return { ok: false, code: 'page_not_found' };
      if (typeof opts.run !== 'string' || opts.run === '') return { ok: false, code: 'import_closed' };
      if (this.clock.seedRejected) return { ok: false, code: 'page_content_frozen' };
      // Page references by id only (P5b-R45): the D1 copy written here holds what the document holds.
      const parsed = Array.isArray(blocks) ? stripRefTitles(parseBlocks(blocks)) : null;
      if (parsed === null || structureProblem(parsed) !== null) return { ok: false, code: 'invalid_content' };
      // What the document will hold: an empty body is one empty paragraph (writeBlocks), so D1 gets the same.
      const list = parsed.length > 0 ? parsed : (parseBlocks([{ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [], children: [] }]) ?? []);
      const at = typeof opts.editedAt === 'number' && Number.isSafeInteger(opts.editedAt) && opts.editedAt >= 0 ? opts.editedAt : Date.now();
      const db = this.roomEnv.DB;
      // The copy lands only while the page is the open run's (P8-R92 F5): after close nothing is written.
      const copy = flushStatements(db, this.name, list, { ...this.clock, lastEditAt: at, lastEditBy: by.id }, { run: opts.run });
      if (copy.length === 0) return { ok: false, code: 'content_too_large' };
      const refs = blockRefs(list, this.name);
      const pages = [...refs.pages].sort();
      // The record's item is room-pending until the DO stores its hash (P8-R92 F1): if this room fails
      // after its D1 write, the resend brings the body here again instead of reading D1 as done.
      const mark = typeof opts.item === 'string'
        ? [db.prepare(`UPDATE import_items SET hash = ?3 WHERE source_id = ?1 AND run_id = ?2 AND EXISTS (SELECT 1 FROM pages WHERE id = ?4 AND import_run = ?2)
            AND EXISTS (SELECT 1 FROM import_runs WHERE id = ?2 AND state = 'open')`).bind(opts.item, opts.run, ROOM_PENDING, this.name)]
        : [];
      // Plan 7's block index (P8-R93): the body's containers are this page's (the DO gave fresh ids to
      // those another page owned), the ones that went leave; while the page is the open run's.
      const containers = containerIds(list);
      const ownRun = `EXISTS (SELECT 1 FROM pages WHERE id = ?1 AND import_run = ?3) AND EXISTS (SELECT 1 FROM import_runs WHERE id = ?3 AND state = 'open')`;
      const indexes = [
        db.prepare(`DELETE FROM block_index WHERE page_id = ?1 AND block_id NOT IN (SELECT value FROM json_each(?2)) AND ${ownRun}`).bind(this.name, JSON.stringify(containers), opts.run),
        ...(containers.length
          ? [db.prepare(`INSERT INTO block_index (block_id, page_id) SELECT value, ?1 FROM json_each(?2) WHERE ${ownRun} ON CONFLICT (block_id) DO NOTHING`).bind(this.name, JSON.stringify(containers), opts.run)]
          : []),
      ];
      let written: D1Result[];
      try {
        written = await this.roomBatch([...copy, ...importLinkStatements(db, this.name, pages, opts.run), ...mark, ...indexes]);
      } catch (e) {
        this.warnOnce('ROOM_IMPORT_COPY_FAILED', errorKind(e));
        return { ok: false, code: TOO_BIG.test(e instanceof Error ? e.message : '') ? 'content_too_large' : 'content_save_retry' };
      }
      // The page's UPDATE is the copy's last statement (its first refuses the batch during maintenance).
      if ((written[copy.length - 1]?.meta.changes ?? 0) === 0) {
        const state = await db.prepare(`SELECT (SELECT state FROM import_runs WHERE id = ?1) AS state, (SELECT import_run FROM pages WHERE id = ?2) AS run`)
          .bind(opts.run, this.name).first<{ state: string | null; run: string | null }>();
        return { ok: false, code: state?.state !== 'open' || state?.run !== opts.run ? 'import_closed' : 'page_not_found' };
      }
      // A resend after this room already took the body (its item hash was not stored) changes nothing here.
      let same = false;
      try {
        same = JSON.stringify(readBlocks(this.document)) === JSON.stringify(list);
      } catch {
        same = false;
      }
      if (!same) {
        try {
          this.importWrite(list);
        } catch (e) {
          // D1 holds the body, this room does not: the record's item stays room-pending and the resend comes here again (P8-R92 F1).
          this.warnOnce('ROOM_IMPORT_WRITE_FAILED', errorKind(e));
          return { ok: false, code: 'content_save_retry' };
        }
      }
      const c = this.clock;
      if (at >= c.lastEditAt) {
        c.lastEditAt = at;
        c.lastEditBy = by.id;
      }
      // The body's links and mentions are what D1 now holds: the next copy notifies none of them.
      this.saveRefs({ pages, users: refs.users.map((u) => `${u.block}:${u.user}`) });
      this.saveIndex(containers);
      this.saveLocal();
      return { ok: true, rows_written: written.reduce((n, r) => n + (r.meta.rows_written ?? 0), 0) };
    });
    this.running = run.catch(() => {});
    return run;
  }

  /** The import's Yjs write of a body (one transaction, origin IMPORT); a test seam for a room that fails after its D1 write. */
  importWrite(list: Block[]): void {
    writeBlocks(this.document, list, 'replace', IMPORT);
  }

  /**
   * Restores version `vid` of this page (POST /api/pages/:id/history/:vid/restore; the Worker
   * checked the content-write level). In the room's run queue, so no alarm or close run lands
   * between the steps:
   * 1. edits not in a version yet are snapshotted first, so the state before the restore stays in
   *    history (if that D1 write fails, nothing is restored: `content_save_retry`);
   * 2. the version's fragment replaces the live one (`copyFragment`) in one Yjs transaction with
   *    origin `{ uid: actor }`: connected editors get it as an update, and their own edits made
   *    meanwhile merge on top as with any concurrent edit;
   * 3. a `restore` history row with `restored_from = vid` keeps the restored state (it is that
   *    state's version, so no auto snapshot of it follows); if it cannot be written the restore
   *    is undone (unless someone typed meanwhile) and refused;
   * 4. D1 is copied at once, like a REST content write (content_edited_at, no `changes` row, no
   *    `bumpSeq`): `content_save_retry` / `page_content_full` as `writeContent` answers them.
   * A frozen room (D1 content it could not read) is the one place where writing is allowed:
   * the restored version is readable, so the room thaws, its writers are told `writable` and,
   * once the copy lands, everyone `fits`. A refusal is `{ ok: false, code }`.
   * Old versions can name files of a page purged since; those blocks then show missing files.
   */
  async restore(vid: string, actor: string): Promise<RestoreResult> {
    const run = this.running.then(() => this.restoreNow(vid, actor));
    this.running = run.catch(() => {});
    try {
      return { ok: true, ...(await run) };
    } catch (e) {
      if (e instanceof Refused) return { ok: false, code: e.code };
      throw e;
    }
  }

  private async restoreNow(vid: string, actor: string): Promise<{ editedAt: number; state: { client: number; clock: number } | null }> {
    if (this.purged) refuse('page_not_found');
    const db = this.roomEnv.DB;
    const row = await db.prepare('SELECT snapshot, at FROM history WHERE id = ?1 AND page_id = ?2').bind(vid, this.name)
      .first<{ snapshot: ArrayBuffer | number[]; at: number }>();
    if (!row) refuse('version_not_found');
    const old = new Y.Doc();
    try {
      Y.applyUpdate(old, await gunzip(blobBytes(row!.snapshot)));
      if (!copyFits(readBlocks(old))) refuse('page_content_full');
    } catch (e) {
      old.destroy();
      if (e instanceof Refused) throw e;
      this.warnOnce('ROOM_VERSION_INVALID', errorKind(e));
      refuse('version_not_found');
    }
    if (this.localDirty) this.saveLocal();
    const c = this.clock;
    // 1. The current state as a version, when no version may hold it yet; the content is touched
    //    only after that row is written (else the restore is refused and nothing changed).
    let keptAt = 0;
    try {
      keptAt = await this.keepCurrent();
    } catch (e) {
      old.destroy();
      throw e;
    }
    // 2. The version's content, as one transaction of the actor, in the same tick as the check
    //    that nothing arrived since the row of step 1 was written.
    const origin = { uid: actor };
    // What the page held, to put back if the restore row cannot be written. Not a Y.UndoManager:
    // it would keep the replaced content from Yjs garbage collection, so the restored state (and
    // its row) would still carry it, over the cap for a room that was too large.
    const before = Y.encodeStateAsUpdate(this.document);
    const frozen = c.seedRejected;
    const clockBefore = Y.getState(this.document.store, this.document.clientID);
    // The restored marks follow the threads as they are now, in the same transaction (N5).
    this.document.transact(() => {
      copyFragment(old, this.document, origin);
      reconcileMarks(this.document);
    }, origin);
    old.destroy();
    const mark = this.updates;
    const editedAt = c.lastEditAt;
    // Which Yjs items prove the restore reached a client: the ones this transaction inserted.
    // None (a version without top-level nodes): null, and the client cannot confirm it early.
    const clockAfter = Y.getState(this.document.store, this.document.clientID);
    const state = clockAfter > clockBefore ? { client: this.document.clientID, clock: clockAfter } : null;
    // 3. The restore row: the restored state's version, after the one kept in step 1.
    const gz = await gzip(this.bodyState());
    let written = false;
    if (gz.byteLength <= MAX_CONTENT_JSON_BYTES) {
      try {
        const res = await this.roomRun(db.prepare(
          `INSERT INTO history (id, page_id, at, actors, kind, restored_from, restored_from_at, snapshot, bytes)
           SELECT ?1, ?2, ?3, ?4, 'restore', ?5, ?6, ?7, ?8 WHERE EXISTS (SELECT 1 FROM pages WHERE id = ?2)`,
        ).bind(crypto.randomUUID(), this.name, Math.max(Date.now(), keptAt + 1), JSON.stringify([actor]), vid, row!.at, gz, gz.byteLength));
        written = (res.meta.changes ?? 0) > 0;
        if (!written) refuse('page_not_found');
      } catch (e) {
        if (e instanceof Refused) throw e;
        this.warnOnce('ROOM_RESTORE_ROW_FAILED', errorKind(e));
      }
    }
    if (!written && this.updates === mark) {
      // Nobody typed into the restored content: put the page back as it was (its state is in
      // the version of step 1) and refuse.
      const back = new Y.Doc();
      Y.applyUpdate(back, before);
      this.document.transact(() => {
        copyFragment(back, this.document, origin);
        reconcileMarks(this.document);
      }, origin);
      back.destroy();
      this.saveLocal();
      refuse(gz.byteLength > MAX_CONTENT_JSON_BYTES ? 'page_content_full' : 'restore_unsaved');
    }
    // Someone already typed into it: the restore stays (an undo would take their typing along);
    // without its row, the next auto snapshot keeps the restored state. With the row, it holds
    // this state; edits that arrived while it was written still wait for a version.
    if (written && this.updates === mark) {
      c.snapFirstAt = null;
      c.snapActors = [];
      c.snapLost = false;
    }
    if (frozen) {
      c.seedRejected = false;
      this.thaw();
    }
    // 4. D1 at once. The restored text's mentions are old: they notify nobody (its links are written).
    const { copy } = await this.runDueNow(Date.now(), { force: true, quiet: true });
    if (copy === 'retrying') refuse('content_save_retry');
    if (copy === 'refused') refuse('page_content_full');
    return { editedAt, state };
  }

  /**
   * Restore step 1: when the current state may be in no version (edits since the last snapshot,
   * or a snapshot that was given up), it is written as an `auto` row and the time of that row is
   * returned (0: nothing to keep). Edits that arrive while the row is written are taken into the
   * same row (rewritten, so retries add no versions), up to RESTORE_SAVE_TRIES times
   * (`restore_busy`). A failed D1 write refuses (`restore_unsaved`), the snapshot clock then left
   * as it was for the alarm; a page deleted meanwhile refuses `page_not_found`. A state too large
   * for any row (over the cap, which is also what usually set `snapLost`) cannot be kept at all:
   * the restore goes on without it and logs `ROOM_RESTORE_UNKEPT` (spec §4).
   */
  private async keepCurrent(): Promise<number> {
    const c = this.clock;
    const db = this.roomEnv.DB;
    let id: string | null = null;
    let at = 0;
    for (let tries = 0; c.snapFirstAt !== null || c.snapLost; tries++) {
      if (tries === RESTORE_SAVE_TRIES) refuse('restore_busy');
      const mark = this.updates;
      const actors = [...c.snapActors];
      const gz = await gzip(this.bodyState());
      if (gz.byteLength > MAX_CONTENT_JSON_BYTES) {
        // This state could never be stored in D1 (no version can hold it), and a restore is how
        // such a room gets back under the cap: it goes on without the version before it.
        console.warn('ROOM_RESTORE_UNKEPT', this.name, gz.byteLength);
        return at;
      }
      at = Math.max(Date.now(), at + 1);
      try {
        if (id === null) {
          id = crypto.randomUUID();
          const res = await this.roomRun(db.prepare(
            `INSERT INTO history (id, page_id, at, actors, kind, restored_from, snapshot, bytes)
             SELECT ?1, ?2, ?3, ?4, 'auto', NULL, ?5, ?6 WHERE EXISTS (SELECT 1 FROM pages WHERE id = ?2)`,
          ).bind(id, this.name, at, JSON.stringify(actors), gz, gz.byteLength));
          // The page was deleted for good meanwhile: nothing to keep, nothing to restore.
          if ((res.meta.changes ?? 0) === 0) refuse('page_not_found');
        } else {
          await this.roomRun(db.prepare('UPDATE history SET at = ?2, actors = ?3, snapshot = ?4, bytes = ?5 WHERE id = ?1')
            .bind(id, at, JSON.stringify(actors), gz, gz.byteLength));
        }
      } catch (e) {
        if (e instanceof Refused) throw e;
        this.warnOnce('ROOM_RESTORE_KEEP_FAILED', errorKind(e));
        refuse('restore_unsaved');
      }
      // Written: the row holds the state as it was at `mark`.
      if (this.updates === mark) {
        c.snapFirstAt = null;
        c.snapActors = [];
        c.snapFailures = 0;
        c.snapLost = false;
        this.saveClock();
      }
    }
    return at;
  }

  /**
   * A restore ended the frozen state: every open writer is told `writable` and asked to sync
   * again (the room dropped its updates while frozen, which leaves a gap in its Yjs clock).
   * Connections under recheck are told when it passes.
   */
  private thaw(): void {
    for (const c of this.everyone()) {
      if (c.readyState !== OPEN) continue;
      if (this.held.has(c.id)) {
        this.heldThaw.add(c.id);
        continue;
      }
      if (!identityOf(c)?.write) continue;
      this.sendCustomMessage(c, JSON.stringify({ type: 'writable' }));
      sendQuietly(c, syncStep1(this.document));
    }
  }

  /**
   * The page's cover, lock or view options changed (PATCH /api/pages/:id, MCP update-page):
   * every open editor gets them as one `meta` message and applies them without a reload. Only
   * the known fields go out (the comment options too, F39). The room keeps the newest (by `at`,
   * the write's time; one DO row) and sends it to every client that connects later; an older one arriving late (two
   * PATCHes' waitUntil calls reordered) is dropped. The lock is not enforced here (Notion's
   * lock is no security control); write rights stay those of the identity.
   */
  pageMeta(meta: PageMeta & { at?: number }): void {
    const at = typeof meta.at === 'number' && Number.isFinite(meta.at) ? meta.at : Date.now();
    const stored = this.storedMeta();
    if (stored && stored.at > at) return;
    const message = JSON.stringify({
      type: 'meta',
      cover: typeof meta.cover === 'string' ? meta.cover : null,
      locked: meta.locked === true,
      font: meta.font === 'serif' || meta.font === 'mono' ? meta.font : 'default',
      small_text: meta.small_text === true,
      full_width: meta.full_width === true,
      comments_top: meta.comments_top === 'off' ? 'off' : 'show',
      comments_inline: meta.comments_inline === 'minimal' ? 'minimal' : 'margin',
      backlinks: meta.backlinks === 'expanded' || meta.backlinks === 'off' ? meta.backlinks : 'popover',
    });
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO page_meta (id, at, json) VALUES (1, ?, ?)', at, message);
    this.broadcastCustomMessage(message);
    for (const id of this.held.keys()) this.heldMeta.set(id, message); // told once their recheck passes
  }

  private storedMeta(): { at: number; json: string } | null {
    return this.ctx.storage.sql.exec<{ at: number; json: string }>('SELECT at, json FROM page_meta WHERE id = 1').toArray()[0] ?? null;
  }

  private warnOnce(code: string, detail?: string): void {
    if (this.warned.has(code)) return;
    this.warned.add(code);
    if (detail === undefined) console.warn(code, this.name);
    else console.warn(code, this.name, detail);
  }

  /**
   * The page was deleted for good: empty the room's storage and stop writing it.
   *
   * `reset` (a database restore re-creates the row, P4-R18, P4-R73 C1): the room must come back
   * clean and writable before the row exists again. Its storage is emptied either way; then
   * - an instance that loaded (it holds the old document in memory) ends itself (`ctx.abort`, after
   *   the empty storage is durable), so its next use starts afresh and seeds from the row's empty
   *   D1 body. The call then fails with ROOM_RESET, which means done; workerd logs that abort as an
   *   "uncaught exception … outputGateBroken" line: expected, not an error.
   * - an instance that never loaded (woken by this call, or by the cron's earlier purge, which also
   *   uses a plain stub) holds nothing: it stops being purged, so its first real use loads and
   *   seeds normally and its saves, copies and content writes work again.
   * (A timer would answer cleanly but runs only when the next request wakes the object: that
   * request would be the one aborted.)
   */
  async purge(opts: { reset?: boolean; stale?: boolean } = {}): Promise<void> {
    this.purged = true;
    for (const c of this.everyone()) {
      try {
        // `stale` (the owner's room reset, P8-R101): the page lives on; its clients drop their copy and reload (4410).
        if (opts.stale) c.close(4410, 'stale');
        else c.close(4404, 'page_deleted');
      } catch {
        // already closing
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // The room no longer holds anything D1 lacks (a reset reseeds, a purged page has no copy to wait for).
    // Unguarded on purpose: deleting this one row is right under any epoch.
    try {
      await this.roomEnv.DB.batch([this.roomEnv.DB.prepare('DELETE FROM room_d1_lag WHERE page_id = ?1').bind(this.name)]);
    } catch (e) {
      this.warnOnce('ROOM_LAG_DROP_FAILED', errorKind(e));
    }
    if (!opts.reset) return;
    await this.ctx.storage.sync();
    if (this.loaded) this.ctx.abort(ROOM_RESET);
    this.purged = false;
  }

  /**
   * The room's stored Yjs state, as it is in the DO's storage (`ydoc` chunks in order), for the nightly
   * backup of a page whose D1 copy lags (Plan 9 Task 2, P9-R52, F30/F48). It never resets, seeds or
   * checks the epoch: a plain stub calls it without loading the room, and a room that is stale is served
   * all the same (the backup keeps what exists). A loaded room saves its unsaved changes first. An empty
   * room gives 0 bytes.
   */
  async exportState(): Promise<ReadableStream<Uint8Array>> {
    const sql = this.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS ydoc (i INTEGER PRIMARY KEY, data BLOB NOT NULL)');
    if (this.loaded && this.localDirty && !this.purged) this.saveLocal();
    const chunks = sql.exec<{ data: ArrayBuffer }>('SELECT data FROM ydoc ORDER BY i').toArray();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(new Uint8Array(c.data));
        controller.close();
      },
    });
  }

  /**
   * Restores a room's state from `exportState`'s bytes (Plan 9 Task 6's restore of lagging pages), only into
   * a room that holds nothing: no stored state and not loaded in this instance (a room that was seeded or
   * edited answers `room_not_empty`; the restore resets rooms first). Its derived storage (`refs`,
   * `containers`, `placements`, `cursors`) is cleared, so the next copy writes baselines (P9-R65), and
   * the clock is dirty at the current rooms epoch, so the next run copies the document to D1 or records the lag.
   * The flush is armed at once (P9-R87): an alarm for that run, and a `room_d1_lag` row (`retrying`, written
   * unguarded like `purge`'s delete, since the restored D1 holds none: the table is not backed up), so the room
   * is in every later nightly until its copy lands, even if nobody opens the page. Under RESTORE_MODE the alarm's
   * copy waits (roomBatch) and retries until the restore is over.
   * `size` must equal the body's length; the bytes must apply as a Yjs update and stay within the room's cap.
   */
  async importState(body: ReadableStream<Uint8Array>, size: number): Promise<{ ok: true } | { ok: false; code: 'room_not_empty' }> {
    const sql = this.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS ydoc (i INTEGER PRIMARY KEY, data BLOB NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS clock (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)');
    if (this.loaded || this.purged || sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM ydoc').one().n > 0) return { ok: false, code: 'room_not_empty' };
    if (!Number.isSafeInteger(size) || size < 0 || size > this.maxDocBytes) throw new RangeError('state_size');
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    if (bytes.byteLength !== size) throw new RangeError('state_size');
    // It must be a Yjs update (a clean exception otherwise, before anything is stored).
    const probe = new Y.Doc();
    try {
      Y.applyUpdate(probe, bytes);
    } finally {
      probe.destroy();
    }
    let epoch: string | null = null;
    try {
      epoch = (await this.roomEnv.DB.prepare(`SELECT value FROM meta WHERE key = 'rooms_epoch'`).first<string>('value')) ?? '0';
    } catch (e) {
      this.warnOnce('ROOM_EPOCH_UNREADABLE', errorKind(e));
    }
    const now = Date.now();
    // `flushedAt` now: the copy is due one flush interval later (the alarm below), not the moment the room wakes.
    const clock: RoomClock = { ...newClock(), d1Dirty: true, lastEditAt: now, flushedAt: now, roomsEpoch: epoch };
    const n = Math.max(1, Math.ceil(bytes.byteLength / CHUNK));
    this.ctx.storage.transactionSync(() => {
      // Their rows are what the last landed copy of the replaced life knew; onLoad creates the tables when they are not there yet.
      for (const t of ['refs', 'containers', 'placements', 'cursors']) {
        if (sql.exec('SELECT 1 FROM sqlite_schema WHERE type = \'table\' AND name = ?', t).toArray().length > 0) sql.exec(`DELETE FROM ${t}`);
      }
      for (let i = 0; i < n; i++) sql.exec('INSERT INTO ydoc (i, data) VALUES (?, ?)', i, bytes.slice(i * CHUNK, (i + 1) * CHUNK).buffer);
      sql.exec('INSERT INTO clock (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json', JSON.stringify(clock));
    });
    // The room's content is newer than D1's row until its copy lands: the next nightly takes its state. A failed
    // write leaves `lag` unset, so the room's own copy failures record it later.
    try {
      await this.roomEnv.DB.batch([
        this.roomEnv.DB.prepare('INSERT INTO room_d1_lag (page_id, since, reason) VALUES (?1, ?2, ?3) ON CONFLICT (page_id) DO UPDATE SET since = excluded.since, reason = excluded.reason').bind(this.name, now, 'retrying'),
      ]);
      sql.exec('UPDATE clock SET json = ? WHERE id = 1', JSON.stringify({ ...clock, lag: 'retrying' }));
    } catch (e) {
      this.warnOnce('ROOM_LAG_NOTE_FAILED', errorKind(e));
    }
    await this.ctx.storage.setAlarm(nextAlarm(clock, now, this.timing) ?? now);
    return { ok: true };
  }

  /**
   * Version `vid` of page `pageId` as markdown for reader `uid` (MCP get-version, Plan 7 Task 7):
   * a reference to a page they cannot see says only "Erişilemeyen sayfa" / "Inaccessible page"
   * (`lang`), with no id, title or address (exportBlocks, Plan 6 F1); pages and files they see are
   * absolute addresses on `origin`. Read in this object (the Yjs decode of a large version would not
   * fit a Worker's 10 ms); it uses neither the room's document nor its name, so a plain stub
   * (`roomStub`) calls it without loading the room. Two D1 calls (the version, the visible ids).
   */
  async versionMarkdown(pageId: string, vid: string, uid: string, origin: string, lang: 'tr' | 'en'): Promise<{ ok: true; markdown: string; at: number } | { ok: false; code: 'version_not_found' }> {
    const db = this.roomEnv.DB;
    const row = await db.prepare(`SELECT snapshot, at FROM history WHERE id = ?1 AND page_id = ?2 AND format = 'yjs'`).bind(vid, pageId)
      .first<{ snapshot: ArrayBuffer | number[]; at: number }>();
    if (!row) return { ok: false, code: 'version_not_found' };
    const old = new Y.Doc();
    let blocks: Block[];
    try {
      Y.applyUpdate(old, await gunzip(blobBytes(row.snapshot)));
      blocks = readBlocks(old);
    } catch (e) {
      this.warnOnce('ROOM_VERSION_INVALID', errorKind(e));
      return { ok: false, code: 'version_not_found' };
    } finally {
      old.destroy();
    }
    const ids = refIds(blocks);
    let seen = new Set<string>();
    let titles: Record<string, string> = {};
    if (ids.length > 0) {
      const r = await db.prepare(VISIBLE_SQL).bind(JSON.stringify(ids), uid).first<{ j: string }>();
      const v = JSON.parse(r?.j ?? '{"visible":[]}') as { visible: string[]; titles?: Record<string, string> };
      seen = new Set(v.visible);
      titles = v.titles ?? {};
    }
    // The version names pages by id only (P5b-R45; an older one's titles are gone with readBlocks): the reader's titles.
    const shown = exportBlocks(fillRefTitles(blocks, (id) => (Object.hasOwn(titles, id) ? titles[id] : undefined)), {
      origin, visible: (id) => seen.has(id), pagePath: () => null, databasePath: () => null, filePath: () => null, inaccessible: INACCESSIBLE_PAGE[lang],
    });
    return { ok: true, markdown: blocksToMarkdown(shown), at: row.at };
  }

  /**
   * Version `vid` of page `pageId` as the web's history preview reads it (GET
   * /api/pages/:id/history/:vid) for reader `uid`: the version's body as a Yjs update, its page
   * references by id only (P5b-R45: a version stored before the rule loses its titles here), and
   * every reference to a page the reader cannot see (a sub-page, page link, database, mention, link
   * or file of one) a placeholder with no id: hidden == missing, as the live editor draws a page it
   * cannot open. A version with neither comes back as its stored gzip bytes (`gzip`). Read in this
   * object, as versionMarkdown (the Yjs decode); two D1 calls at most (the version, the visible ids).
   */
  async versionSnapshot(pageId: string, vid: string, uid: string, origin: string): Promise<{ ok: true; bytes: Uint8Array; gzip: boolean } | { ok: false; code: 'version_not_found' }> {
    const db = this.roomEnv.DB;
    const row = await db.prepare(`SELECT snapshot FROM history WHERE id = ?1 AND page_id = ?2 AND format = 'yjs'`).bind(vid, pageId)
      .first<{ snapshot: ArrayBuffer | number[] }>();
    if (!row) return { ok: false, code: 'version_not_found' };
    const stored = blobBytes(row.snapshot);
    const old = new Y.Doc();
    let blocks: Block[];
    let titled = 0;
    try {
      Y.applyUpdate(old, await gunzip(stored));
      old.transact(() => (titled = stripDocTitles(old)));
      blocks = readBlocks(old);
    } catch (e) {
      this.warnOnce('ROOM_VERSION_INVALID', errorKind(e));
      return { ok: false, code: 'version_not_found' };
    } finally {
      old.destroy();
    }
    const ids = refIdsOf(blocks, origin);
    let seen = new Set<string>();
    if (ids.length > 0) {
      const r = await db.prepare(VISIBLE_SQL).bind(JSON.stringify(ids), uid).first<{ j: string }>();
      seen = new Set((JSON.parse(r?.j ?? '{"visible":[]}') as { visible: string[] }).visible);
    }
    const hidden = ids.some((id) => !seen.has(id));
    if (titled === 0 && !hidden) return { ok: true, bytes: stored, gzip: true };
    const shown = hidden ? placeholdersWithoutIds(maskBlocks(blocks, { visible: (id) => seen.has(id), origin, lang: 'tr' })) : blocks;
    const out = new Y.Doc();
    try {
      writeBlocks(out, shown, 'replace');
      return { ok: true, bytes: Y.encodeStateAsUpdate(out), gzip: false };
    } finally {
      out.destroy();
    }
  }
}

/** The error a reset room's purge call answers with once its storage is empty (PageRoom.purge `reset`). */
export const ROOM_RESET = 'ROOM_RESET_DONE';

/** The page's room as a plain stub: one call per RPC; only methods that name the room themselves (`writeContent`) may be called on it. */
export function roomStub(env: Env, pageId: string): DurableObjectStub<PageRoom> {
  return env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(pageId));
}

/** What PageRoom.pageMeta broadcasts: the page fields an open editor shows besides its content. */
export type PageMeta = {
  cover: string | null; locked: boolean; font: string; small_text: boolean; full_width: boolean;
  /** Page comment options (Plan 6 Task 3, F39): the discussion above the body, inline comments in the margin or minimal. */
  comments_top?: 'show' | 'off'; comments_inline?: 'margin' | 'minimal';
  /** How the page shows its backlinks (Plan 6 Task 6, F39). */
  backlinks?: 'expanded' | 'popover' | 'off';
};

/**
 * Tells the page's open editors its new cover, lock and options (run from `waitUntil` after the
 * D1 write). A failure is logged and never fails the write: editors read them again on load.
 */
export async function sendPageMeta(env: Env, pageId: string, meta: PageMeta & { at?: number }): Promise<void> {
  try {
    await (await room(env, pageId)).pageMeta(meta);
  } catch (e) {
    console.warn('ROOM_META_FAILED', pageId, errorKind(e));
  }
}

/** The page's room, started (`onLoad` done) before RPC methods are called on it. */
export function room(env: Env, pageId: string): Promise<DurableObjectStub<PageRoom>> {
  return getServerByName(env.PAGE_ROOM, pageId);
}
