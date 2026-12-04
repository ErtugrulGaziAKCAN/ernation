// File heal (Plan 9 Task 6, F15): after a Time Travel rewind or a restore with a files limit, files whose rows exist
// but whose bytes are not in their shard are written again from the backup parts. Orphans (bytes without a row)
// are only counted: `--prune-orphans` is not offered. Output is counts only.
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { untar } from './crypt';
import { cellIndex, dumpRows, NdjsonWriter } from './dump';
import { loadManifest, openPart } from './restore';
import type { BackupStore } from './store/types';
import type { Target } from './target';

export type HealContext = { manifestId: string; store: BackupStore; target: Target; identity: string; tmp: string; log?: (line: string) => void };
export type HealResult = { missing: number; healed: number; notInBackup: number; orphans: number };

const MISSING_BATCH = 1000;

export async function heal(ctx: HealContext): Promise<HealResult> {
  const log = ctx.log ?? (() => undefined);
  await mkdir(ctx.tmp, { recursive: true });
  try {
    const manifest = await loadManifest(ctx.store, ctx.manifestId, join(ctx.tmp, 'manifest'));
    const catalog = await ctx.target.catalog();
    const files = catalog.tables.find((t) => t.name === 'files');
    if (!files) return { missing: 0, healed: 0, notInBackup: 0, orphans: 0 };
    // The target's own files table: page-less (staged) rows are left out.
    const ids: string[] = [];
    const idAt = cellIndex(files, 'id');
    const pageAt = cellIndex(files, 'page_id');
    const out = new NdjsonWriter(join(ctx.tmp, 'files.ndjson'));
    await dumpRows(ctx.target, files, out, { onRow: (row) => void (row[pageAt] !== null && ids.push(String(row[idAt]))) });
    await out.close();
    await rm(out.path, { force: true });
    const missing: string[] = [];
    for (let i = 0; i < ids.length; i += MISSING_BATCH) missing.push(...(await ctx.target.filesMissing(ids.slice(i, i + MISSING_BATCH))));
    const entries = new Map(manifest.files.map((f) => [f.id, f]));
    const byPart = new Map<string, typeof manifest.files>();
    let notInBackup = 0;
    for (const id of missing) {
      const entry = entries.get(id);
      if (!entry) notInBackup++;
      else byPart.set(entry.part, [...(byPart.get(entry.part) ?? []), entry]);
    }
    let healed = 0;
    for (const asset of manifest.file_parts) {
      const wanted = byPart.get(asset.name);
      if (!wanted) continue;
      const plain = await openPart(ctx.store, asset, ctx.identity, join(ctx.tmp, 'parts'));
      const dir = join(ctx.tmp, 'files', asset.name);
      await mkdir(dir, { recursive: true });
      try {
        await untar(plain, dir);
        for (const f of wanted) {
          if (await ctx.target.putFile(f.id, f.page_id, f.size, await readFile(join(dir, f.id)))) healed++;
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
        await rm(plain, { force: true });
      }
    }
    let orphans = 0;
    for (let next: [number, string] | undefined; ; ) {
      const answer = await ctx.target.filesOrphans(next);
      orphans += answer.ids.length;
      if (answer.next === null) break;
      next = answer.next;
    }
    log(`dosya onarımı: ${missing.length} eksik, ${healed} onarıldı, ${notInBackup} yedekte yok, ${orphans} sahipsiz parça (silinmedi)`);
    return { missing: missing.length, healed, notInBackup, orphans };
  } finally {
    await rm(ctx.tmp, { recursive: true, force: true });
  }
}
