import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT_UNAVAILABLE, EXIT_USAGE, main } from '../src/cli';
import { lockRun, runDir } from '../src/run-dir';

// Plan 8 Task 6: the command line. Runs live under tools/migrate/.runs (git-ignored); nothing reaches Notion.

const RUNS = join(import.meta.dirname, '..', '.runs');
let base: string;
let out: string[];
let err: string[];

beforeEach(async () => {
  await mkdir(RUNS, { recursive: true });
  base = join(await mkdtemp(join(RUNS, 'cli-')), 'migrate');
  out = [];
  err = [];
});
afterEach(async () => {
  await rm(join(base, '..'), { recursive: true, force: true });
});

const cli = (...argv: string[]) => main(argv, { out: (l) => out.push(l), err: (l) => err.push(l), base });

describe('migrate CLI', () => {
  it('an unknown command prints the usage and exits 64', async () => {
    expect(await cli('frobnicate', '--run', 'r')).toBe(EXIT_USAGE);
    expect(EXIT_USAGE).toBe(64);
    expect(err.join('\n')).toContain('Kullanım: npm run migrate -w tools/migrate -- <komut> --run <ad>');
    expect(existsSync(base)).toBe(false);
  });

  it('a missing --run, a bad target, a repeated flag or a --token flag is a usage error', async () => {
    for (const argv of [
      ['load'],
      ['load', '--run', 'r', '--target', 'prod'],
      ['load', '--run', 'r', '--run', 's'],
      ['load', '--run', 'r', '--token', 'x'],
      ['load', '--run'],
      ['load', '--run', 'r', '--older-than-days', '3'],
    ]) {
      expect(await cli(...argv), argv.join(' ')).toBe(EXIT_USAGE);
    }
    expect(existsSync(base)).toBe(false);
  });

  it('a bad run name fails before anything is created', async () => {
    expect(await cli('load', '--run', '../escape')).toBe(1);
    expect(await cli('clean', '--run', '../escape')).toBe(1);
    expect(err.every((l) => l.startsWith('run_name_invalid:'))).toBe(true);
    expect(existsSync(base)).toBe(false);
  });

  it('an invalid config fails before the run folders are created', async () => {
    await mkdir(join(base, 'r'), { recursive: true });
    await writeFile(join(base, 'r', 'migrate.config.json'), JSON.stringify({ rps: 9 }));
    expect(await cli('load', '--run', 'r')).toBe(1);
    expect(err[0]).toMatch(/^config_invalid:/);
    expect(existsSync(join(base, 'r', 'extract'))).toBe(false);
  });

  it("extract first removes other runs' raw data, lists it, and keeps its own", async () => {
    const old = runDir('old', base);
    await writeFile(join(old, 'extract', 'x.json'), '{}');
    await writeFile(join(old, 'report', 'r.json'), '{}');
    expect(await cli('extract', '--run', 'new', '--target', 'staging')).toBe(EXIT_UNAVAILABLE);
    expect(existsSync(join(old, 'extract'))).toBe(false);
    expect(existsSync(join(old, 'report', 'r.json'))).toBe(true);
    expect(existsSync(join(base, 'new', 'extract'))).toBe(true);
    expect(out.join('\n')).toContain(join(old, 'extract'));
    // The lock is released when the command ends.
    expect(existsSync(join(base, 'new', 'run.lock'))).toBe(false);
  });

  it('a run another process holds is refused', async () => {
    const release = lockRun(runDir('busy', base));
    try {
      expect(await cli('load', '--run', 'busy')).toBe(1);
      expect(err[0]).toMatch(/^run_locked:/);
    } finally {
      release();
    }
  });

  it('a run folder inside the repo is refused', async () => {
    const inRepo = join(import.meta.dirname, '..', 'not-a-run-base');
    expect(await main(['load', '--run', 'r'], { out: (l) => out.push(l), err: (l) => err.push(l), base: inRepo })).toBe(1);
    expect(err[0]).toMatch(/^run_base_in_repo:/);
    expect(existsSync(inRepo)).toBe(false);
  });

  it('clean without --run cleans every run and exits 0', async () => {
    const a = runDir('a', base);
    await writeFile(join(a, 'files', 'f.bin'), 'x');
    expect(await cli('clean')).toBe(0);
    expect(existsSync(join(a, 'files'))).toBe(false);
    expect(out[0]).toContain('Silindi:');
  });
});
