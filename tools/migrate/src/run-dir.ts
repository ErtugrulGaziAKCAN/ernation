// The private run folder (Plan 8 Task 6): `~/Library/Application Support/ErNation/migrate/<run>/`,
// outside the repo, every folder 0700. Notion data lives only here. `clean` frees the disk that old
// runs' raw extracts and file copies take; their reports, maps and ledgers stay.
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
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

/** Refuses a run name that could leave the base or hide; creates nothing. */
export function assertRunName(name: string): void {
  if (!RUN_NAME.test(name) || name.includes('..')) {
    throw new MigrateError('run_name_invalid', 'Çalıştırma adı harf ya da rakamla başlamalı; yalnız harf, rakam, nokta, alt çizgi ve tire içerebilir (en çok 64).');
  }
}

/** The run's folder under `base`, created (with `extract/`, `files/`, `map/`, `report/`) as 0700. */
export function runDir(name: string, base = defaultBase()): string {
  assertRunName(name);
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

export const LOCK_FILE = 'run.lock';

/**
 * Takes the run for this process: `<dir>/run.lock` holds the pid, created exclusively. A second
 * process on the same run would interleave ledger lines and count rows written twice, so a lock held
 * by a live process (this one included) refuses with `run_locked`; a dead process's lock is taken
 * over. Returns the release function.
 */
export function lockRun(dir: string): () => void {
  const path = join(dir, LOCK_FILE);
  const mine = String(process.pid);
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(path, mine, { flag: 'wx', mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) throw e;
      const holder = Number(readFileSync(path, 'utf8').trim());
      if (Number.isInteger(holder) && holder > 0 && isAlive(holder)) {
        throw new MigrateError('run_locked', `Bu çalıştırma başka bir süreçte açık (pid ${holder}). O bitince yeniden deneyin.`);
      }
      unlinkSync(path);
    }
  }
  return () => {
    try {
      if (readFileSync(path, 'utf8').trim() === mine) unlinkSync(path);
    } catch {
      // Already gone.
    }
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
