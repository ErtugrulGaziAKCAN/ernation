// The morning watchdog (`izle` workflow, 09:15 UTC; the nightly starts 03:47 UTC). Every day, from the
// listing alone:
// - the last good night (the newest readable one) must have started at most 24 hours ago, so one missed
//   or failed night is caught at the next morning check (P9-R82);
// - every part every kept night names must be in the store with its recorded size: retention's damage
//   would show on the weekly and monthly nights, not on the newest one;
// - every night's manifest must be readable.
// `deep` (Sundays) also downloads each of those parts once and checks the ciphertext's SHA-256. Nothing is
// decrypted. Problems are Turkish lines naming sets, parts and nights only.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { manifestAssets, type Asset, type Manifest } from '@ernation/shared/backup';
import { keptManifests, loadManifests, MANIFEST, nightOrder } from './retention';
import type { BackupStore } from './store/types';

export const WATCH_MAX_AGE_HOURS = 24;

export type WatchResult = { ok: boolean; problems: string[] };

export async function watch(store: BackupStore, now: number, opts: { deep: boolean; tmp?: string }): Promise<WatchResult> {
  const tmp = await mkdtemp(join(opts.tmp ?? tmpdir(), 'izle-'));
  try {
    const sets = await store.listSets();
    const nights = sets.filter((s) => nightOrder(s.name) !== null && s.assets.some((a) => a.name === MANIFEST));
    if (nights.length === 0) return { ok: false, problems: ['Hiç yedek bulunamadı.'] };
    const { manifests, unreadable } = await loadManifests(store, nights, tmp);
    const problems = unreadable.sort().map((n) => `Yedek listesi okunamadı: ${n}`);
    const newestFirst = [...manifests].sort((a, b) => byNightDesc(a, b));
    const good = newestFirst[0];
    if (!good) return { ok: false, problems: [...problems, 'Okunabilir yedek bulunamadı.'] };
    if (now - good.created_at > WATCH_MAX_AGE_HOURS * 3_600_000) problems.push(`En yeni yedek ${Math.floor((now - good.created_at) / 3_600_000)} saat önce alınmış.`);

    const kept = keptManifests(manifests, now);
    const listed = new Map(sets.map((s) => [s.name, new Map(s.assets.map((a) => [a.name, a.bytes]))]));
    /** One finding per part, with every kept night that needs it (newest first). */
    const findings = new Map<string, { line: string; nights: string[] }>();
    const hashes = new Map<string, string | null>();
    for (const m of newestFirst.filter((x) => kept.has(x.id))) {
      for (const a of manifestAssets(m)) {
        const key = `${a.set}/${a.name}`;
        const known = findings.get(key);
        if (known) {
          known.nights.push(m.id);
          continue;
        }
        const bytes = listed.get(a.set)?.get(a.name);
        let line: string | null = null;
        if (bytes === undefined) line = `Eksik parça: ${key}`;
        else if (bytes !== a.bytes) line = `Boyutu tutmayan parça: ${key} (${a.bytes} bayt bekleniyordu, ${bytes} bayt var)`;
        else if (opts.deep) {
          if (!hashes.has(key)) hashes.set(key, await sha256Of(store, a, tmp));
          if (hashes.get(key) !== a.sha256) line = `Bozuk parça: ${key}`;
        }
        if (line) findings.set(key, { line, nights: [m.id] });
      }
    }
    for (const f of findings.values()) problems.push(`${f.line} (${f.nights.join(', ')})`);
    return { ok: problems.length === 0, problems };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

function byNightDesc(a: Manifest, b: Manifest): number {
  const x = nightOrder(a.id)!;
  const y = nightOrder(b.id)!;
  return x[0] < y[0] ? 1 : x[0] > y[0] ? -1 : y[1] - x[1];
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
