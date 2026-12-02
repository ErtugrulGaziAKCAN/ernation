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
import { join } from 'node:path';
import { estimateStatements, IMPORT_MAX_BATCH_BYTES, IMPORT_MAX_RECORDS, IMPORT_MAX_STATEMENTS, recordLineBytes, type ImportRecord } from '@ernation/shared';
import { MigrateError, writeBudget, type MigrateConfig } from '../config';
import { writePrivate } from '../extract/walk';
import { INVENTORY_FILE, readInventory, type Inventory } from '../inventory';
import type { Ledger, Mark } from '../ledger';
import { ReportSink } from '../report-keys';
import { buildPeople, readPeopleOverrides, referencedUsers } from '../transform/people';
import type { NotionUser } from '../transform/context';
import { budgetMessage, EXIT_BUDGET, inSettleWindow, overBudget, SETTLE_WINDOW_MESSAGE } from './budget';
import { filePage, fileKeys, FileResolver, swapFiles, type FileState, type UploadCall } from './files';
import { buildRecords, dependencyIndex, recordDeps, recordHash, recordKey, type LoadRecord, type PlanExtras } from './plan';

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
/** D1 rows one stored file writes (the files route answers no count). */
const FILE_ROWS = 4;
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

type Body = { json: unknown } | { ndjson: string } | { bytes: Uint8Array; type: string };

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
    let payload: string | Uint8Array | undefined;
    if (body && 'json' in body) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body.json);
    } else if (body && 'ndjson' in body) {
      headers['content-type'] = 'application/x-ndjson';
      payload = body.ndjson;
    } else if (body) {
      headers['content-type'] = body.type;
      payload = body.bytes;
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
};

type Entry = { key: string; final: LoadRecord; deps: string[]; passes: number; sends: number; after: string | null; loadedBefore: boolean };
type Prepared = { e: Entry; record: LoadRecord; hash: string; pending: boolean };
type Result = { id: string; status: string; code?: string };

const utf8 = new TextEncoder();

/** Sends `records` (in load order, hashed) until each is loaded, failed or the day's budget is spent. */
export async function sendRecords(records: readonly LoadRecord[], ctx: SendCtx): Promise<SendResult> {
  const out: SendResult = { sent: 0, applied: 0, unchanged: 0, deferred: 0, skipped: 0, rowsWritten: 0, stoppedForBudget: false, failures: [] };
  const idx = dependencyIndex(records);
  const files = ctx.files ?? FileResolver.open(ctx.dir);
  const applied = new Set<string>();
  const failed = new Map<string, string>();
  const loaded = (k: string) => applied.has(k) || ctx.ledger.get(k)?.stage === 'loaded';
  const upload: UploadCall = (path, bytes, type) => ctx.client.call('POST', path, { bytes, type });
  let queue: Entry[] = records.map((r) => {
    const key = recordKey(r);
    return { key, final: r, deps: recordDeps(r, idx).filter((d) => d !== key), passes: 0, sends: 0, after: null, loadedBefore: ctx.ledger.get(key)?.stage === 'loaded' };
  });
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

  /** The record as it is sent now: its files swapped (uploaded first when its page exists). */
  const prepare = async (e: Entry): Promise<Prepared> => {
    const keys = fileKeys(e.final);
    if (keys.length === 0) return { e, record: e.final, hash: e.final.hash, pending: false };
    const page = filePage(e.final);
    const states = new Map<string, FileState>();
    for (const k of keys) {
      let s = files.known(k);
      if (s === 'pending' && page !== null && loaded(page)) {
        s = await files.upload(k, page, upload);
        await ctx.ledger.addRowsWritten(FILE_ROWS);
        out.rowsWritten += FILE_ROWS;
      }
      states.set(k, s);
    }
    const swapped = swapFiles(e.final, (k) => states.get(k)!, ctx.report);
    const hash = recordHash(swapped);
    return { e, record: { ...swapped, hash } as LoadRecord, hash, pending: [...states.values()].includes('pending') };
  };

  while (queue.length > 0) {
    if (overBudget(ctx.ledger, ctx.config)) {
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
        await fail(e, 'import_parent_failed');
        continue;
      }
      if (e.after !== null && inBatch.has(e.after)) break;
      const p = await prepare(e);
      const led = ctx.ledger.get(e.key);
      if (led?.stage === 'loaded' && led.hash === p.hash) {
        queue.splice(i, 1);
        continue;
      }
      candidates.push(p);
      inBatch.add(e.key);
      i++;
    }
    if (candidates.length === 0) continue;
    cap = Number.POSITIVE_INFINITY;
    const first = packRecords(candidates.map((c) => c.record), sizer.size, { bodyChanged: (r) => (r.kind === 'page' || r.kind === 'row') && loaded(recordKey(r)) })[0]!;
    const taken = candidates.slice(0, first.length);
    queue.splice(0, taken.length);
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
        queue = [...taken.filter((t) => t !== bad).map((t) => t.e), ...queue];
      } else if ((res.status === 413 || res.status === 400) && taken.length > 1) {
        cap = Math.ceil(taken.length / 2);
        queue = [...taken.map((t) => t.e), ...queue];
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
          // Its page exists now: its files go up and it is sent again with them (a page the files
          // route still does not find is left for the next run).
          if (t.pending && t.e.sends < 3) front.push(t.e);
          else if (t.pending) await fail(t.e, 'import_file_pending', true);
          break;
        case 'refused':
          tally.r++;
          await fail(t.e, r.code ?? 'refused', true);
          break;
        case 'skipped':
          out.skipped++;
          break;
        default: {
          out.deferred++;
          tally.d++;
          deferredHere.add(t.e.key);
          const takeCap = bytesBefore >= TAKE_BYTES;
          const waiting = t.e.deps.find((d) => !loaded(d) && (deferredHere.has(d) || queue.some((q) => q.key === d)));
          if (t.e.sends >= MAX_SENDS) await fail(t.e, 'import_deferred', true);
          else if (waiting !== undefined) {
            t.e.after = waiting;
            afterDep.push(t.e);
          } else if (takeCap || t.e.final.kind === 'share' || ((t.e.final.kind === 'page' || t.e.final.kind === 'database') && t.e.loadedBefore)) {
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
    queue = [...front, ...queue];
    for (const e of afterDep) {
      let at = queue.findIndex((q) => q.key === e.after);
      while (at >= 0 && at + 1 < queue.length && queue[at + 1]!.after === e.after) at++;
      queue.splice(at + 1, 0, e);
    }
    ctx.log?.(`parça ${batchNo}: ${taken.length} kayıt, ${tally.a} uygulandı, ${tally.u} aynı, ${tally.d} ertelendi, ${tally.r} reddedildi, ${rows} satır yazıldı`);
  }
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
 * POST /api/import/settle/:db until `done` for every database whose rows changed since it was last
 * settled (the ledger's `settle:<db>`, keyed by a digest of what is loaded), only inside the night
 * window unless `settleNow`; the cursor is kept in `map/settle.json`, so a stop resumes mid-database.
 */
async function settleAll(records: readonly LoadRecord[], ctx: LoadCtx, client: ErnationClient, now: () => number): Promise<SettleOutcome> {
  const problems: SettleProblem[] = [];
  const byDb = new Map<string, string[]>();
  for (const r of records) {
    if (r.kind === 'database') byDb.set(r.id, [...(byDb.get(r.id) ?? []), r.id]);
    if (r.kind === 'schemas') for (const s of r.schemas) byDb.set(s.db, [...(byDb.get(s.db) ?? []), r.id]);
    if (r.kind === 'row') byDb.set(r.db, [...(byDb.get(r.db) ?? []), r.id]);
  }
  const needs: { db: string; digest: string }[] = [];
  for (const [db, keys] of byDb) {
    if (ctx.ledger.get(db)?.stage !== 'loaded') continue;
    const parts = keys.sort().map((k) => `${k}:${ctx.ledger.get(k)?.stage === 'loaded' ? ctx.ledger.get(k)!.hash : '-'}`);
    const digest = createHash('sha256').update(parts.join('\n')).digest('hex');
    if (ctx.ledger.get(`settle:${db}`)?.hash !== digest) needs.push({ db, digest });
  }
  if (needs.length === 0) return { state: 'done', problems };
  const open = () => ctx.settleNow === true || inSettleWindow(now(), ctx.config.settleWindow);
  if (!open()) return { state: 'waiting', problems };
  const progressPath = join(ctx.dir, 'map', 'settle.json');
  const progress: Record<string, { digest: string; cursor: string | null }> = existsSync(progressPath) ? JSON.parse(readFileSync(progressPath, 'utf8')) : {};
  for (const { db, digest } of needs) {
    let cursor = progress[db]?.digest === digest ? progress[db]!.cursor : null;
    for (;;) {
      if (!open()) return { state: 'waiting', problems };
      if (overBudget(ctx.ledger, ctx.config)) return { state: 'budget', problems };
      const res = await client.call('POST', `/api/import/settle/${db}`, { json: cursor === null ? {} : { cursor } });
      if (res.status === 501) {
        throw new LoadStop(EXIT_UNAVAILABLE, 'import_step_pending', 'ErNation hesaplama adımını henüz sunmuyor (import_step_pending); sunucu güncellenince aynı komutla devam edin.');
      }
      if (res.status !== 200) {
        const code = typeof res.body.code === 'string' ? res.body.code : `http_${res.status}`;
        throw new LoadStop(1, code, `ErNation hesaplamayı reddetti (HTTP ${res.status}, ${code}).`);
      }
      const b = res.body as { done?: boolean; cursor?: string | null; rows_written?: number; problems?: { row: string; property: string; code: string }[] };
      const rows = Number.isInteger(b.rows_written) && b.rows_written! >= 0 ? b.rows_written! : 0;
      await ctx.ledger.addRowsWritten(rows);
      for (const p of b.problems ?? []) problems.push({ db, ...p });
      if (b.done) {
        await ctx.ledger.mark(`settle:${db}`, 'loaded', { hash: digest });
        delete progress[db];
        await writePrivate(progressPath, `${JSON.stringify(progress)}\n`);
        break;
      }
      cursor = b.cursor ?? null;
      progress[db] = { digest, cursor };
      await writePrivate(progressPath, `${JSON.stringify(progress)}\n`);
    }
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

/**
 * The whole load: people (users), the records (buildRecords) sent in batches, then settle. Writes
 * `report/load-items.jsonl` (what the load cut or dropped), `report/load-failures.json` and
 * `map/grants.json` (each loaded root's grants, so a later change sends a `share` record).
 */
export async function load(ctx: LoadCtx): Promise<LoadResult> {
  const now = ctx.now ?? Date.now;
  const client = new ErnationClient({ origin: ctx.target, key: ctx.key, ...(ctx.fetch ? { fetch: ctx.fetch } : {}), ...(ctx.sleep ? { sleep: ctx.sleep } : {}) });
  const inventory = ctx.inventory ?? readInventory(join(ctx.dir, INVENTORY_FILE));
  const { people, statuses } = await mapPeople(ctx.dir, client);
  const report = new ReportSink();
  const grantsPath = join(ctx.dir, 'map', GRANTS_FILE);
  const previous: Record<string, string> = existsSync(grantsPath) ? JSON.parse(readFileSync(grantsPath, 'utf8')) : {};
  const extras: PlanExtras = { grants: new Map() };
  const records = buildRecords(
    ctx.dir,
    inventory,
    {
      people,
      statuses,
      origin: ctx.target,
      report,
      previousGrants: new Map(Object.entries(previous)),
      loaded: (k) => ctx.ledger.get(k)?.stage === 'loaded',
      ...(ctx.gone ? { gone: ctx.gone } : {}),
    },
    extras,
  );
  let sent: SendResult;
  try {
    sent = await sendRecords(records, { client, ledger: ctx.ledger, config: ctx.config, dir: ctx.dir, now, report, ...(ctx.log ? { log: ctx.log } : {}) });
  } finally {
    await writeReports(ctx.dir, report);
  }
  // Each loaded root's grants as sent: what a later load compares (F22).
  const grants = { ...previous };
  for (const [root, g] of extras.grants) if (ctx.ledger.get(root)?.stage === 'loaded' && !sent.failures.some((f) => f.id === `share:${root}`)) grants[root] = g;
  await writePrivate(grantsPath, `${JSON.stringify(grants, null, 2)}\n`);
  await writePrivate(join(ctx.dir, 'report', 'load-failures.json'), `${JSON.stringify(sent.failures, null, 2)}\n`);
  const failedExit = sent.failures.length > 0 ? EXIT_RECORDS_FAILED : 0;
  if (sent.stoppedForBudget) return { ...sent, exitCode: EXIT_BUDGET, message: budgetMessage(writeBudget(ctx.config)), settle: 'skipped', settleProblems: [] };
  const settle = await settleAll(records, ctx, client, now);
  if (settle.problems.length > 0) await writePrivate(join(ctx.dir, 'report', 'settle-problems.json'), `${JSON.stringify(settle.problems, null, 2)}\n`);
  if (settle.state === 'budget') return { ...sent, exitCode: EXIT_BUDGET, message: budgetMessage(writeBudget(ctx.config)), settle: 'skipped', settleProblems: settle.problems };
  if (settle.state === 'waiting') return { ...sent, exitCode: failedExit, message: SETTLE_WINDOW_MESSAGE, settle: 'waiting', settleProblems: settle.problems };
  return { ...sent, exitCode: failedExit, settle: 'done', settleProblems: settle.problems };
}

async function writeReports(dir: string, report: ReportSink): Promise<void> {
  await writePrivate(join(dir, 'report', 'load-items.jsonl'), report.items().map((i) => `${JSON.stringify(i)}\n`).join(''));
}

