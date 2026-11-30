import { parseBlocks, readBlocks, writeBlocks, MAX_CONTENT_JSON_BYTES } from '@ernation/shared';
import { getServerByName, type Connection, type ConnectionContext, type WSMessage } from 'partyserver';
import { YServer } from 'y-partyserver';
import * as Y from 'yjs';
import type { Env } from '../env';
import { checkRoomAccess, IDENTITY_HEADER, parseIdentity, roomWrite, type RoomIdentity } from './access';
import { flushStatements } from './flush';
import { dueWork, newClock, nextAlarm, type RoomClock } from './schedule';
import { roomTiming, type RoomTiming } from './timing';

/** DO SQLite keeps a value up to 2 MB; the Yjs state is stored in 1 MiB chunks. */
const CHUNK = 1_048_576;
/** Transaction origin of the D1 seed: not an edit (nothing to copy back, no snapshot). */
const SEED = 'seed';
/** Transaction origin of loading the stored state on a wake. */
const LOAD = Symbol('load');

/** WebSocket readyState OPEN. */
const OPEN = 1;

/** Failed D1 batches in a row after which the copy (or the snapshot) is given up until the next edit. */
const MAX_TRIES = 3;
/** D1 refusing a value or row as too large: retrying cannot help. */
const TOO_BIG = /TOOBIG|too big/i;

type Due = { flushed: boolean; snapshot: boolean };
const NOTHING: Due = { flushed: false, snapshot: false };

/** The user id in a transaction origin (`{ uid }`, used by server-side writes from Task 4 on). */
function originUid(origin: unknown): string | null {
  if (origin && typeof origin === 'object' && 'uid' in origin && typeof origin.uid === 'string') return origin.uid;
  return null;
}

function connectionUid(connection: Connection): string | null {
  const state = connection.state as { uid?: unknown } | null;
  return typeof state?.uid === 'string' ? state.uid : null;
}

/** The identity the Worker route gave the connection (kept in its state across hibernation). */
const identityOf = (connection: Connection): RoomIdentity | null => parseIdentity(connection.state);

/**
 * y-protocols sync step 1 (messageSync 0, step 1 0, the state vector as a var-length byte
 * array): asks the client for every update the room lacks.
 */
function syncStep1(doc: Y.Doc): Uint8Array {
  const sv = Y.encodeStateVector(doc);
  const head = [0, 0];
  for (let n = sv.length; ; n >>>= 7) {
    if (n <= 0x7f) {
      head.push(n);
      break;
    }
    head.push((n & 0x7f) | 0x80);
  }
  const m = new Uint8Array(head.length + sv.length);
  m.set(head);
  m.set(sv, head.length);
  return m;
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

/**
 * The live document of one page (spec §9, spike `spikes/yjs-room`): a hibernating y-partyserver
 * room whose Yjs state lives in this Durable Object's SQLite. It copies the content to D1
 * (`flushStatements`) at most every 30 s while it changes and when the last client leaves,
 * and writes gzip Yjs version snapshots to D1 `history` 2 min after the last edit, at the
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

  /** The in-memory document changed since the last save to DO storage. */
  private localDirty = false;
  private listening = false;
  private purged = false;
  /** Warnings already logged by this instance: once per room wake. */
  private warned = new Set<string>();
  /** runDue calls run one after another (an alarm can arrive while a close flush awaits D1). */
  private running: Promise<unknown> = Promise.resolve();
  /** Per connection id: the tail of its messages waiting behind an access recheck. */
  private queues = new Map<string, Promise<void>>();

  private get roomEnv(): Env {
    return this.env as unknown as Env;
  }

  /** Runs on every wake and redeploy, so it must be idempotent. */
  async onLoad(): Promise<void> {
    const sql = this.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS ydoc (i INTEGER PRIMARY KEY, data BLOB NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS clock (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)');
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
    const row = await this.roomEnv.DB.prepare('SELECT content_json FROM pages WHERE id = ?')
      .bind(this.name).first<{ content_json: string | null }>();
    if (!row) return;
    try {
      const blocks = row.content_json === null ? [] : parseBlocks(JSON.parse(row.content_json));
      if (blocks === null) throw new TypeError('not blocks');
      writeBlocks(this.document, blocks, 'replace', SEED);
    } catch (e) {
      this.warnOnce('ROOM_SEED_REJECTED', errorKind(e));
      writeBlocks(this.document, [], 'replace', SEED);
      this.clock.seedRejected = true;
      this.clock.oversize = true;
    }
    this.saveLocal();
  }

  /** Edit attribution and the schedule's clock; the seed and the stored state are not edits. */
  private listen(): void {
    if (this.listening) return;
    this.listening = true;
    this.document.on('update', (_update: Uint8Array, origin: unknown) => {
      if (origin === SEED || origin === LOAD) return;
      this.localDirty = true;
      const uid = this.editor ?? originUid(origin);
      const now = Date.now();
      const c = this.clock;
      c.d1Dirty = true;
      c.lastEditAt = now;
      if (uid !== null) {
        c.lastEditBy = uid;
        if (!c.snapActors.includes(uid)) c.snapActors.push(uid);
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
    return (connection.state as { write?: unknown } | null)?.write !== true || this.clock.seedRejected;
  }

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
  onConnect(connection: Connection, ctx: ConnectionContext): void {
    const identity = parseIdentity(ctx.request.headers.get(IDENTITY_HEADER));
    if (!identity) {
      closeQuietly(connection, 1008, 'identity_required');
      return;
    }
    connection.setState(identity);
    super.onConnect(connection, ctx);
    if (this.clock.oversize) this.sendCustomMessage(connection, JSON.stringify({ type: 'too_large' }));
  }

  /**
   * A connection's messages are applied in arrival order. Before one is applied, an access
   * check older than `recheckMs` is read again (`checkRoomAccess`); the messages arriving
   * meanwhile wait behind it. Other connections are not held up.
   */
  onMessage(connection: Connection, message: WSMessage): void | Promise<void> {
    const id = connection.id;
    const waiting = this.queues.get(id);
    if (waiting === undefined && !this.recheckDue(connection)) {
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

  private recheckDue(connection: Connection): boolean {
    const identity = identityOf(connection);
    return identity !== null && Date.now() - identity.checkedAt > this.recheckMs;
  }

  private async applyChecked(connection: Connection, message: WSMessage): Promise<void> {
    if (connection.readyState !== OPEN) return; // closed meanwhile (revoked): drop what it sent after
    if (this.recheckDue(connection) && !(await this.recheck(connection))) return;
    if (connection.readyState !== OPEN) return;
    this.handleMessage(connection, message);
  }

  /**
   * Reads the connection's access again. No access (revoked, account disabled or pending,
   * credential gone, page deleted) closes it with 4403; a changed write right updates its state
   * and tells the client (`readonly` / `writable`; a writable one is also asked to sync again).
   * A failed read closes it with 1011, so the client reconnects through the route's checks
   * instead of having its updates dropped unseen. True when the message may be applied.
   */
  private async recheck(connection: Connection): Promise<boolean> {
    const identity = identityOf(connection)!;
    const at = Date.now();
    let access: Awaited<ReturnType<typeof checkRoomAccess>>;
    try {
      access = await checkRoomAccess(this.roomEnv.DB, this.name, identity.credential);
    } catch (e) {
      console.error('ROOM_RECHECK_FAILED', this.name, errorKind(e));
      closeQuietly(connection, 1011, 'recheck_failed');
      return false;
    }
    if (!access || access.level === 'none') {
      closeQuietly(connection, 4403, 'access_revoked');
      return false;
    }
    const write = roomWrite(access.level, access.trashed);
    connection.setState((prev: unknown) => ({ ...(prev as object), write, checkedAt: at }));
    if (write === identity.write) return true;
    this.sendCustomMessage(connection, JSON.stringify({ type: write ? 'writable' : 'readonly' }));
    // Updates dropped while it was read-only leave a gap in the client's Yjs clock, and the room
    // would keep every later update of that client pending: a fresh sync step 1 makes the client
    // send what the room lacks (Yjs merges it, as after a reconnect, spec §14).
    if (write) {
      try {
        connection.send(syncStep1(this.document));
      } catch {
        // closing
      }
    }
    return true;
  }

  handleMessage(connection: Connection, message: WSMessage): void {
    this.editor = connectionUid(connection);
    try {
      super.handleMessage(connection, message);
    } finally {
      this.editor = null;
    }
  }

  /** The library's debounced save (2 s, at most 30 s): Yjs state and clock to DO storage, then the alarm. */
  async onSave(): Promise<void> {
    if (this.purged || !this.localDirty) return;
    this.saveLocal();
    await this.schedule();
  }

  private saveLocal(): void {
    const state = Y.encodeStateAsUpdate(this.document);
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
    let others = 0;
    for (const c of this.getConnections()) if (c.id !== connection.id) others++;
    if (others > 0 || this.purged) return;
    try {
      if (this.localDirty) await this.onSave();
      if (this.clock.d1Dirty) await this.runDue(Date.now(), { force: true });
    } catch (e) {
      console.error('ROOM_CLOSE_SAVE_FAILED', this.name, errorKind(e));
    }
  }

  /** D1 failures are handled inside runDue (retry after `retryAt`, give up after 3); anything else is logged and rethrown, so the runtime's bounded alarm retry applies. */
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
   * the room always holds at least what D1 has. A failed batch is retried one flush interval
   * later; the third failure in a row (or D1 refusing the row as too big) gives it up until the
   * next edit: the copy then sets the "too large" state. Public for tests and later tasks.
   */
  runDue(now: number, opts: { force?: boolean; snapshot?: boolean } = {}): Promise<Due> {
    const run = this.running.then(() => this.runDueNow(now, opts));
    this.running = run.catch(() => {});
    return run;
  }

  private async runDueNow(now: number, opts: { force?: boolean; snapshot?: boolean }): Promise<Due> {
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
    if (flush) {
      // The covered edits leave the clock before any await; edits arriving meanwhile mark it again.
      const before = c.flushedAt;
      c.d1Dirty = false;
      c.flushedAt = now;
      const copy = c.seedRejected ? null : this.d1Copy(db);
      if (copy === null) tooLarge = true;
      else {
        try {
          await db.batch(copy);
          flushed = true;
          c.copyFailures = 0;
        } catch (e) {
          if (TOO_BIG.test(e instanceof Error ? e.message : '') || ++c.copyFailures >= MAX_TRIES) {
            c.copyFailures = 0;
            tooLarge = true;
            this.warnOnce('ROOM_COPY_FAILED', errorKind(e));
          } else {
            c.d1Dirty = true;
            c.flushedAt = before;
            failed = true;
          }
        }
      }
      if (flushed) c.oversize = false;
      if (tooLarge) c.oversize = true;
    }
    let snapshot = false;
    if (snap) {
      const first = c.snapFirstAt!;
      const actors = c.snapActors;
      c.snapFirstAt = null;
      c.snapActors = [];
      const gz = await gzip(Y.encodeStateAsUpdate(this.document));
      if (gz.byteLength > MAX_CONTENT_JSON_BYTES) this.warnOnce('ROOM_SNAPSHOT_TOO_LARGE');
      else {
        try {
          // A page purged meanwhile gets no orphan history row.
          await db.batch([db.prepare(
            `INSERT INTO history (id, page_id, at, actors, kind, restored_from, snapshot, bytes)
             SELECT ?1, ?2, ?3, ?4, 'auto', NULL, ?5, ?6 WHERE EXISTS (SELECT 1 FROM pages WHERE id = ?2)`,
          ).bind(crypto.randomUUID(), this.name, now, JSON.stringify(actors), gz, gz.byteLength)]);
          snapshot = true;
          c.snapFailures = 0;
        } catch (e) {
          if (++c.snapFailures >= MAX_TRIES) {
            c.snapFailures = 0;
            this.warnOnce('ROOM_SNAPSHOT_FAILED', errorKind(e));
          } else {
            c.snapFirstAt = Math.min(first, c.snapFirstAt ?? first);
            c.snapActors = [...new Set([...actors, ...c.snapActors])];
            failed = true;
          }
        }
      }
    }
    c.retryAt = failed ? now + this.timing.flushMs : null;
    this.saveClock();
    await this.schedule();
    if (tooLarge) this.broadcastCustomMessage(JSON.stringify({ type: 'too_large' }));
    return { flushed, snapshot };
  }

  /**
   * The D1 copy's statements, or null when the page cannot be copied: too large for D1, or
   * not readable as blocks (a hostile client can nest a fragment deep enough to overflow
   * the reader). D1 then keeps the last good copy and the editor shows the "too large" banner.
   */
  private d1Copy(db: D1Database): D1PreparedStatement[] | null {
    let statements: D1PreparedStatement[];
    try {
      statements = flushStatements(db, this.name, readBlocks(this.document), this.clock);
    } catch (e) {
      this.warnOnce('ROOM_INVALID', errorKind(e));
      return null;
    }
    if (statements.length === 0) {
      this.warnOnce('ROOM_OVERSIZE');
      return null;
    }
    return statements;
  }

  private warnOnce(code: string, detail?: string): void {
    if (this.warned.has(code)) return;
    this.warned.add(code);
    if (detail === undefined) console.warn(code, this.name);
    else console.warn(code, this.name, detail);
  }

  /** The page was deleted for good: empty the room's storage and stop writing it. */
  async purge(): Promise<void> {
    this.purged = true;
    for (const c of this.getConnections()) {
      try {
        c.close(4404, 'page_deleted');
      } catch {
        // already closing
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}

/** The page's room, started (`onLoad` done) before RPC methods are called on it. */
export function room(env: Env, pageId: string): Promise<DurableObjectStub<PageRoom>> {
  return getServerByName(env.PAGE_ROOM, pageId);
}
