// The private run folder (Plan 8 Task 6): `~/Library/Application Support/ErNation/migrate/<run>/`,
// outside the repo, every folder 0700. Notion data lives only here. `clean` frees the disk that old
// runs' raw extracts and file copies take; their reports, maps and ledgers stay.
import { chmodSync, mkdirSync } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { MigrateError } from './config';

export const RUN_FOLDERS = ['extract', 'files', 'map', 'report'] as const;
/** What `clean` removes from other runs. */
const BULKY_FOLDERS = ['extract', 'files'] as const;

const RUN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DAY_MS = 86_400_000;

export function defaultBase(): string {
  return join(homedir(), 'Library', 'Application Support', 'ErNation', 'migrate');
}

/** The run's folder under `base`, created (with `extract/`, `files/`, `map/`, `report/`) as 0700. */
export function runDir(name: string, base = defaultBase()): string {
  if (!RUN_NAME.test(name) || name.includes('..')) {
    throw new MigrateError('run_name_invalid', 'Çalıştırma adı harf ya da rakamla başlamalı; yalnız harf, rakam, nokta, alt çizgi ve tire içerebilir (en çok 64).');
  }
  const dir = join(base, name);
  for (const p of [base, dir, ...RUN_FOLDERS.map((f) => join(dir, f))]) {
    mkdirSync(p, { recursive: true, mode: 0o700 });
    // mkdir leaves an existing folder as it was, and the umask may narrow the mode: set it.
    chmodSync(p, 0o700);
  }
  return dir;
}

/**
 * Removes `extract/` and `files/` of every run under `base` except `keepRun`; with `olderThanDays`, only of
 * runs untouched for that long. Returns the removed paths. Symbolic links are never followed.
 */
export async function clean(base: string, o: { keepRun?: string; olderThanDays?: number }): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(base);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const removed: string[] = [];
  const cutoff = o.olderThanDays === undefined ? null : Date.now() - o.olderThanDays * DAY_MS;
  for (const name of names.sort()) {
    if (name === o.keepRun || !RUN_NAME.test(name)) continue;
    const dir = join(base, name);
    const st = await lstat(dir);
    if (!st.isDirectory()) continue;
    if (cutoff !== null && (await lastTouched(dir, st.mtimeMs)) > cutoff) continue;
    for (const f of BULKY_FOLDERS) {
      const p = join(dir, f);
      const exists = await lstat(p).then(
        () => true,
        () => false,
      );
      if (!exists) continue;
      await rm(p, { recursive: true, force: true });
      removed.push(p);
    }
  }
  return removed;
}

/** The newest mtime of a run folder and its direct entries. */
async function lastTouched(dir: string, own: number): Promise<number> {
  let newest = own;
  for (const entry of await readdir(dir)) {
    const st = await lstat(join(dir, entry));
    newest = Math.max(newest, st.mtimeMs);
  }
  return newest;
}
