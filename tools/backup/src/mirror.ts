// The second copy (`ernation-backup mirror`, run by the owner on the Mac or an external disk): copies the
// nights retention keeps from the store into a local folder, then applies the same retention to the local
// copy, paced like the store's (at most 10 sets a run; the rest on the next run). It only reads the
// store and never deletes anything there. Each night's parts are copied first and checked against the
// SHA-256 its manifest recorded, then its d1, then its manifest, so a local `gece` set is whole or absent.
// Nothing is decrypted.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Asset } from '@ernation/shared/backup';
import { keptManifests, loadManifests, MANIFEST, prunePlan, type PruneRefusal } from './retention';
import type { DirStore } from './store/dir';
import type { BackupStore } from './store/types';

export class MirrorError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'MirrorError';
    this.code = code;
  }
}

export type MirrorResult = {
  /** `set/name` of every asset copied. */
  copied: string[];
  /** Local sets deleted by retention. */
  deleted: string[];
  deletedAssets: string[];
  /** Nights in the store whose manifest could not be read (not copied). */
  unreadable: string[];
  refused: PruneRefusal | null;
};

export async function mirror(ctx: { from: BackupStore; to: DirStore; now: number; tmp?: string; log?: (line: string) => void }): Promise<MirrorResult> {
  const log = ctx.log ?? (() => undefined);
  if (ctx.tmp) await mkdir(ctx.tmp, { recursive: true });
  const tmp = await mkdtemp(join(ctx.tmp ?? tmpdir(), 'ayna-'));
  try {
    const remote = await ctx.from.listSets();
    const { manifests, unreadable } = await loadManifests(ctx.from, remote, join(tmp, 'uzak'));
    for (const name of unreadable) log(`yedek listesi okunamadı: ${name}`);
    const kept = keptManifests(manifests, ctx.now);
    const have = new Map((await ctx.to.listSets()).map((s) => [s.name, new Map(s.assets.map((a) => [a.name, a.bytes]))]));
    const copied: string[] = [];
    const nights = manifests.filter((m) => kept.has(m.id)).sort((a, b) => a.created_at - b.created_at);
    for (const m of nights) {
      if (have.get(m.id)?.has(MANIFEST)) continue;
      const parts: Asset[] = [...m.appends.flatMap((a) => a.parts), ...m.segments.flatMap((s) => s.parts), ...m.file_parts, ...(m.rooms_part ? [m.rooms_part] : [])];
      for (const a of [...parts, m.d1]) {
        if (have.get(a.set)?.get(a.name) === a.bytes) continue;
        await copy(ctx.from, ctx.to, a.set, a.name, tmp, a.sha256);
        if (!have.has(a.set)) have.set(a.set, new Map());
        have.get(a.set)!.set(a.name, a.bytes);
        copied.push(`${a.set}/${a.name}`);
        log(`kopyalandı: ${a.set}/${a.name}`);
      }
      await copy(ctx.from, ctx.to, m.id, MANIFEST, tmp, null);
      copied.push(`${m.id}/${MANIFEST}`);
      log(`kopyalandı: ${m.id}/${MANIFEST}`);
    }

    // The local copy's retention: the same plan over the local sets and manifests. There is no previous
    // run's set count to compare with here (that guard belongs to the store's own nightly).
    const localSets = await ctx.to.listSets();
    const local = await loadManifests(ctx.to, localSets, join(tmp, 'yerel'));
    const plan = prunePlan(localSets, local.manifests, ctx.now, null);
    if (plan.refused) {
      log(`yerel budama reddedildi: ${plan.refused}`);
      return { copied, deleted: [], deletedAssets: [], unreadable, refused: plan.refused };
    }
    for (const set of plan.deleteSets) {
      await ctx.to.deleteSet(set);
      log(`budandı: ${set}`);
    }
    for (const a of plan.deleteAssets) {
      await ctx.to.deleteAsset(a.set, a.name);
      log(`budandı: ${a.set}/${a.name}`);
    }
    return { copied, deleted: plan.deleteSets, deletedAssets: plan.deleteAssets.map((a) => `${a.set}/${a.name}`), unreadable, refused: null };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Downloads one asset, checks its SHA-256 when one is recorded, and stores it locally. */
async function copy(from: BackupStore, to: DirStore, set: string, name: string, tmp: string, sha256: string | null): Promise<void> {
  const file = join(tmp, 'kopya');
  try {
    await from.get(set, name, file);
    if (sha256 !== null) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
      if (hash.digest('hex') !== sha256) throw new MirrorError('mirror_hash_mismatch');
    }
    await to.put(set, name, file);
  } finally {
    await rm(file, { force: true });
  }
}
