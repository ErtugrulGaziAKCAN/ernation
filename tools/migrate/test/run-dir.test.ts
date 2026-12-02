import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clean, defaultBase, LOCK_FILE, lockRun, RUN_FOLDERS, runDir } from '../src/run-dir';

// Plan 8 Task 6: the private run folder outside the repo and its automatic cleanup.

const RUNS = join(import.meta.dirname, '..', '.runs');
let base: string;

beforeEach(async () => {
  await mkdir(RUNS, { recursive: true });
  base = join(await mkdtemp(join(RUNS, 'base-')), 'migrate');
});
afterEach(async () => {
  await rm(join(base, '..'), { recursive: true, force: true });
});

const mode = async (p: string) => (await stat(p)).mode & 0o777;

describe('runDir', () => {
  it('the default base is the private Application Support folder', () => {
    expect(defaultBase()).toBe(join(homedir(), 'Library', 'Application Support', 'ErNation', 'migrate'));
  });

  it('folders are created 0700', async () => {
    const dir = runDir('rehearsal-1', base);
    expect(dir).toBe(join(base, 'rehearsal-1'));
    expect(RUN_FOLDERS).toEqual(['extract', 'files', 'map', 'report']);
    expect(await mode(base)).toBe(0o700);
    expect(await mode(dir)).toBe(0o700);
    for (const f of RUN_FOLDERS) expect(await mode(join(dir, f)), f).toBe(0o700);
  });

  it('an existing folder is tightened to 0700', async () => {
    await mkdir(join(base, 'r', 'extract'), { recursive: true, mode: 0o755 });
    runDir('r', base);
    expect(await mode(join(base, 'r'))).toBe(0o700);
    expect(await mode(join(base, 'r', 'extract'))).toBe(0o700);
  });

  it('a run name cannot leave the base', () => {
    for (const bad of ['', '.', '..', '../x', 'a/b', '.hidden', 'a b', 'x'.repeat(65)]) {
      expect(() => runDir(bad, base), bad).toThrow(expect.objectContaining({ code: 'run_name_invalid' }));
    }
  });
});

describe('clean', () => {
  async function seed(name: string) {
    const dir = runDir(name, base);
    for (const f of RUN_FOLDERS) await writeFile(join(dir, f, 'x.json'), '{}');
    await writeFile(join(dir, 'ledger.jsonl'), '');
    return dir;
  }

  it("clean removes other runs' extract and files but keeps reports", async () => {
    const old = await seed('old');
    const current = await seed('current');
    const removed = await clean(base, { keepRun: 'current' });
    expect(removed.sort()).toEqual([join(old, 'extract'), join(old, 'files')].sort());
    expect(existsSync(join(old, 'extract'))).toBe(false);
    expect(existsSync(join(old, 'files'))).toBe(false);
    for (const kept of ['report/x.json', 'map/x.json', 'ledger.jsonl']) expect(existsSync(join(old, kept)), kept).toBe(true);
    for (const f of RUN_FOLDERS) expect(existsSync(join(current, f, 'x.json')), f).toBe(true);
  });

  it('olderThanDays keeps runs touched recently', async () => {
    const old = await seed('old');
    const recent = await seed('recent');
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
    for (const p of [old, ...RUN_FOLDERS.map((f) => join(old, f)), join(old, 'ledger.jsonl')]) await utimes(p, tenDaysAgo, tenDaysAgo);
    await clean(base, { olderThanDays: 7 });
    expect(existsSync(join(old, 'extract'))).toBe(false);
    expect(existsSync(join(recent, 'extract'))).toBe(true);
  });

  it('a missing base is nothing to clean', async () => {
    expect(await clean(join(base, 'nowhere'), {})).toEqual([]);
  });
});

describe('lockRun', () => {
  it('a second holder is refused until the first releases', () => {
    const dir = runDir('locked', base);
    const release = lockRun(dir);
    expect(() => lockRun(dir)).toThrow(expect.objectContaining({ code: 'run_locked' }));
    release();
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
    lockRun(dir)();
  });

  it("a dead process's lock is taken over", async () => {
    const dir = runDir('stale', base);
    // Far above any pid macOS or Linux hands out by default.
    await writeFile(join(dir, LOCK_FILE), '4194000');
    const release = lockRun(dir);
    release();
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
  });
});
