// One nightly backup run: first the store's retention (prune.ts: list the sets, check the listing, plan,
// delete; a refused plan deletes nothing and fails the run once the night is stored), then D1 through the
// backup door, the change-log chain, new history items, new files and lagging rooms, each sealed with age
// and uploaded as a part to `parca-<date>`; then `d1.tar.gz.age` and the plain `manifest.json.gz` to
// `gece-<date>` last. A night counts only once its manifest is stored: a run killed between d1 and the
// manifest leaves a gece set with d1 alone, which every reader (retention, watch, the next night) ignores
// as a night and retention deletes once it is not among the 7 newest. Every upload but the manifest is
// checked to be age ciphertext first (P9-R82).
//
// Before all of it the catalog is read: a restore open on the target (RESTORE_MODE or `_restore_state`) skips the
// night with nothing pruned, read or reported (P9-R86). After the full tables are read their references and
// pairs are checked (consistency.ts, P9-R85): the tables involved are read once more, and what still does not
// hold goes into the manifest's `consistency` without failing the night.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip, gzipSync } from 'node:zlib';
import { manifestAssets, manifestSchema, type AppendPart, type Asset, type Cell, type Manifest, type SegmentItem } from '@ernation/shared/backup';
import { itemKey, type LiveItems } from './compact';
import { checkConsistency, involvedTables } from './consistency';
import { assertUploadable, encryptFile, tar, tarGz } from './crypt';
import { cellIndex, dumpIds, dumpRows, dumpTable, fetchById, NdjsonWriter, type IdItem } from './dump';
import { migrationHashes } from './migrations';
import { applyPrune, chooseNights, freshNightId, planStorePrune } from './prune';
import { ndjson, restoreOrder } from './restore';
import { loadManifests, MANIFEST } from './retention';
import type { BackupStore } from './store/types';
import { REPORT_CODE, type CatalogTable, type Target } from './target';

/** A part stays under 1.9 GiB (a GitHub release asset holds at most 2 GiB). */
export const PART_LIMIT_BYTES = Math.floor(1.9 * 1024 ** 3);
/**
 * An append chain with this many parts restarts (P9-R81): tonight's part is a fresh full base of the table
 * and the old parts stop being named, so their parca sets can go once retention drops the nights that
 * named them. Without it every night's parca set would stay for as long as the epoch lasts.
 */
export const CHAIN_MAX_PARTS = 30;

export type NightlyContext = {
  target: Target;
  store: BackupStore;
  recipients: string[];
  /**
   * The night to build on. Undefined (the CLI): the newest night in the store; when its manifest cannot be
   * read, none (a fresh full night), and the run alerts once the night is stored.
   */
  previous?: Manifest | null;
  now: number;
  tmp: string;
  repoDir: string;
  log(line: string): void;
  /**
   * Names of previous parts to re-pack (compact.ts `compactPlan`): their live items and files are fetched
   * again into new parts. Called once tonight's live ids are known.
   */
  compact?: (m: Manifest, live: LiveItems) => string[];
};

export class BackupError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'BackupError';
    this.code = code;
  }
}

/**
 * The night is stored, but something needs the owner: retention refused to delete anything, or the newest
 * night was unreadable (tonight is a fresh full night). The run fails so the owner hears of it.
 */
export class NightAlertError extends BackupError {
  readonly manifest: string;
  constructor(code: string, manifest: string) {
    super(code);
    this.name = 'NightAlertError';
    this.manifest = manifest;
  }
}

/**
 * The night was not taken: a restore is open on the target (P9-R86: RESTORE_MODE or `_restore_state`). Nothing
 * was read, uploaded, pruned or reported (a report would write into the database being restored); the CLI says
 * why and the morning watch notices the missing night.
 */
export class NightSkippedError extends BackupError {
  readonly manifest: string | null;
  constructor(manifest: string | null) {
    super('restore_open');
    this.name = 'NightSkippedError';
    this.manifest = manifest;
  }
}

/** Table names, file ids and page ids become file names inside the parts. */
const SAFE_NAME = /^[A-Za-z0-9_-]+$/;

type FileEntry = Manifest['files'][number];
type SegmentPart = Manifest['segments'][number]['parts'][number];
type FileRow = { id: string; page_id: string; size: number };
type FileRows = { live: FileRow[]; staged: number };

export async function nightly(ctx: NightlyContext): Promise<Manifest> {
  const started = performance.now();
  const finishedAt = () => ctx.now + Math.round(performance.now() - started);
  const { target, store } = ctx;
  let rowsRead = 0;
  /** The night's set is whole (manifest stored): a failure after this is the report's, not the night's. */
  let stored = false;
  try {
    await mkdir(ctx.tmp, { recursive: true });

    // The catalog first: a restore open on the target pauses the night before anything is pruned (P9-R86).
    const catalog = await target.catalog();
    if (catalog.restoring) throw new NightSkippedError(catalog.restoring.manifest);

    // 0. Retention, before anything is uploaded.
    const listed = await store.listSets();
    const { manifests, unreadable } = await loadManifests(store, listed, join(ctx.tmp, 'manifests'), ctx.previous ? [ctx.previous] : []);
    for (const name of unreadable) ctx.log(`yedek listesi okunamadı: ${name}`);
    const nights = chooseNights(listed, manifests);
    const previous = ctx.previous === undefined ? nights.build : ctx.previous;
    if (ctx.previous === undefined && nights.newestUnreadable) ctx.log(`en yeni yedek okunamadı (${nights.newestUnreadable}); bu gece tam yedek alınıyor`);
    const plan = await planStorePrune(store, listed, manifests, ctx.previous ?? nights.expectFrom, ctx.now);
    if (plan.refused) ctx.log(`budama reddedildi: ${plan.refused}`);
    await applyPrune(store, plan, ctx.log, errorCode);
    const alert = ctx.previous === undefined && nights.newestUnreadable ? 'previous_manifest_unreadable' : plan.refused;
    // Informational: a failed delete is counted as done.
    const storeSets = listed.length - plan.deleteSets.length;
    const id = await freshNightId(ctx.now, listed, store);
    const tag = id.slice('gece-'.length);
    const partSet = `parca-${tag}`;

    /** Encrypts a local file, uploads it as a part and removes the local copies. */
    const seal = async (file: string, name: string): Promise<Asset> => {
      const sealed = `${file}.age`;
      await encryptFile(file, sealed, ctx.recipients);
      await assertUploadable(name, sealed);
      const asset = await store.put(partSet, name, sealed);
      await rm(file, { force: true });
      await rm(sealed, { force: true });
      ctx.log(`yüklendi: ${partSet}/${name} (${asset.bytes} bayt)`);
      return asset;
    };

    // 1. Full tables and the segment tables' live ids → d1.tar.gz.age.
    // Checked before anything is read or uploaded: the manifest names the epoch its change-log chain is on.
    if (!catalog.epoch) throw new BackupError('catalog_epoch_missing');
    const migrations = await migrationHashes(catalog.migrations, ctx.repoDir);
    ctx.log(`katalog: ${catalog.tables.length} tablo, şema ${catalog.schema_version}, ${migrations.length} göç`);
    const d1Root = join(ctx.tmp, 'd1');
    await mkdir(join(d1Root, 'd1'), { recursive: true });
    const tables: Manifest['tables'] = [];
    const live = new Map<string, IdItem[]>();
    const fileRows: FileRows = { live: [], staged: 0 };
    for (const table of catalog.tables) {
      if (table.kind !== 'full' && table.kind !== 'segment') continue;
      if (!SAFE_NAME.test(table.name)) throw new BackupError('table_name_invalid');
      if (table.kind === 'full') {
        const onRow = table.name === 'files' ? fileRowReader(table, fileRows) : undefined;
        const dumped = await dumpTable(target, table, join(d1Root, 'd1', `${table.name}.ndjson`), onRow);
        tables.push({ name: table.name, kind: 'full', rows: dumped.rows, plain_sha256: dumped.plain_sha256 });
        rowsRead += dumped.rows;
        // Rows read per full table (P9-R68): the name and a count only.
        ctx.log(`${table.name}: ${dumped.rows}`);
      } else {
        const { items, sha256 } = await dumpIds(target, table, join(d1Root, 'd1', `${table.name}.ids`));
        live.set(table.name, items);
        tables.push({ name: table.name, kind: 'segment', rows: items.length, plain_sha256: sha256 });
      }
    }
    // The reads were not one snapshot (P9-R85): what does not hold is read again once, then recorded.
    const fullTables = catalog.tables.filter((t) => t.kind === 'full');
    const linesOf = (name: string) => ndjson(join(d1Root, 'd1', `${name}.ndjson`));
    let consistency = await checkConsistency(fullTables, linesOf);
    const rereads = involvedTables(consistency);
    if (rereads.length > 0) {
      ctx.log(`tutarlılık: ${rereads.length} tablo yeniden okunuyor (${rereads.join(', ')})`);
      for (const name of restoreOrder({ tables: fullTables }).filter((n) => rereads.includes(n))) {
        const table = fullTables.find((t) => t.name === name)!;
        if (name === 'files') {
          fileRows.live = [];
          fileRows.staged = 0;
        }
        const onRow = name === 'files' ? fileRowReader(table, fileRows) : undefined;
        const dumped = await dumpTable(target, table, join(d1Root, 'd1', `${name}.ndjson`), onRow);
        const at = tables.findIndex((t) => t.name === name);
        tables[at] = { name, kind: 'full', rows: dumped.rows, plain_sha256: dumped.plain_sha256 };
        rowsRead += dumped.rows;
      }
      consistency = await checkConsistency(fullTables, linesOf);
    }
    const orphanRows = consistency.orphans.reduce((n, o) => n + o.keys.length, 0);
    const pairRows = consistency.pairs.reduce((n, p) => n + p.keys.length, 0);
    // Counts and table names only in the log; the keys go to the manifest.
    if (orphanRows + pairRows > 0) ctx.log(`tutarlılık: ${orphanRows} satırın üst satırı yok, ${pairRows} eş tutmuyor (geceye kaydedildi)`);
    const d1Plain = join(ctx.tmp, 'd1.tar.gz');
    const d1Sealed = `${d1Plain}.age`;
    await tarGz(d1Root, d1Plain);
    await rm(d1Root, { recursive: true, force: true });
    await encryptFile(d1Plain, d1Sealed, ctx.recipients);
    await rm(d1Plain, { force: true });
    ctx.log(`d1: ${tables.length} tablo, ${rowsRead} satır`);

    // Parts to re-pack, decided on tonight's live ids and files.
    const liveItems: LiveItems = {
      files: new Set(fileRows.live.map((f) => f.id)),
      items: new Map([...live].map(([t, items]) => [t, new Set(items.map(([itemId, bytes, at]) => itemKey(itemId, at, bytes)))])),
    };
    const compact = new Set(previous && ctx.compact ? ctx.compact(previous, liveItems) : []);
    if (compact.size > 0) ctx.log(`sıkıştırılacak: ${[...compact].sort().join(', ')}`);

    // 2. Append tables: the chain of the current epoch continues after `through`; a new epoch starts a new
    // chain; a chain of CHAIN_MAX_PARTS parts restarts with a full base (its part numbers continue, so a
    // name is never reused within the epoch).
    const appends: Manifest['appends'] = [];
    for (const table of catalog.tables.filter((t) => t.kind === 'append')) {
      if (!SAFE_NAME.test(table.name)) throw new BackupError('table_name_invalid');
      const previousChain = previous?.epoch === catalog.epoch ? previous.appends.find((a) => a.table === table.name) : undefined;
      const restart = previousChain !== undefined && previousChain.parts.length >= CHAIN_MAX_PARTS;
      const chain = restart ? undefined : previousChain;
      const parts: AppendPart[] = chain ? [...chain.parts] : [];
      const number = (previousChain ? partNumber(previousChain.parts.at(-1)?.name, previousChain.parts.length) : 0) + 1;
      const out = new NdjsonWriter(join(ctx.tmp, `${table.name}.ndjson`));
      const { first, last } = await dumpRows(target, table, out, chain ? { after: chain.through } : {});
      const written = await out.close();
      if ((last !== null && typeof last !== 'number') || (first !== null && typeof first !== 'number')) throw new BackupError('append_cursor_invalid');
      const through = last ?? chain?.through ?? 0;
      if (written.rows > 0) {
        const name = `${table.name}-${catalog.epoch.slice(0, 8)}-${number}.ndjson.gz.age`;
        const gz = `${out.path}.gz`;
        await gzipFile(out.path, gz);
        parts.push({ ...(await seal(gz, name)), rows: written.rows, first: first!, through, plain_sha256: written.sha256 });
      }
      await rm(out.path, { force: true });
      appends.push({ table: table.name, epoch: catalog.epoch, through, parts });
      // The chain's coverage (manifest.ts: what the restore check compares).
      tables.push({
        name: table.name,
        kind: 'append',
        rows: parts.reduce((n, p) => n + p.rows, 0),
        plain_sha256: createHash('sha256').update(parts.map((p) => p.plain_sha256).join('')).digest('hex'),
      });
      rowsRead += written.rows;
      if (restart) ctx.log(`${table.name}: zincir yeniden başladı (${number}. parça), ${written.rows} satır`);
      else ctx.log(`${table.name}: ${chain ? 'zincir sürüyor' : 'yeni zincir'}, ${written.rows} yeni satır`);
    }

    // 3. Segment tables: live items no kept previous part holds (same id, at and bytes), fetched by id.
    const segments: Manifest['segments'] = [];
    for (const table of catalog.tables.filter((t) => t.kind === 'segment')) {
      const items = live.get(table.name) ?? [];
      const kept = (previous?.segments.find((s) => s.table === table.name)?.parts ?? []).filter((p) => !compact.has(p.name));
      const have = new Set(kept.flatMap((p) => p.items.map(([itemId, at, bytes]) => itemKey(itemId, at, bytes))));
      const wanted = new Map(items.filter(([itemId, bytes, at]) => !have.has(itemKey(itemId, at, bytes))).map((i) => [i[0], i]));
      const idAt = cellIndex(table, table.key?.[0] ?? '');
      const parts: SegmentPart[] = [...kept];
      let writer: NdjsonWriter | null = null;
      let partItems: SegmentItem[] = [];
      let fetched = 0;
      const finish = async () => {
        if (!writer) return;
        const { bytes } = await writer.close();
        const name = `${table.name}-${tag}-${parts.length - kept.length + 1}.ndjson.gz.age`;
        const gz = `${writer.path}.gz`;
        await gzipFile(writer.path, gz);
        await rm(writer.path, { force: true });
        parts.push({ ...(await seal(gz, name)), items: partItems, total_bytes: bytes });
        writer = null;
        partItems = [];
      };
      await fetchById(target, table, [...wanted.keys()], async (row) => {
        const item = wanted.get(String(row[idAt]));
        if (!item) return;
        const size = Buffer.byteLength(JSON.stringify(row)) + 1;
        if (writer && writer.bytes + size > PART_LIMIT_BYTES) await finish();
        writer ??= new NdjsonWriter(join(ctx.tmp, `${table.name}-${parts.length + 1}.ndjson`));
        await writer.write([row]);
        partItems.push([item[0], item[2], item[1]]);
        fetched++;
      });
      await finish();
      rowsRead += fetched;
      segments.push({ table: table.name, parts });
      ctx.log(`${table.name}: ${items.length} canlı öğe, ${fetched} yeni öğe alındı`);
    }

    // 4. Files: rows of the files table no kept previous part holds, downloaded into tar parts.
    const keptFileParts = (previous?.file_parts ?? []).filter((p) => !compact.has(p.name));
    const keptPartNames = new Set(keptFileParts.map((p) => p.name));
    const liveFileIds = liveItems.files;
    const files: FileEntry[] = (previous?.files ?? []).filter((f) => keptPartNames.has(f.part) && liveFileIds.has(f.id));
    const haveFiles = new Set(files.map((f) => f.id));
    const fileParts: Manifest['file_parts'] = [...keptFileParts];
    const dangling: string[] = [];
    let filesDir: string | null = null;
    let pendingFiles: Omit<FileEntry, 'part'>[] = [];
    let partBytes = 0;
    const finishFiles = async () => {
      if (!filesDir) return;
      const n = fileParts.length - keptFileParts.length + 1;
      const name = `files-${tag}-${n}.tar.age`;
      const tarFile = join(ctx.tmp, `files-${n}.tar`);
      await tar(filesDir, tarFile);
      await rm(filesDir, { recursive: true, force: true });
      fileParts.push({ ...(await seal(tarFile, name)), total_bytes: partBytes });
      files.push(...pendingFiles.map((f) => ({ ...f, part: name })));
      filesDir = null;
      pendingFiles = [];
      partBytes = 0;
    };
    const newFiles = fileRows.live.filter((f) => !haveFiles.has(f.id)).sort((a, b) => compare(a.id, b.id));
    for (const row of newFiles) {
      if (!SAFE_NAME.test(row.id)) throw new BackupError('file_id_invalid');
      if (filesDir && partBytes + row.size > PART_LIMIT_BYTES) await finishFiles();
      const res = await target.file(row.id);
      if (!res) {
        dangling.push(row.id);
        continue;
      }
      if (!filesDir) {
        filesDir = join(ctx.tmp, `files-${fileParts.length - keptFileParts.length + 1}`);
        await mkdir(filesDir, { recursive: true });
      }
      const saved = await saveBody(res, join(filesDir, row.id));
      if (saved.bytes !== row.size) throw new BackupError('file_size_mismatch');
      pendingFiles.push({ id: row.id, page_id: row.page_id, size: row.size, sha256: saved.sha256 });
      partBytes += saved.bytes;
    }
    await finishFiles();
    files.sort((a, b) => compare(a.id, b.id));
    ctx.log(`dosyalar: ${liveFileIds.size} canlı, ${newFiles.length - dangling.length} yeni, ${dangling.length} kayıp, ${fileRows.staged} bekleyen`);

    // 5. Rooms whose D1 copy lags: their whole state, every night.
    const rooms: NonNullable<Manifest['rooms']> = [];
    let roomsPart: Asset | null = null;
    const lagging = (await target.rooms()).sort((a, b) => compare(a.page_id, b.page_id));
    if (lagging.length > 0) {
      const roomsDir = join(ctx.tmp, 'rooms');
      await mkdir(roomsDir, { recursive: true });
      for (const room of lagging) {
        if (!SAFE_NAME.test(room.page_id)) throw new BackupError('room_id_invalid');
        const state = await target.roomState(room.page_id);
        // Gone since the list, or empty (a stale lag row: nothing to restore, P9-R89).
        if (!state || state.length === 0) continue;
        await writeFile(join(roomsDir, room.page_id), state);
        rooms.push({ page_id: room.page_id, sha256: createHash('sha256').update(state).digest('hex') });
      }
      if (rooms.length > 0) {
        const tarFile = join(ctx.tmp, 'rooms.tar');
        await tar(roomsDir, tarFile);
        roomsPart = await seal(tarFile, 'rooms.tar.age');
      }
      await rm(roomsDir, { recursive: true, force: true });
    }
    ctx.log(`odalar: ${lagging.length} geride, ${rooms.length} durum alındı`);

    // 6. The night's set, last: d1, then the manifest.
    await assertUploadable('d1.tar.gz.age', d1Sealed);
    const d1 = await store.put(id, 'd1.tar.gz.age', d1Sealed);
    ctx.log(`yüklendi: ${id}/d1.tar.gz.age (${d1.bytes} bayt)`);
    const manifest = manifestSchema.parse({
      v: 1,
      id,
      created_at: ctx.now,
      origin: target.origin,
      epoch: catalog.epoch,
      schema_version: catalog.schema_version,
      migrations,
      store_sets: storeSets,
      store_nights: plan.nights,
      d1,
      tables,
      appends,
      segments,
      files,
      file_parts: fileParts,
      rooms,
      rooms_part: roomsPart,
      dangling: { files: dangling.sort(compare) },
      stats: {
        requests: target.requests,
        rows: rowsRead,
        seconds: Math.round((performance.now() - started) / 100) / 10,
        first_night: previous === null,
        staged: fileRows.staged,
      },
      consistency: { rereads, orphans: consistency.orphans, pairs: consistency.pairs },
    } satisfies Manifest);
    const manifestFile = join(ctx.tmp, 'manifest.json.gz');
    await writeFile(manifestFile, gzipSync(JSON.stringify(manifest)));
    const manifestAsset = await store.put(id, MANIFEST, manifestFile);
    stored = true;
    ctx.log(`yüklendi: ${id}/${MANIFEST}`);
    if (alert) {
      // The night is whole; the alert is what fails it (Task 3 tells the owner at once).
      await target
        .report({ kind: 'nightly', ok: false, started_at: ctx.now, finished_at: finishedAt(), code: alert })
        .catch((e: unknown) => ctx.log(`rapor gönderilemedi: ${errorCode(e)}`));
      throw new NightAlertError(alert, id);
    }
    try {
      await target.report({
        kind: 'nightly',
        ok: true,
        started_at: ctx.now,
        finished_at: finishedAt(),
        manifest: id,
        bytes: namedBytes(manifest) + manifestAsset.bytes,
        files: manifest.files.length,
      });
    } catch (e) {
      // The night is stored; an `ok: false` now would record a failure that did not happen.
      ctx.log(`rapor gönderilemedi: ${errorCode(e)}`);
      throw e;
    }
    return manifest;
  } catch (e) {
    if (stored) throw e;
    if (e instanceof NightSkippedError) {
      ctx.log(`yedek atlandı: hedefte açık bir geri yükleme var${e.manifest ? ` (${e.manifest})` : ''}`);
      throw e;
    }
    const code = errorCode(e);
    ctx.log(`yedek başarısız: ${code}`);
    try {
      await target.report({ kind: 'nightly', ok: false, started_at: ctx.now, finished_at: finishedAt(), code });
    } catch {
      // The door is down too; the Worker's staleness alert covers a night with no report.
    }
    throw e;
  } finally {
    await rm(ctx.tmp, { recursive: true, force: true });
  }
}

/**
 * Reads the files table's rows as they are dumped: a row with a page is a file to back up; a page-less row
 * is an upload staged through `/v1/file_uploads` and not yet attached (P9-R67), counted and never
 * downloaded (its row still travels in d1/files.ndjson; the restore's close drops it).
 */
function fileRowReader(table: CatalogTable, out: FileRows): (row: Cell[]) => void {
  const at = { id: cellIndex(table, 'id'), page: cellIndex(table, 'page_id'), size: cellIndex(table, 'size') };
  return (row) => {
    if (row[at.page] === null) {
      out.staged++;
      return;
    }
    const size = row[at.size];
    if (typeof size !== 'number') throw new BackupError('file_size_mismatch');
    out.live.push({ id: String(row[at.id]), page_id: String(row[at.page]), size });
  };
}

/** The number at the end of an append part's name (`<table>-<epoch8>-<n>.ndjson.gz.age`), else `fallback`. */
function partNumber(name: string | undefined, fallback: number): number {
  const n = name ? /-(\d+)\.ndjson\.gz\.age$/.exec(name)?.[1] : undefined;
  return n ? Number(n) : fallback;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function gzipFile(src: string, dst: string): Promise<void> {
  await pipeline(createReadStream(src), createGzip(), createWriteStream(dst));
}

async function saveBody(res: Response, file: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256');
  let bytes = 0;
  const fh = await open(file, 'w');
  try {
    if (res.body) {
      for await (const chunk of res.body) {
        hash.update(chunk);
        bytes += chunk.length;
        await fh.write(chunk);
      }
    }
  } finally {
    await fh.close();
  }
  return { bytes, sha256: hash.digest('hex') };
}

/** A failure's code as Task 3's report takes it (`[a-z_]`, ≤ 40), else `backup_failed`. */
export function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && REPORT_CODE.test(code) ? code : 'backup_failed';
}

/** Bytes of every asset the manifest names (a restore needs them all), carried parts of older sets included. */
function namedBytes(m: Manifest): number {
  return manifestAssets(m).reduce((n, a) => n + a.bytes, 0);
}
