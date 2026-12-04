// One nightly backup run: first the store's retention (list the sets, plan, delete; a refused plan
// deletes nothing and fails the run once the night is stored), then D1 through the backup door, the
// change-log chain, new history items, new files and lagging rooms, each sealed with age and uploaded as a
// part to `parca-<date>`; then `d1.tar.gz.age` and the plain `manifest.json.gz` to `gece-<date>` last, so
// a `gece` set exists only when its night is whole.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip, gunzipSync, gzipSync } from 'node:zlib';
import { manifestSchema, type AppendPart, type Asset, type Cell, type Manifest, type SegmentItem } from '@ernation/shared/backup';
import { itemKey, type LiveItems } from './compact';
import { encryptFile, tar, tarGz } from './crypt';
import { cellIndex, dumpIds, dumpRows, dumpTable, fetchById, NdjsonWriter, type IdItem } from './dump';
import { migrationHashes } from './migrations';
import { loadManifests, MANIFEST, nightOrder, prunePlan, type PruneRefusal } from './retention';
import type { BackupStore, SetInfo } from './store/types';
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
  previous: Manifest | null;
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

/** The night is stored, but retention refused to delete anything: the run fails so the owner hears of it. */
export class PruneRefusedError extends BackupError {
  readonly manifest: string;
  constructor(code: PruneRefusal, manifest: string) {
    super(code);
    this.name = 'PruneRefusedError';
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
  const { target, store, previous } = ctx;
  let rowsRead = 0;
  /** The night's set is whole (manifest stored): a failure after this is the report's, not the night's. */
  let stored = false;
  try {
    await mkdir(ctx.tmp, { recursive: true });

    // 0. Retention, before anything is uploaded: `store_sets` is what is left.
    const listed = await store.listSets();
    const { manifests, unreadable } = await loadManifests(store, listed, join(ctx.tmp, 'manifests'), previous ? [previous] : []);
    for (const name of unreadable) ctx.log(`yedek listesi okunamadı: ${name}`);
    const plan = prunePlan(listed, manifests, ctx.now, previous);
    if (plan.refused) ctx.log(`budama reddedildi: ${plan.refused}`);
    for (const set of plan.deleteSets) {
      try {
        await store.deleteSet(set);
        ctx.log(`budandı: ${set}`);
      } catch (e) {
        ctx.log(`budanamadı: ${set} (${errorCode(e)})`);
      }
    }
    for (const a of plan.deleteAssets) {
      try {
        await store.deleteAsset(a.set, a.name);
        ctx.log(`budandı: ${a.set}/${a.name}`);
      } catch (e) {
        ctx.log(`budanamadı: ${a.set}/${a.name} (${errorCode(e)})`);
      }
    }
    // A failed delete is counted as done: the next night's listing may then be larger than recorded, never
    // smaller, so a half-done delete (release gone, tag left) cannot trip prune_store_shrank.
    const storeSets = listed.length - plan.deleteSets.length;
    const id = nightSetId(ctx.now, listed);
    const tag = id.slice('gece-'.length);
    const partSet = `parca-${tag}`;

    /** Encrypts a local file, uploads it as a part and removes the local copies. */
    const seal = async (file: string, name: string): Promise<Asset> => {
      const sealed = `${file}.age`;
      await encryptFile(file, sealed, ctx.recipients);
      const asset = await store.put(partSet, name, sealed);
      await rm(file, { force: true });
      await rm(sealed, { force: true });
      ctx.log(`yüklendi: ${partSet}/${name} (${asset.bytes} bayt)`);
      return asset;
    };

    // 1. Catalog, full tables and the segment tables' live ids → d1.tar.gz.age.
    const catalog = await target.catalog();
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
        if (!state) continue;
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
    } satisfies Manifest);
    const manifestFile = join(ctx.tmp, 'manifest.json.gz');
    await writeFile(manifestFile, gzipSync(JSON.stringify(manifest)));
    const manifestAsset = await store.put(id, MANIFEST, manifestFile);
    stored = true;
    ctx.log(`yüklendi: ${id}/${MANIFEST}`);
    if (plan.refused) {
      // The night is whole; the refusal is what fails it (Task 3 tells the owner at once).
      await target
        .report({ kind: 'nightly', ok: false, started_at: ctx.now, finished_at: finishedAt(), code: plan.refused })
        .catch((e: unknown) => ctx.log(`rapor gönderilemedi: ${errorCode(e)}`));
      throw new PruneRefusedError(plan.refused, id);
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

/** The newest complete night's manifest in the store (a `gece` set with its manifest), or null. */
export async function loadPrevious(store: BackupStore, tmp: string): Promise<Manifest | null> {
  const nights = (await store.listSets())
    .filter((s) => s.assets.some((a) => a.name === MANIFEST))
    .map((s) => ({ s, order: nightOrder(s.name) }))
    .filter((n): n is { s: SetInfo; order: [string, number] } => n.order !== null)
    .sort((a, b) => compare(b.order[0], a.order[0]) || b.order[1] - a.order[1]);
  const newest = nights[0];
  if (!newest) return null;
  await mkdir(tmp, { recursive: true });
  const file = join(tmp, `previous-${newest.s.name}.json.gz`);
  try {
    await store.get(newest.s.name, MANIFEST, file);
    return manifestSchema.parse(JSON.parse(gunzipSync(await readFile(file)).toString('utf8')));
  } finally {
    await rm(file, { force: true });
  }
}

/** `gece-<date>`, or `gece-<date>-<n>` when that night (or its parts) already has a set. */
export function nightSetId(now: number, sets: SetInfo[]): string {
  const date = new Date(now).toISOString().slice(0, 10);
  const taken = new Set(sets.map((s) => s.name));
  for (let n = 1; ; n++) {
    const tag = n === 1 ? date : `${date}-${n}`;
    if (!taken.has(`gece-${tag}`) && !taken.has(`parca-${tag}`)) return `gece-${tag}`;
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
  const assets: Asset[] = [m.d1, ...m.appends.flatMap((a) => a.parts), ...m.segments.flatMap((s) => s.parts), ...m.file_parts, ...(m.rooms_part ? [m.rooms_part] : [])];
  return assets.reduce((n, a) => n + a.bytes, 0);
}
