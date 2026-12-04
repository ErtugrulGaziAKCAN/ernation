// The morning watchdog (`izle` workflow, 09:15 UTC): the newest night must be at most 30 hours old and
// every asset its manifest names must be in the store with its recorded size; `deep` (Sundays) downloads
// each one and checks the ciphertext's SHA-256. Nothing is decrypted. Problems are Turkish lines naming
// sets and parts only.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Asset } from '@ernation/shared/backup';
import { loadManifests, MANIFEST, nightOrder } from './retention';
import type { BackupStore } from './store/types';

export const WATCH_MAX_AGE_HOURS = 30;

export type WatchResult = { ok: boolean; problems: string[] };

export async function watch(store: BackupStore, now: number, opts: { deep: boolean; tmp?: string }): Promise<WatchResult> {
  const tmp = await mkdtemp(join(opts.tmp ?? tmpdir(), 'izle-'));
  try {
    const sets = await store.listSets();
    const nights = sets
      .filter((s) => s.assets.some((a) => a.name === MANIFEST))
      .map((s) => ({ s, order: nightOrder(s.name) }))
      .filter((n): n is { s: (typeof sets)[number]; order: [string, number] } => n.order !== null)
      .sort((a, b) => (a.order[0] < b.order[0] ? 1 : a.order[0] > b.order[0] ? -1 : b.order[1] - a.order[1]));
    const newest = nights[0];
    if (!newest) return { ok: false, problems: ['Hiç yedek bulunamadı.'] };
    const { manifests } = await loadManifests(store, [newest.s], tmp);
    const m = manifests[0];
    if (!m) return { ok: false, problems: [`Yedek listesi okunamadı: ${newest.s.name}`] };

    const problems: string[] = [];
    const hours = Math.floor((now - m.created_at) / 3_600_000);
    if (now - m.created_at > WATCH_MAX_AGE_HOURS * 3_600_000) problems.push(`En yeni yedek ${hours} saat önce alınmış.`);
    const listed = new Map(sets.map((s) => [s.name, new Map(s.assets.map((a) => [a.name, a.bytes]))]));
    const assets: Asset[] = [m.d1, ...m.appends.flatMap((a) => a.parts), ...m.segments.flatMap((s) => s.parts), ...m.file_parts, ...(m.rooms_part ? [m.rooms_part] : [])];
    for (const a of assets) {
      const bytes = listed.get(a.set)?.get(a.name);
      if (bytes === undefined) problems.push(`Eksik parça: ${a.set}/${a.name}`);
      else if (bytes !== a.bytes) problems.push(`Boyutu tutmayan parça: ${a.set}/${a.name} (${a.bytes} bayt bekleniyordu, ${bytes} bayt var)`);
      else if (opts.deep && (await sha256Of(store, a, tmp)) !== a.sha256) problems.push(`Bozuk parça: ${a.set}/${a.name}`);
    }
    return { ok: problems.length === 0, problems };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Downloads one asset to a temporary file, hashes it and removes it (one at a time: parts reach 1.9 GiB). */
async function sha256Of(store: BackupStore, a: Asset, tmp: string): Promise<string | null> {
  const file = join(tmp, 'parca');
  try {
    await store.get(a.set, a.name, file);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    await rm(file, { force: true });
  }
}
