import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanupTracked, makeTmp, removeTmp, sweepStaleTmp, trackTmp } from '../src/tmp';

// Plan 9 Task 6 (review F11): plaintext scratch folders are removed on abort and, after a kill, at the next run's start.

const TMP_ROOT = fileURLToPath(new URL('../.tmp/', import.meta.url));
let root: string;

beforeEach(async () => {
  await mkdir(TMP_ROOT, { recursive: true });
  root = await mkdtemp(join(TMP_ROOT, 'tmptest-'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

/** A pid that is certainly gone: a child that already exited. */
const deadPid = (): Promise<number> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    child.once('close', () => resolve(child.pid!));
  });

describe('the plaintext scratch folders', () => {
  it('makeTmp stamps the folder with this run’s pid and a finished run removes it', async () => {
    const dir = await makeTmp(root, 'check-');
    expect(existsSync(join(dir, '.pid'))).toBe(true);
    await removeTmp(dir);
    expect(existsSync(dir)).toBe(false);
  });

  it('cleanupTracked (the SIGINT/SIGTERM path) removes every tracked folder, content included', async () => {
    const a = await makeTmp(root, 'check-');
    const b = join(root, 'plain');
    await mkdir(b);
    await writeFile(join(b, 'x'), 'plain');
    trackTmp(b);
    await writeFile(join(a, 'd1.ndjson'), 'plain');
    cleanupTracked();
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(false);
  });

  it('the next run’s sweep removes folders of runs that are gone, keeps a live run’s, a fresh unmarked one and foreign folders', async () => {
    const stale = join(root, 'check-dead');
    await mkdir(stale);
    await writeFile(join(stale, '.pid'), String(await deadPid()));
    await writeFile(join(stale, 'd1.ndjson'), 'plain');
    const live = await makeTmp(root, 'migrate-');
    const fresh = join(root, 'heal-fresh');
    await mkdir(fresh);
    const old = join(root, 'list-old');
    await mkdir(old);
    await utimes(old, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    const foreign = join(root, 'restore-other');
    await mkdir(foreign);
    expect(await sweepStaleTmp(root)).toBe(2);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(old)).toBe(false);
    for (const kept of [live, fresh, foreign]) expect(existsSync(kept), kept).toBe(true);
    await removeTmp(live);
  });

  it('a missing root is no error', async () => {
    expect(await sweepStaleTmp(join(root, 'nope'))).toBe(0);
  });
});
