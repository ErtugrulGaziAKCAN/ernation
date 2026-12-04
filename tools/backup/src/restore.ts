// Restore a night into an empty ErNation (Plan 9 Task 6). The target runs with RESTORE_MODE on: it is read-only to
// everyone else, takes the rows of the backup in windows (never replacing one, triggers dropped), the big cells
// in hex pieces, the files into the shards their rows name, and closes with new epochs. The work is resumable:
// a ledger in the run folder records what is done, so a stop for the day's D1 write budget (exit 75) or a
// failure continues with the same command. Nothing here ever logs a cell value, a title or a file name.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { gunzipSync } from 'node:zlib';
import { BIG_CELL_BYTES, manifestSchema, PIECE_BYTES, RESTORE_BODY_BYTES, type Cell, type Manifest } from '@ernation/shared/backup';
import { decryptFile, untar, untarGz } from './crypt';
import { cellIndex, keyOf } from './dump';
import { checkMigrations, RestoreError } from './migrate';
import { MANIFEST } from './retention';
import { trackTmp } from './tmp';
import { hashFile } from './store/dir';
import type { BackupStore } from './store/types';
import type { Catalog, CatalogTable, Target } from './target';

/** The exit code of a restore that stopped for the day's D1 write budget (`restore` again after 03:00 TSİ). */
export const EXIT_BUDGET = 75;

/** Default rows D1 may be asked to write in one UTC day for a restore (the free plan allows 100,000; the team needs room). */
export const DEFAULT_BUDGET = 50_000;

/** Writes one row costs before a body of that table has shown its own ratio (row, its indexes, a few extra). */
const FIRST_ESTIMATE = 6;
/** Writes a hex piece of a big cell costs (the piece and, on the last, the cell's update). */
const PIECE_WRITES = 2;

/** Tables parents first by `foreign` (ties by name); a cycle keeps catalog order (rows go in one window at a time). */
export function restoreOrder(catalog: Pick<Catalog, 'tables'>): string[] {
  const tables = catalog.tables.filter((t) => t.kind !== 'skip');
  const names = new Set(tables.map((t) => t.name));
  const deps = new Map(tables.map((t) => [t.name, t.foreign.filter((f) => f !== t.name && names.has(f))]));
  const done = new Set<string>();
  const out: string[] = [];
  while (out.length < tables.length) {
    const ready = tables.map((t) => t.name).filter((n) => !done.has(n) && deps.get(n)!.every((d) => done.has(d))).sort();
    const next = ready[0] ?? tables.map((t) => t.name).find((n) => !done.has(n))!;
    done.add(next);
    out.push(next);
  }
  return out;
}

export type RestoreContext = {
  manifestId: string;
  store: BackupStore;
  target: Target;
  /** The age identity file's path (never read here). */
  identity: string;
  runDir: string;
  /** D1 rows the restore may write per UTC day. */
  budget: number;
  /** Restore files in id order until their bytes would pass this; the rest are listed. */
  filesMaxBytes?: number;
  /** Move the rooms epoch at close and empty every room afterwards (`rooms/reset` until done). */
  resetRooms: boolean;
  repoDir: string;
  now?: () => number;
  log?: (line: string) => void;
};

export type RestoreResult = { done: boolean; rowsWritten: number; skippedFiles: string[] };

/** What a restore has done, kept in `<runDir>/restore/<manifest>/restore-ledger.json`. */
type Ledger = {
  v: 1;
  manifest: string;
  /** Rows (lines) sent per table; a table is done when its source is exhausted. */
  tables: Record<string, { rows: number; done: boolean; ratio?: number }>;
  tablesDone: boolean;
  /** File parts whose files are all in place. */
  fileParts: string[];
  filesDone: boolean;
  skippedFiles: string[];
  closeDone: boolean;
  reset: { started: boolean; cursor?: string; done: boolean };
  roomsDone: boolean;
  /** D1 rows written per UTC day (`YYYY-MM-DD`). */
  written: Record<string, number>;
};

const emptyLedger = (manifest: string): Ledger => ({
  v: 1,
  manifest,
  tables: {},
  tablesDone: false,
  fileParts: [],
  filesDone: false,
  skippedFiles: [],
  closeDone: false,
  reset: { started: false, done: false },
  roomsDone: false,
  written: {},
});

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A stop for the day's budget: the run's state is in the ledger. */
class BudgetStop extends Error {}

export async function loadManifest(store: BackupStore, id: string, tmp: string): Promise<Manifest> {
  await mkdir(tmp, { recursive: true });
  const file = join(tmp, `${id}.manifest.json.gz`);
  try {
    await store.get(id, MANIFEST, file);
    const m = manifestSchema.parse(JSON.parse(gunzipSync(await readFile(file)).toString('utf8')));
    if (m.id !== id) throw new RestoreError('manifest_id_mismatch');
    return m;
  } catch (e) {
    if (e instanceof RestoreError) throw e;
    throw new RestoreError('manifest_unreadable');
  } finally {
    await rm(file, { force: true });
  }
}

/** Downloads a stored part, checks its SHA-256 against the manifest's and decrypts it to `<dir>/<name without .age>`. */
export async function openPart(store: BackupStore, asset: { set: string; name: string; sha256: string }, identity: string, dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const sealed = join(dir, `${asset.set}__${asset.name}`);
  await store.get(asset.set, asset.name, sealed);
  try {
    if ((await hashFile(sealed)).sha256 !== asset.sha256) throw new RestoreError('part_hash_mismatch');
    const plain = sealed.replace(/\.age$/, '');
    await decryptFile(sealed, plain, identity);
    return plain;
  } finally {
    await rm(sealed, { force: true });
  }
}

/** The night's d1 part, decrypted and unpacked into `<dir>/d1/` (kept for the whole restore and the check). */
export async function openD1(store: BackupStore, m: Manifest, identity: string, dir: string): Promise<string> {
  const root = join(dir, 'd1x');
  const ready = join(root, '.ready');
  if (await readFile(ready).then(() => true, () => false)) return join(root, 'd1');
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  const plain = await openPart(store, m.d1, identity, join(dir, 'parts'));
  try {
    await untarGz(plain, root);
  } finally {
    await rm(plain, { force: true });
  }
  await writeFile(ready, '');
  return join(root, 'd1');
}

/** The lines of an NDJSON file as parsed arrays, from line `skip`. */
export async function* ndjson(file: string, skip = 0): AsyncGenerator<Cell[]> {
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  let n = 0;
  for await (const line of rl) {
    if (line === '') continue;
    if (n++ < skip) continue;
    yield JSON.parse(line) as Cell[];
  }
}

/** A gzip NDJSON part's plain file. */
async function gunzipTo(plain: string): Promise<string> {
  const out = plain.replace(/\.gz$/, '');
  await writeFile(out, gunzipSync(await readFile(plain)));
  await rm(plain, { force: true });
  return out;
}

const cellJsonBytes = (c: Cell) => Buffer.byteLength(JSON.stringify(c));

/** A cell's source bytes when it is big enough to travel in pieces, else null. */
function bigBytes(c: Cell): Buffer | null {
  if (c === null || typeof c === 'number') return null;
  if (typeof c === 'string') return cellJsonBytes(c) > BIG_CELL_BYTES ? Buffer.from(c, 'utf8') : null;
  if ('$b' in c) return cellJsonBytes(c) > BIG_CELL_BYTES ? Buffer.from(c.$b, 'hex') : null;
  return null;
}

type Prepared = { row: Cell[]; json: string; bigs: { column: string; bytes: Buffer; text: boolean }[] };

/** A row as its restore body entry: cells over the door's size travel as `{$big}` placeholders with their pieces kept aside. */
function prepareRow(table: CatalogTable, row: Cell[]): Prepared {
  const offset = table.key ? 0 : 1;
  const out = row.slice();
  const bigs: Prepared['bigs'] = [];
  const mark = (i: number, bytes: Buffer) => {
    const text = typeof row[i] === 'string';
    out[i] = { $big: bytes.length, t: text ? 't' : 'b' };
    bigs.push({ column: table.columns[i - offset]!, bytes, text });
  };
  for (let i = 0; i < row.length; i++) {
    const bytes = bigBytes(row[i]!);
    if (bytes) mark(i, bytes);
  }
  // A row of many mid-size cells: the largest go in pieces too, as the door's own windows would send them.
  let json = JSON.stringify(out);
  while (Buffer.byteLength(json) > RESTORE_BODY_BYTES - 100_000) {
    const sizes = out.map((c, i) => (typeof c === 'string' || (c !== null && typeof c === 'object' && '$b' in c) ? [i, cellJsonBytes(c)] : [i, 0])).sort((a, b) => b[1]! - a[1]!);
    const [i, size] = sizes[0]!;
    if (!size || size < 1_000) break;
    const c = row[i!]!;
    mark(i!, typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from((c as { $b: string }).$b, 'hex'));
    json = JSON.stringify(out);
  }
  return { row: out, json, bigs };
}

type Source = { table: string; lines: () => AsyncGenerator<Cell[]> };

export async function restore(ctx: RestoreContext): Promise<RestoreResult> {
  const now = ctx.now ?? Date.now;
  const log = ctx.log ?? (() => undefined);
  const work = join(ctx.runDir, 'restore', ctx.manifestId);
  await mkdir(work, { recursive: true, mode: 0o700 });
  // Decrypted scratch of a killed earlier run (parts, files and rooms mid-way) is removed first; what a restore keeps
  // for its days (the d1x folder, the ledger) stays. A SIGINT/SIGTERM removes the same folders (tmp.ts).
  const scratch = ['manifest', 'parts', 'files', 'rooms'].map((n) => join(work, n));
  for (const dir of scratch) await rm(dir, { recursive: true, force: true });
  const untrack = scratch.map(trackTmp);
  try {
    return await restoreIn(ctx, work, now, log);
  } finally {
    for (const undo of untrack) undo();
  }
}

async function restoreIn(ctx: RestoreContext, work: string, now: () => number, log: (line: string) => void): Promise<RestoreResult> {
  const manifest = await loadManifest(ctx.store, ctx.manifestId, join(work, 'manifest'));
  // The schema must match before anything is sent, and the identity before any request is made.
  await checkMigrations(manifest, ctx.repoDir);
  const d1 = await openD1(ctx.store, manifest, ctx.identity, work);

  const ledgerFile = join(work, 'restore-ledger.json');
  const ledger: Ledger = await readFile(ledgerFile, 'utf8').then((t) => JSON.parse(t) as Ledger, () => emptyLedger(ctx.manifestId));
  if (ledger.manifest !== ctx.manifestId) throw new RestoreError('ledger_mismatch');
  const save = async () => {
    const tmp = `${ledgerFile}.tmp`;
    await writeFile(tmp, JSON.stringify(ledger));
    await rename(tmp, ledgerFile);
  };
  let rowsWritten = 0;
  const used = () => ledger.written[dayOf(now())] ?? 0;
  const spend = (n: number) => {
    const day = dayOf(now());
    ledger.written[day] = (ledger.written[day] ?? 0) + n;
    rowsWritten += n;
  };
  const stopForBudget = async (): Promise<never> => {
    await save();
    log(`Günlük D1 yazma bütçesi doldu (${used()}); 03:00'ten (TSİ) sonra aynı komutla devam edin.`);
    throw new BudgetStop();
  };

  try {
    if (!ledger.closeDone) {
      const open = await ctx.target.restoreOpen(ctx.manifestId);
      const have = new Set(open.migrations);
      const missing = manifest.migrations.find((m) => !have.has(m.name));
      if (missing || open.migrations.length !== manifest.migrations.length) {
        throw new RestoreError('restore_schema_mismatch', missing ? `Hedef veritabanında göç ${missing.name} yok.` : 'Hedef veritabanının göçleri yedeğinkilerle aynı değil.');
      }
      // `open.closed`: an earlier run's close batch committed and a later step failed; only `close` is left.
      if (!open.closed && !ledger.tablesDone) {
        const catalog = await ctx.target.catalog();
        await restoreTables({ ctx, manifest, d1, work, catalog, ledger, save, spend, used, stopForBudget, log });
        ledger.tablesDone = true;
        await save();
      }
      if (!open.closed && !ledger.filesDone) {
        await restoreFiles({ ctx, manifest, work, ledger, save, log });
        ledger.filesDone = true;
        await save();
      }
      const closed = await ctx.target.restoreClose(ctx.resetRooms);
      ledger.closeDone = true;
      await save();
      log(`kapatıldı: arama dizini ${closed.fts === 'ok' ? 'tamam' : 'doğrulanamadı'}`);
    }
    if (ctx.resetRooms && !ledger.reset.done) {
      await resetRooms(ctx.target, log, {
        cursor: ledger.reset.started ? (ledger.reset.cursor ?? '') : undefined,
        onStep: async (cursor) => {
          ledger.reset = { started: true, cursor: cursor ?? undefined, done: false };
          await save();
        },
      });
      ledger.reset = { started: true, done: true };
      await save();
    }
    if (!ledger.roomsDone) {
      await restoreRooms({ ctx, manifest, work, log });
      ledger.roomsDone = true;
      await save();
    }
  } catch (e) {
    if (e instanceof BudgetStop) return { done: false, rowsWritten, skippedFiles: ledger.skippedFiles };
    throw e;
  }
  // Done: what was decrypted is removed (the ledger with it; a finished restore has nothing to resume).
  await rm(work, { recursive: true, force: true });
  return { done: true, rowsWritten, skippedFiles: ledger.skippedFiles };
}

type Step = {
  ctx: RestoreContext;
  manifest: Manifest;
  work: string;
  ledger: Ledger;
  save: () => Promise<void>;
  log: (line: string) => void;
};

/** The rows of every table the night holds, parents first. */
async function restoreTables(s: Step & { d1: string; catalog: Catalog; spend: (n: number) => void; used: () => number; stopForBudget: () => Promise<never> }): Promise<void> {
  const { ctx, manifest, d1, work, catalog, ledger } = s;
  const byName = new Map(catalog.tables.map((t) => [t.name, t]));
  const kinds = new Map(manifest.tables.map((t) => [t.name, t.kind]));
  for (const name of kinds.keys()) if (!byName.has(name)) throw new RestoreError('restore_schema_mismatch', `Hedef veritabanında ${name} tablosu yok.`);
  for (const name of restoreOrder({ tables: catalog.tables.filter((t) => kinds.has(t.name)) })) {
    const table = byName.get(name)!;
    const state = (ledger.tables[name] ??= { rows: 0, done: false });
    if (state.done) continue;
    const source = await sourceOf(ctx, manifest, d1, work, table, kinds.get(name)!);
    await sendRows(s, table, source, state);
    state.done = true;
    await s.save();
    s.log(`${name}: ${state.rows} satır`);
  }
}

/** One table's lines: the d1 NDJSON, the change-log chain of this epoch, or the night's live history items. */
async function sourceOf(ctx: RestoreContext, m: Manifest, d1: string, work: string, table: CatalogTable, kind: 'full' | 'append' | 'segment'): Promise<Source> {
  if (kind === 'full') return { table: table.name, lines: () => ndjson(join(d1, `${table.name}.ndjson`)) };
  const parts = join(work, 'parts');
  if (kind === 'append') {
    const chain = m.appends.find((a) => a.table === table.name && a.epoch === m.epoch);
    return {
      table: table.name,
      async *lines() {
        for (const part of chain?.parts ?? []) {
          const file = await gunzipTo(await openPart(ctx.store, part, ctx.identity, parts));
          try {
            yield* ndjson(file);
          } finally {
            await rm(file, { force: true });
          }
        }
      },
    };
  }
  // segment: only the items the night's ids name, each from the part that holds exactly that version.
  const live = new Set<string>();
  for await (const [id, bytes, at] of ndjson(join(d1, `${table.name}.ids`))) live.add(`${id}|${at}|${bytes}`);
  const seg = m.segments.find((x) => x.table === table.name);
  const idAt = cellIndex(table, table.key?.[0] ?? '');
  return {
    table: table.name,
    async *lines() {
      const seen = new Set<string>();
      for (const part of seg?.parts ?? []) {
        // A part none of whose items is live is not even downloaded.
        if (!part.items.some(([id, at, bytes]) => live.has(`${id}|${at}|${bytes}`) && !seen.has(id))) continue;
        const file = await gunzipTo(await openPart(ctx.store, part, ctx.identity, parts));
        try {
          let i = 0;
          for await (const row of ndjson(file)) {
            const item = part.items[i++];
            const id = String(row[idAt]);
            if (!item || !live.has(`${item[0]}|${item[1]}|${item[2]}`) || seen.has(id)) continue;
            seen.add(id);
            yield row;
          }
        } finally {
          await rm(file, { force: true });
        }
      }
    },
  };
}

/** Sends a table's rows in bodies of at most RESTORE_BODY_BYTES and as many rows as the day's budget leaves. */
async function sendRows(
  s: Step & { spend: (n: number) => void; used: () => number; stopForBudget: () => Promise<never> },
  table: CatalogTable,
  source: Source,
  state: Ledger['tables'][string],
): Promise<void> {
  const { ctx } = s;
  let batch: Prepared[] = [];
  let bytes = 2;
  const flush = async () => {
    if (batch.length === 0) return;
    let pieces = 0;
    const res = await ctx.target.restoreRows(table.name, `[${batch.map((p) => p.json).join(',')}]`);
    for (const p of batch) {
      const key = keyOf(table, p.row);
      for (const big of p.bigs) {
        const n = Math.max(1, Math.ceil(big.bytes.length / PIECE_BYTES));
        for (let i = 0; i < n; i++) {
          const off = i * PIECE_BYTES;
          await ctx.target.restoreCell(table.name, big.column, key, off, big.bytes.subarray(off, off + PIECE_BYTES).toString('hex'), i === n - 1);
          pieces++;
        }
      }
    }
    s.spend(res.rows_written + pieces * PIECE_WRITES);
    state.ratio = Math.max(state.ratio ?? 0, res.rows_written / batch.length);
    state.rows += batch.length;
    batch = [];
    bytes = 2;
    await s.save();
  };
  // How many rows more the day's budget lets this table send (estimated from its own ratio, else a generic one).
  const room = () => Math.floor((ctx.budget - s.used()) / (state.ratio ?? FIRST_ESTIMATE));
  // `lines` yields from the first row; the rows the ledger counts as sent are skipped.
  const startAt = state.rows;
  let index = 0;
  for await (const row of source.lines()) {
    if (index++ < startAt) continue;
    const prepared = prepareRow(table, row);
    const size = Buffer.byteLength(prepared.json) + 1;
    if (batch.length > 0 && bytes + size > RESTORE_BODY_BYTES) await flush();
    if (room() - batch.length < 1) {
      await flush();
      if (room() < 1) await s.stopForBudget();
    }
    batch.push(prepared);
    bytes += size;
  }
  await flush();
}

/** The files of the night: part by part, in the shards their rows name; only up to `filesMaxBytes`. */
async function restoreFiles(s: Step): Promise<void> {
  const { ctx, manifest, ledger, work } = s;
  const byId = [...manifest.files].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const wanted = new Set<string>();
  const skippedIds: string[] = [];
  let total = 0;
  let full = false;
  for (const f of byId) {
    if (full || (ctx.filesMaxBytes !== undefined && total + f.size > ctx.filesMaxBytes)) {
      full = true;
      skippedIds.push(f.id);
      continue;
    }
    total += f.size;
    wanted.add(f.id);
  }
  ledger.skippedFiles = skippedIds;
  const parts = new Map<string, typeof manifest.files>();
  for (const f of manifest.files) if (wanted.has(f.id)) parts.set(f.part, [...(parts.get(f.part) ?? []), f]);
  let done = 0;
  for (const asset of manifest.file_parts) {
    const entries = parts.get(asset.name);
    if (!entries || ledger.fileParts.includes(asset.name)) continue;
    const plain = await openPart(ctx.store, asset, ctx.identity, join(work, 'parts'));
    const dir = join(work, 'files', asset.name);
    await mkdir(dir, { recursive: true });
    try {
      await untar(plain, dir);
      for (const f of entries.sort((a, b) => (a.id < b.id ? -1 : 1))) {
        const bytes = await readFile(join(dir, f.id));
        if (bytes.length !== f.size) throw new RestoreError('file_size_mismatch');
        if (createHashOf(bytes) !== f.sha256) throw new RestoreError('file_hash_mismatch');
        await ctx.target.putFile(f.id, f.page_id, f.size, bytes);
        done++;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(plain, { force: true });
    }
    ledger.fileParts.push(asset.name);
    await s.save();
  }
  s.log(`dosyalar: ${done} yüklendi, ${skippedIds.length} atlandı`);
}

const createHashOf = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** The lagging rooms' states, into the rooms the reset emptied. */
async function restoreRooms(s: { ctx: RestoreContext; manifest: Manifest; work: string; log: (l: string) => void }): Promise<void> {
  const { ctx, manifest, work } = s;
  if (!manifest.rooms || manifest.rooms.length === 0 || !manifest.rooms_part) return;
  const plain = await openPart(ctx.store, manifest.rooms_part, ctx.identity, join(work, 'parts'));
  const dir = join(work, 'rooms');
  await mkdir(dir, { recursive: true });
  try {
    await untar(plain, dir);
    for (const room of manifest.rooms) {
      const bytes = await readFile(join(dir, room.page_id));
      if (createHashOf(bytes) !== room.sha256) throw new RestoreError('room_hash_mismatch');
      await ctx.target.putRoomState(room.page_id, bytes);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(plain, { force: true });
  }
  s.log(`odalar: ${manifest.rooms.length} durum geri yüklendi`);
}

/**
 * Loops `POST /api/backup/rooms/reset` until it answers `done` (`ernation-backup reset-rooms`, and the restore's last
 * step with `--reset-rooms`), printing the count of rooms each call emptied. `cursor`: where a stopped run continues
 * (undefined: the first call, which also has the Workspace DO forget its cache). Returns the number of calls.
 */
export async function resetRooms(
  target: Target,
  log: (line: string) => void,
  opts: { cursor?: string; onStep?: (cursor: string | null) => Promise<void> } = {},
): Promise<number> {
  let cursor = opts.cursor;
  let calls = 0;
  for (;;) {
    const step = await target.resetRooms(cursor);
    calls++;
    log(`Odalar sıfırlanıyor: ${step.reset} sayfa`);
    if (step.done) return calls;
    cursor = step.cursor ?? '';
    await opts.onStep?.(cursor);
  }
}
