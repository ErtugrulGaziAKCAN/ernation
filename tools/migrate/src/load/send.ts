// The load (Plan 8 Task 10): people first, then the records in load order, in batches, to
// ErNation's `/api/import/*` (Tasks 2–4), within the daily D1 write budget (F30), resumable from
// the ledger (spec §14), then settle in the night window (F16).
//
// - Records the ledger holds as `loaded` with the same hash are not sent again. A batch's results go
//   into the ledger only after its answer arrived, so a process killed in between re-sends that batch
//   and the server answers `unchanged` (Task 3's idempotency by hash).
// - `deferred` is never done: a record waiting for a record still queued goes after it, in a later
//   batch; one deferred by the take cap goes first in the next batch; one deferred although
//   everything it waits for is there is tried 3 times, then reported (`import_deferred`).
// - A refused record is logged with its code (ledger `failed`, report/load-failures.json); the load
//   goes on, its dependents are not sent (`import_parent_failed`), and a re-run tries them again.
// - Batch size follows the answers' `wall_ms` (F29): over 1 s halves it, 10 fast answers grow it by 5.
// - 429/503 (and a dropped connection) wait 30 s, 5 tries, then stop with exit 69 and the resume
//   hint; 401 `import_key_invalid` stops and asks for a new key. The key is never printed or written.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { containerIds, estimateStatements, IMPORT_MAX_BATCH_BYTES, IMPORT_MAX_RECORDS, IMPORT_MAX_STATEMENTS, recordLineBytes, type ImportRecord } from '@ernation/shared';
import { MigrateError, writeBudget, type MigrateConfig } from '../config';
import { writePrivate } from '../extract/walk';
import { INVENTORY_FILE, readInventory, type Inventory } from '../inventory';
import type { Ledger, Mark } from '../ledger';
import { ReportSink } from '../report-keys';
import { buildPeople, readPeopleOverrides, referencedUsers } from '../transform/people';
import type { NotionUser } from '../transform/context';
import { budgetMessage, COMMENT_ROWS, CONTAINER_ROWS, EXIT_BUDGET, inSettleWindow, MEASURED_ROWS_PER_PAGE, overBudget, SETTLE_WINDOW_MESSAGE, THREAD_ROWS } from './budget';
import { FILE_ROWS_ASSUMED, filePage, fileKeys, FileResolver, swapFiles, type FileState, type UploadCall } from './files';
import { buildRecords, dependencyIndex, planExtras, recordDeps, recordHash, recordKey, type LoadRecord } from './plan';

/** sysexits: data the server cannot map, the service unavailable, a temporary stop, no permission. */
export const EXIT_DATAERR = 65;
export const EXIT_UNAVAILABLE = 69;
export const EXIT_NOPERM = 77;
/** Some records were refused or could not be placed: the next run retries them. */
export const EXIT_RECORDS_FAILED = 2;
export { EXIT_BUDGET };

export const KEY_INVALID_MESSAGE = "Anahtarı yenileyin (Ayarlar › Notion'dan taşıma)";
const RETRY_WAIT_MS = 30_000;
const TRIES = 5;
const TRANSIENT = new Set([429, 502, 503, 504]);
/** The take cap of one import call (worker/src/import/apply.ts IMPORT_TAKE_BYTES): the records after it come back deferred. */
const TAKE_BYTES = 1_000_000;
/** Times a record is deferred while what it waits for is there, before it is reported. */
const MAX_PASSES = 3;
/** Sends of one record in one run, whatever the reason (a safety stop). */
const MAX_SENDS = 20;
/** A thread record: its D1 statement and its room call (Task 4). */
const THREAD_STATEMENTS = 2;

/** A stop the CLI turns into its exit code; the message is for the owner and never holds a secret. */
export class LoadStop extends MigrateError {
  readonly exitCode: number;
  constructor(exitCode: number, code: string, message: string) {
    super(code, message);
    this.name = 'LoadStop';
    this.exitCode = exitCode;
  }
}

const unavailable = (what: string) =>
  new LoadStop(EXIT_UNAVAILABLE, 'ernation_unavailable', `ErNation ${TRIES} denemede yanıt vermedi (${what}); biraz sonra aynı komutla kaldığı yerden devam edin.`);

type Body = { json: unknown } | { ndjson: string } | { form: FormData };

/** `/api/import/*` of one target with the run's import key. Nothing about it serialises. */
export class ErnationClient {
  readonly #origin: string;
  readonly #key: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(o: { origin: string; key: string; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> }) {
    this.#origin = o.origin.replace(/\/+$/, '');
    this.#key = o.key;
    this.#fetch = o.fetch ?? globalThis.fetch;
    this.#sleep = o.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async call(method: 'GET' | 'POST', path: string, body?: Body): Promise<{ status: number; body: Record<string, unknown> }> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.#key}` };
    let payload: string | FormData | undefined;
    if (body && 'json' in body) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body.json);
    } else if (body && 'ndjson' in body) {
      headers['content-type'] = 'application/x-ndjson';
      payload = body.ndjson;
    } else if (body) {
      // multipart/form-data: fetch sets the type with its boundary.
      payload = body.form;
    }
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await this.#fetch(`${this.#origin}${path}`, { method, headers, ...(payload === undefined ? {} : { body: payload as NonNullable<RequestInit['body']> }) });
      } catch (e) {
        if (!isTransient(e)) throw e;
        if (attempt >= TRIES) throw unavailable(errorName(e));
        await this.#sleep(RETRY_WAIT_MS);
        continue;
      }
      if (TRANSIENT.has(res.status)) {
        await res.body?.cancel().catch(() => undefined);
        if (attempt >= TRIES) throw unavailable(`HTTP ${res.status}`);
        await this.#sleep(RETRY_WAIT_MS);
        continue;
      }
      const text = await res.text();
      let parsed: Record<string, unknown> = {};
      try {
        const v = JSON.parse(text) as unknown;
        if (typeof v === 'object' && v !== null && !Array.isArray(v)) parsed = v as Record<string, unknown>;
      } catch {
        // Not JSON: the status speaks.
      }
      if (res.status === 401) throw new LoadStop(EXIT_NOPERM, 'import_key_invalid', KEY_INVALID_MESSAGE);
      return { status: res.status, body: parsed };
    }
  }

  toJSON(): Record<string, never> {
    return {};
  }
}

function isTransient(e: unknown): boolean {
  if (e instanceof TypeError) return e.message === 'fetch failed';
  const name = (e as { name?: unknown } | null)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}
const errorName = (e: unknown) => {
  const name = (e as { name?: unknown } | null)?.name;
  return typeof name === 'string' && /^[A-Za-z]{1,40}$/.test(name) ? name : 'bağlantı hatası';
};

/**
 * F29: the records a batch may hold, following the answers' wall time: an answer over 1 s halves the
 * batch that took it (`sent`, else the size), 10 fast answers in a row add 5, up to 25.
 */
export class BatchSizer {
  size = IMPORT_MAX_RECORDS;
  #fast = 0;

  answered(wallMs: number, sent: number = this.size): void {
    if (wallMs > 1000) {
      this.size = Math.max(1, Math.floor(Math.min(this.size, sent) / 2));
      this.#fast = 0;
      return;
    }
    if (this.size >= IMPORT_MAX_RECORDS) return;
    if (++this.#fast >= 10) {
      this.size = Math.min(IMPORT_MAX_RECORDS, this.size + 5);
      this.#fast = 0;
    }
  }
}

/**
 * Task 3's `packBatches` over load records: in order, at most `max` records, IMPORT_MAX_BATCH_BYTES
 * of NDJSON and IMPORT_MAX_STATEMENTS estimated statements a batch (shared `estimateStatements`; a
 * thread is one statement and one room call). `bodyChanged`: a page or row the server already has
 * (its body goes through the room: one more call).
 */
export function packRecords(records: readonly LoadRecord[], max: number = IMPORT_MAX_RECORDS, opts: { bodyChanged?: (r: LoadRecord) => boolean } = {}): LoadRecord[][] {
  const limit = Math.max(1, Math.min(max, IMPORT_MAX_RECORDS));
  const out: LoadRecord[][] = [];
  let batch: LoadRecord[] = [];
  let bytes = 0;
  let statements = 0;
  for (const r of records) {
    const b = recordLineBytes(r as ImportRecord);
    const s = r.kind === 'thread' ? THREAD_STATEMENTS : estimateStatements(r, { bodyChanged: opts.bodyChanged?.(r) ?? false });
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

// --- sending ---------------------------------------------------------------------------------------

export type SendCtx = {
  client: ErnationClient;
  ledger: Ledger;
  config: MigrateConfig;
  /** The run folder (files and their map). */
  dir: string;
  now: () => number;
  report: ReportSink;
  files?: FileResolver;
  /** Rows sent first with their Phase A values (buildRecords' extras.stubs): skipped once their key is loaded. */
  stubs?: ReadonlySet<LoadRecord>;
  /** The wait before a file is tried again when nothing else is left to send (tests pass a fake). */
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

export type Failure = { id: string; code: string };
export type SendResult = {
  sent: number;
  applied: number;
  unchanged: number;
  deferred: number;
  /** Favorites whose person cannot see the page yet (Task 3): sent again on a later run. */
  skipped: number;
  rowsWritten: number;
  stoppedForBudget: boolean;
  failures: Failure[];
  /** What is not loaded when the run ends (P8-R90): failures, skipped favorites and what a stop left unsent. */
  pending: Failure[];
};

type Entry = {
  key: string;
  final: LoadRecord;
  deps: string[];
  passes: number;
  sends: number;
  after: string | null;
  loadedBefore: boolean;
  stub: boolean;
  /** Times it was moved behind something it waits for (a safety stop against a cycle). */
  holds: number;
  /** Times its files were tried again later in the run (a file the server holds as uploading). */
  fileTries: number;
  /** It goes again only after a wait, unless other records come first. */
  waitFirst: boolean;
};
type Prepared = { e: Entry; record: LoadRecord; hash: string; pending: boolean };
type Result = { id: string; status: string; code?: string };

const utf8 = new TextEncoder();
/** Times a record is put behind what it waits for before it is sent anyway. */
const MAX_HOLDS = 50;
/** Tries of a file the server cannot place yet (404, or 409 import_file_pending) after the first, later in the run. */
const FILE_RETRIES = 3;
/** The wait before such a try when nothing else is left to send. */
const FILE_RETRY_WAIT_MS = 30_000;

/**
 * D1 rows a record may write, for the budget check before its batch goes (review M3): a page, row or
 * database at the measured rate (a database also writes its row of `databases`), others a few.
 */
function rowsEstimate(r: LoadRecord, perPage: number): number {
  switch (r.kind) {
    case 'page':
    case 'row':
      // A new page with its body, and the block index of its containers (Task 4's measured costs).
      return Math.ceil(perPage) + CONTAINER_ROWS * (r.content ? containerIds(r.content).length : 0);
    case 'teamspace':
      return Math.ceil(perPage);
    case 'database':
      return Math.ceil(perPage) + 2;
    case 'schemas':
      return 2 + r.schemas.length;
    case 'thread':
      return THREAD_ROWS + COMMENT_ROWS * r.comments.length;
    default:
      return 3;
  }
}

/** Sends `records` (in load order, hashed) until each is loaded, failed or the day's budget is spent. */
export async function sendRecords(records: readonly LoadRecord[], ctx: SendCtx): Promise<SendResult> {
  const out: SendResult = { sent: 0, applied: 0, unchanged: 0, deferred: 0, skipped: 0, rowsWritten: 0, stoppedForBudget: false, failures: [], pending: [] };
  const idx = dependencyIndex(records);
  const files = ctx.files ?? FileResolver.open(ctx.dir);
  const applied = new Set<string>();
  const failed = new Map<string, string>();
  const skippedKeys: string[] = [];
  const loaded = (k: string) => applied.has(k) || ctx.ledger.get(k)?.stage === 'loaded';
  const upload: UploadCall = (path, form) => ctx.client.call('POST', path, { form });
  const perPage = ctx.config.measuredRowsPerPage ?? MEASURED_ROWS_PER_PAGE;
  const budget = writeBudget(ctx.config);
  let queue: Entry[] = records.map((r) => {
    const key = recordKey(r);
    const stub = ctx.stubs?.has(r) ?? false;
    return { key, final: r, deps: recordDeps(r, idx, ctx.stubs).filter((d) => d !== key), passes: 0, sends: 0, after: null, loadedBefore: ctx.ledger.get(key)?.stage === 'loaded', stub, holds: 0, fileTries: 0, waitFirst: false };
  });
  /** Keys of records still to send, with how many: a record never goes before one it waits for (review M1). */
  const queued = new Map<string, number>();
  const count = (k: string, n: number) => {
    const v = (queued.get(k) ?? 0) + n;
    if (v > 0) queued.set(k, v);
    else queued.delete(k);
  };
  for (const e of queue) count(e.key, 1);
  const setQueue = (q: Entry[]) => {
    queue = q;
    queued.clear();
    for (const e of queue) count(e.key, 1);
  };
  const sizer = new BatchSizer();
  let cap = Number.POSITIVE_INFINITY;
  let batchNo = 0;

  /** Marks of the batch being answered: written together once its results are read. */
  let marks: Mark[] = [];
  const fail = async (e: Entry, code: string, later = false) => {
    failed.set(e.key, code);
    out.failures.push({ id: e.key, code });
    if (later) marks.push({ id: e.key, stage: 'failed', code });
    else await ctx.ledger.mark(e.key, 'failed', { code });
  };
  const overToday = (extra: number) => ctx.ledger.day().rowsWritten + extra > budget;

  /**
   * The record as it is sent now: its files swapped (uploaded first when its page exists). Null when
   * an upload would cross the day's budget (the load stops).
   */
  const prepare = async (e: Entry): Promise<Prepared | null> => {
    const keys = fileKeys(e.final);
    if (keys.length === 0) return { e, record: e.final, hash: e.final.hash, pending: false };
    const page = filePage(e.final);
    const states = new Map<string, FileState>();
    for (const k of keys) {
      let s = files.known(k, page);
      if (s === 'pending' && page !== null && loaded(page)) {
        if (overToday(FILE_ROWS_ASSUMED + ctx.config.batchWriteReserve)) return null;
        const up = await files.upload(k, page, upload);
        if (up.rows > 0) {
          await ctx.ledger.addRowsWritten(up.rows);
          out.rowsWritten += up.rows;
        }
        s = up.state;
      }
      states.set(k, s);
    }
    const swapped = swapFiles(e.final, (k) => states.get(k)!, ctx.report);
    const hash = recordHash(swapped);
    return { e, record: { ...swapped, hash } as LoadRecord, hash, pending: [...states.values()].includes('pending') };
  };

  loop: while (queue.length > 0) {
    if (overToday(ctx.config.batchWriteReserve)) {
      out.stoppedForBudget = true;
      break;
    }
    // The next records: skipped when loaded with the same hash, failed when what they wait for failed.
    const candidates: Prepared[] = [];
    const inBatch = new Set<string>();
    let i = 0;
    while (i < queue.length && candidates.length < Math.min(sizer.size, cap)) {
      const e = queue[i]!;
      const lost = e.deps.find((d) => failed.has(d));
      if (lost !== undefined) {
        queue.splice(i, 1);
        count(e.key, -1);
        await fail(e, 'import_parent_failed');
        continue;
      }
      if (e.after !== null && inBatch.has(e.after)) break;
      // A row's stub has done its work once its key is loaded (review M1).
      if (e.stub && loaded(e.key)) {
        queue.splice(i, 1);
        count(e.key, -1);
        continue;
      }
      // Something it waits for is still to be sent: it goes behind that (never ahead of a schema, review M1).
      const waits = e.deps.find((d) => !loaded(d) && !inBatch.has(d) && (queued.get(d) ?? 0) > 0);
      if (waits !== undefined && e.holds < MAX_HOLDS) {
        e.holds++;
        queue.splice(i, 1);
        const at = queue.findIndex((q) => q.key === waits);
        let to = at;
        while (to + 1 < queue.length && queue[to + 1]!.key === waits) to++;
        queue.splice(to + 1, 0, e);
        continue;
      }
      if (e.waitFirst) {
        // Only files waiting to be tried again are left before it: wait, then try.
        if (candidates.length > 0) break;
        e.waitFirst = false;
        await (ctx.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))))(FILE_RETRY_WAIT_MS);
      }
      const p = await prepare(e);
      if (p === null) {
        out.stoppedForBudget = true;
        break loop;
      }
      const led = ctx.ledger.get(e.key);
      if (led?.stage === 'loaded' && led.hash === p.hash) {
        queue.splice(i, 1);
        count(e.key, -1);
        // Its page is there and a file still is not (the route did not place it, or holds it as still
        // uploading: 409 import_file_pending): tried again later in the run, then failed and listed,
        // never silently done (review I1, Task 4).
        if (p.pending && e.fileTries < FILE_RETRIES) {
          e.fileTries++;
          e.waitFirst = true;
          queue.push(e);
          count(e.key, 1);
        } else if (p.pending) await fail(e, 'import_file_pending');
        continue;
      }
      candidates.push(p);
      inBatch.add(e.key);
      i++;
    }
    if (candidates.length === 0) continue;
    cap = Number.POSITIVE_INFINITY;
    let first = packRecords(candidates.map((c) => c.record), sizer.size, { bodyChanged: (r) => (r.kind === 'page' || r.kind === 'row') && loaded(recordKey(r)) })[0]!;
    // Never past the day's budget (review M3): the batch shrinks to what its estimate leaves room for.
    while (first.length > 0 && overToday(first.reduce((n, r) => n + rowsEstimate(r, perPage), 0))) first = first.slice(0, -1);
    if (first.length === 0) {
      out.stoppedForBudget = true;
      break;
    }
    const taken = candidates.slice(0, first.length);
    queue.splice(0, taken.length);
    for (const t of taken) count(t.e.key, -1);
    batchNo++;
    for (const t of taken) t.e.sends++;
    out.sent += taken.length;
    const res = await ctx.client.call('POST', '/api/import/batch', { ndjson: `${taken.map((t) => JSON.stringify(t.record)).join('\n')}\n` });

    if (res.status !== 200) {
      // The whole batch was refused: the named record fails, a batch too large is halved.
      const code = typeof res.body.code === 'string' ? res.body.code : `http_${res.status}`;
      const named = (res.body.params as { record?: unknown } | undefined)?.record;
      if (code === 'import_closed') throw new LoadStop(1, code, 'Taşıma kapatılmış: ErNation yeni kayıt almıyor.');
      if (res.status === 400 && code === 'invalid_import_record' && typeof named === 'string' && taken.some((t) => t.e.key === named)) {
        const bad = taken.find((t) => t.e.key === named)!;
        await fail(bad.e, code);
        setQueue([...taken.filter((t) => t !== bad).map((t) => t.e), ...queue]);
      } else if ((res.status === 413 || res.status === 400) && taken.length > 1) {
        cap = Math.ceil(taken.length / 2);
        setQueue([...taken.map((t) => t.e), ...queue]);
      } else if (res.status === 413 || res.status === 400) {
        await fail(taken[0]!.e, code);
      } else {
        throw new LoadStop(1, code, `ErNation yüklemeyi reddetti (HTTP ${res.status}, ${code}).`);
      }
      continue;
    }

    const answer = res.body as { rows_written?: number; wall_ms?: number; results?: Result[] };
    const rows = Number.isInteger(answer.rows_written) && answer.rows_written! >= 0 ? answer.rows_written! : 0;
    await ctx.ledger.addRowsWritten(rows);
    out.rowsWritten += rows;
    sizer.answered(typeof answer.wall_ms === 'number' ? answer.wall_ms : 0, taken.length);
    const byKey = new Map((answer.results ?? []).map((r) => [r.id, r]));
    const front: Entry[] = [];
    const afterDep: Entry[] = [];
    const deferredHere = new Set<string>();
    const tally = { a: 0, u: 0, d: 0, r: 0 };
    let bytesBefore = 0;
    for (const t of taken) {
      const r = byKey.get(t.e.key) ?? { id: t.e.key, status: 'deferred' };
      const lineBytes = utf8.encode(JSON.stringify(t.record)).byteLength + 1;
      switch (r.status) {
        case 'applied':
        case 'unchanged':
          marks.push({ id: t.e.key, stage: 'loaded', hash: t.hash });
          applied.add(t.e.key);
          if (r.status === 'applied') (out.applied++, tally.a++);
          else (out.unchanged++, tally.u++);
          // Its page exists now: its files go up and it is sent again with them (at the next prepare,
          // a file the route still does not place fails it as import_file_pending, review I1).
          if (t.pending) front.push(t.e);
          break;
        case 'refused':
          tally.r++;
          await fail(t.e, r.code ?? 'refused', true);
          break;
        case 'skipped':
          out.skipped++;
          skippedKeys.push(t.e.key);
          break;
        default: {
          out.deferred++;
          tally.d++;
          deferredHere.add(t.e.key);
          const takeCap = bytesBefore >= TAKE_BYTES;
          const waiting = t.e.deps.find((d) => !loaded(d) && (deferredHere.has(d) || (queued.get(d) ?? 0) > 0));
          if (t.e.sends >= MAX_SENDS) await fail(t.e, 'import_deferred', true);
          else if (waiting !== undefined) {
            t.e.after = waiting;
            afterDep.push(t.e);
          } else if (takeCap || t.e.final.kind === 'share' || ((t.e.final.kind === 'page' || t.e.final.kind === 'database' || t.e.final.kind === 'row') && t.e.loadedBefore)) {
            // The take cap, or the one move or own-ACL share a batch may hold (Task 3): sent again next.
            front.push(t.e);
          } else if (++t.e.passes >= MAX_PASSES) await fail(t.e, 'import_deferred', true);
          else front.push(t.e);
        }
      }
      bytesBefore += lineBytes;
    }
    await ctx.ledger.markMany(marks);
    marks = [];
    setQueue([...front, ...queue]);
    for (const e of afterDep) {
      let at = queue.findIndex((q) => q.key === e.after);
      while (at >= 0 && at + 1 < queue.length && queue[at + 1]!.after === e.after) at++;
      queue.splice(at + 1, 0, e);
      count(e.key, 1);
    }
    ctx.log?.(`parça ${batchNo}: ${taken.length} kayıt, ${tally.a} uygulandı, ${tally.u} aynı, ${tally.d} ertelendi, ${tally.r} reddedildi, ${rows} satır yazıldı`);
  }
  // Nothing dropped silently (P8-R90): what failed, what the server skipped, what a stop left unsent.
  const listed = new Set<string>();
  const add = (id: string, code: string) => {
    if (listed.has(id)) return;
    listed.add(id);
    out.pending.push({ id, code });
  };
  for (const f of out.failures) if (!loaded(f.id) || f.code === 'import_file_pending') add(f.id, f.code);
  for (const k of skippedKeys) add(k, 'skipped');
  for (const e of queue) if (!(e.stub && loaded(e.key))) add(e.key, 'unsent');
  return out;
}

// --- people, settle and the whole load -------------------------------------------------------------

function readExtract<T>(dir: string, kind: string): T[] {
  const folder = join(dir, 'extract', kind);
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(folder, f), 'utf8')) as T);
}

type UserMap = Record<string, { user_id: string | null; status: string }>;

/**
 * POST /api/import/users with every person the extract names (`buildPeople`, people.json), 100 a
 * call; the map is kept in `map/users.json`. Anyone `unmatched` stops the load (exit 65) with the
 * list: preflight should have caught them.
 */
export async function mapPeople(dir: string, client: ErnationClient): Promise<{ people: Map<string, string>; statuses: Map<string, 'active' | 'pending' | 'placeholder'> }> {
  const users = readExtract<NotionUser>(dir, 'users');
  const seen = referencedUsers(
    readExtract(dir, 'pages'),
    readExtract(dir, 'comments'),
    readExtract(dir, 'property_items'),
    readExtract(dir, 'blocks'),
    readExtract(dir, 'databases'),
  );
  const list = buildPeople(users, readPeopleOverrides(join(dir, 'people.json')), seen);
  const map: UserMap = {};
  for (let i = 0; i < list.length; i += 100) {
    const res = await client.call('POST', '/api/import/users', { json: { users: list.slice(i, i + 100) } });
    if (res.status !== 200) {
      const code = typeof res.body.code === 'string' ? res.body.code : `http_${res.status}`;
      throw new LoadStop(EXIT_DATAERR, code, `ErNation kişi eşlemesini reddetti (HTTP ${res.status}, ${code}).`);
    }
    Object.assign(map, res.body.map as UserMap);
  }
  await writePrivate(join(dir, 'map', 'users.json'), `${JSON.stringify(map, null, 2)}\n`);
  const unmatched = Object.entries(map).filter(([, v]) => v.status === 'unmatched' || v.user_id === null);
  if (unmatched.length > 0) {
    throw new LoadStop(
      EXIT_DATAERR,
      'import_people_unmatched',
      `ErNation'da eşleşmeyen kişiler var; önce kaydolmalı ya da people.json'da eşlenmeli: ${unmatched.map(([id]) => id).join(', ')}`,
    );
  }
  const people = new Map<string, string>();
  const statuses = new Map<string, 'active' | 'pending' | 'placeholder'>();
  for (const [notion, v] of Object.entries(map)) {
    people.set(notion, v.user_id!);
    statuses.set(v.user_id!, v.status as 'active' | 'pending' | 'placeholder');
  }
  return { people, statuses };
}

export type SettleProblem = { db: string; row: string; property: string; code: string };
type SettleOutcome = { state: 'done' | 'waiting' | 'budget'; problems: SettleProblem[] };

/**
 * POST /api/import/settle/:db until `done` for every database of a relation component whose loaded
 * content changed since it was last settled (review M2: a rollup reads the other databases of its
 * component), then once more for each (Task 11: the second pass reads the others' settled values),
 * keyed in the ledger by `settle:<db>` with the component's digest. Only inside the night
 * window unless `settleNow`; the cursor is kept in `map/settle.json`, so a stop resumes mid-database.
 */
const SETTLE_PROBLEMS = 'settle-problems.json';

/** `report/settle-problems.json`: what settle listed, merged with what an earlier run listed. */
async function writeSettleProblems(dir: string, problems: SettleProblem[]): Promise<void> {
  await writePrivate(join(dir, 'report', SETTLE_PROBLEMS), `${JSON.stringify(problems, null, 2)}\n`);
}

/** Settle passes over one relation component at most (P8-R99). */
export const SETTLE_MAX_PASSES = 10;

async function settleAll(records: readonly LoadRecord[], ctx: LoadCtx, client: ErnationClient, now: () => number): Promise<SettleOutcome> {
  const known = join(ctx.dir, 'report', SETTLE_PROBLEMS);
  const problems: SettleProblem[] = existsSync(known) ? (JSON.parse(readFileSync(known, 'utf8')) as SettleProblem[]) : [];
  const addProblem = (item: SettleProblem) => {
    if (!problems.some((x) => x.db === item.db && x.row === item.row && x.property === item.property && x.code === item.code)) problems.push(item);
  };
  const keysOf = new Map<string, string[]>();
  const componentOf = new Map<string, string[]>();
  for (const r of records) {
    if (r.kind === 'database') keysOf.set(r.id, [...(keysOf.get(r.id) ?? []), r.id]);
    if (r.kind === 'row') keysOf.set(r.db, [...(keysOf.get(r.db) ?? []), r.id]);
    if (r.kind === 'schemas') {
      const dbs = r.schemas.map((x) => x.db).sort();
      for (const d of dbs) {
        componentOf.set(d, dbs);
        keysOf.set(d, [...(keysOf.get(d) ?? []), r.id]);
      }
    }
  }
  const needs: { db: string; digest: string }[] = [];
  const done = new Set<string>();
  for (const db of keysOf.keys()) {
    const component = componentOf.get(db) ?? [db];
    if (done.has(component[0]!)) continue;
    done.add(component[0]!);
    if (component.some((d) => ctx.ledger.get(d)?.stage !== 'loaded')) continue;
    const parts = component
      .flatMap((d) => keysOf.get(d) ?? [])
      .sort()
      .map((k) => `${k}:${ctx.ledger.get(k)?.stage === 'loaded' ? ctx.ledger.get(k)!.hash : '-'}`);
    const digest = createHash('sha256').update([...new Set(parts)].join('\n')).digest('hex');
    for (const d of component) if (ctx.ledger.get(`settle:${d}`)?.hash !== digest) needs.push({ db: d, digest });
  }
  if (needs.length === 0) return { state: 'done', problems };
  const open = () => ctx.settleNow === true || inSettleWindow(now(), ctx.config.settleWindow);
  if (!open()) return { state: 'waiting', problems };
  const progressPath = join(ctx.dir, 'map', 'settle.json');
  /** Per database: its component's digest, the pass it is at (from 1), the step's cursor and the rows each pass wrote. */
  type Progress = { digest: string; cursor: string | null; pass?: number; wrote?: number[] };
  const progress: Record<string, Progress> = existsSync(progressPath) ? JSON.parse(readFileSync(progressPath, 'utf8')) : {};
  const save = () => writePrivate(progressPath, `${JSON.stringify(progress)}\n`);
  // A component (databases joined by relations) is settled pass after pass until a pass changes no
  // row (P8-R99, review 7): a rollup reads the others' values, and a chain of them needs one pass per
  // link. A database alone needs one pass (the server repeats its own passes for a self relation). At
  // most SETTLE_MAX_PASSES; a component still changing then is listed (settle_not_converged).
  const byComponent = new Map<string, string[]>();
  for (const { db, digest } of needs) byComponent.set(digest, [...(byComponent.get(digest) ?? []), db]);
  for (const [digest, dbs] of byComponent) {
    const alone = dbs.length === 1 && (componentOf.get(dbs[0]!) ?? [dbs[0]!]).length === 1;
    let converged = false;
    for (let pass = 1; pass <= SETTLE_MAX_PASSES && !converged; pass++) {
      let wrote = 0;
      for (const db of dbs) {
        const saved = progress[db]?.digest === digest ? progress[db]! : null;
        const at = saved?.pass ?? 1;
        if (at > pass) {
          wrote += saved?.wrote?.[pass] ?? 0;
          continue;
        }
        let cursor = at === pass ? (saved?.cursor ?? null) : null;
        const counts = [...(saved?.wrote ?? [])];
        counts[pass] = at === pass ? (counts[pass] ?? 0) : 0;
        for (;;) {
          if (!open()) return { state: 'waiting', problems };
          if (overBudget(ctx.ledger, ctx.config)) return { state: 'budget', problems };
          const res = await client.call('POST', `/api/import/settle/${db}`, { json: cursor === null ? {} : { cursor } });
          if (res.status !== 200) {
            const code = typeof res.body.code === 'string' ? res.body.code : `http_${res.status}`;
            throw new LoadStop(1, code, `ErNation hesaplamayı reddetti (HTTP ${res.status}, ${code}).`);
          }
          const b = res.body as { done?: boolean; cursor?: string | null; rows_written?: number; problems?: { row: string; property: string; code: string }[] };
          const rows = Number.isInteger(b.rows_written) && b.rows_written! >= 0 ? b.rows_written! : 0;
          await ctx.ledger.addRowsWritten(rows);
          counts[pass] = (counts[pass] ?? 0) + rows;
          // Listed at each step (relation_target_missing until close, Task 4): a report, never a failure.
          if ((b.problems ?? []).length > 0) {
            for (const p of b.problems!) addProblem({ db, row: p.row, property: p.property, code: p.code });
            await writeSettleProblems(ctx.dir, problems);
          }
          if (b.done) {
            progress[db] = { digest, cursor: null, pass: pass + 1, wrote: counts };
            await save();
            break;
          }
          cursor = b.cursor ?? null;
          progress[db] = { digest, cursor, pass, wrote: counts };
          await save();
        }
        wrote += counts[pass] ?? 0;
      }
      converged = alone || (pass >= 2 && wrote === 0);
    }
    if (!converged) {
      for (const db of dbs) addProblem({ db, row: '', property: '', code: 'settle_not_converged' });
      await writeSettleProblems(ctx.dir, problems);
    }
    for (const db of dbs) {
      await ctx.ledger.mark(`settle:${db}`, 'loaded', { hash: digest });
      delete progress[db];
    }
    await save();
  }
  return { state: 'done', problems };
}

export type LoadCtx = {
  /** The run folder. */
  dir: string;
  /** The target's origin (`config.targets[<target>]`). */
  target: string;
  /** The import key (`readSecret('ernation-migrate-import')`); never printed. */
  key: string;
  ledger: Ledger;
  config: MigrateConfig;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** `--settle-now`: settle outside the night window. */
  settleNow?: boolean;
  /** The inventory; default `<dir>/inventory.json`. */
  inventory?: Inventory;
  /** Rows gone from Notion (delta): sent as `trash`. */
  gone?: ReadonlySet<string>;
  log?: (line: string) => void;
};

export type LoadResult = SendResult & {
  exitCode: number;
  message?: string;
  settle: 'done' | 'waiting' | 'skipped';
  settleProblems: SettleProblem[];
};

const GRANTS_FILE = 'grants.json';
const POSITIONS_FILE = 'positions.json';
const THREADS_FILE = 'threads.json';
export const INCOMPLETE_EXTRACT_MESSAGE = "Okuma eksik ya da hatalı bitti; yüklemeden önce extract komutunu yeniden çalıştırın (hatalı kalan nesneler ledger.jsonl'da).";

/**
 * load and delta refuse an extract that never finished or whose last read left failures (P8-R90,
 * review I8): exit 2, with the way out. There is no override.
 */
export function assertExtractComplete(dir: string, ledger: Ledger): void {
  if (!existsSync(join(dir, 'report', 'extract-reached.json'))) throw new LoadStop(EXIT_RECORDS_FAILED, 'extract_incomplete', INCOMPLETE_EXTRACT_MESSAGE);
  const failed = ledger.failures().filter((f) => f.id.startsWith('extract:'));
  if (failed.length > 0) throw new LoadStop(EXIT_RECORDS_FAILED, 'extract_incomplete', `${INCOMPLETE_EXTRACT_MESSAGE} (${failed.length} nesne)`);
}

const readMap = (path: string): Record<string, unknown> => (existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>) : {});

/**
 * The whole load: people (users), the records (buildRecords) sent in batches, then settle. Writes
 * `report/load-items.jsonl` (what the load cut, dropped or found changed), `report/load-failures.json`,
 * `report/load-pending.json` (everything not loaded yet: failures, skipped favorites, what a stop left
 * unsent), `map/grants.json` (each root's grants once ErNation holds them), `map/positions.json` and
 * `map/threads.json`.
 */
export async function load(ctx: LoadCtx): Promise<LoadResult> {
  assertExtractComplete(ctx.dir, ctx.ledger);
  const now = ctx.now ?? Date.now;
  const client = new ErnationClient({ origin: ctx.target, key: ctx.key, ...(ctx.fetch ? { fetch: ctx.fetch } : {}), ...(ctx.sleep ? { sleep: ctx.sleep } : {}) });
  const inventory = ctx.inventory ?? readInventory(join(ctx.dir, INVENTORY_FILE));
  const { people, statuses } = await mapPeople(ctx.dir, client);
  const report = new ReportSink();
  const mapDir = join(ctx.dir, 'map');
  const previous = readMap(join(mapDir, GRANTS_FILE)) as Record<string, string>;
  const positions = readMap(join(mapDir, POSITIONS_FILE)) as Record<string, string>;
  const threadsBefore = readMap(join(mapDir, THREADS_FILE)) as Record<string, string[]>;
  const extras = planExtras();
  const records = buildRecords(
    ctx.dir,
    inventory,
    {
      people,
      statuses,
      origin: ctx.target,
      report,
      previousGrants: new Map(Object.entries(previous)),
      previousPositions: new Map(Object.entries(positions)),
      loaded: (k) => ctx.ledger.get(k)?.stage === 'loaded',
      ...(ctx.gone ? { gone: ctx.gone } : {}),
      // F11: the prefixes the user picked after preflight listed Notion's.
      ...(Object.keys(ctx.config.uidPrefixes ?? {}).length > 0 ? { uidPrefixes: new Map(Object.entries(ctx.config.uidPrefixes)) } : {}),
    },
    extras,
  );
  await writePrivate(join(mapDir, POSITIONS_FILE), `${JSON.stringify({ ...positions, ...Object.fromEntries(extras.positions) })}\n`);
  // What the server cannot carry is named (review M5): an item Notion restored after a delta trashed
  // it (the import has no restore), and a comment thread Notion no longer lists.
  for (const r of records) {
    const id = r.kind === 'page' || r.kind === 'database' || r.kind === 'row' ? r.id : null;
    if (id && ctx.ledger.get(`trash:${id}`)?.stage === 'loaded') report.add({ kind: 'dropped', object: id, what: 'item:restored' });
  }
  for (const [page, before] of Object.entries(threadsBefore)) {
    if (extras.gone.has(page)) continue;
    const nowThreads = new Set(extras.threads.get(page) ?? []);
    for (const t of before) if (!nowThreads.has(t) && ctx.ledger.get(t)?.stage === 'loaded') report.add({ kind: 'dropped', object: t, what: 'thread:gone', detail: page });
  }
  let sent: SendResult;
  try {
    sent = await sendRecords(records, { client, ledger: ctx.ledger, config: ctx.config, dir: ctx.dir, now, report, stubs: extras.stubs, ...(ctx.sleep ? { sleep: ctx.sleep } : {}), ...(ctx.log ? { log: ctx.log } : {}) });
  } finally {
    await writeReports(ctx.dir, report);
  }
  // A root's grants are kept as ErNation holds them (review I7): a share record built for it counts
  // only once loaded with this hash; without one, once the root itself is loaded.
  const grants = { ...previous };
  for (const [root, g] of extras.grants) {
    const share = extras.shares.get(root);
    const held = share !== undefined ? ctx.ledger.get(`share:${root}`)?.stage === 'loaded' && ctx.ledger.get(`share:${root}`)?.hash === share : ctx.ledger.get(root)?.stage === 'loaded' && previous[root] === undefined;
    if (held) grants[root] = g;
  }
  await writePrivate(join(mapDir, GRANTS_FILE), `${JSON.stringify(grants, null, 2)}\n`);
  const threadsNow: Record<string, string[]> = { ...threadsBefore };
  for (const [page, ids] of extras.threads) threadsNow[page] = [...new Set([...(threadsBefore[page] ?? []).filter((t) => ctx.ledger.get(t)?.stage === 'loaded'), ...ids])];
  await writePrivate(join(mapDir, THREADS_FILE), `${JSON.stringify(threadsNow)}\n`);
  await writePrivate(join(ctx.dir, 'report', 'load-failures.json'), `${JSON.stringify(sent.failures, null, 2)}\n`);
  await writePrivate(join(ctx.dir, 'report', 'load-pending.json'), `${JSON.stringify(sent.pending, null, 2)}\n`);
  const differences = report.items().some((i) => i.what === 'item:restored' || i.what === 'thread:gone');
  // Anything not loaded keeps the exit code non-zero (P8-R90): failures, skipped favorites, pending files.
  const failedExit = sent.failures.length > 0 || sent.pending.length > 0 || differences ? EXIT_RECORDS_FAILED : 0;
  if (sent.stoppedForBudget) return { ...sent, exitCode: EXIT_BUDGET, message: budgetMessage(writeBudget(ctx.config)), settle: 'skipped', settleProblems: [] };
  const settle = await settleAll(records, ctx, client, now);
  if (settle.state === 'budget') return { ...sent, exitCode: EXIT_BUDGET, message: budgetMessage(writeBudget(ctx.config)), settle: 'skipped', settleProblems: settle.problems };
  if (settle.state === 'waiting') return { ...sent, exitCode: failedExit, message: SETTLE_WINDOW_MESSAGE, settle: 'waiting', settleProblems: settle.problems };
  return { ...sent, exitCode: failedExit, settle: 'done', settleProblems: settle.problems };
}

async function writeReports(dir: string, report: ReportSink): Promise<void> {
  await writePrivate(join(dir, 'report', 'load-items.jsonl'), report.items().map((i) => `${JSON.stringify(i)}\n`).join(''));
}

export const CLOSE_RELATIONS_FILE = 'close-relations-dropped.json';

/**
 * The close answer's `relations_dropped` (Task 4: relation ids that still named no page at close,
 * dropped by the server) into `report/close-relations-dropped.json` for verify and the owner. The
 * answer comes from the owner's close in Settings ("JSON'u kopyala"), saved to a file. Returns how many
 * were dropped. Refused (review round 1): an answer that is not a closed run's, a malformed
 * `relations_dropped`, and the answer of another run than the one preflight saw open on this run's
 * target (`map/import-run.json`), so staging's answer never lands in the live run's report.
 */
export async function recordCloseAnswer(dir: string, answer: unknown): Promise<number> {
  const a = answer as { run?: { id?: unknown; state?: unknown }; relations_dropped?: { count?: unknown; items?: unknown } | null } | null;
  if (!a || typeof a !== 'object' || typeof a.run?.id !== 'string' || a.run.state !== 'closed') {
    throw new MigrateError('close_answer_invalid', "Kapatma yanıtı kapanmış bir taşımanın değil: Ayarlar › Notion'dan taşıma › JSON'u kopyala ile alınmalı.");
  }
  const raw = a.relations_dropped ?? null;
  if (raw !== null && (typeof raw !== 'object' || !(typeof raw.count === 'number' && Number.isInteger(raw.count) && raw.count >= 0) || !Array.isArray(raw.items))) {
    throw new MigrateError('close_answer_invalid', 'Kapatma yanıtının relations_dropped alanı bozuk.');
  }
  const seen = join(dir, 'map', 'import-run.json');
  if (existsSync(seen)) {
    const run = (JSON.parse(readFileSync(seen, 'utf8')) as { run?: string }).run;
    if (run && run !== a.run.id) throw new MigrateError('close_answer_other_run', `Kapatma yanıtı başka bir taşımanın (${a.run.id}); bu çalıştırmanın taşıması ${run}.`);
  }
  const dropped = { count: raw ? (raw.count as number) : 0, items: raw ? (raw.items as unknown[]) : [] };
  await mkdir(join(dir, 'report'), { recursive: true, mode: 0o700 });
  await writePrivate(join(dir, 'report', CLOSE_RELATIONS_FILE), `${JSON.stringify(dropped, null, 2)}\n`);
  return dropped.count;
}
