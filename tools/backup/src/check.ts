// The restore check (Plan 9 Task 6): the restored target is dumped again through the door and compared with the
// night it came from, table by table (rows and the SHA-256 of their NDJSON), each restored file by its SHA-256,
// each lagging room's state, the search index, and the values a restore cannot reproduce by rule (F18). The report
// (Turkish, `report.md` and `report.json`) holds counts, table names and ids only, never a cell, title or file name.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DERIVED, type Cell, type Manifest } from '@ernation/shared/backup';
import { cellIndex, dumpIds, dumpRows, fetchById, keyOf, NdjsonWriter } from './dump';
import type { Orphans } from './consistency';
import { DROPPED_FILE, loadManifest, openD1, openPart, ndjson, readDropped } from './restore';
import { gunzipSync } from 'node:zlib';
import type { BackupStore } from './store/types';
import { TargetError, type CatalogTable, type Target } from './target';

export type Diff = { table?: string; file?: string; kind: 'rows' | 'hash' | 'missing' | 'size' | 'fts' | 'derived' | 'maintenance' };
export type Warning = { kind: 'dangling'; table: string; column: string; count: number };
export type CheckResult = { diffs: Diff[]; warnings: Warning[] };

export type CheckContext = {
  manifestId: string;
  store: BackupStore;
  target: Target;
  identity: string;
  tmp: string;
  /** Where `report.md` and `report.json` go (default `<tmp>/report`). */
  reportDir?: string;
  /** The checkout the restore ran from (the migrations' hashes are read there). */
  repoDir?: string;
  /** Files a `--files-max-bytes` restore left out: listed in the report, not diffs. */
  skippedFiles?: string[];
  /**
   * Rows the restore left out because the night lacks their parent (P9-R85): listed in the report, not diffs.
   * Default: the restore's `restore-dropped.json` in `reportDir`.
   */
  dropped?: Orphans[];
  log?: (line: string) => void;
};

/** Keys of `meta` the check leaves out of the by-hash comparison: the derived ones and the owner's maintenance flag. */
const META_LEFT_OUT = [...DERIVED.metaKeys, 'maintenance'];

/** `DERIVED.rows` entries are `<column> IS NULL`: a row filter for the tool. */
function leftOut(table: CatalogTable): ((row: Cell[]) => boolean) | null {
  const rule = DERIVED.rows[table.name];
  const column = rule ? /^(\w+) IS NULL$/.exec(rule)?.[1] : undefined;
  if (!column) return null;
  const at = cellIndex(table, column);
  return (row) => row[at] === null;
}

/** Rows and SHA-256 of an NDJSON file's lines, leaving out the rows `skip` names. */
async function hashLines(file: string, skip: ((row: Cell[]) => boolean) | null): Promise<{ rows: number; sha: string }> {
  const hash = createHash('sha256');
  let rows = 0;
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line === '') continue;
    if (skip && skip(JSON.parse(line) as Cell[])) continue;
    hash.update(`${line}\n`);
    rows++;
  }
  return { rows, sha: hash.digest('hex') };
}

const sha256 = (b: Buffer | Uint8Array) => createHash('sha256').update(b).digest('hex');

export async function check(ctx: CheckContext): Promise<CheckResult> {
  const log = ctx.log ?? (() => undefined);
  await mkdir(ctx.tmp, { recursive: true });
  const reportDir = ctx.reportDir ?? join(ctx.tmp, 'report');
  const diffs: Diff[] = [];
  const warnings: Warning[] = [];
  let later: string[] = [];
  let manifest: Manifest | null = null;
  let complete = false;
  // A report of an earlier run never stands for this one: it goes before anything is read.
  await rm(join(reportDir, 'report.md'), { force: true });
  await rm(join(reportDir, 'report.json'), { force: true });
  const dropped = ctx.dropped ?? (await readDropped(join(reportDir, DROPPED_FILE)));
  const droppedKeys = new Map<string, Set<string>>();
  for (const o of dropped) droppedKeys.set(o.table, new Set([...(droppedKeys.get(o.table) ?? []), ...o.keys]));
  try {
    manifest = await loadManifest(ctx.store, ctx.manifestId, join(ctx.tmp, 'manifest'));
    const d1 = await openD1(ctx.store, manifest, ctx.identity, ctx.tmp);
    const catalog = await ctx.target.catalog();
    const byName = new Map(catalog.tables.map((t) => [t.name, t]));
    const diff = (d: Diff) => void diffs.push(d);
    const filesRows: { id: string; size: number; shard: number | null; page: string }[] = [];
    const pageIds = new Set<string>();
    const refs: { table: string; column: string; values: string[] }[] = [];
    const collect = (table: CatalogTable, row: Cell[]) => {
      const col = (c: string) => (table.columns.includes(c) ? row[cellIndex(table, c)] : undefined);
      if (table.name === 'pages') pageIds.add(String(col('id')));
      for (const c of ['parent_id', 'page_id']) {
        const v = col(c);
        if ((table.name === 'pages' && c === 'parent_id') || (c === 'page_id' && ['files', 'history', 'comments'].includes(table.name))) {
          if (typeof v === 'string' && v !== '') {
            let r = refs.find((x) => x.table === table.name && x.column === c);
            if (!r) refs.push((r = { table: table.name, column: c, values: [] }));
            r.values.push(v);
          }
        }
      }
    };

    // Tables.
    for (const t of manifest.tables) {
      const table = byName.get(t.name);
      if (!table) {
        diff({ table: t.name, kind: 'rows' });
        continue;
      }
      if (DERIVED.tables.includes(t.name)) continue;
      if (t.kind === 'full') {
        const mine = new NdjsonWriter(join(ctx.tmp, `${t.name}.target.ndjson`));
        await dumpRows(ctx.target, table, mine, {
          onRow: (row) => {
            collect(table, row);
            if (t.name === 'files') {
              const page = row[cellIndex(table, 'page_id')];
              if (page !== null) filesRows.push({ id: String(row[cellIndex(table, 'id')]), size: Number(row[cellIndex(table, 'size')]), shard: table.columns.includes('shard') ? Number(row[cellIndex(table, 'shard')]) : 0, page: String(page) });
            }
          },
        });
        await mine.close();
        const skip = t.name === 'meta' ? metaSkip(table) : leftOut(table);
        // The night's side leaves out the rows the restore dropped (their parent is not in the night).
        const gone = droppedKeys.get(t.name);
        const nightSkip = gone ? (row: Cell[]) => gone.has(JSON.stringify(keyOf(table, row))) || (skip?.(row) ?? false) : skip;
        const a = await hashLines(join(d1, `${t.name}.ndjson`), nightSkip);
        const b = await hashLines(mine.path, skip);
        await rm(mine.path, { force: true });
        if (a.rows !== b.rows || a.sha !== b.sha) diff({ table: t.name, kind: 'rows' });
        if (t.name === 'meta') await derivedMeta(ctx, manifest, table, diff, filesRows);
      } else if (t.kind === 'segment') {
        await checkSegment(ctx, manifest, table, d1, diff, (row) => collect(table, row));
      } else {
        await checkAppend(ctx, manifest, table, diff);
      }
    }
    // file_shards: recounted from the restored files rows.
    const shards = byName.get('file_shards');
    if (shards) {
      const sums = new Map<number, number>();
      for (const f of filesRows) sums.set(f.shard ?? 0, (sums.get(f.shard ?? 0) ?? 0) + f.size);
      const out = new NdjsonWriter(join(ctx.tmp, 'file_shards.ndjson'));
      const seen = new Map<number, number>();
      await dumpRows(ctx.target, shards, out, { onRow: (row) => void seen.set(Number(row[cellIndex(shards, 'shard')]), Number(row[cellIndex(shards, 'bytes')])) });
      await out.close();
      await rm(out.path, { force: true });
      const bad = [...sums].some(([s, n]) => seen.get(s) !== n) || [...seen].some(([s, n]) => n !== (sums.get(s) ?? 0));
      if (bad) diff({ table: 'file_shards', kind: 'derived' });
    }

    // Migrations: by name against the manifest's set; later ones are the report's "Sonraki göçler".
    const names = new Set(catalog.migrations);
    for (const m of manifest.migrations) if (!names.has(m.name)) diff({ table: 'd1_migrations', kind: 'derived' });
    later = catalog.migrations.filter((n) => !manifest!.migrations.some((m) => m.name === n));

    // The search index.
    try {
      const fts = await ctx.target.restoreFts();
      if (!(fts.indexed === fts.pages && fts.integrity === 'ok')) diff({ kind: 'fts' });
    } catch (e) {
      if (!(e instanceof TargetError)) throw e;
      diff({ kind: 'fts' });
    }

    // Files.
    const skipped = new Set(ctx.skippedFiles ?? []);
    for (const f of manifest.files) {
      if (skipped.has(f.id)) continue;
      const res = await ctx.target.file(f.id);
      if (!res) {
        diff({ file: f.id, kind: 'missing' });
        continue;
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length !== f.size) diff({ file: f.id, kind: 'size' });
      else if (sha256(bytes) !== f.sha256) diff({ file: f.id, kind: 'hash' });
    }

    // Lagging rooms.
    for (const room of manifest.rooms ?? []) {
      const state = await ctx.target.roomState(room.page_id);
      if (!state) diff({ file: room.page_id, kind: 'missing' });
      else if (sha256(state) !== room.sha256) diff({ file: room.page_id, kind: 'hash' });
    }

    // References that point nowhere (a row written after its parent's table was read): warnings only.
    if (byName.has('pages')) {
      for (const r of refs) {
        const count = r.values.filter((v) => !pageIds.has(v)).length;
        if (count > 0) warnings.push({ kind: 'dangling', table: r.table, column: r.column, count });
      }
    }
    log(`kontrol: ${diffs.length} fark, ${warnings.length} uyarı`);
    complete = true;
    return { diffs, warnings };
  } finally {
    // The report says "no differences" only for a check that ran to its end; an aborted one says it did not finish.
    if (complete && manifest) await writeReport(reportDir, manifest, { diffs, warnings }, ctx.skippedFiles ?? [], later, dropped);
    else await writeIncompleteReport(reportDir, ctx.manifestId);
    await rm(join(ctx.tmp, 'd1x'), { recursive: true, force: true });
  }
}

/** `meta` rows the by-hash comparison leaves out. */
function metaSkip(table: CatalogTable): (row: Cell[]) => boolean {
  const at = cellIndex(table, 'key');
  return (row) => META_LEFT_OUT.includes(String(row[at]));
}

/** The derived `meta` values, by rule: a fresh epoch, a 16-hex (or never-bumped) rooms epoch, `files_bytes` = the files' bytes. */
async function derivedMeta(ctx: CheckContext, manifest: Manifest, table: CatalogTable, diff: (d: Diff) => void, files: { size: number }[]): Promise<void> {
  const values = new Map<string, string>();
  const out = new NdjsonWriter(join(ctx.tmp, 'meta.derived.ndjson'));
  await dumpRows(ctx.target, table, out, { onRow: (row) => void values.set(String(row[cellIndex(table, 'key')]), String(row[cellIndex(table, 'value')])) });
  await out.close();
  await rm(out.path, { force: true });
  const epoch = values.get('epoch');
  const rooms = values.get('rooms_epoch');
  const bytes = values.get('files_bytes');
  const total = files.reduce((n, f) => n + f.size, 0);
  // The owner's maintenance flag is never restored: a restored workspace that holds it on is a finding.
  if (values.get('maintenance') === '1') diff({ table: 'meta', kind: 'maintenance' });
  if (!epoch || epoch === manifest.epoch) diff({ table: 'meta', kind: 'derived' });
  else if (rooms !== undefined && rooms !== '0' && !/^[0-9a-f]{16}$/.test(rooms)) diff({ table: 'meta', kind: 'derived' });
  else if (bytes !== undefined && bytes !== String(total)) diff({ table: 'meta', kind: 'derived' });
}

/** A segment table: the target's live ids equal the night's, and each live item's row equals the part's. */
async function checkSegment(ctx: CheckContext, m: Manifest, table: CatalogTable, d1: string, diff: (d: Diff) => void, onRow: (row: Cell[]) => void): Promise<void> {
  const mine = await dumpIds(ctx.target, table, join(ctx.tmp, `${table.name}.target.ids`));
  await rm(join(ctx.tmp, `${table.name}.target.ids`), { force: true });
  const want = m.tables.find((t) => t.name === table.name)!;
  if (mine.sha256 !== want.plain_sha256 || mine.items.length !== want.rows) diff({ table: table.name, kind: 'rows' });
  const live = new Set<string>();
  for await (const [id, bytes, at] of ndjson(join(d1, `${table.name}.ids`))) live.add(`${id}|${at}|${bytes}`);
  const idAt = cellIndex(table, table.key?.[0] ?? '');
  const expected = new Map<string, string>();
  for (const part of m.segments.find((s) => s.table === table.name)?.parts ?? []) {
    if (!part.items.some(([id, at, bytes]) => live.has(`${id}|${at}|${bytes}`))) continue;
    const plain = await openPart(ctx.store, part, ctx.identity, join(ctx.tmp, 'parts'));
    const file = plain.replace(/\.gz$/, '');
    await writeFile(file, gunzipSync(await readFile(plain)));
    try {
      let i = 0;
      for await (const row of ndjson(file)) {
        const item = part.items[i++];
        const id = String(row[idAt]);
        if (item && live.has(`${item[0]}|${item[1]}|${item[2]}`) && !expected.has(id)) expected.set(id, JSON.stringify(row));
      }
    } finally {
      await rm(plain, { force: true });
      await rm(file, { force: true });
    }
  }
  let bad = false;
  const found = new Set<string>();
  await fetchById(ctx.target, table, [...expected.keys()].sort(), async (row) => {
    onRow(row);
    const id = String(row[idAt]);
    found.add(id);
    if (JSON.stringify(row) !== expected.get(id)) bad = true;
  });
  if (bad || found.size !== expected.size) diff({ table: table.name, kind: 'hash' });
}

/** An append table: the target's rows, split at each part's first and last key, hash like the parts' plain NDJSON. */
async function checkAppend(ctx: CheckContext, m: Manifest, table: CatalogTable, diff: (d: Diff) => void): Promise<void> {
  const chain = m.appends.find((a) => a.table === table.name);
  const parts = chain && chain.epoch === m.epoch ? chain.parts : [];
  const hashes = parts.map(() => createHash('sha256'));
  const counts = parts.map(() => 0);
  let outside = 0;
  const out = new NdjsonWriter(join(ctx.tmp, `${table.name}.target.ndjson`));
  await dumpRows(ctx.target, table, out, {
    onRow: (row) => {
      const key = keyOf(table, row);
      const at = typeof key === 'number' ? parts.findIndex((p) => key >= p.first && key <= p.through) : -1;
      if (at < 0) outside++;
      else {
        hashes[at]!.update(`${JSON.stringify(row)}\n`);
        counts[at]!++;
      }
    },
  });
  await out.close();
  await rm(out.path, { force: true });
  const ok = outside === 0 && parts.every((p, i) => counts[i] === p.rows && hashes[i]!.digest('hex') === p.plain_sha256);
  if (!ok) diff({ table: table.name, kind: 'rows' });
}

const KIND_TEXT: Record<Diff['kind'], string> = {
  rows: 'satırlar farklı',
  hash: 'özet farklı',
  missing: 'eksik',
  size: 'boyut farklı',
  fts: 'arama dizini tutarsız',
  derived: 'türetilmiş değer kurala uymuyor',
  maintenance: 'bakım bayrağı açık (geri yükleme onu kopyalamaz)',
};

/** `report.md` (Turkish: Özet, Farklar, Uyarılar, Atlanan dosyalar, Sonraki göçler) and `report.json`; counts, table names and ids only. */
async function writeReport(dir: string, m: Manifest, r: CheckResult, skipped: string[], later: string[], dropped: Orphans[] = []): Promise<void> {
  await mkdir(dir, { recursive: true });
  const md = [
    '# Geri yükleme kontrolü',
    '',
    '## Özet',
    '',
    `- Gece: ${m.id}`,
    `- Sonuç: ${r.diffs.length === 0 ? 'fark yok' : `${r.diffs.length} fark`}`,
    `- Tablolar: ${m.tables.length}, dosyalar: ${m.files.length}, odalar: ${m.rooms?.length ?? 0}`,
    '',
    '## Farklar',
    '',
    ...(r.diffs.length === 0 ? ['Yok.'] : r.diffs.map((d) => `- ${d.table ?? d.file ?? 'arama'}: ${KIND_TEXT[d.kind]}`)),
    '',
    '## Uyarılar',
    '',
    ...(r.warnings.length === 0 ? ['Yok.'] : r.warnings.map((w) => `- ${w.table}.${w.column}: ${w.count} satır var olmayan bir sayfayı gösteriyor`)),
    '',
    '## Atlanan dosyalar',
    '',
    skipped.length === 0 ? 'Yok.' : `${skipped.length} dosya geri yüklenmedi (dosya sınırı); \`ernation-backup heal\` sonradan yükler.`,
    '',
    '## Bırakılan satırlar',
    '',
    ...(dropped.length === 0
      ? ['Yok.']
      : dropped.map((o) => `- ${o.table}: ${o.keys.length} satır (üst satırı ${o.parent} tablosunda gecede yok; yedek okunurken silinmiş): ${o.keys.join(', ')}`)),
    '',
    '## Sonraki göçler',
    '',
    later.length === 0 ? 'Yok.' : later.map((n) => `- ${n}`).join('\n'),
    '',
  ].join('\n');
  await writeFile(join(dir, 'report.md'), md);
  await writeFile(join(dir, 'report.json'), JSON.stringify({ manifest: m.id, complete: true, diffs: r.diffs, warnings: r.warnings, skipped: skipped.length, later, dropped }, null, 2));
}

/** `report.md` of a check that stopped before its end: no result, never "fark yok". */
async function writeIncompleteReport(dir: string, manifestId: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'report.md'), ['# Geri yükleme kontrolü', '', '## Özet', '', `- Gece: ${manifestId}`, '- Sonuç: kontrol tamamlanamadı', '', 'Kontrol bir hatayla yarıda kaldı; sonuç yoktur. Komutu yeniden çalıştırın.', ''].join('\n'));
  await writeFile(join(dir, 'report.json'), JSON.stringify({ manifest: manifestId, complete: false }, null, 2));
}

/** Adds a line to the report's end (the drill records "Sonraki göçler sorunsuz uygulandı: {n}" after it applied the later migrations). */
export async function appendToReport(dir: string, line: string): Promise<void> {
  const file = join(dir, 'report.md');
  await writeFile(file, `${await readFile(file, 'utf8').catch(() => '')}\n${line}\n`);
}
